import type { Consumer, Kafka, KafkaMessage } from 'kafkajs';
import type pg from 'pg';
import { withTransaction } from '../db/pool.js';
import { runWithRequestId } from '../lib/requestContext.js';
import { logger } from '../logger.js';
import { publish, TOPICS, type TopicName } from './kafka.js';
import { deadLetterMessage, isDatabaseUnavailable, parseStreamValue, withRetry } from './resilience.js';

// One Kafka consumer group per job. Each group keeps its own offsets, its own inbox rows and its own
// dead letters, so analytics falling behind never delays a seller's new-order alert, and a new group
// can be added later and replay the retained history without touching the others.

export interface StreamRecord {
  topic: string;
  partition: number;
  offset: string;
  key: string | null;
  value: Record<string, unknown>;
  requestId: string | null;
  /** When the producer wrote the message, epoch milliseconds. */
  timestamp: number;
}

interface GroupBase {
  /** Short name used in CONSUMER_GROUPS and logs. */
  name: string;
  groupId: string;
  topics: TopicName[];
  /** True for groups that build tables and may rebuild them from the retained history. */
  fromBeginning: boolean;
  /** Live-only groups skip anything older: a rider ping or a "new order" alert is useless late. */
  maxAgeMs?: number;
  /** Runs once before the group subscribes, such as seeding its inbox. */
  prepare?: () => Promise<unknown>;
  /** Upkeep the consumer process runs on a timer, such as pruning old rows. */
  maintenance?: { everyMs: number; run: () => Promise<number> };
}

/** Each message in its own transaction, deduplicated through the inbox. For writes that must count once. */
export interface MessageGroup extends GroupBase {
  mode: 'message';
  apply: (c: pg.PoolClient, record: StreamRecord) => Promise<void>;
}

/**
 * A whole fetched batch in one transaction, so the group can merge many messages into a few writes
 * (counting views per product, keeping only a rider's latest position). With `dedupe` the batch's
 * event ids go through the inbox first and only new ones reach applyBatch.
 */
export interface BatchGroup extends GroupBase {
  mode: 'batch';
  dedupe: boolean;
  applyBatch: (c: pg.PoolClient, records: StreamRecord[]) => Promise<void>;
}

export type ConsumerGroup = MessageGroup | BatchGroup;

// A database blip is retried; what still fails is parked on the dead-letter topic so one bad event
// never stalls its partition and nothing is silently lost. A database that stays unreachable is not the
// event's fault: the error is rethrown, the offset stays put and Kafka delivers the event again.
const RETRY = { attempts: 4, baseMs: 250, maxMs: 4000 };

/** Producers put an eventId in every value; the partition and offset are the fallback. */
export function inboxId(record: Pick<StreamRecord, 'topic' | 'partition' | 'offset' | 'value'>) {
  const eventId = record.value.eventId;
  return typeof eventId === 'string' || typeof eventId === 'number'
    ? `${record.topic}:${String(eventId).slice(0, 100)}`
    : `${record.topic}:${record.partition}:${record.offset}`;
}

/** Records the message as seen by this group; false when it already was (a redelivery). */
export async function claimOnce(c: pg.PoolClient, groupId: string, record: Pick<StreamRecord, 'topic' | 'partition' | 'offset' | 'value'>) {
  const { rowCount } = await c.query(
    'insert into stream_inbox (consumer_group, event_id) values ($1, $2) on conflict do nothing',
    [groupId, inboxId(record)],
  );
  return rowCount !== 0;
}

/** The records of a batch this group has not seen before, in their original order. */
export async function claimBatch(c: pg.PoolClient, groupId: string, records: StreamRecord[]) {
  if (records.length === 0) return [];
  const ids = records.map(inboxId);
  const { rows } = await c.query<{ event_id: string }>(
    `insert into stream_inbox (consumer_group, event_id)
     select $1, id from unnest($2::text[]) as id
     on conflict do nothing
     returning event_id`,
    [groupId, ids],
  );
  const fresh = new Set(rows.map((r) => r.event_id));
  // The same id twice in one batch is claimed once; keep its first copy only.
  return records.filter((r, i) => fresh.delete(ids[i]!));
}

/**
 * When the event happened: the domain event's occurredAt (or a ping's at), else Kafka's produce
 * time. An outbox backlog relayed late keeps its real age, so it is not shown as a fresh alert.
 */
export function eventTime(message: { value: Buffer | null; timestamp: string }): number {
  try {
    const value = JSON.parse(message.value?.toString() ?? '') as Record<string, unknown> | null;
    const at = Date.parse(String(value?.occurredAt ?? value?.at ?? ''));
    if (Number.isFinite(at)) return at;
  } catch {
    // Not JSON: the produce time will do; parsing errors are reported where the record is built.
  }
  return Number(message.timestamp);
}

export function isTooOld(group: Pick<GroupBase, 'maxAgeMs'>, timestamp: number, now = Date.now()) {
  return group.maxAgeMs !== undefined && Number.isFinite(timestamp) && now - timestamp > group.maxAgeMs;
}

function toRecord(topic: string, partition: number, message: KafkaMessage): StreamRecord {
  return {
    topic,
    partition,
    offset: message.offset,
    key: message.key?.toString() ?? null,
    value: parseStreamValue(message.value?.toString() ?? ''),
    requestId: message.headers?.['request-id']?.toString() ?? null,
    timestamp: Number(message.timestamp),
  };
}

async function park(group: ConsumerGroup, topic: string, partition: number, message: KafkaMessage, err: unknown) {
  const source = { topic, partition, offset: message.offset, key: message.key?.toString() ?? null };
  // If parking fails this throws, the offset is not committed and Kafka redelivers the message.
  await publish(TOPICS.deadLetter, [deadLetterMessage(source, message.value?.toString() ?? '', err, group.groupId)]);
  logger.error({ err, group: group.name, topic, partition, offset: message.offset }, 'message moved to dead-letter topic');
}

/** Connects one group and starts reading. Returns the consumer so the caller can stop it. */
export async function startGroup(client: Kafka, group: ConsumerGroup, onFatal: (err: unknown) => void): Promise<Consumer> {
  await group.prepare?.();
  const consumer = client.consumer({ groupId: group.groupId, sessionTimeout: 30_000 });
  // kafkajs restarts itself after retriable errors; anything else leaves a consumer that reads
  // nothing, so the caller exits and ECS starts a fresh task.
  consumer.on(consumer.events.CRASH, ({ payload }) => {
    if (!payload.restart) onFatal(payload.error);
  });
  await consumer.connect();
  await consumer.subscribe({ topics: group.topics.map((t) => TOPICS[t]), fromBeginning: group.fromBeginning });

  if (group.mode === 'message') {
    await consumer.run({
      eachMessage: async ({ topic, partition, message }) => {
        if (isTooOld(group, eventTime(message))) return;
        try {
          const record = toRecord(topic, partition, message);
          await runWithRequestId(record.requestId, () =>
            withRetry(
              () =>
                withTransaction(async (c) => {
                  if (await claimOnce(c, group.groupId, record)) await group.apply(c, record);
                }),
              RETRY,
            ),
          );
        } catch (err) {
          if (isDatabaseUnavailable(err)) throw err;
          await park(group, topic, partition, message, err);
        }
      },
    });
  } else {
    await consumer.run({
      eachBatch: async ({ batch, heartbeat }) => {
        const records: StreamRecord[] = [];
        for (const message of batch.messages) {
          if (isTooOld(group, eventTime(message))) continue;
          try {
            records.push(toRecord(batch.topic, batch.partition, message));
          } catch (err) {
            await park(group, batch.topic, batch.partition, message, err);
          }
        }
        if (records.length === 0) return;
        try {
          await withRetry(
            () =>
              withTransaction(async (c) => {
                const fresh = group.dedupe ? await claimBatch(c, group.groupId, records) : records;
                if (fresh.length > 0) await group.applyBatch(c, fresh);
              }),
            RETRY,
          );
        } catch (err) {
          if (isDatabaseUnavailable(err)) throw err;
          // The batch as a whole kept failing: park every message in it, then move on.
          const byOffset = new Map(batch.messages.map((m) => [m.offset, m]));
          for (const r of records) await park(group, batch.topic, batch.partition, byOffset.get(r.offset)!, err);
        }
        await heartbeat();
      },
    });
  }
  logger.info({ group: group.name, groupId: group.groupId, topics: group.topics }, 'consumer group running');
  return consumer;
}

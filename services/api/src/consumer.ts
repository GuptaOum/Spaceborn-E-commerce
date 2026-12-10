import { config } from './config.js';
import { pool, withTransaction } from './db/pool.js';
import { runWithRequestId } from './lib/requestContext.js';
import { logger } from './logger.js';
import { applyRecord, pruneInbox } from './streams/analytics.js';
import { ensureTopics, kafkaClient, publish, TOPICS } from './streams/kafka.js';
import { deadLetterMessage, parseStreamValue, withRetry } from './streams/resilience.js';

// Materialises the Kafka streams into small Postgres tables for the admin insights page. A separate
// consumer group can be added later and replay both topics from the beginning without touching this one.
const GROUP = 'spaceborn-analytics';
const PRUNE_EVERY_MS = 60 * 60 * 1000;
// A database blip is retried; a message that still fails is parked on the dead-letter topic so one bad
// event never stalls its partition and nothing is silently lost.
const RETRY = { attempts: 4, baseMs: 250, maxMs: 4000 };

if (!config.KAFKA_BROKERS) {
  logger.error('KAFKA_BROKERS is not set; the analytics consumer has nothing to read');
  process.exit(1);
}

const client = kafkaClient('spaceborn-analytics');
const consumer = client.consumer({ groupId: GROUP, sessionTimeout: 30_000 });
let stopping = false;

// kafkajs restarts itself after retriable errors; anything else leaves a consumer that reads nothing,
// so the process exits and ECS starts a fresh one.
consumer.on(consumer.events.CRASH, ({ payload }) => {
  if (stopping || payload.restart) return;
  logger.error({ err: payload.error }, 'analytics consumer crashed without restart');
  process.exit(1);
});

async function main() {
  await ensureTopics(client);
  await consumer.connect();
  await consumer.subscribe({ topics: [TOPICS.ai, TOPICS.domain], fromBeginning: true });
  await consumer.run({
    eachMessage: async ({ topic, partition, message }) => {
      const raw = message.value?.toString() ?? '';
      try {
        const value = parseStreamValue(raw);
        const requestId = message.headers?.['request-id']?.toString() ?? null;
        await runWithRequestId(requestId, () =>
          withRetry(
            () => withTransaction((c) => applyRecord(c, GROUP, { topic, partition, offset: message.offset, value }, TOPICS)),
            RETRY,
          ),
        );
      } catch (err) {
        const source = { topic, partition, offset: message.offset, key: message.key?.toString() ?? null };
        // If parking fails this throws, the offset is not committed and kafkajs redelivers the message.
        await publish(TOPICS.deadLetter, [deadLetterMessage(source, raw, err, GROUP)]);
        logger.error({ err, topic, partition, offset: message.offset }, 'message moved to dead-letter topic');
      }
    },
  });
  logger.info({ topics: [TOPICS.ai, TOPICS.domain], group: GROUP }, 'analytics consumer running');
}

const pruner = setInterval(() => {
  pruneInbox(pool, GROUP)
    .then((n) => n && logger.info({ removed: n }, 'stream inbox pruned'))
    .catch((err) => logger.warn({ err }, 'stream inbox prune failed'));
}, PRUNE_EVERY_MS);

async function stop(signal: string) {
  stopping = true;
  logger.info({ signal }, 'analytics consumer stopping');
  clearInterval(pruner);
  await consumer.disconnect().catch(() => undefined);
  await pool.end().catch(() => undefined);
  process.exit(0);
}

process.on('SIGTERM', () => void stop('SIGTERM'));
process.on('SIGINT', () => void stop('SIGINT'));

main().catch((err) => {
  logger.error({ err }, 'analytics consumer failed to start');
  process.exit(1);
});

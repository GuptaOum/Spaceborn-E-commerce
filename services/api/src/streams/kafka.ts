import { generateAuthToken } from 'aws-msk-iam-sasl-signer-js';
import { ConfigResourceTypes, Kafka, logLevel, Partitioners, type Producer, type SASLOptions } from 'kafkajs';
import { config } from '../config.js';
import { logger } from '../logger.js';

export const TOPICS = {
  /** Every committed outbox event, relayed in order per aggregate (order or job id). */
  domain: `${config.KAFKA_TOPIC_PREFIX}.domain-events`,
  /** Copilot usage: tool calls, zero-result searches, token counts, latency. */
  ai: `${config.KAFKA_TOPIC_PREFIX}.ai-events`,
  /** Messages a consumer could not process after its retries, parked here for inspection and replay. */
  deadLetter: `${config.KAFKA_TOPIC_PREFIX}.dead-letter`,
  /** Live rider positions, keyed by order so one delivery's pings stay in order on one partition. */
  riderLocations: `${config.KAFKA_TOPIC_PREFIX}.rider-locations`,
  /** Anonymous shopper activity (product views), keyed by area, for "Trending near you". */
  activity: `${config.KAFKA_TOPIC_PREFIX}.shopper-activity`,
} as const;

export type TopicName = keyof typeof TOPICS;

const HOUR_MS = 60 * 60 * 1000;

/**
 * Partitions and retention per topic. Rider pings are many and worthless after a minute, so they get
 * more partitions (more consumers can share them) and a one-day history; order events keep a week so
 * a new consumer group can rebuild its tables by replaying them.
 */
const MIB = 1024 * 1024;

/**
 * Partitions and retention per topic. Size caps each partition as well as time, so a burst cannot
 * fill a broker's disk before the time limit expires it: 18 partitions with three copies over three
 * brokers is 18 per broker, at most about 8 GiB of a 20 GiB volume.
 */
export const TOPIC_SPECS: Record<TopicName, { partitions: number; retentionMs: number; retentionBytes: number }> = {
  domain: { partitions: 3, retentionMs: 7 * 24 * HOUR_MS, retentionBytes: 512 * MIB },
  ai: { partitions: 3, retentionMs: 7 * 24 * HOUR_MS, retentionBytes: 512 * MIB },
  deadLetter: { partitions: 3, retentionMs: 14 * 24 * HOUR_MS, retentionBytes: 512 * MIB },
  riderLocations: { partitions: 6, retentionMs: 24 * HOUR_MS, retentionBytes: 256 * MIB },
  activity: { partitions: 3, retentionMs: 3 * 24 * HOUR_MS, retentionBytes: 512 * MIB },
};

const topicConfig = (name: TopicName) => [
  { name: 'retention.ms', value: String(TOPIC_SPECS[name].retentionMs) },
  { name: 'retention.bytes', value: String(TOPIC_SPECS[name].retentionBytes) },
];

export interface StreamMessage {
  key: string;
  value: Record<string, unknown>;
  headers?: Record<string, string>;
}

let kafka: Kafka | null = null;
let producer: Producer | null = null;
let connecting: Promise<Producer> | null = null;

export const kafkaEnabled = () => Boolean(config.KAFKA_BROKERS);

// MSK closes a connection when its token expires; kafkajs reconnects and asks for a fresh one here.
const mskIam: SASLOptions = {
  mechanism: 'oauthbearer',
  oauthBearerProvider: async () => {
    const { token } = await generateAuthToken({ region: config.AWS_REGION });
    return { value: token };
  },
};

export function kafkaClient(clientId: string): Kafka {
  if (!config.KAFKA_BROKERS) throw new Error('KAFKA_BROKERS is not set');
  return new Kafka({
    clientId,
    brokers: config.KAFKA_BROKERS.split(',').map((b) => b.trim()).filter(Boolean),
    ssl: config.KAFKA_SSL,
    sasl: config.KAFKA_SASL === 'aws-iam' ? mskIam : undefined,
    connectionTimeout: 3000,
    requestTimeout: 10_000,
    retry: { retries: 3, initialRetryTime: 300 },
    logLevel: logLevel.WARN,
    logCreator: () => ({ namespace, label, log }) => logger.warn({ namespace, kafka: label, ...log }, 'kafka'),
  });
}

async function getProducer(): Promise<Producer> {
  if (producer) return producer;
  connecting ??= (async () => {
    kafka ??= kafkaClient('spaceborn-api');
    // Idempotent: a retried send after a lost ack is written once per partition.
    const next = kafka.producer({
      idempotent: true,
      maxInFlightRequests: 1,
      allowAutoTopicCreation: false,
      createPartitioner: Partitioners.DefaultPartitioner,
    });
    try {
      // Topics get their partitions and retention from TOPIC_SPECS, never the broker defaults.
      await ensureTopics(kafka);
      await next.connect();
    } catch (err) {
      connecting = null;
      throw err;
    }
    next.on('producer.disconnect', () => {
      producer = null;
      connecting = null;
    });
    producer = next;
    return next;
  })();
  return connecting;
}

/**
 * Creates the topics if they are missing, so a consumer can subscribe before anything was produced,
 * and sets the retention of topics that already exist (a stack created before the size caps).
 */
export async function ensureTopics(client: Kafka) {
  const admin = client.admin();
  await admin.connect();
  try {
    const names = Object.keys(TOPICS) as TopicName[];
    await admin.createTopics({
      waitForLeaders: true,
      topics: names.map((name) => ({
        topic: TOPICS[name],
        numPartitions: TOPIC_SPECS[name].partitions,
        replicationFactor: config.KAFKA_REPLICATION_FACTOR,
        configEntries: topicConfig(name),
      })),
    });
    await admin.alterConfigs({
      validateOnly: false,
      resources: names.map((name) => ({ type: ConfigResourceTypes.TOPIC, name: TOPICS[name], configEntries: topicConfig(name) })),
    });
  } finally {
    await admin.disconnect().catch(() => undefined);
  }
}

/** Sends and waits for the broker's ack. Throws so the caller (the outbox relay) can retry. */
export async function publish(topic: string, messages: StreamMessage[]) {
  if (messages.length === 0) return;
  const p = await getProducer();
  await p.send({
    topic,
    acks: -1,
    messages: messages.map((m) => ({ key: m.key, value: JSON.stringify(m.value), headers: m.headers })),
  });
}

/** Analytics events: losing one is acceptable, slowing down a customer request is not. */
export function publishInBackground(topic: string, message: StreamMessage) {
  if (!kafkaEnabled()) return;
  publish(topic, [message]).catch((err) => logger.warn({ err, topic }, 'kafka publish failed, event dropped'));
}

export async function closeKafka() {
  const p = producer;
  producer = null;
  connecting = null;
  await p?.disconnect().catch(() => undefined);
}

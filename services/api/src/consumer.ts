import type { Consumer } from 'kafkajs';
import { closeCache, connectCache } from './cache.js';
import { config } from './config.js';
import { pool } from './db/pool.js';
import { logger } from './logger.js';
import { selectGroups } from './streams/groups/index.js';
import { closeKafka, ensureTopics, kafkaClient } from './streams/kafka.js';
import { startGroup } from './streams/runner.js';

// Runs the Kafka consumer groups named in CONSUMER_GROUPS, each with its own offsets, inbox and dead
// letters (src/streams/groups). ECS runs two of these services from the same image: one for the
// table-building groups (analytics, recommender, seller alerts, trending) and one for rider tracking,
// so a burst of rider pings never queues behind a slow aggregate, and the other way round.

if (!config.KAFKA_BROKERS) {
  logger.error('KAFKA_BROKERS is not set; the consumer has nothing to read');
  process.exit(1);
}

const groups = selectGroups(config.CONSUMER_GROUPS);
const client = kafkaClient(`spaceborn-${groups.map((g) => g.name).join('-')}`.slice(0, 100));
const consumers: Consumer[] = [];
const timers: NodeJS.Timeout[] = [];
let stopping = false;

function fatal(err: unknown) {
  if (stopping) return;
  logger.error({ err }, 'consumer group crashed without restart');
  process.exit(1);
}

async function main() {
  // Seller alerts and rider positions are pushed to the API tasks over Redis pub/sub.
  await connectCache();
  await ensureTopics(client);
  for (const group of groups) {
    consumers.push(await startGroup(client, group, fatal));
    const upkeep = group.maintenance;
    if (upkeep) {
      timers.push(
        setInterval(() => {
          upkeep
            .run()
            .then((n) => n && logger.info({ group: group.name, removed: n }, 'consumer upkeep done'))
            .catch((err) => logger.warn({ err, group: group.name }, 'consumer upkeep failed'));
        }, upkeep.everyMs),
      );
    }
  }
  logger.info({ groups: groups.map((g) => g.name) }, 'consumer running');
}

async function stop(signal: string) {
  stopping = true;
  logger.info({ signal }, 'consumer stopping');
  timers.forEach(clearInterval);
  await Promise.all(consumers.map((c) => c.disconnect().catch(() => undefined)));
  await closeKafka();
  await closeCache().catch(() => undefined);
  await pool.end().catch(() => undefined);
  process.exit(0);
}

process.on('SIGTERM', () => void stop('SIGTERM'));
process.on('SIGINT', () => void stop('SIGINT'));

main().catch((err) => {
  logger.error({ err }, 'consumer failed to start');
  process.exit(1);
});

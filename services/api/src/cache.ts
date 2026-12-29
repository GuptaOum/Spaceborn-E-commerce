import { createClient, type RedisClientType } from 'redis';
import { config } from './config.js';
import { logger } from './logger.js';

// Shared cache for read-heavy public data. Postgres stays the source of truth: a miss, a
// connection error, or no REDIS_URL at all just serves the query. Checkout never reads this.
let client: RedisClientType | null = null;
let connecting: Promise<void> | null = null;

/** How long start-up, or a new stream, waits for Redis before carrying on without it. */
const FIRST_CONNECT_MS = 5_000;

/** Connects, but stops waiting after a while. The client keeps trying on its own either way. */
async function connectWithin(next: RedisClientType, ms: number) {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('redis did not connect in time')), ms);
  });
  try {
    await Promise.race([next.connect(), late]);
  } finally {
    clearTimeout(timer);
  }
}

/** The client when it can take a command now. While it reconnects, callers go without instead of queueing. */
const readyClient = () => (client?.isReady ? client : null);

export async function connectCache() {
  const url = config.REDIS_URL;
  if (!url || client) return connecting ?? undefined;
  const next = createClient({
    url,
    socket: {
      connectTimeout: 2000,
      // Never gives up: a consumer connects once at start-up and must come back after any outage.
      reconnectStrategy: (retries) => Math.min((retries + 1) * 200, 5_000),
    },
  }) as RedisClientType;
  next.on('error', (err) => logger.warn({ err }, 'redis error'));
  next.on('ready', () => logger.info('redis connected'));
  client = next;
  connecting = connectWithin(next, FIRST_CONNECT_MS)
    .catch((err) => logger.warn({ err }, 'redis unavailable, catalog is served from postgres'))
    .finally(() => {
      connecting = null;
    });
  return connecting;
}

async function closeClient(current: RedisClientType | null) {
  if (!current?.isOpen) return;
  if (current.isReady) await current.quit().catch(() => undefined);
  else current.destroy();
}

export async function closeCache() {
  const current = client;
  const sub = subscriber;
  client = null;
  subscriber = null;
  await closeClient(sub);
  await closeClient(current);
}

export async function cacheGet<T>(key: string): Promise<T | undefined> {
  const redis = readyClient();
  if (!redis) return undefined;
  try {
    const raw = await redis.get(key);
    return raw ? (JSON.parse(raw) as T) : undefined;
  } catch (err) {
    logger.warn({ err, key }, 'redis get failed');
    return undefined;
  }
}

export async function cacheSet(key: string, value: unknown, ttlSeconds: number) {
  const redis = readyClient();
  if (!redis) return;
  try {
    await redis.set(key, JSON.stringify(value), { EX: ttlSeconds });
  } catch (err) {
    logger.warn({ err, key }, 'redis set failed');
  }
}

/** Increments a counter that expires `ttlSeconds` after its first hit. Undefined when Redis is unavailable. */
export async function cacheIncr(key: string, ttlSeconds: number): Promise<number | undefined> {
  const redis = readyClient();
  if (!redis) return undefined;
  try {
    const [count] = await redis.multi().incr(key).expire(key, ttlSeconds, 'NX').exec();
    return Number(count);
  } catch (err) {
    logger.warn({ err, key }, 'redis incr failed');
    return undefined;
  }
}

/** Pushes a raw message onto a list. Throws when Redis is unavailable so the caller can retry. */
export async function listPush(key: string, value: string) {
  const redis = readyClient();
  if (!redis) throw new Error('redis is not connected');
  await redis.lPush(key, value);
}

export const cacheConnected = () => readyClient() !== null;

// Pub/sub for live delivery tracking. A subscriber connection cannot run commands, so it is a
// separate client, opened the first time a stream asks for one. Without Redis, publishers return
// false and callers fall back to delivering the event inside their own process.
let subscriber: RedisClientType | null = null;
let subscriberConnecting: Promise<void> | null = null;

async function getSubscriber(): Promise<RedisClientType | null> {
  if (subscriberConnecting) await subscriberConnecting;
  if (subscriber) return subscriber.isReady ? subscriber : null;
  const main = readyClient();
  if (!main) return null;
  const next = main.duplicate() as RedisClientType;
  next.on('error', (err) => logger.warn({ err }, 'redis subscriber error'));
  subscriber = next;
  subscriberConnecting = connectWithin(next, FIRST_CONNECT_MS)
    .catch((err) => logger.warn({ err }, 'redis subscriber unavailable'))
    .finally(() => {
      subscriberConnecting = null;
    });
  await subscriberConnecting;
  return next.isReady ? next : null;
}

/** True when the message reached Redis, so every API task's subscribers will see it. */
export async function cachePublish(channel: string, message: string): Promise<boolean> {
  const redis = readyClient();
  if (!redis) return false;
  try {
    await redis.publish(channel, message);
    return true;
  } catch (err) {
    logger.warn({ err, channel }, 'redis publish failed');
    return false;
  }
}

/** Subscribes through Redis when it is available. Resolves to an unsubscribe function, or null without Redis. */
export async function cacheSubscribe(channel: string, handler: (message: string) => void): Promise<(() => Promise<void>) | null> {
  const sub = await getSubscriber();
  if (!sub) return null;
  try {
    await sub.subscribe(channel, handler);
  } catch (err) {
    logger.warn({ err, channel }, 'redis subscribe failed');
    return null;
  }
  return async () => {
    await sub.unsubscribe(channel, handler).catch(() => undefined);
  };
}

// One counter for the whole catalog. Writers increment it; readers put it in the key, so a
// stock or product edit drops every cached page without scanning keys.
export async function catalogGeneration(): Promise<string> {
  const redis = readyClient();
  if (!redis) return '0';
  try {
    return (await redis.get('catalog:gen')) ?? '0';
  } catch {
    return '0';
  }
}

export async function bumpCatalog() {
  const redis = readyClient();
  if (!redis) return;
  try {
    await redis.incr('catalog:gen');
  } catch (err) {
    logger.warn({ err }, 'redis catalog bump failed');
  }
}

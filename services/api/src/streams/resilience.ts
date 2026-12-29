import type { StreamMessage } from './kafka.js';

export interface RetryOptions {
  attempts: number;
  baseMs: number;
  maxMs: number;
  /** Injected so tests do not wait. */
  sleep?: (ms: number) => Promise<void>;
}

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Runs fn up to `attempts` times with exponential backoff, then rethrows the last error. */
export async function withRetry<T>(fn: (attempt: number) => Promise<T>, opts: RetryOptions): Promise<T> {
  const sleep = opts.sleep ?? wait;
  let lastError: unknown;
  for (let attempt = 1; attempt <= opts.attempts; attempt++) {
    try {
      return await fn(attempt);
    } catch (err) {
      lastError = err;
      if (attempt < opts.attempts) await sleep(Math.min(opts.maxMs, opts.baseMs * 2 ** (attempt - 1)));
    }
  }
  throw lastError;
}

// Postgres: connection failures (08), out of connections or shutting down (53, 57P), read-only after a failover.
const DB_UNAVAILABLE = /^(08...|53...|57P0.|25006)$/;
const NETWORK_ERRORS = new Set(['ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'ENOTFOUND', 'EAI_AGAIN', 'EPIPE', 'EHOSTUNREACH']);
const NO_CONNECTION = /connection terminated|timeout exceeded when trying to connect|timed-out waiting to acquire/i;

/** True when the database could not be reached, which says nothing about the message being handled. */
export function isDatabaseUnavailable(err: unknown): boolean {
  for (let e = err, depth = 0; e instanceof Error && depth < 5; e = e.cause, depth++) {
    const code = String((e as { code?: unknown }).code ?? '');
    if (DB_UNAVAILABLE.test(code) || NETWORK_ERRORS.has(code) || NO_CONNECTION.test(e.message)) return true;
  }
  return false;
}

export interface FailedSource {
  topic: string;
  partition: number;
  offset: string;
  key: string | null;
}

const MAX_PAYLOAD_CHARS = 8000;

/**
 * Wraps a message that could not be processed so it can be parked on the dead-letter topic. The raw
 * text is kept (truncated) so an engineer can inspect and replay it; the original coordinates say where it came from.
 */
const LOCATION_KEYS = new Set(['lat', 'lng', 'latitude', 'longitude']);

/**
 * Rounds every coordinate in a dead-lettered payload to two decimals (about a kilometre). A parked
 * rider ping is kept for days for debugging; a precise trail of where someone rode is not needed.
 */
export function coarsenLocation(raw: string): string {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return raw;
  }
  const walk = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(walk);
    if (!v || typeof v !== 'object') return v;
    return Object.fromEntries(
      Object.entries(v).map(([k, x]) => [k, LOCATION_KEYS.has(k) && typeof x === 'number' ? Math.round(x * 100) / 100 : walk(x)]),
    );
  };
  return JSON.stringify(walk(value));
}

export function deadLetterMessage(source: FailedSource, rawPayload: string, err: unknown, group: string, now = new Date()): StreamMessage {
  const error = err instanceof Error ? err.message : String(err);
  return {
    key: source.key ?? `${source.topic}:${source.partition}:${source.offset}`,
    value: {
      group,
      failedAt: now.toISOString(),
      error: error.slice(0, 500),
      source: { topic: source.topic, partition: source.partition, offset: source.offset },
      payload: coarsenLocation(rawPayload).slice(0, MAX_PAYLOAD_CHARS),
    },
    headers: { 'dlq-source-topic': source.topic, 'dlq-group': group },
  };
}

/** Parses a stream message body; throws on anything that is not a JSON object. */
export function parseStreamValue(raw: string): Record<string, unknown> {
  const value: unknown = JSON.parse(raw || 'null');
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('not an object');
  return value as Record<string, unknown>;
}

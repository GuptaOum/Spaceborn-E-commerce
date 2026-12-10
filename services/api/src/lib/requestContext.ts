import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';

// One id per request, carried through every log line, onto the outbox events it writes, through Kafka
// and into the worker and consumer logs. Searching CloudWatch Logs for that id shows one order's whole
// path: the API call, the email the worker sent, the event the consumer applied.

const store = new AsyncLocalStorage<{ requestId: string }>();

/** Ids we accept from a caller: short and plain, so a header cannot inject anything into logs. */
const SAFE_ID = /^[A-Za-z0-9._:=-]{8,128}$/;

/**
 * Takes the caller's X-Request-Id when it looks safe, else the root of the ALB's X-Amzn-Trace-Id (so
 * the id also matches the load balancer's access logs), else a new UUID.
 */
export function requestIdFrom(headers: Record<string, string | string[] | undefined>): string {
  const given = headers['x-request-id'];
  if (typeof given === 'string' && SAFE_ID.test(given)) return given;
  const trace = headers['x-amzn-trace-id'];
  const root = typeof trace === 'string' ? /Root=([A-Za-z0-9-]+)/.exec(trace)?.[1] : undefined;
  if (root && SAFE_ID.test(root)) return root;
  return randomUUID();
}

export function runWithRequestId<T>(requestId: string | null | undefined, fn: () => T): T {
  return requestId ? store.run({ requestId }, fn) : fn();
}

export function currentRequestId(): string | undefined {
  return store.getStore()?.requestId;
}

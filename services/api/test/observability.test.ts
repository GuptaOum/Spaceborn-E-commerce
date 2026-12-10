import { beforeAll, describe, expect, it } from 'vitest';
import { currentRequestId, requestIdFrom, runWithRequestId } from '../src/lib/requestContext.js';

// The relay loads the config, which needs these set before the import.
Object.assign(process.env, {
  NODE_ENV: 'test',
  DB_HOST: 'localhost',
  DB_NAME: 'unused',
  DB_USER: 'unused',
  DB_PASSWORD: 'unused',
  FIREBASE_PROJECT_ID: 'spaceborn-test',
  LOG_LEVEL: 'silent',
});

let domainEvent: typeof import('../src/streams/relay.js').domainEvent;
beforeAll(async () => {
  ({ domainEvent } = await import('../src/streams/relay.js'));
});

describe('request ids', () => {
  it('keeps a safe caller id, else the ALB trace root, else a new one', () => {
    expect(requestIdFrom({ 'x-request-id': 'abc-12345' })).toBe('abc-12345');
    expect(requestIdFrom({ 'x-amzn-trace-id': 'Root=1-67891233-abcdef012345678912345678;Parent=1' })).toBe(
      '1-67891233-abcdef012345678912345678',
    );
    expect(requestIdFrom({})).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('refuses ids that could inject into logs', () => {
    const id = requestIdFrom({ 'x-request-id': 'bad id\n{"level":60}' });
    expect(id).not.toContain('\n');
    expect(id).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('is visible inside the async work it wraps and nowhere else', async () => {
    expect(currentRequestId()).toBeUndefined();
    await runWithRequestId('req-0000001', async () => {
      await new Promise((r) => setTimeout(r, 1));
      expect(currentRequestId()).toBe('req-0000001');
    });
    expect(currentRequestId()).toBeUndefined();
  });

  it('travels from the outbox payload onto the Kafka event and its header', () => {
    const event = domainEvent({
      id: 7,
      topic: 'order.placed',
      payload: { orderId: 'o-9', requestId: 'req-0000001' },
      created_at: new Date('2026-01-01T00:00:00Z'),
    });
    expect(event.value.data).toEqual({ orderId: 'o-9', requestId: 'req-0000001' });
    expect(event.headers['request-id']).toBe('req-0000001');
  });
});

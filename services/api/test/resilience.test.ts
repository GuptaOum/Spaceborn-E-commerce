import { describe, expect, it } from 'vitest';
import { coarsenLocation, deadLetterMessage, isDatabaseUnavailable, parseStreamValue, withRetry } from '../src/streams/resilience.js';

describe('withRetry', () => {
  it('retries with exponential backoff and returns the first success', async () => {
    const delays: number[] = [];
    let calls = 0;
    const result = await withRetry(
      async () => {
        if (++calls < 3) throw new Error('db blip');
        return 'ok';
      },
      { attempts: 4, baseMs: 100, maxMs: 1000, sleep: async (ms) => void delays.push(ms) },
    );
    expect(result).toBe('ok');
    expect(calls).toBe(3);
    expect(delays).toEqual([100, 200]);
  });

  it('rethrows the last error once attempts are used up, capping the delay', async () => {
    const delays: number[] = [];
    await expect(
      withRetry(async (n) => Promise.reject(new Error(`fail ${n}`)), { attempts: 3, baseMs: 600, maxMs: 1000, sleep: async (ms) => void delays.push(ms) }),
    ).rejects.toThrow('fail 3');
    expect(delays).toEqual([600, 1000]);
  });
});

describe('isDatabaseUnavailable', () => {
  const coded = (code: string) => Object.assign(new Error('x'), { code });

  it('recognises an unreachable database, also when the error is wrapped', () => {
    for (const code of ['ECONNREFUSED', 'ETIMEDOUT', '08006', '53300', '57P01', '25006']) expect(isDatabaseUnavailable(coded(code)), code).toBe(true);
    expect(isDatabaseUnavailable(new Error('timeout exceeded when trying to connect'))).toBe(true);
    expect(isDatabaseUnavailable(new Error('Failed query', { cause: coded('ECONNRESET') }))).toBe(true);
  });

  it('leaves errors caused by the message itself to the dead-letter topic', () => {
    for (const code of ['23503', '22P02', '42703']) expect(isDatabaseUnavailable(coded(code)), code).toBe(false);
    expect(isDatabaseUnavailable(new Error('not an object'))).toBe(false);
    expect(isDatabaseUnavailable('nope')).toBe(false);
  });
});

describe('dead-letter message', () => {
  it('keeps the origin, error and raw payload, and falls back to a coordinate key', () => {
    const msg = deadLetterMessage({ topic: 't', partition: 2, offset: '41', key: null }, '{"bad":', new Error('boom'), 'g', new Date('2026-01-01T00:00:00Z'));
    expect(msg.key).toBe('t:2:41');
    expect(msg.value).toMatchObject({ group: 'g', error: 'boom', failedAt: '2026-01-01T00:00:00.000Z', source: { topic: 't', partition: 2, offset: '41' }, payload: '{"bad":' });
    expect(msg.headers).toEqual({ 'dlq-source-topic': 't', 'dlq-group': 'g' });
  });

  it('truncates very large payloads', () => {
    const msg = deadLetterMessage({ topic: 't', partition: 0, offset: '1', key: 'order-1' }, 'x'.repeat(20_000), 'e', 'g');
    expect(msg.key).toBe('order-1');
    expect((msg.value.payload as string).length).toBe(8000);
  });
});

describe('parseStreamValue', () => {
  it('accepts objects and rejects everything else', () => {
    expect(parseStreamValue('{"a":1}')).toEqual({ a: 1 });
    expect(() => parseStreamValue('[1]')).toThrow();
    expect(() => parseStreamValue('')).toThrow();
    expect(() => parseStreamValue('not json')).toThrow();
  });
});

describe('dead-lettered locations', () => {
  it('keeps about a kilometre of precision, at any depth, and leaves other values alone', () => {
    const raw = JSON.stringify({ type: 'rider.position', data: { orderId: 'o1', lat: 12.971599, lng: 77.594566, seq: 3 } });
    const out = JSON.parse(coarsenLocation(raw));
    expect(out.data).toEqual({ orderId: 'o1', lat: 12.97, lng: 77.59, seq: 3 });
    expect(coarsenLocation('not json')).toBe('not json');
    const parked = deadLetterMessage({ topic: 't', partition: 0, offset: '1', key: null }, raw, new Error('x'), 'g');
    expect(String((parked.value as { payload: string }).payload)).not.toContain('12.971599');
  });
});

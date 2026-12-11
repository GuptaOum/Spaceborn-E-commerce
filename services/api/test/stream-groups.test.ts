import { beforeAll, describe, expect, it } from 'vitest';

Object.assign(process.env, {
  NODE_ENV: 'test',
  DB_HOST: 'localhost',
  DB_NAME: 'unused',
  DB_USER: 'unused',
  DB_PASSWORD: 'unused',
  FIREBASE_PROJECT_ID: 'spaceborn-test',
  LOG_LEVEL: 'silent',
});

let groups: typeof import('../src/streams/groups/index.js');
let runner: typeof import('../src/streams/runner.js');
let trending: typeof import('../src/catalog/trending.js');
let tracking: typeof import('../src/orders/tracking.js');
let kafka: typeof import('../src/streams/kafka.js');

beforeAll(async () => {
  groups = await import('../src/streams/groups/index.js');
  runner = await import('../src/streams/runner.js');
  trending = await import('../src/catalog/trending.js');
  tracking = await import('../src/orders/tracking.js');
  kafka = await import('../src/streams/kafka.js');
});

const ORDER = '11111111-1111-4111-8111-111111111111';
const STORE = '22222222-2222-4222-8222-222222222222';
const PRODUCT = '33333333-3333-4333-8333-333333333333';

describe('consumer groups', () => {
  it('every group has its own Kafka group id, and live-only groups start at the newest offset', () => {
    const ids = groups.CONSUMER_GROUPS.map((g) => g.groupId);
    expect(new Set(ids).size).toBe(ids.length);
    // The analytics group keeps its old id so it carries on from its committed offsets.
    expect(groups.CONSUMER_GROUPS.find((g) => g.name === 'analytics')?.groupId).toBe('spaceborn-analytics');
    for (const name of ['seller-alerts', 'rider-tracking']) {
      const g = groups.CONSUMER_GROUPS.find((x) => x.name === name)!;
      expect(g.fromBeginning).toBe(false);
      expect(g.maxAgeMs).toBeGreaterThan(0);
    }
  });

  it('selects groups by name and fails fast on a typo', () => {
    expect(groups.selectGroups('analytics, trending,analytics').map((g) => g.name)).toEqual(['analytics', 'trending']);
    expect(() => groups.selectGroups('analytcs')).toThrow(/Unknown consumer group/);
  });

  it('the default process runs everything except rider tracking, which has its own service', async () => {
    const { config } = await import('../src/config.js');
    const names = groups.selectGroups(config.CONSUMER_GROUPS).map((g) => g.name);
    expect(names).toEqual(['analytics', 'recommender', 'seller-alerts', 'trending']);
  });

  it('uses the producer event id for the inbox, else the partition and offset', () => {
    expect(runner.inboxId({ topic: 't', partition: 1, offset: '9', value: { eventId: 42 } })).toBe('t:42');
    expect(runner.inboxId({ topic: 't', partition: 1, offset: '9', value: {} })).toBe('t:1:9');
  });

  it('skips stale messages only for groups with a maximum age', () => {
    const now = 1_000_000;
    expect(runner.isTooOld({ maxAgeMs: 1000 }, now - 1001, now)).toBe(true);
    expect(runner.isTooOld({ maxAgeMs: 1000 }, now - 999, now)).toBe(false);
    expect(runner.isTooOld({}, 0, now)).toBe(false);
  });

  it('gives rider pings more partitions and a shorter history than order events', () => {
    expect(kafka.TOPIC_SPECS.riderLocations.partitions).toBeGreaterThan(kafka.TOPIC_SPECS.domain.partitions);
    expect(kafka.TOPIC_SPECS.riderLocations.retentionMs).toBeLessThan(kafka.TOPIC_SPECS.domain.retentionMs);
    expect(Object.keys(kafka.TOPIC_SPECS).sort()).toEqual(Object.keys(kafka.TOPICS).sort());
  });
});

describe('trending windows', () => {
  it('snaps a location to an ~11 km area and a time to its five-minute bucket', () => {
    expect(trending.cellOf(12.9345, 77.6268)).toEqual({ lat: 12.9, lng: 77.6 });
    expect(trending.cellOf(-33.87, 151.21)).toEqual({ lat: -33.9, lng: 151.2 });
    const t = Date.UTC(2026, 0, 1, 10, 7, 42);
    expect(new Date(trending.bucketStart(t)).toISOString()).toBe('2026-01-01T10:05:00.000Z');
  });

  it('a product view event names the product and the area, never the shopper', () => {
    const m = trending.productViewEvent(PRODUCT, 12.9345, 77.6268, Date.UTC(2026, 0, 1));
    expect(m.key).toBe('12.9,77.6');
    expect(Object.keys(m.value).sort()).toEqual(['at', 'cell', 'eventId', 'productId', 'type']);
  });

  it('turns a view into a signal and refuses malformed ones', () => {
    const m = trending.productViewEvent(PRODUCT, 12.93, 77.62, Date.UTC(2026, 0, 1, 10, 7));
    const s = trending.viewSignal(m.value, 0)!;
    expect(s).toMatchObject({ cellLat: 12.9, cellLng: 77.6, productId: PRODUCT, score: trending.WEIGHTS.view });
    expect(trending.viewSignal({ ...m.value, productId: 'nope' }, 0)).toBeNull();
    expect(trending.viewSignal({ ...m.value, cell: { lat: 200, lng: 0 } }, 0)).toBeNull();
    expect(trending.viewSignal({ ...m.value, type: 'other' }, 0)).toBeNull();
  });

  it('merges a batch into one row per area, bucket and product', () => {
    const base = { cellLat: 12.9, cellLng: 77.6, bucket: 0, productId: PRODUCT, signals: 1 };
    const merged = trending.mergeSignals([
      { ...base, score: 1 },
      { ...base, score: 5 },
      { ...base, bucket: trending.BUCKET_MS, score: 1 },
    ]);
    expect(merged).toHaveLength(2);
    expect(merged.find((m) => m.bucket === 0)).toMatchObject({ score: 6, signals: 2 });
  });
});

describe('rider pings', () => {
  const ping = { orderId: ORDER, storeId: STORE, lat: 12.93, lng: 77.62, at: '2026-01-01T10:00:00.000Z', remainingKm: 1.2, etaMinutes: 4 };

  it('are keyed by order so one delivery stays in order on one partition', () => {
    const m = tracking.riderPingMessage(ping);
    expect(m.key).toBe(ORDER);
    expect(m.value).toMatchObject({ type: 'rider.position', orderId: ORDER, lat: 12.93 });
    expect(typeof m.value.eventId).toBe('string');
  });

  it('parse back, and anything malformed is refused', () => {
    expect(tracking.parseRiderPing(tracking.riderPingMessage(ping).value)).toEqual(ping);
    expect(tracking.parseRiderPing({ ...ping, lat: 91 })).toBeNull();
    expect(tracking.parseRiderPing({ ...ping, orderId: 'x' })).toBeNull();
    expect(tracking.parseRiderPing({ ...ping, at: 'yesterday' })).toBeNull();
  });

  it('keep only the newest ping per order from a batch', () => {
    const other = '44444444-4444-4444-8444-444444444444';
    const latest = tracking.latestPerOrder([
      { ...ping, lat: 1, at: '2026-01-01T10:00:02.000Z' },
      { ...ping, lat: 2, at: '2026-01-01T10:00:01.000Z' },
      { ...ping, orderId: other, lat: 3 },
    ]);
    expect(latest).toHaveLength(2);
    expect(latest.find((p) => p.orderId === ORDER)?.lat).toBe(1);
  });

  it('a stray ping naming another store never replaces the real one', () => {
    const stray = { ...ping, storeId: '55555555-5555-4555-8555-555555555555', lat: 9, at: '2026-01-01T10:00:09.000Z' };
    const latest = tracking.latestPerOrder([{ ...ping, lat: 1 }, stray]);
    expect(latest.find((p) => p.storeId === STORE)?.lat).toBe(1);
  });
});

describe('event age', () => {
  const msg = (value: unknown, producedAt: number) => ({
    value: Buffer.from(typeof value === 'string' ? value : JSON.stringify(value)),
    timestamp: String(producedAt),
  });

  it('judges a domain event by when it happened, not when the relay produced it', () => {
    const happened = Date.parse('2026-12-01T10:00:00Z');
    const relayedLate = happened + 60 * 60 * 1000;
    const t = runner.eventTime(msg({ type: 'order.placed', occurredAt: new Date(happened).toISOString() }, relayedLate));
    expect(t).toBe(happened);
    expect(runner.isTooOld({ maxAgeMs: 10 * 60 * 1000 }, t, relayedLate)).toBe(true);
  });

  it('uses a ping’s own time, and the produce time when the value has none or is not JSON', () => {
    expect(runner.eventTime(msg({ type: 'rider.position', at: '2026-12-01T10:00:00Z' }, 1))).toBe(Date.parse('2026-12-01T10:00:00Z'));
    expect(runner.eventTime(msg({ type: 'product.viewed' }, 1234))).toBe(1234);
    expect(runner.eventTime(msg('not json', 5678))).toBe(5678);
  });
});

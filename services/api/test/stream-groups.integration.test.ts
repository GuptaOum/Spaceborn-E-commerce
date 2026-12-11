import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startTestDb } from './testdb.js';

// The Kafka consumer groups' database work, run against real Postgres: seller alerts, trending
// windows, rider positions, inbox dedupe, and the lock that lets two workers share the outbox.
// Kafka itself is not started; each group's handler is called the way the runner calls it.

let testDb: Awaited<ReturnType<typeof startTestDb>>;
let server: Server;
let base: string;
let db: typeof import('../src/db/pool.js');
let trending: typeof import('../src/catalog/trending.js');
let tracking: typeof import('../src/orders/tracking.js');
let alerts: typeof import('../src/vendor/alerts.js');
let runner: typeof import('../src/streams/runner.js');
let exclusive: typeof import('../src/lib/exclusive.js');
let bengaluruStore: string;
let productId: string;

const KORAMANGALA = { latitude: 12.9345, longitude: 77.6268 };
const address = { fullName: 'Asha Rao', phone: '9876543210', line1: '12 Main Road', city: 'Bengaluru', pincode: '560034', ...KORAMANGALA };

async function call(as: string | null, method: string, url: string, body?: unknown, headers: Record<string, string> = {}) {
  const res = await fetch(`${base}${url}`, {
    method,
    headers: { ...(as ? { Authorization: `Dev ${as}` } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

let keyCounter = 0;
const idem = () => ({ 'Idempotency-Key': `groups-key-${Date.now()}-${keyCounter++}` });
const vendor = () => `seed-vendor-bengaluru:vendor:${bengaluruStore}`;

async function placePaidOrder(customer: string, quantity = 1) {
  const placed = await call(`${customer}:customer`, 'POST', '/v1/orders', { items: [{ productId, quantity }], address }, idem());
  expect(placed.status).toBe(201);
  const orderId = placed.body.order.id as string;
  const paid = await call(`${customer}:customer`, 'POST', '/v1/payments/mock/confirm', { orderId });
  expect(paid.body.order.status).toBe('placed');
  return orderId;
}

const event = (type: string, data: Record<string, unknown>) => ({ eventId: Math.random(), type, occurredAt: new Date().toISOString(), data });

beforeAll(async () => {
  testDb = await startTestDb('spaceborn_groups', 54337, 'groups');
  db = await import('../src/db/pool.js');
  await (await import('../src/db/migrate.js')).migrate();
  await (await import('../src/db/seed.js')).seed();
  trending = await import('../src/catalog/trending.js');
  tracking = await import('../src/orders/tracking.js');
  alerts = await import('../src/vendor/alerts.js');
  runner = await import('../src/streams/runner.js');
  exclusive = await import('../src/lib/exclusive.js');

  const stores = await db.pool.query<{ id: string; owner_id: string }>('select id, owner_id from stores');
  bengaluruStore = stores.rows.find((s) => s.owner_id === 'seed-vendor-bengaluru')!.id;
  const product = await db.pool.query<{ product_id: string }>(
    // The best-stocked product, so the suite's several orders never sell it out.
    'select product_id from inventory where store_id = $1 order by stock desc, product_id limit 1',
    [bengaluruStore],
  );
  productId = product.rows[0]!.product_id;

  const { createApp } = await import('../src/app.js');
  server = createApp().listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}, 180_000);

afterAll(async () => {
  server?.close();
  await db?.pool.end();
  await testDb?.stop();
}, 60_000);

describe('seller alerts', () => {
  it('a paid order becomes a "new order" alert for its own store, with the details from Postgres', async () => {
    const orderId = await placePaidOrder('alerts-a', 2);
    const found = await alerts.sellerAlertFor(db.pool, event('order.placed', { orderId }));
    expect(found?.storeId).toBe(bengaluruStore);
    expect(found?.alert).toMatchObject({ type: 'new_order', orderId, items: 2 });
    expect(found?.alert.type === 'new_order' && found.alert.firstItem).toBeTruthy();
    expect(alerts.storeAlertChannel(bengaluruStore)).toBe(`store-alerts:${bengaluruStore}`);
  });

  it('only cancellations of orders the shop already saw raise an alert', async () => {
    const orderId = await placePaidOrder('alerts-b');
    expect(await alerts.sellerAlertFor(db.pool, event('order.status_changed', { orderId, from: 'pending_payment', to: 'cancelled' }))).toBeNull();
    const cancelled = await alerts.sellerAlertFor(db.pool, event('order.status_changed', { orderId, from: 'placed', to: 'cancelled' }));
    expect(cancelled?.alert.type).toBe('order_cancelled');
    expect(await alerts.sellerAlertFor(db.pool, event('order.status_changed', { orderId, from: 'placed', to: 'accepted' }))).toBeNull();
  });

  it('the alert stream is for approved sellers only', async () => {
    const res = await call('alerts-c:customer', 'GET', '/v1/vendor/alerts');
    expect([401, 403]).toContain(res.status);
  });
});

describe('trending near you', () => {
  it('needs a few signals before a product shows, then ranks it near the shopper', async () => {
    await db.pool.query('delete from trending_buckets');
    const view = () => trending.viewSignal(trending.productViewEvent(productId, KORAMANGALA.latitude, KORAMANGALA.longitude).value, Date.now())!;
    await trending.addSignals(db.pool, [view(), view()]);
    expect((await trending.trendingNear(db.pool, KORAMANGALA.latitude, KORAMANGALA.longitude, 12)).trending).toHaveLength(0);

    await trending.addSignals(db.pool, [view()]);
    const { trending: list } = await trending.trendingNear(db.pool, KORAMANGALA.latitude, KORAMANGALA.longitude, 12);
    expect(list[0]?.id).toBe(productId);
    // Same five-minute bucket and area: one row holding the sum.
    const rows = await db.pool.query('select score, signals from trending_buckets where product_id = $1', [productId]);
    expect(rows.rows).toEqual([{ score: 3, signals: 3 }]);

    // Far away (Pune) the Bengaluru views do not count.
    expect((await trending.trendingNear(db.pool, 18.52, 73.85, 12)).trending).toHaveLength(0);
  });

  it('a paid order counts as a purchase at the delivery area, and unknown products are skipped', async () => {
    await db.pool.query('delete from trending_buckets');
    const orderId = await placePaidOrder('trend-a', 4);
    const signals = await trending.purchaseSignals(db.pool, [{ orderId, at: Date.now() }]);
    expect(signals).toHaveLength(1);
    // Four units count as three: one big order does not decide the shelf.
    expect(signals[0]).toMatchObject({ cellLat: 12.9, cellLng: 77.6, productId, score: trending.WEIGHTS.purchase * 3, signals: 1 });
    const ghost = { ...signals[0]!, productId: '99999999-9999-4999-8999-999999999999' };
    expect(await trending.addSignals(db.pool, [...signals, ghost])).toBe(1);

    // One shopper's purchase outweighs three views, but it is still one signal: not trending yet.
    const trendingHere = () => call(null, 'GET', `/v1/catalog/trending?lat=${KORAMANGALA.latitude}&lng=${KORAMANGALA.longitude}`);
    expect((await trendingHere()).body.trending).toHaveLength(0);

    const view = () => trending.viewSignal(trending.productViewEvent(productId, KORAMANGALA.latitude, KORAMANGALA.longitude).value, Date.now())!;
    await trending.addSignals(db.pool, [view(), view()]);
    const res = await trendingHere();
    expect(res.status).toBe(200);
    expect(res.body.trending[0].id).toBe(productId);
    expect(res.body.windowMinutes).toBe(trending.WINDOW_MINUTES);
  });

  it('old buckets are pruned', async () => {
    await db.pool.query(
      `insert into trending_buckets (cell_lat, cell_lng, bucket_start, product_id, score, signals) values (12.9, 77.6, now() - interval '5 hours', $1, 4, 4)`,
      [productId],
    );
    expect(await trending.pruneTrending(db.pool)).toBeGreaterThanOrEqual(1);
  });
});

describe('rider positions from the stream', () => {
  it('saves only the newest ping of an order out for delivery, from its own store', async () => {
    const orderId = await placePaidOrder('rider-a');
    for (const to of ['accepted', 'packing', 'ready_for_pickup', 'out_for_delivery']) {
      expect((await call(vendor(), 'POST', `/v1/vendor/orders/${orderId}/transition`, { to })).status).toBe(200);
    }
    const ping = { orderId, storeId: bengaluruStore, lat: 12.94, lng: 77.63, at: new Date().toISOString(), remainingKm: 1, etaMinutes: 4 };
    const older = { ...ping, lat: 12.5, at: new Date(Date.now() - 60_000).toISOString() };
    const stranger = { ...ping, storeId: '22222222-2222-4222-8222-222222222222', lat: 10 };

    const moved = await db.withTransaction((c) => tracking.applyRiderPings(c, [older, ping, stranger]));
    expect(moved).toBe(1);
    // A late, older ping does not move the marker back.
    await db.withTransaction((c) => tracking.applyRiderPings(c, [older]));
    const row = await db.pool.query<{ lat: number }>('select rider_lat::float8 as lat from orders where id = $1', [orderId]);
    expect(row.rows[0]?.lat).toBeCloseTo(12.94);
  });
});

describe('consumer inbox', () => {
  it('a redelivered batch, or a duplicate inside one, is applied once', async () => {
    const rec = (eventId: string) => ({ topic: 'spaceborn.shopper-activity', partition: 0, offset: '1', key: null, value: { eventId }, requestId: null, timestamp: Date.now() });
    const first = await db.withTransaction((c) => runner.claimBatch(c, 'test-batch', [rec('a'), rec('b'), rec('a')]));
    expect(first.map((r) => r.value.eventId)).toEqual(['a', 'b']);
    const again = await db.withTransaction((c) => runner.claimBatch(c, 'test-batch', [rec('a'), rec('c')]));
    expect(again.map((r) => r.value.eventId)).toEqual(['c']);
  });
});

describe('two workers', () => {
  it('only one runs an exclusive job at a time; the other skips that round', async () => {
    let release!: () => void;
    const holding = new Promise<void>((r) => (release = r));
    const first = exclusive.runExclusive(exclusive.LOCKS.relay, async () => {
      await holding;
      return 'first';
    });
    // Give the first call time to take the lock.
    await new Promise((r) => setTimeout(r, 200));
    expect(await exclusive.runExclusive(exclusive.LOCKS.relay, async () => 'second')).toBeNull();
    release();
    expect(await first).toBe('first');
    // Once released, the next round can run it.
    expect(await exclusive.runExclusive(exclusive.LOCKS.relay, async () => 'third')).toBe('third');
  });
});

describe('recommender inbox seed', () => {
  it('copies the analytics group’s applied order events once, when migration 026 asked for it', async () => {
    const { seedInbox } = await import('../src/streams/groups/recommender.js');
    await db.pool.query(
      `insert into stream_inbox (consumer_group, event_id) values
         ('spaceborn-analytics', 'seed-test.domain-events:0:1'), ('spaceborn-analytics', 'seed-test.searches:0:1')`,
    );
    expect(await seedInbox('spaceborn-recommender')).toBe(0);
    await db.pool.query(`insert into stream_group_seeds values ('spaceborn-recommender', 'spaceborn-analytics')`);
    expect(await seedInbox('spaceborn-recommender')).toBeGreaterThanOrEqual(1);
    const copied = await db.pool.query(
      `select event_id from stream_inbox where consumer_group = 'spaceborn-recommender' and event_id like 'seed-test.%'`,
    );
    expect(copied.rows).toEqual([{ event_id: 'seed-test.domain-events:0:1' }]);
    expect((await db.pool.query('select 1 from stream_group_seeds')).rowCount).toBe(0);
    expect(await seedInbox('spaceborn-recommender')).toBe(0);
  });
});

describe('orphan uploads', () => {
  it('deletes the stored file, then the row', async () => {
    const { storage } = await import('../src/storage.js');
    const { removeOrphanFiles } = await import('../src/fabrication/service.js');
    const key = `orphan-test-${Date.now()}.stl`;
    await storage.put(key, Buffer.from('solid x'));
    await db.pool.query(
      `insert into users (id, email, role) values ('orphan-owner', 'orphan@test.local', 'customer') on conflict do nothing`,
    );
    await db.pool.query(
      `insert into fab_files (owner_id, file_name, storage_key, size_bytes, created_at)
       values ('orphan-owner', 'x.stl', $1, 7, now() - interval '2 days')`,
      [key],
    );
    expect(await removeOrphanFiles(24, 10)).toBeGreaterThanOrEqual(1);
    expect((await db.pool.query('select 1 from fab_files where storage_key = $1', [key])).rowCount).toBe(0);
    const { existsSync } = await import('node:fs');
    const { join } = await import('node:path');
    expect(existsSync(join(process.env.UPLOAD_DIR!, key))).toBe(false);
  });
});

describe('role sync', () => {
  it('a request carrying an older role does not undo an approval saved meanwhile', async () => {
    await db.pool.query(
      `insert into users (id, email, role) values ('race-seller', 'race-seller@dev.local', 'vendor') on conflict (id) do update set role = 'vendor'`,
    );
    // The token still says customer, as it would for a request read just before the approval.
    await call('race-seller:customer', 'GET', '/v1/me');
    const { rows } = await db.pool.query<{ role: string }>(`select role from users where id = 'race-seller'`);
    expect(rows[0]!.role).toBe('vendor');
  });
});

describe('migration checksums', () => {
  it('records a checksum for every applied migration and stops when an applied one was edited', async () => {
    const { migrate } = await import('../src/db/migrate.js');
    const missing = await db.pool.query(`select count(*)::int as n from schema_migrations where checksum is null`);
    expect(missing.rows[0]!.n).toBe(0);
    const [first] = (await db.pool.query<{ name: string; checksum: string }>('select name, checksum from schema_migrations order by name limit 1')).rows;
    await db.pool.query('update schema_migrations set checksum = $2 where name = $1', [first!.name, 'edited']);
    try {
      await expect(migrate()).rejects.toThrow(`Applied migrations were edited: ${first!.name}`);
    } finally {
      await db.pool.query('update schema_migrations set checksum = $2 where name = $1', [first!.name, first!.checksum]);
    }
    await expect(migrate()).resolves.toBeUndefined();
  });
});

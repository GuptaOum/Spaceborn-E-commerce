import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { importAppOnApiLogin, startTestDb } from './testdb.js';

let testDb: Awaited<ReturnType<typeof startTestDb>>;
let server: Server;
let base: string;
let db: typeof import('../src/db/pool.js');
let apiPool: import('pg').Pool | undefined;
let kanpurStore: string;
let secondKanpurStore: string;
let productA: string;
let productB: string;

// Civil Lines, Kanpur: ~0.5 km from the seeded Kanpur store (Mall Road), nowhere near Bengaluru or Pune.
const KANPUR = { latitude: 26.4534, longitude: 80.3349 };
const NOWHERE = { latitude: 22.0, longitude: 76.0 };
const address = { fullName: 'Ravi Verma', phone: '9876543210', line1: '5 Civil Lines', city: 'Kanpur', pincode: '208001', ...KANPUR };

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
const idem = () => ({ 'Idempotency-Key': `fulfil-key-${Date.now()}-${keyCounter++}` });

beforeAll(async () => {
  testDb = await startTestDb('spaceborn_fulfil', 54331, 'fulfil');

  db = await import('../src/db/pool.js');
  await (await import('../src/db/migrate.js')).migrate();
  await (await import('../src/db/seed.js')).seed();

  const stores = await db.pool.query<{ id: string; owner_id: string }>('select id, owner_id from stores');
  kanpurStore = stores.rows.find((s) => s.owner_id === 'seed-vendor-kanpur')!.id;

  const products = await db.pool.query<{ product_id: string }>(
    'select product_id from inventory where store_id = $1 order by product_id limit 2',
    [kanpurStore],
  );
  productA = products.rows[0]!.product_id;
  productB = products.rows[1]!.product_id;

  // A second Kanpur store ~150 m from the customer (closer than the seeded one) that only stocks product A.
  await db.pool.query(`insert into users (id, email, role) values ('kanpur-two', 'two@test.local', 'vendor')`);
  const second = await db.pool.query<{ id: string }>(
    `insert into stores (owner_id, name, phone, address_line, city, pincode, latitude, longitude, status, is_online, delivery_radius_km)
     values ('kanpur-two', 'Swaroop Nagar Electronics', '9876500000', 'Swaroop Nagar', 'Kanpur', '208002', $1, $2, 'approved', true, 8)
     returning id`,
    [KANPUR.latitude - 0.001, KANPUR.longitude - 0.001],
  );
  secondKanpurStore = second.rows[0]!.id;
  await db.pool.query('insert into inventory (store_id, product_id, price, stock) values ($1, $2, 1, 100)', [secondKanpurStore, productA]);

  const { createApp, pool: appPool } = await importAppOnApiLogin(db.pool);
  apiPool = appPool;
  server = createApp().listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}, 180_000);

afterAll(async () => {
  server?.close();
  await apiPool?.end();
  await db?.pool.end();
  await testDb?.stop();
}, 60_000);

describe('location-first catalog', () => {
  it('aggregates products from every nearby store and picks the best offer per product', async () => {
    const res = await call(null, 'GET', `/v1/catalog/products?lat=${KANPUR.latitude}&lng=${KANPUR.longitude}&limit=100`);
    expect(res.status).toBe(200);
    expect(res.body.serviceable).toBe(true);
    expect(res.body.nearbyStores).toBe(2);

    const a = res.body.products.find((p: { id: string }) => p.id === productA);
    expect(a).toBeTruthy();
    // Nearest in-stock store sets the price: the second store is closer and sells A for ₹1.
    expect(a.price).toBe(1);
    expect(a.offerCount).toBe(2);
    // Pooled across both stores (over 100), but shown capped at what one cart line may hold.
    expect(a.nearbyStock).toBe(50);
    expect(typeof a.etaMinutes).toBe('number');
    // Customers never learn which shop is behind an offer.
    expect(a.storeId).toBeUndefined();
    expect(a.storeName).toBeUndefined();

    const b = res.body.products.find((p: { id: string }) => p.id === productB);
    expect(b.offerCount).toBe(1);
    expect(b.storeId).toBeUndefined();

    const ids = res.body.products.map((p: { id: string }) => p.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('is empty where no store delivers', async () => {
    const res = await call(null, 'GET', `/v1/catalog/products?lat=${NOWHERE.latitude}&lng=${NOWHERE.longitude}`);
    expect(res.status).toBe(200);
    expect(res.body.serviceable).toBe(false);
    expect(res.body.products).toHaveLength(0);
  });

  it('returns a single product with all nearby offers', async () => {
    const res = await call(null, 'GET', `/v1/catalog/products/${productA}?lat=${KANPUR.latitude}&lng=${KANPUR.longitude}`);
    expect(res.status).toBe(200);
    expect(res.body.product.id).toBe(productA);
    expect(res.body.offers).toHaveLength(2);
    expect((await call(null, 'GET', `/v1/catalog/products/${productA}?lat=${NOWHERE.latitude}&lng=${NOWHERE.longitude}`)).status).toBe(404);
  });

  it('resolve previews a nearest-first split and tells a signed-in shopper which shop sends what', async () => {
    const both = await call('resolve-shopper:customer', 'POST', '/v1/catalog/resolve', {
      ...{ lat: KANPUR.latitude, lng: KANPUR.longitude },
      items: [{ productId: productA, quantity: 1 }, { productId: productB, quantity: 1 }],
    });
    expect(both.status).toBe(200);
    // A comes from the closer store, B only exists at the seeded one: two deliveries, one payment.
    expect(both.body.deliveries).toBe(2);
    expect(both.body.store).toEqual({ distanceKm: expect.any(Number), etaMinutes: expect.any(Number) });
    expect(both.body.unavailable).toHaveLength(0);
    expect(both.body.pricing.grandTotal).toBeGreaterThan(0);
    expect(both.body.dispatches).toHaveLength(2);
    expect(both.body.dispatches[0]).toMatchObject({
      storeName: 'Swaroop Nagar Electronics',
      addressLine: 'Swaroop Nagar',
      city: 'Kanpur',
      pincode: '208002',
      items: [{ productId: productA, quantity: 1 }],
    });
    expect(both.body.dispatches[0].distanceKm).toBeLessThanOrEqual(both.body.dispatches[1].distanceKm);
    // Distances are rounded up to the next half kilometre.
    expect((both.body.dispatches[0].distanceKm * 2) % 1).toBe(0);

    // A guest sees the split and the timing, never which shop or where it is.
    const guest = await call(null, 'POST', '/v1/catalog/resolve', {
      lat: KANPUR.latitude, lng: KANPUR.longitude,
      items: [{ productId: productA, quantity: 1 }, { productId: productB, quantity: 1 }],
    });
    expect(guest.body.dispatches).toHaveLength(2);
    for (const d of guest.body.dispatches) {
      expect(d).toMatchObject({ storeName: '', addressLine: '', pincode: '' });
      expect(d.etaMinutes).toEqual(expect.any(Number));
    }
    expect(both.body.dispatches[1].items).toEqual([{ productId: productB, quantity: 1 }]);
    expect(both.body.dispatches[0].storeId).toBeUndefined();

    const onlyA = await call(null, 'POST', '/v1/catalog/resolve', {
      lat: KANPUR.latitude, lng: KANPUR.longitude, items: [{ productId: productA, quantity: 2 }],
    });
    expect(onlyA.body.deliveries).toBe(1);
    expect(onlyA.body.pricing.itemsTotal).toBe(2); // the closer store's ₹1 price
  });
});

// Which shop each order of a checkout went to, keyed by product. The customer API hides this, so read the DB.
async function shopsByProduct(orderId: string) {
  const { rows } = await db.pool.query<{ store_id: string; product_id: string }>(
    `select o.store_id, oi.product_id
       from orders o join order_items oi on oi.order_id = o.id
      where o.checkout_id = (select checkout_id from orders where id = $1)`,
    [orderId],
  );
  return new Map(rows.map((r) => [r.product_id, r.store_id]));
}

describe('checkout without choosing a vendor', () => {
  it('fills each item from the nearest shop that has it, as one checkout with one payment', async () => {
    const placed = await call('kp-cust:customer', 'POST', '/v1/orders', {
      items: [{ productId: productA, quantity: 1 }, { productId: productB, quantity: 1 }],
      address,
    }, idem());
    expect(placed.status).toBe(201);
    expect(placed.body.order.status).toBe('pending_payment');
    expect(placed.body.order.storeId).toBeUndefined();
    expect(placed.body.order.storeName).toBeUndefined();
    expect(placed.body.payment).toBeTruthy();

    const shops = await shopsByProduct(placed.body.order.id);
    expect(shops.get(productA)).toBe(secondKanpurStore);
    expect(shops.get(productB)).toBe(kanpurStore);

    const payments = await db.pool.query(
      `select count(*)::int as n from payments where checkout_id = (select checkout_id from orders where id = $1)`,
      [placed.body.order.id],
    );
    expect(payments.rows[0].n).toBe(1);
  });

  it('refuses to charge a total the customer did not see', async () => {
    const items = [{ productId: productA, quantity: 1 }];
    const preview = await call('kp-price:customer', 'POST', '/v1/catalog/resolve', { lat: address.latitude, lng: address.longitude, items });
    const total: number = preview.body.pricing.grandTotal;
    const stale = await call('kp-price:customer', 'POST', '/v1/orders', { items, address, expectedTotal: total - 1 }, idem());
    expect(stale.status).toBe(409);
    expect(stale.body.error).toMatchObject({ code: 'price_changed', details: { grandTotal: total } });
    expect((await call('kp-price:customer', 'GET', '/v1/orders')).body.orders).toHaveLength(0);
    const placed = await call('kp-price:customer', 'POST', '/v1/orders', { items, address, expectedTotal: total }, idem());
    expect(placed.status).toBe(201);
    const cancelled = await call('kp-price:customer', 'POST', `/v1/orders/${placed.body.order.id}/cancel`, { reason: 'Test cleanup' });
    expect(cancelled.status).toBe(200);
  });

  it('uses the closer store alone when it can supply the cart', async () => {
    const placed = await call('kp-cust:customer', 'POST', '/v1/orders', { items: [{ productId: productA, quantity: 1 }], address }, idem());
    expect(placed.status).toBe(201);
    expect(placed.body.order.itemsTotal).toBe(1);
    const shops = await shopsByProduct(placed.body.order.id);
    expect([...shops.values()]).toEqual([secondKanpurStore]);
  });

  it('refuses when no store nearby has the items, and says which ones', async () => {
    await db.pool.query('update inventory set stock = 0 where product_id = $1', [productB]);
    const placed = await call('kp-cust:customer', 'POST', '/v1/orders', {
      items: [{ productId: productA, quantity: 1 }, { productId: productB, quantity: 1 }],
      address,
    }, idem());
    expect(placed.status).toBe(409);
    expect(placed.body.error.details.code).toBe('partial_availability');
    expect(placed.body.error.details.storeId).toBeUndefined();
    expect(placed.body.error.details.items.map((i: { productId: string }) => i.productId)).toEqual([productB]);
    await db.pool.query('update inventory set stock = 10 where product_id = $1', [productB]);
  });

  it('refuses outside every delivery radius', async () => {
    const placed = await call('kp-cust:customer', 'POST', '/v1/orders', {
      items: [{ productId: productA, quantity: 1 }],
      address: { ...address, ...NOWHERE },
    }, idem());
    expect(placed.status).toBe(422);
    expect(placed.body.error.code).toBe('unserviceable');
  });

  it('a paid order queues an email notification for customer and vendor', async () => {
    const placed = await call('kp-cust:customer', 'POST', '/v1/orders', { items: [{ productId: productA, quantity: 1 }], address }, idem());
    const paid = await call('kp-cust:customer', 'POST', '/v1/payments/mock/confirm', { orderId: placed.body.order.id });
    expect(paid.body.order.status).toBe('placed');
    const outbox = await db.pool.query(`select topic from outbox where payload->>'orderId' = $1 order by id`, [placed.body.order.id]);
    expect(outbox.rows.map((r) => r.topic)).toContain('order.placed');

    const { notifyOrderPlaced } = await import('../src/notifications.js');
    await expect(notifyOrderPlaced(placed.body.order.id)).resolves.toBeUndefined();
  });

  it('falls back to the next nearby store when the nearest sells out mid-checkout', async () => {
    await db.pool.query('update inventory set stock = 1 where store_id = $1 and product_id = $2', [secondKanpurStore, productA]);
    await db.pool.query('update inventory set stock = 5 where store_id = $1 and product_id = $2', [kanpurStore, productA]);

    const order = (customer: string) =>
      call(`${customer}:customer`, 'POST', '/v1/orders', { items: [{ productId: productA, quantity: 1 }], address }, idem());
    const [one, two] = await Promise.all([order('kp-race-1'), order('kp-race-2')]);

    // One takes the closer store's last unit; the other must not 409 but roll on to the next store.
    expect([one.status, two.status]).toEqual([201, 201]);
    const stores = await db.pool.query<{ store_id: string }>('select store_id from orders where id = any($1::uuid[])', [
      [one.body.order.id, two.body.order.id],
    ]);
    expect(new Set(stores.rows.map((r) => r.store_id))).toEqual(new Set([secondKanpurStore, kanpurStore]));

    await db.pool.query('update inventory set stock = 100 where store_id = $1 and product_id = $2', [secondKanpurStore, productA]);
  });

  it('separates "nobody nearby has it" from "nearby, but not from one store"', async () => {
    // Closer store stocks only A, seeded store now stocks only B, so neither covers the pair.
    await db.pool.query('update inventory set stock = 0 where store_id = $1 and product_id = $2', [kanpurStore, productA]);

    const placed = await call('kp-split:customer', 'POST', '/v1/orders', {
      items: [{ productId: productA, quantity: 1 }, { productId: productB, quantity: 1 }],
      address,
    }, idem());

    expect(placed.status).toBe(201);
    const parts = await db.pool.query<{ store_id: string }>(
      `select store_id from orders where checkout_id = (select checkout_id from orders where id = $1)`,
      [placed.body.order.id],
    );
    expect(parts.rows.map((row) => row.store_id).sort()).toEqual([kanpurStore, secondKanpurStore].sort());

    await db.pool.query('update inventory set stock = 10 where store_id = $1 and product_id = $2', [kanpurStore, productA]);
  });

  it('holds stock for at most three unpaid checkouts per customer', async () => {
    const order = () => call('kp-cap:customer', 'POST', '/v1/orders', { items: [{ productId: productA, quantity: 1 }], address }, idem());
    for (let n = 0; n < 3; n++) expect((await order()).status).toBe(201);
    const fourth = await order();
    expect(fourth.status).toBe(409);
    expect(fourth.body.error.details.code).toBe('too_many_open_checkouts');
  });
});

describe('admin API surface', () => {
  it('rejects case-variant admin paths that would dodge the load balancer rule', async () => {
    expect((await call(null, 'GET', '/v1/ADMIN/overview')).status).toBe(403);
    expect((await call(null, 'GET', '/v1/Admin/overview')).status).toBe(403);
    // The canonical path is left to auth; in production the listener keeps it off the public endpoint.
    expect((await call(null, 'GET', '/v1/admin/overview')).status).toBe(401);
  });
});

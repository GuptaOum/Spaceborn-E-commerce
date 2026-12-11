import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { importAppOnApiLogin, startTestDb } from './testdb.js';

// Row-level security on orders and payments (migration 018). These tests talk to Postgres directly
// under an actor, the way the API does, so they prove the database refuses rows even when a query
// has no WHERE clause of its own.

let testDb: Awaited<ReturnType<typeof startTestDb>>;
let server: Server;
let base: string;
let db: typeof import('../src/db/pool.js');
let apiPool: import('pg').Pool | undefined;
let actor: typeof import('../src/db/actor.js');
let bengaluruStore: string;
let puneStore: string;
let productId: string;
let orderA: string;
let orderB: string;

const address = {
  fullName: 'Asha Rao', phone: '9876543210', line1: '12 Main Road', city: 'Bengaluru', pincode: '560034',
  latitude: 12.9345, longitude: 77.6268,
};

let keyCounter = 0;
async function place(customer: string) {
  const res = await fetch(`${base}/v1/orders`, {
    method: 'POST',
    headers: {
      Authorization: `Dev ${customer}:customer`,
      'Content-Type': 'application/json',
      'Idempotency-Key': `rls-${Date.now()}-${keyCounter++}`,
    },
    body: JSON.stringify({ items: [{ productId, quantity: 1 }], address }),
  });
  expect(res.status).toBe(201);
  return ((await res.json()) as { order: { id: string } }).order.id;
}

// The test container connects as a Postgres superuser, and superusers skip row-level security
// entirely. On RDS the app user is not a true superuser, so the policies apply to it. Here each
// check switches to an ordinary role for its transaction, so it exercises the policies themselves.
const asApp = <T>(who: import('../src/db/actor.js').DbActor, fn: (c: import('pg').PoolClient) => Promise<T>) =>
  actor.withActor(who, async (c) => {
    await c.query('set local role rls_app');
    return fn(c);
  });

/** Runs one query as `who` and returns the order ids it can see. */
const visibleOrders = (who: import('../src/db/actor.js').DbActor) =>
  asApp(who, async (c) => (await c.query<{ id: string }>('select id from orders')).rows.map((r) => r.id));

/** Payments belong to a checkout, so this counts the ones `who` can see. */
const visiblePayments = (who: import('../src/db/actor.js').DbActor) =>
  asApp(who, async (c) => (await c.query('select id from payments')).rowCount ?? 0);

beforeAll(async () => {
  testDb = await startTestDb('spaceborn_rls', 54334, 'rls');
  db = await import('../src/db/pool.js');
  await (await import('../src/db/migrate.js')).migrate();
  await (await import('../src/db/seed.js')).seed();
  actor = await import('../src/db/actor.js');
  await db.pool.query(`do $$ begin
    if not exists (select 1 from pg_roles where rolname = 'rls_app') then create role rls_app nologin; end if;
  end $$`);
  await db.pool.query('grant usage on schema public to rls_app');
  await db.pool.query('grant select, insert, update, delete on all tables in schema public to rls_app');

  const stores = await db.pool.query<{ id: string; owner_id: string }>('select id, owner_id from stores');
  bengaluruStore = stores.rows.find((s) => s.owner_id === 'seed-vendor-bengaluru')!.id;
  puneStore = stores.rows.find((s) => s.owner_id === 'seed-vendor-pune')!.id;
  const product = await db.pool.query<{ product_id: string }>(
    'select product_id from inventory where store_id = $1 order by product_id limit 1',
    [bengaluruStore],
  );
  productId = product.rows[0]!.product_id;

  const { createApp, pool: appPool } = await importAppOnApiLogin(db.pool);
  apiPool = appPool;
  server = createApp().listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  orderA = await place('rls-a');
  orderB = await place('rls-b');
}, 180_000);

afterAll(async () => {
  server?.close();
  await apiPool?.end();
  await db?.pool.end();
  await testDb?.stop();
}, 60_000);

describe('row-level security on orders and payments', () => {
  it('shows a customer only their own orders and payments', async () => {
    const seen = await visibleOrders({ role: 'customer', uid: 'rls-a' });
    expect(seen).toContain(orderA);
    expect(seen).not.toContain(orderB);
    expect(await visiblePayments({ role: 'customer', uid: 'rls-a' })).toBe(1);
    expect(await visiblePayments({ role: 'system', uid: null })).toBe(2);
  });

  it('shows a vendor only its own store’s orders', async () => {
    expect(await visibleOrders({ role: 'vendor', uid: null, storeId: bengaluruStore })).toEqual(
      expect.arrayContaining([orderA, orderB]),
    );
    expect(await visibleOrders({ role: 'vendor', uid: null, storeId: puneStore })).toEqual([]);
    expect(await visiblePayments({ role: 'vendor', uid: null, storeId: puneStore })).toBe(0);
  });

  it('refuses to let a customer change someone else’s order', async () => {
    const changed = await asApp({ role: 'customer', uid: 'rls-a' }, async (c) =>
      (await c.query(`update orders set cancel_reason = 'hijacked' where id = $1`, [orderB])).rowCount,
    );
    expect(changed).toBe(0);
  });

  it('keeps full access for the system and admins, and does not leak a setting to the next query', async () => {
    expect(await visibleOrders({ role: 'system', uid: null })).toEqual(expect.arrayContaining([orderA, orderB]));
    expect(await visibleOrders({ role: 'admin', uid: 'some-admin' })).toEqual(expect.arrayContaining([orderA, orderB]));
    await visibleOrders({ role: 'customer', uid: 'rls-a' });
    // A plain pool query names nobody, so it is the system again.
    const all = await db.pool.query<{ id: string }>('select id from orders');
    expect(all.rows.map((r) => r.id)).toEqual(expect.arrayContaining([orderA, orderB]));
  });

  it('gives a login outside app_system nothing when it names no actor', async () => {
    const seen = await db.withTransaction(async (c) => {
      await c.query('set local role rls_app');
      return {
        orders: (await c.query('select id from orders')).rowCount,
        payments: (await c.query('select id from payments')).rowCount,
      };
    });
    expect(seen).toEqual({ orders: 0, payments: 0 });
  });

  it('keeps the system fallback for a login granted app_system', async () => {
    await db.pool.query('grant app_system to rls_app');
    try {
      const seen = await db.withTransaction(async (c) => {
        await c.query('set local role rls_app');
        return (await c.query<{ id: string }>('select id from orders')).rows.map((r) => r.id);
      });
      expect(seen).toEqual(expect.arrayContaining([orderA, orderB]));
    } finally {
      await db.pool.query('revoke app_system from rls_app');
    }
  });

  it('gives the API request login no orders until code names who it acts for', async () => {
    const login = await apiPool!.query<{ super: boolean; system: boolean }>(
      `select rolsuper as super, pg_has_role(current_user, 'app_system', 'member') as system from pg_roles where rolname = current_user`,
    );
    expect(login.rows[0]).toEqual({ super: false, system: false });
    expect((await apiPool!.query('select id from orders')).rowCount).toBe(0);
    expect((await apiPool!.query('select id from payments')).rowCount).toBe(0);

    // The app's own copy of the actor helpers, on the same request login.
    const appActor = await import('../src/db/actor.js');
    const ids = (c: import('pg').PoolClient) => c.query<{ id: string }>('select id from orders').then((r) => r.rows.map((x) => x.id));
    expect(await appActor.asSystem(ids)).toEqual(expect.arrayContaining([orderA, orderB]));
    const mine = await appActor.withActor({ role: 'customer', uid: 'rls-a' }, ids);
    expect(mine).toContain(orderA);
    expect(mine).not.toContain(orderB);
  });

  it('limits order items, status history, checkouts and refunds the same way', async () => {
    const checkoutOf = async (id: string) =>
      (await db.pool.query<{ checkout_id: string }>('select checkout_id from orders where id = $1', [id])).rows[0]!.checkout_id;
    const [checkoutA, checkoutB] = [await checkoutOf(orderA), await checkoutOf(orderB)];
    const counts = (who: import('../src/db/actor.js').DbActor) =>
      asApp(who, async (c) => {
        const n = async (sql: string, params: unknown[] = []) => (await c.query(sql, params)).rowCount ?? 0;
        return {
          itemsA: await n('select 1 from order_items where order_id = $1', [orderA]),
          itemsB: await n('select 1 from order_items where order_id = $1', [orderB]),
          historyB: await n('select 1 from order_status_history where order_id = $1', [orderB]),
          checkoutA: await n('select 1 from checkouts where id = $1', [checkoutA]),
          checkoutB: await n('select 1 from checkouts where id = $1', [checkoutB]),
          refunds: await n('select 1 from payment_refunds'),
        };
      });
    const customer = await counts({ role: 'customer', uid: 'rls-a' });
    expect(customer.itemsA).toBeGreaterThan(0);
    expect(customer).toMatchObject({ itemsB: 0, historyB: 0, checkoutA: 1, checkoutB: 0 });

    const system = await counts({ role: 'system', uid: null });
    expect(system.itemsB).toBeGreaterThan(0);
    expect(system.historyB).toBeGreaterThan(0);

    const nobody = await db.withTransaction(async (c) => {
      await c.query('set local role rls_app');
      const n = async (table: string) => (await c.query(`select 1 from ${table}`)).rowCount ?? 0;
      return [await n('order_items'), await n('order_status_history'), await n('checkouts'), await n('payment_refunds')];
    });
    expect(nobody).toEqual([0, 0, 0, 0]);

    for (const table of ['order_items', 'order_status_history', 'checkouts', 'payment_refunds']) {
      expect((await apiPool!.query(`select 1 from ${table}`)).rowCount).toBe(0);
    }
  });

  it('still lets each customer read their own order through the API', async () => {
    const res = await fetch(`${base}/v1/orders/${orderA}`, { headers: { Authorization: 'Dev rls-b:customer' } });
    expect(res.status).toBe(404);
    const own = await fetch(`${base}/v1/orders/${orderA}`, { headers: { Authorization: 'Dev rls-a:customer' } });
    expect(own.status).toBe(200);
  });
});

import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { CreateTableCommand, DeleteTableCommand, DynamoDBClient, GetItemCommand, UpdateItemCommand } from '@aws-sdk/client-dynamodb';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { importAppOnApiLogin, startTestDb } from './testdb.js';

// Needs a DynamoDB Local container as well as Postgres; CI and `ops/spaceborn.sh test` start both:
//   docker run -d -p 54800:8000 amazon/dynamodb-local
//   TEST_DYNAMODB_ENDPOINT=http://127.0.0.1:54800
const endpoint = process.env.TEST_DYNAMODB_ENDPOINT;
const TABLE = 'spaceborn-test-carts';
const KANPUR = 'lat=26.467&lng=80.346';
const NOWHERE = 'lat=10&lng=70';

describe.skipIf(!endpoint)('saved carts', () => {
  let testDb: Awaited<ReturnType<typeof startTestDb>>;
  let server: Server;
  let base: string;
  let db: typeof import('../src/db/pool.js');
  let apiPool: import('pg').Pool | undefined;
  let dynamo: DynamoDBClient;
  let products: string[];

  async function call(as: string | null, method: string, url: string, body?: unknown) {
    const res = await fetch(`${base}/v1${url}`, {
      method,
      headers: { ...(as ? { Authorization: `Dev ${as}:customer` } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, body: await res.json() };
  }
  const read = (as: string, at = KANPUR) => call(as, 'GET', `/me/cart?${at}`);
  const save = (as: string, version: number, items: unknown[]) => call(as, 'PUT', '/me/cart', { version, items });
  const line = (n: number, quantity: number) => ({ productId: products[n]!, quantity });

  beforeAll(async () => {
    testDb = await startTestDb('spaceborn_cart', 54341, 'cart');
    Object.assign(process.env, {
      CARTS_TABLE: TABLE,
      AWS_REGION: 'ap-south-1',
      AWS_ENDPOINT_URL_DYNAMODB: endpoint,
      AWS_ACCESS_KEY_ID: 'local',
      AWS_SECRET_ACCESS_KEY: 'local',
    });
    delete process.env.AWS_PROFILE;
    delete process.env.AWS_SESSION_TOKEN;
    dynamo = new DynamoDBClient({ region: 'ap-south-1', endpoint });
    await dynamo.send(new DeleteTableCommand({ TableName: TABLE })).catch(() => undefined);
    await dynamo.send(
      new CreateTableCommand({
        TableName: TABLE,
        BillingMode: 'PAY_PER_REQUEST',
        KeySchema: [{ AttributeName: 'uid', KeyType: 'HASH' }],
        AttributeDefinitions: [{ AttributeName: 'uid', AttributeType: 'S' }],
      }),
    );
    db = await import('../src/db/pool.js');
    await (await import('../src/db/migrate.js')).migrate();
    await (await import('../src/db/seed.js')).seed();
    const { createApp, pool } = await importAppOnApiLogin(db.pool);
    apiPool = pool;
    server = createApp().listen(0);
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const nearby = await call(null, 'GET', `/catalog/products?${KANPUR}&limit=5`);
    products = nearby.body.products.map((p: { id: string }) => p.id);
    expect(products.length).toBe(5);
  }, 180_000);

  afterAll(async () => {
    server?.close();
    dynamo?.destroy();
    await apiPool?.end();
    await db?.pool.end();
    await testDb?.stop();
  }, 60_000);

  it('needs a signed-in shopper', async () => {
    expect((await call(null, 'GET', `/me/cart?${KANPUR}`)).status).toBe(401);
    expect((await call(null, 'PUT', '/me/cart', { version: 0, items: [] })).status).toBe(401);
  });

  it('starts empty, then comes back on another device with live product details', async () => {
    expect((await read('anita')).body).toEqual({ enabled: true, version: 0, items: [], products: [] });
    expect(await save('anita', 0, [line(0, 2), line(1, 1)])).toEqual({ status: 200, body: { version: 1 } });
    const { body } = await read('anita');
    expect(body.version).toBe(1);
    expect(body.items).toEqual([line(0, 2), line(1, 1)]);
    const shown = body.products.find((p: { id: string }) => p.id === products[0]);
    expect(shown).toMatchObject({ name: expect.any(String), price: expect.any(Number), stock: expect.any(Number) });
  });

  it('keeps every account to its own cart', async () => {
    expect((await read('bilal')).body.items).toEqual([]);
  });

  it('refuses a save based on an old cart instead of overwriting the newer one', async () => {
    expect((await save('chitra', 0, [line(0, 1)])).body.version).toBe(1);
    expect((await save('chitra', 1, [line(0, 1), line(1, 1)])).body.version).toBe(2);
    expect((await save('chitra', 1, [line(2, 1)])).status).toBe(409);
    expect((await save('chitra', 0, [line(2, 1)])).status).toBe(409);
    expect((await read('chitra')).body.items).toEqual([line(0, 1), line(1, 1)]);
  });

  it('lets only one of two simultaneous saves through', async () => {
    const results = await Promise.all([save('dev', 0, [line(0, 1)]), save('dev', 0, [line(1, 1)])]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
  });

  it('saves an emptied cart, so other devices empty theirs', async () => {
    await save('esha', 0, [line(0, 1)]);
    expect((await save('esha', 1, [])).body.version).toBe(2);
    expect((await read('esha')).body).toMatchObject({ version: 2, items: [] });
  });

  it('shows a product no nearby store sells as out of stock', async () => {
    await save('farid', 0, [line(0, 1)]);
    const { body } = await read('farid', NOWHERE);
    expect(body.items).toEqual([line(0, 1)]);
    expect(body.products).toHaveLength(1);
    expect(body.products[0]).toMatchObject({ id: products[0], stock: 0, nearbyStock: 0, price: expect.any(Number) });
  });

  it('drops a product that left the catalog', async () => {
    await save('gita', 0, [line(3, 1), line(4, 1)]);
    await db.pool.query('update products set is_active = false where id = $1', [products[4]]);
    expect((await read('gita')).body.items).toEqual([line(3, 1)]);
  });

  it('stores ids and quantities only, with an expiry, and starts over once expired', async () => {
    await save('hari', 0, [line(0, 1)]);
    const key = { uid: { S: 'hari' } };
    const { Item } = await dynamo.send(new GetItemCommand({ TableName: TABLE, Key: key }));
    expect(Object.keys(Item!).sort()).toEqual(['expiresAt', 'lines', 'uid', 'updatedAt', 'version']);
    expect(Object.keys(Item!.lines!.L![0]!.M!).sort()).toEqual(['productId', 'quantity']);
    expect(Number(Item!.expiresAt!.N)).toBeGreaterThan(Date.now() / 1000 + 89 * 86_400);
    await dynamo.send(
      new UpdateItemCommand({
        TableName: TABLE, Key: key, UpdateExpression: 'set expiresAt = :past', ExpressionAttributeValues: { ':past': { N: '1' } },
      }),
    );
    expect((await read('hari')).body).toMatchObject({ version: 0, items: [] });
    expect((await save('hari', 0, [line(1, 1)])).status).toBe(200);
  });

  it('rejects bad input', async () => {
    expect((await save('indu', 0, [{ productId: 'nope', quantity: 1 }])).status).toBe(400);
    expect((await save('indu', 0, [line(0, 0)])).status).toBe(400);
    expect((await save('indu', 0, [line(0, 51)])).status).toBe(400);
    expect((await save('indu', 0, [line(0, 1), line(0, 2)])).status).toBe(400);
  });
});

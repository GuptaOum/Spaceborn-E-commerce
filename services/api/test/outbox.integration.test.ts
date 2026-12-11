import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { startTestDb } from './testdb.js';

// The outbox table alone, so this suite runs without the pgvector migrations.
let testDb: Awaited<ReturnType<typeof startTestDb>>;
let db: typeof import('../src/db/pool.js');
let outbox: typeof import('../src/outbox.js');

beforeAll(async () => {
  testDb = await startTestDb('spaceborn_outbox', 54336, 'outbox');
  db = await import('../src/db/pool.js');
  outbox = await import('../src/outbox.js');
  await db.pool.query(`
    create table outbox (
      id               bigint generated always as identity primary key,
      topic            text not null,
      payload          jsonb not null,
      attempts         integer not null default 0,
      next_attempt_at  timestamptz not null default now(),
      last_error       text,
      processed_at     timestamptz,
      failed_at        timestamptz,
      created_at       timestamptz not null default now()
    );
    create table outbox_steps (
      outbox_id  bigint not null references outbox(id) on delete cascade,
      step       text not null,
      done_at    timestamptz not null default now(),
      primary key (outbox_id, step)
    )`);
}, 120_000);

afterAll(async () => {
  await db?.pool.end();
  await testDb?.stop();
});

beforeEach(async () => {
  await db.pool.query('truncate outbox cascade');
});

describe('steps of one event', () => {
  it('a retry repeats only the step that failed', async () => {
    await outbox.enqueue(db.pool, 'order.placed', { orderId: 'o-steps' });
    const id = Number((await db.pool.query<{ id: string }>('select id from outbox')).rows[0]!.id);
    const sent: string[] = [];
    let shopDown = true;
    const run = async () => {
      await outbox.oncePerEvent(db.pool, id, 'customer_email', async () => void sent.push('customer'));
      await outbox.oncePerEvent(db.pool, id, 'vendor_email', async () => {
        if (shopDown) throw new Error('mail server said no');
        sent.push('vendor');
      });
    };
    await expect(run()).rejects.toThrow('mail server said no');
    shopDown = false;
    await run();
    await run();
    expect(sent).toEqual(['customer', 'vendor']);
  });
});

const add = async (n: number) => {
  for (let i = 0; i < n; i++) await outbox.enqueue(db.pool, 'order.placed', { orderId: `o${i}` });
};
const rows = async () =>
  (await db.pool.query<{ id: string; processed: boolean; failed: boolean; attempts: number; leased: boolean }>(
    `select id, processed_at is not null as processed, failed_at is not null as failed, attempts,
            next_attempt_at > now() as leased
       from outbox order by id`,
  )).rows;

describe('outbox drain', () => {
  it('marks each event as soon as its own handler finishes', async () => {
    await add(3);
    const seen: string[] = [];
    const handled = await outbox.drainOutbox(db.pool, async (row) => {
      seen.push(row.payload.orderId as string);
    });
    expect(handled).toBe(3);
    expect(seen).toEqual(['o0', 'o1', 'o2']);
    expect((await rows()).every((r) => r.processed)).toBe(true);
  });

  it('repeats only the event that was running when the worker died, not the batch', async () => {
    await add(3);
    let calls = 0;
    await expect(
      outbox.drainOutbox(db.pool, async () => {
        calls++;
        if (calls === 3) throw Object.assign(new Error('worker killed'), { fatal: true });
      }, () => {
        // A crash never reaches the failure bookkeeping, so simulate one by aborting here.
        throw new Error('worker killed');
      }),
    ).rejects.toThrow('worker killed');

    const after = await rows();
    expect(after.slice(0, 2).every((r) => r.processed)).toBe(true);
    // The third was claimed but never marked: it stays leased, untouched, for a later retry.
    expect(after[2]).toMatchObject({ processed: false, failed: false, attempts: 0, leased: true });
  });

  it('leaves a leased event alone until the lease runs out', async () => {
    await add(1);
    await db.pool.query(`update outbox set next_attempt_at = now() + interval '5 minutes'`);
    expect(await outbox.drainOutbox(db.pool, async () => {})).toBe(0);
    await db.pool.query(`update outbox set next_attempt_at = now() - interval '1 second'`);
    expect(await outbox.drainOutbox(db.pool, async () => {})).toBe(1);
  });

  it('backs off a failing event and gives up after the last attempt', async () => {
    await add(1);
    await db.pool.query('update outbox set attempts = $1', [outbox.MAX_ATTEMPTS - 2]);
    const fail = async () => {
      throw new Error('mail server down');
    };
    await outbox.drainOutbox(db.pool, fail);
    expect((await rows())[0]).toMatchObject({ processed: false, failed: false, attempts: outbox.MAX_ATTEMPTS - 1, leased: true });

    await db.pool.query(`update outbox set next_attempt_at = now() - interval '1 second'`);
    await outbox.drainOutbox(db.pool, fail);
    expect((await rows())[0]).toMatchObject({ processed: false, failed: true, attempts: outbox.MAX_ATTEMPTS });
  });

  it('never hands one event to two workers at once', async () => {
    await add(10);
    const seen: string[] = [];
    const slow = async (row: { payload: Record<string, unknown> }) => {
      seen.push(row.payload.orderId as string);
      await new Promise((r) => setTimeout(r, 20));
    };
    await Promise.all([outbox.drainOutbox(db.pool, slow), outbox.drainOutbox(db.pool, slow), outbox.drainOutbox(db.pool, slow)]);
    expect(seen).toHaveLength(10);
    expect(new Set(seen).size).toBe(10);
  });
});

import type pg from 'pg';
import { pool } from '../db/pool.js';

// Jobs that two workers must not run at the same time: the Kafka relay (events must leave in order)
// and the periodic sweeps (two copies would embed the same product twice). A Postgres advisory lock
// held on one connection for the length of the job decides who runs; the other worker skips that
// round. If the holder dies, its connection closes and the lock goes with it, so nothing gets stuck.
// Behind RDS Proxy the lock pins that one connection while the job runs, which is the point.

export const LOCKS = {
  relay: 7_301,
  cancelUnaccepted: 7_302,
  embeddings: 7_303,
  orphanFiles: 7_304,
} as const;

/** One refund at a time per payment, whether the worker or an admin is settling it. */
export const refundLock = (paymentId: string) => `refund:${paymentId}`;

/** Runs `job` if nobody else holds `key` (a fixed number, or a name); returns null when it was skipped. */
export async function runExclusive<T>(key: number | string, job: () => Promise<T>, db: pg.Pool = pool): Promise<T | null> {
  const client = await db.connect();
  let locked = false;
  const id = typeof key === 'number' ? '$1::bigint' : 'hashtextextended($1, 0)';
  try {
    const { rows } = await client.query<{ ok: boolean }>(`select pg_try_advisory_lock(${id}) as ok`, [key]);
    locked = rows[0]?.ok === true;
    if (!locked) return null;
    return await job();
  } finally {
    if (locked) await client.query(`select pg_advisory_unlock(${id})`, [key]).catch(() => undefined);
    client.release();
  }
}

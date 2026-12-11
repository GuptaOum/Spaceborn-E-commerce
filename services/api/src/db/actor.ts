import type pg from 'pg';
import { withTransaction } from './pool.js';

/** Who a transaction runs for. Row-level security on orders and payments reads this (migration 018). */
export interface DbActor {
  role: string;
  uid: string | null;
  storeId?: string | null;
}

/**
 * Names the caller for the rest of the current transaction. set_config(..., true) is transaction-local,
 * so the setting is gone at commit and a pooled connection never carries it into the next request.
 * Only customers and vendors are narrowed; everyone else runs as the system.
 */
export async function asActor(c: pg.PoolClient, actor: DbActor) {
  const role = actor.role === 'customer' || actor.role === 'vendor' || actor.role === 'admin' ? actor.role : 'system';
  await c.query(
    `select set_config('app.role', $1, true), set_config('app.uid', $2, true), set_config('app.store_id', $3, true)`,
    [role, actor.uid ?? '', actor.storeId ?? ''],
  );
}

/** A transaction that runs as `actor`, so the database itself limits what it can see. */
export function withActor<T>(actor: DbActor, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  return withTransaction(async (c) => {
    await asActor(c, actor);
    return fn(c);
  });
}

export const SYSTEM = { role: 'system' as const, uid: null };

/**
 * A transaction for work done on nobody's behalf: webhooks, sweeps, admin totals. It has to be named:
 * the API's own login gets no system access by default (migration 024), so a query that forgets its
 * actor sees no orders or payments instead of everyone's.
 */
export function asSystem<T>(fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  return withActor(SYSTEM, fn);
}

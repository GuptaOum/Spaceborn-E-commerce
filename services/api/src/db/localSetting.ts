import pg from 'pg';
import type { Db } from './pool.js';

/**
 * Runs `work` with one Postgres setting changed for that work only. On a pool this takes a connection
 * and a transaction; a caller already on its own connection keeps that connection's settings.
 */
export async function withLocalSetting<T>(db: Db, name: string, value: string, work: (db: Db) => Promise<T>): Promise<T> {
  if (!(db instanceof pg.Pool)) return work(db);
  const c = await db.connect();
  try {
    await c.query('begin');
    await c.query('select set_config($1, $2, true)', [name, value]);
    const result = await work(c);
    await c.query('commit');
    return result;
  } catch (err) {
    await c.query('rollback').catch(() => undefined);
    throw err;
  } finally {
    c.release();
  }
}

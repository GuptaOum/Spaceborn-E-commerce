import { drizzle } from 'drizzle-orm/node-postgres';
import type pg from 'pg';
import { pool, type Db } from './pool.js';
import * as schema from './schema.js';

/** Drizzle over the shared pool, so ORM and raw queries use the same connections and settings. */
export const db = drizzle({ client: pool, schema });

/** Drizzle bound to a client inside withTransaction(), so ORM queries join that transaction. */
export const txDb = (client: pg.PoolClient) => drizzle({ client, schema });

export type Orm = typeof db;

/** Drizzle for whichever connection a caller passed in: the shared pool, or a transaction client. */
export const ormFor = (client: Db): Orm => (client === pool ? db : (drizzle({ client, schema }) as unknown as Orm));

import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ensureServiceLogins } from './logins.js';
import { pool } from './pool.js';
import { logger } from '../logger.js';

const migrationsDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../migrations');
const LOCK_ID = 727_001;

/** Line endings are ignored, so a Windows and a Linux checkout of one file agree. */
export const migrationChecksum = (sql: string) => crypto.createHash('sha256').update(sql.replace(/\r\n/g, '\n')).digest('hex');

export async function migrate() {
  const client = await pool.connect();
  try {
    const encoding = await client.query<{ server_encoding: string }>('show server_encoding');
    if (encoding.rows[0]?.server_encoding !== 'UTF8') {
      throw new Error(`Database must use UTF8 encoding (found ${encoding.rows[0]?.server_encoding}); recreate it with ENCODING 'UTF8'`);
    }
    await client.query('select pg_advisory_lock($1)', [LOCK_ID]);
    await client.query(
      'create table if not exists schema_migrations (name text primary key, applied_at timestamptz not null default now())',
    );
    await client.query('alter table schema_migrations add column if not exists checksum text');
    const { rows } = await client.query<{ name: string; checksum: string | null }>('select name, checksum from schema_migrations');
    const applied = new Map(rows.map((r) => [r.name, r.checksum]));
    const files = (await fs.readdir(migrationsDir)).filter((f) => f.endsWith('.sql')).sort();

    // An applied migration whose file changed since is never run again, so the change would be
    // silently missing from every database that already had it. Stop and say so instead.
    const edited: string[] = [];
    for (const file of files) {
      if (!applied.has(file)) continue;
      const sum = migrationChecksum(await fs.readFile(path.join(migrationsDir, file), 'utf8'));
      const recorded = applied.get(file);
      // Rows from before checksums were kept take the file as it is now.
      if (recorded == null) await client.query('update schema_migrations set checksum = $2 where name = $1', [file, sum]);
      else if (recorded !== sum) edited.push(file);
    }
    if (edited.length) {
      throw new Error(
        `Applied migrations were edited: ${edited.join(', ')}. Put the change in a new migration and restore these files.`,
      );
    }

    for (const file of files) {
      if (applied.has(file)) continue;
      const sql = await fs.readFile(path.join(migrationsDir, file), 'utf8');
      logger.info({ file }, 'applying migration');
      await client.query('begin');
      try {
        await client.query(sql);
        await client.query('insert into schema_migrations (name, checksum) values ($1, $2)', [file, migrationChecksum(sql)]);
        await client.query('commit');
      } catch (err) {
        await client.query('rollback');
        throw err;
      }
    }
    logger.info('migrations up to date');
    await ensureServiceLogins(client);
  } finally {
    await client.query('select pg_advisory_unlock($1)', [LOCK_ID]).catch(() => {});
    client.release();
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  migrate()
    .then(() => pool.end())
    .catch((err) => {
      logger.error({ err }, 'migration failed');
      process.exit(1);
    });
}

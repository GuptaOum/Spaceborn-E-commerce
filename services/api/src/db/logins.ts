import { createHash, createHmac, pbkdf2Sync, randomBytes } from 'node:crypto';
import type pg from 'pg';
import { logger } from '../logger.js';

/**
 * The tables the CAD worker reads, and the one it writes (services/cad-worker/cad/worker.py).
 * Everything else stays out of its reach.
 */
const CAD_READS = ['fab_files', 'fab_jobs', 'service_listings'];
const CAD_WRITES = ['fab_file_analysis'];

/** Every policy this module creates starts with this, so it can tell them from the schema's own. */
const POLICY_PREFIX = 'service_login_';

interface Login {
  role: string;
  password: string;
}

/**
 * A SCRAM-SHA-256 verifier, the form Postgres stores. Sending it instead of the password keeps the
 * password out of the server log, which records DDL statements verbatim.
 */
export function scramVerifier(password: string, salt = randomBytes(16), iterations = 4096) {
  const salted = pbkdf2Sync(password.normalize('NFKC'), salt, iterations, 32, 'sha256');
  const clientKey = createHmac('sha256', salted).update('Client Key').digest();
  const storedKey = createHash('sha256').update(clientKey).digest();
  const serverKey = createHmac('sha256', salted).update('Server Key').digest();
  return `SCRAM-SHA-256$${iterations}:${salt.toString('base64')}$${storedKey.toString('base64')}:${serverKey.toString('base64')}`;
}

function fromEnv(userVar: string, passwordVar: string): Login | null {
  const role = process.env[userVar];
  const password = process.env[passwordVar];
  if (!role || !password) return null;
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(role)) throw new Error(`${userVar} must be a plain lowercase role name`);
  if (password.length < 24) throw new Error(`${passwordVar} must be at least 24 characters`);
  return { role, password };
}

async function upsertRole(c: pg.PoolClient, { role, password }: Login) {
  const exists = await c.query('select 1 from pg_roles where rolname = $1', [role]);
  const verb = exists.rowCount ? 'alter' : 'create';
  await c.query(
    `${verb} role ${c.escapeIdentifier(role)} with login nosuperuser nocreatedb nocreaterole noinherit noreplication ` +
      `connection limit -1 password ${c.escapeLiteral(scramVerifier(password))}`,
  );
  const db = await c.query<{ name: string }>('select current_database() as name');
  await c.query(`grant connect on database ${c.escapeIdentifier(db.rows[0]!.name)} to ${c.escapeIdentifier(role)}`);
  await c.query(`grant usage on schema public to ${c.escapeIdentifier(role)}`);
}

/**
 * RLS is on for every table (migration 017), mostly with no policies, which only the owner gets past.
 * Those tables get a policy that lets the role see their rows. Tables with policies of their own
 * (orders and payments, migration 018, filtered by the actor) are left to them: permissive policies
 * are OR-ed, so an allow-all one there would undo the per-customer filtering.
 */
async function allowRows(c: pg.PoolClient, role: string, tables: string[]) {
  const policy = `${POLICY_PREFIX}${role}`;
  const target = (table: string) => `${c.escapeIdentifier(policy)} on public.${c.escapeIdentifier(table)}`;
  for (const table of tables) {
    const t = await c.query<{ rls: boolean; policies: string[] }>(
      `select c.relrowsecurity as rls,
              array(select p.policyname::text from pg_policies p where p.schemaname = 'public' and p.tablename = c.relname) as policies
         from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'public' and c.relname = $1 and c.relkind in ('r', 'p')`,
      [table],
    );
    const row = t.rows[0];
    if (!row?.rls) continue;
    const ours = row.policies.includes(policy);
    const others = row.policies.some((p) => !p.startsWith(POLICY_PREFIX));
    if (others && ours) await c.query(`drop policy ${target(table)}`);
    if (!others && !ours) {
      await c.query(`create policy ${target(table)} to ${c.escapeIdentifier(role)} using (true) with check (true)`);
    }
  }
}

async function publicTables(c: pg.PoolClient) {
  const { rows } = await c.query<{ name: string }>(
    `select c.relname as name from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'public' and c.relkind in ('r', 'p') order by 1`,
  );
  return rows.map((r) => r.name);
}

async function grantApp(c: pg.PoolClient, role: string) {
  const r = c.escapeIdentifier(role);
  await c.query(`grant select, insert, update, delete on all tables in schema public to ${r}`);
  await c.query(`grant usage, select, update on all sequences in schema public to ${r}`);
  await c.query(`revoke all on table schema_migrations from ${r}`);
  // Without an actor this login runs as the system (migration 024); every other login sees no orders.
  await c.query(`grant app_system to ${r}`);
  await allowRows(c, role, (await publicTables(c)).filter((t) => t !== 'schema_migrations'));
}

async function grantCad(c: pg.PoolClient, role: string) {
  const r = c.escapeIdentifier(role);
  const existing = new Set(await publicTables(c));
  const reads = CAD_READS.filter((t) => existing.has(t));
  const writes = CAD_WRITES.filter((t) => existing.has(t));
  for (const t of reads) await c.query(`grant select on public.${c.escapeIdentifier(t)} to ${r}`);
  for (const t of writes) await c.query(`grant select, insert, update on public.${c.escapeIdentifier(t)} to ${r}`);
  await allowRows(c, role, [...reads, ...writes]);
}

/**
 * Creates or updates the per-service logins after migrations, when the migrate task was given their
 * passwords (AWS). Runs every time, so tables added by new migrations are covered and a rotated
 * password takes effect. Without the variables (local, CI) nothing changes.
 */
export async function ensureServiceLogins(c: pg.PoolClient) {
  const app = fromEnv('DB_APP_USER', 'DB_APP_PASSWORD');
  const cad = fromEnv('DB_CAD_USER', 'DB_CAD_PASSWORD');
  if (!app && !cad) return;
  await c.query('begin');
  try {
    if (app) {
      await upsertRole(c, app);
      await grantApp(c, app.role);
    }
    if (cad) {
      await upsertRole(c, cad);
      await grantCad(c, cad.role);
    }
    await c.query('commit');
  } catch (err) {
    await c.query('rollback');
    throw err;
  }
  logger.info({ roles: [app?.role, cad?.role].filter(Boolean) }, 'service logins up to date');
}

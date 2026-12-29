import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startTestDb } from './testdb.js';

// The per-service logins the migrate task creates on AWS (src/db/logins.ts). A small schema with the
// same shape as the real one (RLS on everything, actor policies on orders) is enough to check what
// each login can and cannot do, without pgvector.

const APP = { role: 'spaceborn_app', password: 'app-password-0123456789abcdef' };
const CAD = { role: 'spaceborn_cad', password: 'cad-password-0123456789abcdef' };
const API = { role: 'spaceborn_api', password: 'api-password-0123456789abcdef' };

let testDb: Awaited<ReturnType<typeof startTestDb>>;
let owner: pg.Client;
let ensureServiceLogins: typeof import('../src/db/logins.js').ensureServiceLogins;
let upsertRole: typeof import('../src/db/logins.js').upsertRole;

const connectAs = async (login: { role: string; password: string }) => {
  const c = new pg.Client({
    host: process.env.DB_HOST,
    port: Number(process.env.DB_PORT),
    database: process.env.DB_NAME,
    user: login.role,
    password: login.password,
  });
  await c.connect();
  return c;
};

const asLogin = async <T>(login: { role: string; password: string }, fn: (c: pg.Client) => Promise<T>) => {
  const c = await connectAs(login);
  try {
    return await fn(c);
  } finally {
    await c.end();
  }
};

const refresh = () => ensureServiceLogins(owner as unknown as pg.PoolClient);

beforeAll(async () => {
  testDb = await startTestDb('spaceborn_logins', 54341, 'logins');
  Object.assign(process.env, {
    DB_APP_USER: APP.role,
    DB_APP_PASSWORD: APP.password,
    DB_CAD_USER: CAD.role,
    DB_CAD_PASSWORD: CAD.password,
    DB_API_USER: API.role,
    DB_API_PASSWORD: API.password,
  });
  ({ ensureServiceLogins, upsertRole } = await import('../src/db/logins.js'));
  owner = new pg.Client({
    host: process.env.DB_HOST,
    port: Number(process.env.DB_PORT),
    database: process.env.DB_NAME,
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD,
  });
  await owner.connect();
  await owner.query(`
    create table schema_migrations (name text primary key);
    create table users (id text primary key, email text);
    create table orders (id serial primary key, customer_id text not null);
    create table service_listings (id int primary key);
    create table fab_jobs (id int primary key, listing_id int references service_listings);
    create table fab_files (id int primary key, job_id int references fab_jobs);
    create table fab_file_analysis (file_id int primary key references fab_files, status text not null);
    alter table schema_migrations enable row level security;
    alter table users enable row level security;
    alter table service_listings enable row level security;
    alter table fab_jobs enable row level security;
    alter table fab_files enable row level security;
    alter table fab_file_analysis enable row level security;
    alter table orders enable row level security;
    alter table orders force row level security;
    create policy orders_by_actor on orders using (
      coalesce(nullif(current_setting('app.role', true), ''), 'system') = 'system'
      or customer_id = current_setting('app.uid', true)
    );
    insert into schema_migrations values ('001_init.sql');
    insert into users values ('u1', 'a@example.com');
    insert into orders (customer_id) values ('alice'), ('bob');
    insert into service_listings values (1);
    insert into fab_jobs values (1, 1);
    insert into fab_files values (1, 1);
  `);
  await refresh();
}, 180_000);

afterAll(async () => {
  await owner?.end();
  await testDb?.stop();
}, 60_000);

describe('app login', () => {
  it('reads and writes rows on tables without policies of their own', async () => {
    await asLogin(APP, async (c) => {
      expect((await c.query('select id from users')).rowCount).toBe(1);
      await c.query(`insert into users values ('u2', null)`);
      expect((await c.query(`update users set email = 'b@example.com' where id = 'u2'`)).rowCount).toBe(1);
    });
  });

  it('stays under the actor policies on orders', async () => {
    await asLogin(APP, async (c) => {
      expect((await c.query('select id from orders')).rowCount).toBe(2);
      await c.query('begin');
      await c.query(`select set_config('app.role', 'customer', true), set_config('app.uid', 'alice', true)`);
      const seen = await c.query<{ customer_id: string }>('select customer_id from orders');
      await c.query('commit');
      expect(seen.rows.map((r) => r.customer_id)).toEqual(['alice']);
    });
  });

  it('cannot change the schema or the migration record', async () => {
    await asLogin(APP, async (c) => {
      await expect(c.query('create table sneaky (id int)')).rejects.toThrow(/permission denied/);
      await expect(c.query('drop table users')).rejects.toThrow(/must be owner/);
      await expect(c.query(`insert into schema_migrations values ('999_fake.sql')`)).rejects.toThrow(/permission denied/);
    });
  });
});

describe('API request login', () => {
  const inSystem = async (role: string) =>
    (await owner.query<{ m: boolean }>(`select pg_has_role($1, 'app_system', 'member') as m`, [role])).rows[0]!.m;

  it('is the only app login without the system fallback', async () => {
    expect(await inSystem(APP.role)).toBe(true);
    expect(await inSystem(API.role)).toBe(false);
  });

  it('loses the fallback again if someone grants it by hand', async () => {
    await owner.query(`grant app_system to ${API.role}`);
    await refresh();
    expect(await inSystem(API.role)).toBe(false);
  });

  it('reads and writes the same tables as the app login', async () => {
    await asLogin(API, async (c) => {
      expect((await c.query('select id from users')).rowCount).toBeGreaterThan(0);
      await expect(c.query('create table sneaky_api (id int)')).rejects.toThrow(/permission denied/);
      await expect(c.query(`insert into schema_migrations values ('998_fake.sql')`)).rejects.toThrow(/permission denied/);
    });
  });
});

describe('CAD worker login', () => {
  it('reads the job and writes its analysis', async () => {
    await asLogin(CAD, async (c) => {
      const job = await c.query(
        'select f.id from fab_files f join fab_jobs j on j.id = f.job_id join service_listings l on l.id = j.listing_id where f.id = 1',
      );
      expect(job.rowCount).toBe(1);
      await c.query(
        `insert into fab_file_analysis (file_id, status) values (1, 'done')
         on conflict (file_id) do update set status = excluded.status`,
      );
      await c.query(
        `insert into fab_file_analysis (file_id, status) values (1, 'failed')
         on conflict (file_id) do update set status = excluded.status`,
      );
    });
    expect((await owner.query('select status from fab_file_analysis')).rows).toEqual([{ status: 'failed' }]);
  });

  it('cannot read customers or orders', async () => {
    await asLogin(CAD, async (c) => {
      await expect(c.query('select * from users')).rejects.toThrow(/permission denied/);
      await expect(c.query('select * from orders')).rejects.toThrow(/permission denied/);
      await expect(c.query('delete from fab_file_analysis')).rejects.toThrow(/permission denied/);
    });
  });
});

describe('refreshing the logins', () => {
  it('is repeatable, covers new tables and steps aside when a table gets its own policy', async () => {
    await owner.query('create table later (id int primary key); alter table later enable row level security; insert into later values (1)');
    await owner.query(`create policy users_self on users using (id = current_setting('app.uid', true))`);
    await refresh();
    await asLogin(APP, async (c) => {
      expect((await c.query('select id from later')).rowCount).toBe(1);
      expect((await c.query('select id from users')).rowCount).toBe(0);
    });
    const policies = await owner.query(`select policyname from pg_policies where tablename = 'users' order by 1`);
    expect(policies.rows).toEqual([{ policyname: 'users_self' }]);
  });

  it('works for a master login that is not a superuser, as on RDS', async () => {
    const master = { role: 'rds_like_master', password: 'master-password-0123456789' };
    const service = { role: 'rds_like_service', password: API.password };
    const database = owner.escapeIdentifier(process.env.DB_NAME!);
    await owner.query(`create role ${master.role} with login createdb createrole password '${master.password}'`);
    await owner.query(`alter database ${database} owner to ${master.role}`);
    // The first migrate run creates the login; every later one alters it.
    await asLogin(master, async (c) => {
      await upsertRole(c as unknown as pg.PoolClient, service);
      await upsertRole(c as unknown as pg.PoolClient, service);
    });
    await asLogin(service, async (c) => {
      expect((await c.query('select current_user as me')).rows).toEqual([{ me: service.role }]);
    });
  });

  it('stores only a SCRAM verifier', async () => {
    const { rows } = await owner.query<{ rolpassword: string }>(`select rolpassword from pg_authid where rolname = $1`, [APP.role]);
    expect(rows[0]?.rolpassword).toMatch(/^SCRAM-SHA-256\$4096:/);
    expect(rows[0]?.rolpassword).not.toContain(APP.password);
  });
});

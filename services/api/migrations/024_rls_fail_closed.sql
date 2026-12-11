-- Migration 024: a connection that names no actor no longer gets full access by default.
--
-- Until now app_role() fell back to 'system' whenever app.role was unset, so any login that reached
-- the database (a new service, a reporting tool, a manual psql session) saw every order and payment.
-- Now that fallback is granted, not assumed: only logins that are members of app_system run as the
-- system when they name nobody. Everyone else is 'none' and sees no orders or payments.
--
-- Members: the login that runs migrations and owns the tables (granted here) and the API, worker and
-- consumer login (granted in src/db/logins.ts). Their behaviour is unchanged; withActor still narrows
-- a transaction to one customer or store.

do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'app_system') then
    create role app_system nologin;
  end if;
exception
  -- Roles belong to the whole server; another database migrating at the same moment may win the race.
  when duplicate_object or unique_violation then null;
end $$;

grant app_system to current_user;

create or replace function app_role() returns text
  language sql stable
  as $$
    select coalesce(
      nullif(current_setting('app.role', true), ''),
      case when pg_has_role(current_user, 'app_system', 'member') then 'system' else 'none' end
    )
  $$;

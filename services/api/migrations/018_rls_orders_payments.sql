-- Migration 018: row-level security policies for orders and payments.
--
-- The API names the caller per transaction with set_config('app.role' | 'app.uid' | 'app.store_id', ..., true)
-- (see src/db/actor.ts). Postgres then filters rows itself, so a customer request can only read or change
-- that customer's orders, and a vendor request only its own store's, even if a query forgets a WHERE clause.
--
-- A connection that names nobody is the system: the worker, migrations, seeds, webhooks and admin screens.
-- It keeps full access. Admin region limits stay in the API, where the city list lives.
--
-- FORCE makes the policies apply to the table owner too, which is the role the API connects as.

create or replace function app_role() returns text
  language sql stable
  as $$ select coalesce(nullif(current_setting('app.role', true), ''), 'system') $$;

create or replace function app_uid() returns text
  language sql stable
  as $$ select nullif(current_setting('app.uid', true), '') $$;

create or replace function app_store_id() returns uuid
  language sql stable
  as $$ select nullif(current_setting('app.store_id', true), '')::uuid $$;

alter table orders enable row level security;
alter table orders force row level security;

drop policy if exists orders_by_actor on orders;
create policy orders_by_actor on orders
  using (
    app_role() in ('system', 'admin')
    or (app_role() = 'customer' and customer_id = app_uid())
    or (app_role() = 'vendor' and store_id = app_store_id())
  )
  with check (
    app_role() in ('system', 'admin')
    or (app_role() = 'customer' and customer_id = app_uid())
    or (app_role() = 'vendor' and store_id = app_store_id())
  );

alter table payments enable row level security;
alter table payments force row level security;

-- A payment is visible when its order (or any delivery of its checkout) is visible, or when it pays
-- for a print job the caller owns or makes. The orders subquery is itself filtered by orders_by_actor.
drop policy if exists payments_by_actor on payments;
create policy payments_by_actor on payments
  using (
    app_role() in ('system', 'admin')
    or exists (
      select 1 from orders o
       where o.id = payments.order_id
          or (payments.checkout_id is not null and o.checkout_id = payments.checkout_id)
    )
    or exists (
      select 1 from fab_jobs j
       where j.id = payments.fab_job_id
         and ((app_role() = 'customer' and j.customer_id = app_uid())
              or (app_role() = 'vendor' and j.store_id = app_store_id()))
    )
  );

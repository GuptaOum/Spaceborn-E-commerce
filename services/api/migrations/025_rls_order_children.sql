-- Migration 025: the tables that hang off orders and payments follow the same row-level security.
--
-- Until now order_items, order_status_history, checkouts and payment_refunds had only the allow-all
-- policies the service logins get (src/db/logins.ts), so a query on one of them alone was not
-- limited by the caller. Now each row is visible exactly when its parent is:
--
--   order_items, order_status_history  when the order is visible (orders_by_actor, migration 018)
--   payment_refunds                    when the payment is visible (payments_by_actor)
--   checkouts                          to the customer who made it
--
-- The system and admins see everything, as on orders. A login with no actor and no app_system
-- membership sees nothing (migration 024). Once these tables have policies of their own, the next
-- migrate run drops the allow-all service-login policies on them, since permissive policies are OR-ed.

alter table order_items enable row level security;
alter table order_items force row level security;
drop policy if exists order_items_by_actor on order_items;
create policy order_items_by_actor on order_items
  using (app_role() in ('system', 'admin') or exists (select 1 from orders o where o.id = order_items.order_id))
  with check (app_role() in ('system', 'admin') or exists (select 1 from orders o where o.id = order_items.order_id));

alter table order_status_history enable row level security;
alter table order_status_history force row level security;
drop policy if exists order_status_history_by_actor on order_status_history;
create policy order_status_history_by_actor on order_status_history
  using (app_role() in ('system', 'admin') or exists (select 1 from orders o where o.id = order_status_history.order_id))
  with check (app_role() in ('system', 'admin') or exists (select 1 from orders o where o.id = order_status_history.order_id));

alter table checkouts enable row level security;
alter table checkouts force row level security;
drop policy if exists checkouts_by_actor on checkouts;
create policy checkouts_by_actor on checkouts
  using (app_role() in ('system', 'admin') or (app_role() = 'customer' and customer_id = app_uid()))
  with check (app_role() in ('system', 'admin') or (app_role() = 'customer' and customer_id = app_uid()));

alter table payment_refunds enable row level security;
alter table payment_refunds force row level security;
drop policy if exists payment_refunds_by_actor on payment_refunds;
create policy payment_refunds_by_actor on payment_refunds
  using (app_role() in ('system', 'admin') or exists (select 1 from payments p where p.id = payment_refunds.payment_id))
  with check (app_role() in ('system', 'admin'));

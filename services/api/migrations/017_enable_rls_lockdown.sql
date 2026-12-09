-- Migration 017: Enable Row-Level Security (RLS) across all public tables
-- Spaceborne uses a backend-brokered architecture (Node.js Express API) rather than direct PostgREST client queries.
-- Enabling RLS with no policies for public roles (anon/authenticated) locks out direct Supabase PostgREST access,
-- mitigating Supabase critical security advisory rls_disabled_in_public while allowing spaceborn_app (with BYPASSRLS) full access.

alter table if exists schema_migrations enable row level security;
alter table if exists users enable row level security;
alter table if exists stores enable row level security;
alter table if exists categories enable row level security;
alter table if exists products enable row level security;
alter table if exists inventory enable row level security;
alter table if exists orders enable row level security;
alter table if exists order_items enable row level security;
alter table if exists order_status_history enable row level security;
alter table if exists payments enable row level security;
alter table if exists outbox enable row level security;
alter table if exists service_listings enable row level security;
alter table if exists fab_jobs enable row level security;
alter table if exists fab_files enable row level security;
alter table if exists fab_job_history enable row level security;
alter table if exists product_submissions enable row level security;
alter table if exists admin_members enable row level security;
alter table if exists admin_audit_log enable row level security;
alter table if exists checkouts enable row level security;
alter table if exists store_messages enable row level security;
alter table if exists payment_refunds enable row level security;
alter table if exists product_reviews enable row level security;
alter table if exists storefront_versions enable row level security;

-- Revoke direct table privileges from PostgREST public roles
-- The anon/authenticated roles only exist on Supabase, so skip this on plain Postgres (RDS, local, CI).
do $$
begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    revoke all on table storefront_versions from anon;
  end if;
  if exists (select 1 from pg_roles where rolname = 'authenticated') then
    revoke all on table storefront_versions from authenticated;
  end if;
end $$;

-- Fix mutable search path warnings on stored functions
alter function set_updated_at() set search_path = public, pg_temp;
alter function sb_city_key(text) set search_path = public, pg_temp;

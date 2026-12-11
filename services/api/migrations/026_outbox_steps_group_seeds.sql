-- Migration 026: per-step records for outbox events, and a one-time inbox seed for the recommender.

-- Steps of an outbox event that already succeeded (src/outbox.ts, oncePerEvent). A retry after the
-- shop's email failed no longer sends the customer's confirmation again. Rows go with their event.
create table if not exists outbox_steps (
  outbox_id  bigint not null references outbox(id) on delete cascade,
  step       text not null,
  done_at    timestamptz not null default now(),
  primary key (outbox_id, step)
);
alter table outbox_steps enable row level security;

-- Seeds a consumer group's inbox from another's the first time it starts, then the row is removed.
create table if not exists stream_group_seeds (
  consumer_group  text primary key,
  seed_from       text not null
);
alter table stream_group_seeds enable row level security;

-- A stack upgraded from before the recommender had its own group: the analytics group has applied
-- purchases and the recommender has none recorded. Seeding at its first start (after the old
-- consumer stopped) keeps those purchases from counting twice. A new stack has nothing to seed.
insert into stream_group_seeds (consumer_group, seed_from)
select 'spaceborn-recommender', 'spaceborn-analytics'
 where exists (select 1 from stream_inbox where consumer_group = 'spaceborn-analytics')
   and not exists (select 1 from stream_inbox where consumer_group = 'spaceborn-recommender')
on conflict do nothing;

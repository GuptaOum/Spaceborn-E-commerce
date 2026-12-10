-- Migration 020: Kafka consumer groups per job, and "Trending near you".

-- The recommender used to run inside the analytics consumer group. It now has its own group, which
-- starts from the beginning of the retained history. Copying the analytics group's record of the
-- order events it already applied stops the new group from counting those purchases a second time.
insert into stream_inbox (consumer_group, event_id, processed_at)
select 'spaceborn-recommender', event_id, processed_at
  from stream_inbox
 where consumer_group = 'spaceborn-analytics' and event_id like '%.domain-events:%'
on conflict do nothing;

-- Five-minute counts of product views and purchases per ~11 km area, kept by the trending consumer
-- group and pruned after three hours. Counts and ids only: no user, no address.
create table trending_buckets (
  cell_lat      numeric(4, 1) not null,
  cell_lng      numeric(4, 1) not null,
  bucket_start  timestamptz not null,
  product_id    uuid not null references products(id) on delete cascade,
  score         integer not null default 0 check (score >= 0),
  primary key (cell_lat, cell_lng, bucket_start, product_id)
);

create index trending_buckets_by_time on trending_buckets (bucket_start);

alter table trending_buckets enable row level security;

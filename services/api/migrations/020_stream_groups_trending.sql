-- Migration 020: Kafka consumer groups per job, and "Trending near you".

-- The recommender used to run inside the analytics consumer group. It now has its own group, which
-- starts from the beginning of the retained history. Its inbox is seeded from the analytics group's
-- when the recommender group first starts, not here (migration 026, src/streams/groups/recommender.ts):
-- the old consumer may still be applying purchases while this migration runs.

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

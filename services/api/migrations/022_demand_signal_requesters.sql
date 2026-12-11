-- Seller Hub's demand panel showed a query as soon as one customer typed it, so a single customer's
-- words (or a phone number, or text the copilot pulled from their orders) reached every nearby shop.
-- A query now counts the distinct people who asked for it, and vendors only see it from three up.
-- `requester` is a short salted hash of the account or address, never the identity itself.
create table ai_demand_requesters (
  query      text not null,
  area_lat   numeric(5, 2) not null,
  area_lng   numeric(6, 2) not null,
  requester  text not null,
  seen_at    timestamptz not null default now(),
  primary key (query, area_lat, area_lng, requester)
);
create index ai_demand_requesters_seen_idx on ai_demand_requesters (seen_at);
alter table ai_demand_requesters enable row level security;

alter table ai_demand_signals add column requesters integer not null default 0 check (requesters >= 0);

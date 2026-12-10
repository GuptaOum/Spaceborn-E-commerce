-- Migration 019: counts behind the Bayesian recommender (src/recommend). The Kafka consumer keeps them
-- current from order.placed events; the API reads them to rank products. They hold counts and ids only,
-- never addresses or payment details, and can be rebuilt by replaying the domain-events topic.

-- How often each customer bought from each category: the Dirichlet category-taste term.
create table reco_customer_categories (
  customer_id  text not null references users(id) on delete cascade,
  category_id  text not null references categories(id),
  purchases    integer not null default 0,
  primary key (customer_id, category_id)
);

-- Running sums of log(unit price) per customer: the log-normal price-band term.
create table reco_customer_price (
  customer_id  text primary key references users(id) on delete cascade,
  n            integer not null default 0,
  sum_log      double precision not null default 0,
  sum_log_sq   double precision not null default 0
);

-- What each customer bought and when: "buy again", and anchors for "bought together".
create table reco_customer_products (
  customer_id        text not null references users(id) on delete cascade,
  product_id         uuid not null references products(id),
  purchases          integer not null default 0,
  last_purchased_at  timestamptz not null default now(),
  primary key (customer_id, product_id)
);
create index reco_customer_products_recent on reco_customer_products (customer_id, last_purchased_at desc);

-- Orders that included each product: the popularity prior and the base rate for lift.
create table reco_product_orders (
  product_id  uuid primary key references products(id),
  orders      integer not null default 0
);

-- Orders that included both products, stored in both directions so lookups are one index scan.
create table reco_copurchase (
  product_a  uuid not null references products(id),
  product_b  uuid not null references products(id),
  orders     integer not null default 0,
  primary key (product_a, product_b),
  check (product_a <> product_b)
);

-- One row: total orders counted, the denominator of every rate above.
create table reco_totals (
  id      boolean primary key default true check (id),
  orders  integer not null default 0
);
insert into reco_totals (id, orders) values (true, 0);

alter table reco_customer_categories enable row level security;
alter table reco_customer_price enable row level security;
alter table reco_customer_products enable row level security;
alter table reco_product_orders enable row level security;
alter table reco_copurchase enable row level security;
alter table reco_totals enable row level security;

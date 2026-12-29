# Event streams: Kafka topics and consumer groups

How Spaceborn uses Amazon MSK, and why each piece is built the way it is.

## The rule

The order itself never waits on Kafka. The API writes the order and an outbox row in one Postgres
transaction and answers the customer. Everything Kafka does happens after that: it spreads the news
to the parts that react to it. If MSK is down, customers still order; events wait in the outbox.

When the stack is brought up, Kafka is created in the background (it takes 20–30 minutes) and
attached once ready: until then the site runs, events wait in the outbox and the consumer services
stay at zero tasks; on attach the outbox drains in order. See "How `up` stays fast" in the README.

## Topics

| Topic | Key | Partitions | Kept | Written by | What it carries |
|---|---|---|---|---|---|
| `domain-events` | order or job id | 3 | 7 days | worker (outbox relay) | `order.placed`, `order.status_changed`, refunds, print jobs: ids and states only |
| `ai-events` | none | 3 | 7 days | API | copilot usage, zero-result searches |
| `rider-locations` | order id | 6 | 1 day | API | live rider pings while an order is out for delivery |
| `shopper-activity` | area (~11 km cell) | 3 | 3 days | API | anonymous product views: product and area, no user |
| `dead-letter` | original key | 3 | 14 days | every consumer group | messages a group could not process after its retries |

Keys decide the partition, and Kafka keeps order only inside a partition. Keying by order id keeps
one order's events, or one delivery's pings, in sequence.

## Consumer groups

Each job is its own consumer group: its own offsets, its own inbox rows for dedupe, its own dead
letters. One group falling behind or failing does not hold up another, and a new group can be added
later and replay the retained history without touching the others.

```mermaid
flowchart LR
  API -- order + outbox row --> PG[(Postgres)]
  PG -- outbox --> W[Worker x2]
  W -- relay, one at a time --> D[[domain-events]]
  API -- rider ping --> R[[rider-locations]]
  API -- product view --> A[[shopper-activity]]

  D --> G1[analytics]
  D --> G2[recommender]
  D --> G3[seller-alerts]
  D --> G4[trending]
  A --> G4
  R --> G5[rider-tracking]

  G1 --> PG
  G2 --> PG
  G4 --> PG
  G5 --> PG
  G3 -- Redis pub/sub --> SH[Seller Hub, live]
  G5 -- Redis pub/sub --> MAP[Customer's map, live]
```

| Group | Reads | Mode | Starts at | Does |
|---|---|---|---|---|
| `analytics` | domain, ai | one message per transaction | beginning | order funnel, copilot usage, unmet demand for the admin insights page |
| `recommender` | domain | one message per transaction | beginning | the Bayesian recommender's counts from each paid order |
| `seller-alerts` | domain | one message per transaction | newest, skips anything over 10 min old | "New order!" in Seller Hub the moment it is paid |
| `trending` | activity, domain | whole batch in one transaction | beginning, skips anything over 2 h old | five-minute counts per area for "Trending near you" |
| `rider-tracking` | rider-locations | whole batch in one transaction | newest, skips anything over 2 min old | saves the newest position per order, pushes it to the customer's map |

Two ECS services run them from the same image (`CONSUMER_GROUPS` picks the groups):

- `consumer`: analytics, recommender, seller-alerts, trending.
- `rider-stream`: rider-tracking alone. Pings are many and need low latency, so they are kept apart
  from the slower table-building groups (a bulkhead). It can grow to one task per partition (6).

## Delivery guarantees

- **At least once, applied once.** Producers send with `acks=all` to an idempotent producer; a
  consumer commits its offset only after its database work commits. A message can therefore arrive
  twice, so every table-building group records the event id in `stream_inbox` in the same
  transaction as its writes, and a repeat is skipped.
- **Batches.** `trending` and `rider-tracking` merge a whole fetched batch before writing: many
  views of one product become one upsert; many pings of one rider become one update with the newest
  position. Rider updates are idempotent on their own (an older ping never overwrites a newer one),
  so that group skips the inbox.
- **Poison messages.** A message that still fails after four attempts with backoff goes to the
  dead-letter topic with the error and where it came from, and the partition moves on. A CloudWatch
  alarm fires on any dead letter.
- **Database down.** When Postgres cannot be reached, the message is not at fault, so it is not
  dead-lettered: the consumer stops there and reads the same message again once the database is back.
- **Live-only groups** start at the newest offset and drop stale messages, so a restart never
  replays an hour of old alerts or a finished ride.

## Two workers

The worker runs as two ECS tasks. Both drain the outbox: each event is leased to one worker with
`for update skip locked`, so they share the work and a crash repeats at most one event. Two jobs must
not run twice at once, so they take a Postgres advisory lock for their duration and the other worker
skips that round:

- the Kafka relay: two relays publishing side by side could put an order's later event ahead of
  its earlier one;
- the sweeps: auto-cancelling unaccepted orders, embedding new products (Bedrock costs money), and
  deleting orphaned uploads.

If the worker holding a lock dies, its database connection closes and the lock is released.

## Rider tracking, step by step

1. The rider's phone (Seller Hub) posts a position. The API checks that the order is out for
   delivery and belongs to that store, computes distance and ETA, writes the ping to
   `rider-locations` and answers. No database write on the request path.
2. `rider-tracking` reads a batch, keeps the newest ping per order, updates `orders` in one
   statement, and publishes each new position on that order's Redis channel.
3. Whichever API task holds the customer's tracking stream is subscribed to that channel and pushes
   the position to the map.

If Kafka cannot take a ping, the API falls back to saving it directly, so tracking keeps working.

## Trending near you

Product views (weight 1) and paid orders (weight 5 per unit, at most 3 units) are counted into
five-minute buckets per ~11 km area. `GET /v1/catalog/trending` sums the last hour around the shopper,
halving a bucket's weight every 30 minutes, keeps products in stock nearby, and needs at least three
signals so one shopper's browsing never shows on its own. No user ids are stored.

## What was considered

- **Kafka for ordering itself.** Rejected: the order must be safe the moment Postgres commits, and a
  broker outage must not stop sales. The outbox gives that and still feeds Kafka reliably.
- **API tasks consuming rider pings directly.** Every API task would need every ping (a group per
  task), and groups would rebalance on every scale-out. A single group plus Redis fan-out is simpler.
- **Kafka Streams or Flink for trending.** More moving parts than a five-minute window needs; a
  batch-merging consumer and one Postgres table do the job and are easy to inspect.
- **Email from a Kafka consumer instead of the outbox worker.** The outbox already gives per-event
  retries with backoff and a give-up alarm; moving it would change delivery behaviour for no gain.

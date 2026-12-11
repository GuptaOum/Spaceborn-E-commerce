# Pending

What the fixes did not cover, most important first.

## 1. Account and credential actions (owner only)

These cannot be done from the repository.

- **AWS root keys.** Both local AWS CLI profiles sign in as the account root user. Create an IAM
  Identity Center user or an IAM user with the permissions `ops/spaceborn.sh` needs, switch the
  profile to it, then delete the root access keys.
- **Render API key in git history.** Revoke it in Render (Account Settings > API Keys) and review
  Render's logs for unknown activity. Then purge `.mcp.json`, `.cursor/mcp.json`, `mcp.json` and
  `.env.mcp.example` from history on every remote, and add them to `.gitignore`.
- **Legacy `Backend/.env` in git history.** Delete or rotate the MongoDB Atlas user (or the cluster
  if unused), regenerate the Razorpay test keys, and rotate any Cloudinary token. Then purge the file
  from every ref with `git filter-repo` and force-push.
- If any of those values is also used in the AWS app secret, rotate it there too.

## 2. HTTPS

AWS will not issue a certificate without a domain you control. Until there is one, browsers talk to
the ALB over plain HTTP and Firebase tokens cross the network unencrypted. With a domain:

1. Request an ACM certificate for `<domain>` and `*.<domain>` in ap-south-1, and validate it with DNS.
   If CloudFront will serve the domain too, request the same certificate in us-east-1.
2. In `terraform/terraform.tfvars`, set `domain_name`, `acm_certificate_arn` and, for CloudFront,
   `cloudfront_certificate_arn`. Set `route53_zone_name` to have Terraform create the DNS records, or
   add them at the registrar from the `dns_records` output.
3. Deploy. With a certificate set, the port 80 listener redirects to HTTPS on its own.
4. Rebuild the frontends (`FULL_REBUILD=1 ops/spaceborn.sh deploy`) so they use the new origin.

## 3. Before turning CloudFront on

- The ALB only accepts `/v1` with CloudFront's secret header once `enable_cloudfront = true`;
  deploy both together, never one without the other.
- CloudFront to ALB is still HTTP until there is a certificate on the ALB (see HTTPS).

## 4. Rolling out the fixes on a running stack

The stack is currently down. On the next `ops/spaceborn.sh up` everything is applied in the right
order. On a stack that is already running:

1. `ops/spaceborn.sh deploy`: migrations run first and create the database logins, then the services
   move to them.
2. `ops/spaceborn.sh kafka-attach`: switches MSK to IAM sign-in and hands the services the new broker
   addresses. Events wait in the outbox until this finishes.
3. Redis gets its token with the `ROTATE` strategy. This was checked against Terraform's schema but
   not against a live cluster; for a short time during the change, the cache can fall back to Postgres.

## 5. Remaining hardening notes

None of these has a demonstrated exploit. Grouped by area.

**Infrastructure and CI**
- ECS Exec, when switched on: add an encrypted, logged `execute_command_configuration` on the cluster
  and scope `ecs:ExecuteCommand` by condition.
- Give the CAD worker its own security group (Redis and database only).
- `ops/spaceborn.sh secrets` passes the secret JSON as a command-line argument; pipe it through
  stdin instead.
- Importing the app secret version stores its values in Terraform state; keep the state bucket tightly
  scoped.
- Test and load-test builds reuse the image-build role, which can push to the production image
  repositories; give them a separate role. Pin the k6 download by checksum.
- Verify an image's provenance before `reusable_tag` re-tags it.
- GitHub Actions: set `permissions: contents: read` and pin actions to commit SHAs.
- Pin Docker base images by digest and checksum the downloaded CA bundles.
- Kafka topics: turn off producer auto-creation, set `retention.bytes`, add an MSK disk alarm.
- `docker-compose.yml` publishes Redis and Kafka on all interfaces; bind them to 127.0.0.1.
- Migrations are tracked by name only; add a checksum so edited migrations are noticed.

**API**
- Row-level security on orders treats a connection that names no actor as the system, with full
  access. Consider failing closed.
- `verifyIdToken` is called without `checkRevoked`, so a revoked session works for up to an hour.
- Remove the token `storeId` fallback in `auth.ts`.
- The role upsert in `syncUser` can race an admin approval.
- `grant-admin.ts` writes a role that no longer grants anything; make it write `admin_members`.
- `POST /v1/catalog/resolve` and product offers reveal per-shop stock, addresses and fine distances;
  consider coarsening or requiring sign-in.
- Cache query embeddings in Redis, and rank search in two stages so cost no longer grows with
  inventory size.
- Rider-location rate limit is consumed before the ownership check.
- Open alert streams are not closed when a store is suspended.
- Dead-lettered rider pings keep precise GPS for 14 days.
- Handover codes are stored in plaintext.
- Razorpay:
  - Pass `payment_capture` when creating an order.
  - Branch refunds on the payment's provider, not the stack's mode.
  - Fail startup when the webhook secret is missing.
- CORS: with `CORS_ORIGIN='*'`, stop sending `Allow-Credentials`.
- Signed-in AI chat is limited only per user; add an IP or global daily window.
- Vendor product submissions have no per-store rate limit and each one calls Bedrock twice.

**Frontends**
- Add `frame-ancestors 'none'` and a baseline CSP to the three Next.js apps.
- Remove the `remotePatterns` wildcard from the storefront's Next.js config.
- Escape the demand-circle label in `GeoMap`, and every value in the packing slip.
- Clear the saved profile, cart, wishlist and GST details on sign-out.
- Add a test that pins `req.ip` under the documented proxy chains.

## 6. From the final business-logic sweep (December 2026)

A second, business-logic sweep after the review. Its higher-priority items are fixed (commits
`b0130c3` and `050b08b`, see [FIXES.md](FIXES.md)). These lower-priority ones are open. Each one has a
code trace, but none was reproduced or independently confirmed.

**Orders, payments and email**
- Expiring reservations and `markPaid` can deadlock on a split checkout: `expireReservationsInTx`
  locks sibling orders (`mates`) without `order by id`, while `markPaid` locks them in id order. Lock
  each checkout's pending orders in one consistent order (`services/api/src/orders/service.ts`, around
  the `mates` query).
- `notifyOrderPlaced` emails the customer, then the seller, in one outbox event. If the seller email
  fails, every retry (up to 8) sends the customer's confirmation again. Split it into one outbox event
  per recipient (`services/api/src/notifications.ts`).

**Background jobs**
- The embedding sweep can overwrite a product edit made while Bedrock was answering with a vector of
  the old text. Make the `update products set text_embedding ...` conditional on the text it embedded
  (`services/api/src/catalog/search.ts`).
- `removeOrphanFiles` deletes the database rows before the stored files. A failed storage delete then
  leaks the file for good. Delete the file first, then the row (`services/api/src/fabrication/service.ts`).

**Event streams**
- Live-only groups judge age by Kafka's produce time, so an outbox backlog relayed late (Kafka down,
  or attached after `up`) arrives as fresh "New order!" alerts. For domain events use the event's
  `occurredAt` in `isTooOld` (`services/api/src/streams/runner.ts`).
- Migration `020` copies the analytics inbox to the recommender group while the old consumer may
  still be running, so purchases made during that one rollout can be counted twice. It only matters
  when upgrading a stack that was live before `187ebdd`. Seed the inbox when the recommender group
  starts instead.
- Producers still auto-create topics (`allowAutoTopicCreation: true` in `streams/kafka.ts`), so a topic
  first touched by a producer gets the broker defaults instead of `TOPIC_SPECS` (for example
  rider-locations with 3 partitions and 7-day retention). Covered by the Kafka topics note in section 5.

**Operations**
- `reusable_tag` compares only git paths, so changing the Firebase web config or `domain_name`
  (inlined into the Next.js builds) re-tags stale images. Until the build inputs are part of the
  reuse key, run `FULL_REBUILD=1` after changing them.

**Frontends**
- Seller Hub's live pill is a polite live region. Screen readers announce "Connecting… / Live order
  alerts" every 30 minutes, when the server recycles the stream. Announce only the switch to "off",
  or keep the state "live" during a planned recycle (`apps/vendor-hub/src/components/LiveAlerts.tsx`).

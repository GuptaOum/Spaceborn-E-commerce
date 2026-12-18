# Fixes

Commits after the audited `050b08b` on `main`, oldest first. Numbers refer to [FINDINGS.md](FINDINGS.md).

## infra: call Bedrock in a configurable region and keep CloudFront off by default

- `bedrock_region` (default `us-west-2`), because ap-south-1 has no on-demand quota for the models used.
- `enable_cloudfront` defaults to `false` until the account is verified for CloudFront. With it off the
  API trusts one proxy hop, which matches the direct ALB path, so finding 2 does not apply.

## infra: ECS Exec off by default, API only reachable through CloudFront when it is on, expire deleted uploads

- **#1** `enable_ecs_exec` (default `false`) gates both the services' Exec flag and the IAM policy
  for the Exec channel.
- **#2** When CloudFront is on, it sends a random secret header to the ALB, the ALB forwards `/v1`
  only when the header matches, and any other `/v1` request gets a 403.
- Uploads bucket: noncurrent versions expire after 30 days, expired delete markers are removed,
  unfinished multipart uploads are aborted after 7 days, and non-TLS requests are denied.

## fix(api): bound public search, product views, unpaid checkouts, uploads, image decode, live streams and CAD worker crashes

- **#9** Guest search is limited to 30 a minute and 300 an hour per client when it has a query or a
  price filter; product reads are limited to 120 a minute. The copilot's own calls carry the internal
  token and skip the per-IP limits.
- **#16** A product view counts once per viewer and product every 10 minutes, and at most 60 an hour
  per viewer.
- **#10** At most 3 unpaid checkouts per customer at a time (409 `too_many_open_checkouts`), enforced
  under a per-customer advisory lock, plus a daily cap of 30 checkouts.
- **#11** Uploads draw from a 192 MB in-memory budget per task, 2 at a time per user, and need a
  `Content-Length`; each customer may keep 500 MB a day of files not yet attached to a job.
- **#12** Product images: only known formats, checked from metadata before decoding, at most 50
  megapixels, 2 decodes at a time per store and 8 per task.
- **#14 #15** Tracking streams: 5 per customer and 400 per task. Alert streams: 10 per store and 1000
  per task.
- **#13** 3MF archives are limited to 128 MiB uncompressed and 1000 object references. A Redis
  marker counts worker crashes per file, so a file that kills the worker twice is failed instead of
  being redelivered forever.
- Malformed `X-File-Name` encodings return 400 instead of 500.

## fix(api): demand signals need 3 distinct customers and only typed terms, hide trending scores, email only verified addresses, admin MPN not overwritten, inventory edits respect admin holds

- **#3 #4** A demand signal is shown to vendors only once 3 different people (signed-in users or IP
  addresses, stored as salted hashes) searched for it. Only words the customer actually typed count,
  and terms that look like phone numbers, URLs, order numbers or sentences are dropped. Old signals
  are pruned after 30 days. Migration `022`.
- **#5** The trending response no longer carries the score, only the order.
- **#6** Emails go only to addresses Firebase marks as verified (`users.email_verified`, migration `023`).
- **#7** A submission merge fills a product's part number only when the admin is global and the
  product has none.
- **#8** A vendor's inventory update fails with a conflict if an admin hold changed since the vendor
  read the row.

## test(api): fix integration tests broken by the checkout cap and demand threshold

- Checkout tests use one customer per scenario, and a new test covers the open-checkout cap.
- The vendor demand test seeds distinct requesters and checks that a two-person search stays hidden.
- The double-payment test finds the payment through the order's checkout, where it is recorded.

## security: authenticate Kafka and Redis, give each service its own database login

- **Kafka (MSK):** clients sign in with their IAM task role on port 9098, and unauthenticated access
  is off. The backend role may only use `spaceborn.*` topics and `spaceborn-*` consumer groups; the
  CAD worker has no Kafka permissions at all.
- **Redis:** an AUTH token is required. Tasks read the full URL from Secrets Manager.
- **Postgres:**
  - `spaceborn_app` (API, worker, consumers) reads and writes rows but cannot change the schema or the
    migration record.
  - `spaceborn_cad` (CAD worker) only reads the job tables and writes `fab_file_analysis`.
  - The migrate task keeps the master login and creates or updates both roles, their grants and
    row policies after every run. It sends SCRAM verifiers, so passwords never reach the server log.
  - Because the app login is no longer the table owner, the row-level security policies on orders and
    payments (migration 018) now actually filter its queries.
- **Deploys:** `ops/spaceborn.sh deploy` runs migrations before the services move to the new task
  definitions, `up` restarts the services after migrating, and `kafka-attach` also updates an
  existing cluster.
- Python bytecode is ignored, and `bastion.tf` is formatted.

## security: handoff next steps (revoked sessions, store claim, Razorpay, CORS, CSP, CI, compose)

- `verifyIdToken` checks revocation, so a signed-out or disabled account stops working at once
  instead of when its token expires. Store authority comes from the database only; the token
  `storeId` claim is no longer used as a fallback.
- Production startup fails when Razorpay keys are set without `RAZORPAY_WEBHOOK_SECRET`. Razorpay
  orders are created with `payment_capture`, so a paid order is never left authorised-only.
- CORS: an origin admitted only by `*` gets no `Access-Control-Allow-Credentials`; named origins
  still do, and the response varies by `Origin`. Test: `services/api/test/cors.test.ts`.
- The storefront, Seller Hub and admin panel send `frame-ancestors 'none'`, `base-uri 'self'`,
  `object-src 'none'`, `X-Frame-Options: DENY`, `nosniff` and a referrer policy. The storefront's
  `remotePatterns` wildcard is gone (no app uses `next/image` for arbitrary hosts).
- GitHub Actions runs with a read-only token, and its actions are pinned to commit SHAs.
- `docker-compose.yml` publishes Redis and Kafka on 127.0.0.1 only.

## security: orders row-level security fails closed

- Migration `024_rls_fail_closed.sql`: with no actor named, `app_role()` is now `'none'` (no orders,
  no payments) unless the login is a member of the new `app_system` role. The migration login and the
  API/worker/consumer login (`src/db/logins.ts`) are granted it, so the app behaves as before; any
  other login, such as a new service, a reporting tool or a manual session, sees nothing.
- Tests in `rls.integration.test.ts`: a login outside `app_system` sees no orders or payments, and the
  same login sees them once granted `app_system`.

## security: the API serves requests on its own database login

- New login `spaceborn_api` (`terraform/db_logins.tf`), used only by the API service. The migrate task
  creates it with the same grants as `spaceborn_app` but outside `app_system`, and revokes the role
  again if someone grants it by hand (`src/db/logins.ts`). RDS Proxy accepts it. The worker, the
  consumers and rider-stream stay on `spaceborn_app`, which keeps the system fallback.
- Every orders or payments query in the API now names who it runs for: the customer, the store, an
  admin, or the system through the new `asSystem` helper (`src/db/actor.ts`) for webhooks, payment
  set-up and sweeps. A query that names nobody on this login sees no orders and no payments, so a
  missed `withActor` shows up as missing data instead of a leak.
- Seven integration suites (fulfilment, recovery, rls, storefront, tracking, listings, rbac) now boot
  the app on a real non-superuser login made the same way (`importAppOnApiLogin` in
  `test/testdb.ts`), so every flow they drive runs under row-level security. New tests: the request
  login sees nothing without an actor and the right rows with one (`rls.integration.test.ts`); it is
  never in `app_system`, even after a manual grant (`logins.integration.test.ts`).
- Result: CodeBuild, 21 files, 192 tests passing; `terraform validate` and `fmt` clean.

## security: row-level security on the tables linked to orders

- Migration `025_rls_order_children.sql`: `order_items` and `order_status_history` rows are visible
  when their order is, `payment_refunds` when its payment is, and `checkouts` to the customer who
  made them. The system and admins see all; only the system and admins may write refunds. The
  allow-all service-login policies on these tables are dropped by the next migrate run.
- Creating the server-wide `app_system` role now tolerates another database creating it at the same
  moment (migration 024 and `src/db/logins.ts`), which made parallel test runs flaky.
- Test in `rls.integration.test.ts`: a customer sees only their own items, history and checkout; a
  login with no actor, and the API request login, see none of the four tables.
- Result: CodeBuild, 21 files, 193 tests passing.

## fix: the open items from the business-logic sweep

All nine lower-priority items from PENDING.md section 6 (December 2026 sweep):

- **Split-checkout deadlock.** `expireReservationsInTx` now locks every pending order of a due
  checkout in one query, in id order, the order `markPaid` and customer cancels use
  (`src/orders/service.ts`).
- **Repeated customer email.** `order.placed` sends its customer and shop emails as separate steps;
  a step that succeeded is recorded in `outbox_steps` (migration 026) and skipped on retry
  (`oncePerEvent` in `src/outbox.ts`, `src/notifications.ts`, `src/worker.ts`). The stream still
  carries one `order.placed` event, so the consumers are unchanged.
- **Stale embeddings.** The embedding sweep writes a vector only if the product's name and
  description are still the text it embedded (`src/catalog/search.ts`).
- **Leaked orphan files.** `removeOrphanFiles` deletes the stored file first and the row after, one
  locked row at a time; a failed storage delete keeps the row for the next sweep.
- **Late events shown as fresh.** Live-only groups judge age by the event's `occurredAt` (or a
  ping's `at`), not Kafka's produce time (`eventTime` in `src/streams/runner.ts`).
- **Recommender double count on upgrade.** Migration 020 no longer copies the analytics inbox while
  the old consumer may still run. Migration 026 marks an upgraded stack for a one-time seed, and the
  recommender group copies the inbox when it first starts, after the old task has stopped.
- **Topics with broker defaults.** The producer creates the topics from `TOPIC_SPECS` before it
  connects and no longer auto-creates them (`src/streams/kafka.ts`).
- **Stale web images reused.** `reusable_tag` reuses a web image only if it carries an
  `in-<hash>-<sha>` tag matching the current `NEXT_PUBLIC_*` build values and vendor hub URL
  (`ops/spaceborn.sh`).
- **Screen-reader noise in Seller Hub.** The live pill stays "live" through the half-hourly stream
  recycle, and only the switch to "off" is announced (`apps/vendor-hub/src/components/LiveAlerts.tsx`).
- Tests: retry repeats only the failed email step (`outbox.integration`), event age
  (`stream-groups.test`), the one-time inbox seed and orphan-file cleanup (`stream-groups.integration`).
  CodeBuild: 21 files, 198 tests passing.

## fix: API hardening items

From PENDING.md section 5, API:

- **Role sync race.** `syncUser` no longer overwrites a stored role with the one read at token time;
  only the admin flag, decided from `admin_members`, changes it (`src/auth.ts`).
- **`grant-admin` script.** Writes `admin_members` (optionally `--owner`), which is what grants admin
  access, instead of a bare `users.role` (`src/scripts/grant-admin.ts`).
- **Shop exposure in the catalog.** Shown stock is capped at one cart line (50), distances are rounded
  up to the next half kilometre, and `/catalog/resolve` names the shop and its address to signed-in
  shoppers only (`src/catalog/nearby.ts`, `src/routes/catalog.ts`, storefront `CartDispatches`).
- **Query embeddings** are cached in Redis for a day, shared by every API task (`src/catalog/search.ts`).
- **Rider-location limit** is counted per shop and order, so another shop cannot use up an order's
  allowance before the ownership check.
- **Alert streams** re-check every minute that the shop is still approved and owned by the seller, and
  close otherwise.
- **Dead-lettered locations** keep two decimals (about a kilometre) (`coarsenLocation`).
- **Refunds** follow the provider that took the payment; a Razorpay payment is never marked refunded
  without Razorpay's refund (`src/payments/refunds.ts`, `src/worker.ts`).
- **AI chat** also has a per-address daily window for signed-in users and a stack-wide daily cap
  (`AI_CHAT_PER_IP_PER_DAY`, `AI_CHAT_GLOBAL_PER_DAY`).
- **Product submissions** are limited per shop (30 an hour, 100 a day), since each embeds text and photo.
- Not changed: handover codes (kept readable for the customer, see PENDING.md) and two-stage search.
- Tests: role race, guest vs signed-in cart resolve, location coarsening; a flaky stream-groups test
  now picks the best-stocked product. CodeBuild: 21 files, 200 tests passing.

## fix: frontend hardening items

- **Escaping.** The demand-circle tooltip in `GeoMap` (Leaflet renders tooltip strings as HTML) and
  every value on the vendor packing slip, numbers and dates included, are escaped.
- **Sign-out on a shared computer.** Besides the cart, wishlist, GST details and drafts, signing out
  now removes saved profile edits and the saved delivery point (`StoreContext`).
- **Client address.** `test/client-ip.test.ts` pins `req.ip` behind the ALB (1 hop) and CloudFront plus
  ALB (2 hops): a spoofed `X-Forwarded-For` entry is never the address that gets rate-limited.
- **CSP.** Adds `form-action 'self'`. Nonce-based `script-src` is still open (PENDING.md).
- CodeBuild: 22 files, 203 tests passing.

## fix: infrastructure and CI hardening items

- **Migration checksums.** `schema_migrations` records a SHA-256 of each file (line endings ignored).
  Rows from before are filled in from the current files; after that, an edited applied migration
  stops `migrate` with its name (`src/db/migrate.ts`).
- **Kafka disk.** Every topic has `retention.bytes` as well as `retention.ms`, set on create and on
  existing topics (`TOPIC_SPECS`, `ensureTopics`; IAM allows the topic config calls). Brokers default
  to 512 MiB per partition and no longer auto-create topics (`terraform/kafka`). One CloudWatch alarm
  per broker at 75% data disk (`terraform/monitoring.tf`).
- **CAD worker network.** Its own security group: Postgres and Redis inside the VPC and HTTPS out,
  nothing else; the database, proxy and Redis groups admit it by name.
- **ECS Exec.** When switched on, sessions are encrypted with their own KMS key and logged to
  `/ecs/<name>/exec`; task roles get only the decrypt and log permissions that needs.
- **App secret upload.** `ops/spaceborn.sh secrets` writes the JSON to a file only the user can read
  and passes `file://` to the AWS CLI; the secret is never a command-line argument.
- **Test builds.** New `spaceborn-checks` CodeBuild project with a role that reads its source and
  writes logs only; `test` and `loadtest` use it (falling back, with a warning, until it is created).
  The k6 download is checked against its published SHA-256.
- **Pinned inputs.** Base images (`node:20-alpine`, `python:3.12-slim`), the Dockerfile frontend and the
  Postgres test image are pinned by digest; the RDS and Amazon Root CA bundles by `ADD --checksum`.
  Verified with a no-push CodeBuild build of the API and CAD worker images.
- CodeBuild: 22 files, 204 tests passing. `terraform fmt` and `validate` pass for both stacks.

## fix: two-stage search and signed images

- **Two-stage search.** A shortlist of candidate products is taken from the whole catalog through
  the indexes: full text and trigram for keywords (up to 1000), HNSW for the query vector (up to
  200, with `hnsw.ef_search` raised for that query). Only the shortlist is joined to nearby stores
  and scored, so cost follows the catalog index, not the stock nearby shops hold
  (`src/catalog/nearby.ts`). Covered by the existing hybrid, keyword and browse search tests.
- **Signed images.** A KMS key (ECC P-256, sign and verify only) signs `spaceborn/<repo>@<digest>`
  of every image the image build pushes; the signature is kept in the build bucket under
  `signatures/`, which the source lifecycle no longer expires. Only the image-build role may sign.
  `reusable_tag` re-tags an earlier image only when KMS confirms its signature (`verify_image` in
  `ops/spaceborn.sh`); otherwise it warns and rebuilds. Checked: an existing unsigned image is
  refused. Not checked: a signed build, since the key is created on the next apply.
- CodeBuild: 22 files, 204 tests passing. `terraform fmt` and `validate` pass.

## feat: Gemini as the shopping assistant's model

- `copilot_provider` (default `gemini`) picks where the copilot's model runs; `bedrock` stays available.
  New accounts have no usable Bedrock chat quota: every chat model tried returned a throttling error.
- The API key lives in its own secret, `spaceborn-prod/gemini-key`, stored with `ops/spaceborn.sh
  gemini-key` (hidden prompt, never on a command line). Terraform only creates a placeholder and only
  the ECS execution role can read it. Without a key the copilot uses Bedrock.
- The key is sent in a header, not the URL, and is left out of the settings' printed form.
- With Gemini, the chat message, recent turns, cart and area, and the results of the tools the model
  calls (orders included, when asked) go to Google. On Google's free tier that content may be used to
  improve its products; on the paid tier it is not. Use a paid key before real customers use it.
- `ops/spaceborn.sh test` now runs the copilot's tests too: 30 passing, with a full tool-call round
  against a local stand-in for Google's API.
- Live check on 14 December 2026 with a free-tier key and sample products: four chats (greeting,
  search with a budget, add to cart, a Hinglish request for something not stocked) all answered, in
  3 to 12 seconds. Not checked: the deployed service.

## feat: the shopping assistant knows the customer it is talking to

- For signed-in customers the copilot now gets their past purchases, usual price range and saved notes,
  and can call the existing recommender (`/v1/me/recommendations`) with the customer's own token.
- **Isolation.** Purchases are read as the customer, so row-level security applies. Notes are one item
  per account in the `ai-memory` table. Guests get no profile and no personal tools.
- **Notes are quotes.** A note is stored only if it is a piece of what the customer just typed, checked
  in the gateway. Vendor text the model reads cannot plant an instruction in later chats. Emails, links
  and long numbers are refused. At most 10 notes, gone 180 days after the last one was added.
- **Control.** The chat drawer lists the notes with a "Forget this" button (`DELETE
  /v1/ai/profile/notes`); asking the assistant to forget does the same. Clearing writes an empty list;
  point-in-time backups keep the old one for up to 35 days. The privacy text describes all of this.
- CodeBuild: 208 API tests and 41 copilot tests passing. Live Gemini check with sample customers: the
  same question gave each one different, fitting picks. Not checked: the drawer in a browser with a
  signed-in account, and the deployed service.

## feat: the copilot can run on Amazon Bedrock AgentCore

- `copilot_host = "agentcore"` in Terraform runs the same copilot image on AgentCore Runtime instead of
  ECS (`terraform/agentcore.tf`). The default stays `ecs` until the runtime has run inside the VPC, because a
  runtime that fails to create would stop the whole `up`. AgentCore only hosts the container, so the
  model can still be Gemini and the missing Bedrock chat quota does not matter.
- **Isolation.** Each customer's conversation gets its own microVM. The session id is a hash of the
  customer and the conversation, so a guessed conversation id never reaches another customer's session.
- **Access.** Only the API's task role may invoke the runtime (`bedrock-agentcore:InvokeAgentRuntime` on
  that one ARN). `/invocations` answers 404 on ECS, where it would have no authentication.
- **Secrets.** A runtime's environment is readable by anyone who can describe it, so it holds only
  secret ARNs; the container reads the values. AgentCore snapshots the process before any session, so
  secrets, connections and fresh randomness wait for a session's first request.
- **Network.** The runtime sits in the app subnets and reaches the API at its private address.
- If AgentCore fails or is slow to answer, the gateway falls back to catalog search as before.
- Checked: 211 API tests and 45 copilot tests; `terraform validate`; plans for both settings (they
  differ only in the copilot's own resources); the template against AWS's resource schema. 
- Live check on 15 December 2026 with a temporary runtime on the public network, since deleted, called
  through the API's own client. Two sample customers asked the same question at once and each got only
  their own details; saving a note worked; with no API to reach, the search tool failed politely.
  AgentCore started answering in 2 to 3.2 seconds for a new conversation and 0.1 seconds after that,
  inside the gateway's 10-second limit. Gemini then took 1 to 11 seconds (free-tier key). Creating the
  runtime took under 5 minutes, deleting it 4.
- Not checked: the runtime inside the VPC (reaching the private API, and how quickly `destroy` releases
  its network interfaces), and the Terraform stack itself.

## fix: stored images stay reusable after a teardown

- `destroy` kept the ECR images but deleted the key and the build bucket that hold their signatures, so
  the next `up` would have refused and rebuilt every image. The signing key, its alias and the build
  bucket now survive a teardown and are re-attached by `up` and `deploy` (`ops/cloudfront-keep.sh`). The
  kept KMS key costs about a dollar a month.
- Images pushed before signing existed are unsigned, so the first `up` after this still rebuilds them
  all. Checked with stand-in `terraform` and `aws` commands; not yet on a real teardown.

## feat: carts that follow the shopper between devices

- `GET` and `PUT /v1/me/cart` keep a signed-in shopper's cart in a new DynamoDB table,
  `spaceborn-prod-carts`: ids, quantities, a version and a 90-day expiry. Both routes require sign-in and
  use the account id from the token, so nobody can name another shopper's cart. The API's task role may
  only read and write single items in that table.
- A write is conditional on the version it was based on; a stale one gets 409 and the page merges.
- Signing out empties the cart on that computer without touching the saved copy.
- A free DynamoDB gateway endpoint keeps cart and chat memory traffic off the NAT gateway.
- `destroy` deletes the table with the rest of the stack, so saved carts do not survive a teardown. A cart
  still in the browser is saved again on the next visit.
- Checked: API tests against DynamoDB Local and Postgres; the storefront's cart code with a stand-in
  server (guest merge, two devices, conflicts, sign-out, account switch, offline, lost reply);
  `terraform validate`. Not checked: the real table on AWS, and two real devices.

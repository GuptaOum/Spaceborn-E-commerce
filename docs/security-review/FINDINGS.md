# Findings

Leads from the source review of commit `050b08b`, AWS first. None was reproduced against a live
system, so none carries a severity. The Status column says where each one stands now; details of each
fix are in [FIXES.md](FIXES.md).

## AWS infrastructure

| # | Finding | Status |
|---|---|---|
| 1 | ECS Exec was on for every production service, so anyone allowed `ecs:ExecuteCommand` got a shell holding the database master, Firebase, Razorpay and copilot secrets. | Fixed: off by default |
| 2 | With CloudFront on, the API trusts two `X-Forwarded-For` hops, but the public ALB also accepts direct traffic, so a direct caller picks their own client IP and escapes every IP-based rate limit. | Fixed: ALB only serves `/v1` with CloudFront's secret header |
| — | MSK accepted unauthenticated clients and Redis had no AUTH token; network placement was the only control, and the CAD worker (which parses untrusted files) shared that network access. | Fixed: MSK IAM sign-in, Redis AUTH |
| — | Every workload connected to Postgres as the RDS master user, so row-level security and grants could not limit any of them. | Fixed: separate logins per service |
| — | The uploads bucket kept deleted customer CAD files forever as noncurrent versions, and allowed non-TLS requests. | Fixed: lifecycle rule and TLS-only policy |
| — | Without a domain and certificate, traffic is plain HTTP and Firebase tokens cross the network unencrypted. | Pending: needs a domain |

## Privacy and business logic

| # | Finding | Status |
|---|---|---|
| 3 | Search queries the copilot model writes reached vendor-readable demand signals, giving a vendor-written product description a path to leak a customer's order details. | Fixed |
| 4 | The chat fallback stored raw customer chat messages (phone numbers, names) as demand signals nearby vendors could read. | Fixed |
| 5 | Trending's "at least three signals" rule could be padded with forged anonymous views, and the exposed score revealed a single shopper's purchase. | Fixed |
| 6 | Order emails went to unverified Firebase addresses, so an account could have order mail sent to someone else's address. | Fixed |
| 7 | A region-restricted admin could permanently set a company-wide product's part number through a submission merge. | Fixed |
| 8 | A vendor's inventory update racing an admin hold could relist the held listing. | Fixed |

## Availability and cost

| # | Finding | Status |
|---|---|---|
| 9 | Guest catalog search had no rate limit; each request triggered a Bedrock embedding and a full nearby-inventory ranking query. | Fixed |
| 10 | Unpaid checkouts could hold store stock with no per-customer cap and be renewed indefinitely. | Fixed |
| 11 | CAD uploads were buffered whole in API memory with no cap on concurrent bytes or a user's stored bytes. | Fixed |
| 12 | Vendor product images were decoded with no pixel, size or format bound on a 1 GB task. | Fixed |
| 13 | A small crafted 3MF file could kill the CAD worker, and the job was then redelivered forever. | Fixed |
| 14 | Order tracking streams had no concurrency limit and each one polled the shared database pool. | Fixed |
| 15 | Seller Hub alert streams had no concurrency limit per store or process. | Fixed |
| 16 | Every guest product view produced a Kafka message and an inbox row, with no throttle, ahead of rider location pings. | Fixed |

## Git history and accounts (deprioritized by the owner)

| # | Finding | Status |
|---|---|---|
| 17 | A Render API key was committed in MCP configuration files that are still in pushed history. | Pending: revoke and purge |
| 18 | A legacy `Backend/.env` with a MongoDB Atlas connection string and Razorpay test keys is still in pushed history. | Pending: rotate and purge |
| — | Both local AWS CLI profiles authenticate as the account root user. | Pending: delete root access keys |

## Hardening notes

The review also recorded defense-in-depth notes without a demonstrated boundary violation. The ones
that were fixed are in [FIXES.md](FIXES.md); the rest are listed in [PENDING.md](PENDING.md).

## What held up

- Authorization is database-derived: roles and store authority are re-read on every request instead
  of trusted from token claims.
- Razorpay webhook and checkout signatures, and handover codes, are compared in constant time.
- Production startup refuses the dev auth bypass, unencrypted database connections and missing
  Razorpay keys unless mock payments are opted into.
- Late captures on expired orders and quotes are refunded automatically.
- Email templates escape every interpolated value.
- Images are built from targeted directories on a clean checkout, so local secret files never reach them.

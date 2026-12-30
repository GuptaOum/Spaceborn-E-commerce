# Spaceborn — Distributed Quick-Commerce & Hardware Fabrication Platform

> **Location-first quick commerce for robotics, embedded electronics, and custom on-demand 3D printing & CNC fabrication.**

[![AWS Architecture](https://img.shields.io/badge/AWS-Architecture_Verified-232F3E?logo=amazon-aws&logoColor=white)](https://aws.amazon.com)
[![Next.js 16](https://img.shields.io/badge/Next.js-16_Turbopack-black?logo=next.js&logoColor=white)](https://nextjs.org)
[![PostgreSQL 16](https://img.shields.io/badge/PostgreSQL-16_Multi--AZ-336791?logo=postgresql&logoColor=white)](https://www.postgresql.org)
[![Terraform](https://img.shields.io/badge/Terraform-1.10_IaC-844FBA?logo=terraform&logoColor=white)](https://www.terraform.io)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.9-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org)

---

Spaceborn sells robotics and electronics parts from local shops and takes custom 3D printing and CNC jobs. A customer shares a location, sees only shops that can deliver there, and the shop's own rider brings the order. Sellers run their shop from Seller Hub; admins approve stores and products for their own cities.

It is a monorepo with three Next.js apps, an Express API with a background worker, two private Python services, and the whole AWS setup in Terraform.

## Architecture

Everything runs in AWS `ap-south-1` (Mumbai). Only the load balancer is public; the apps, workers and databases sit in private subnets.

![Spaceborn production architecture](docs/architecture.svg)

For a full walkthrough of every service, the outbox and one order end to end, open [docs/architecture-guide.html](docs/architecture-guide.html) in a browser.

```mermaid
flowchart TD
    %% Styling
    classDef client fill:#f8fafc,stroke:#64748b,stroke-width:1.5px,color:#0f172a;
    classDef edge fill:#ecfdf5,stroke:#059669,stroke-width:1.5px,color:#064e3b;
    classDef ingress fill:#eff6ff,stroke:#2563eb,stroke-width:1.5px,color:#1e3a8a;
    classDef app fill:#fef3c7,stroke:#d97706,stroke-width:1.5px,color:#78350f;
    classDef data fill:#fdf2f8,stroke:#db2777,stroke-width:1.5px,color:#831843;
    classDef security fill:#f3f4f6,stroke:#4b5563,stroke-width:1.5px,color:#111827;

    subgraph Tier1["1. Users & Entry Points"]
        CUST["🛍️ Shoppers / Customers<br/>(Storefront Web)"]:::client
        VEND["🏪 Sellers / Vendors<br/>(Vendor Hub)"]:::client
        ADMIN["🛡️ Platform Admins<br/>(SSM Secure Tunnel)"]:::client
    end

    subgraph Tier2["2. Edge & Front Door (AWS ap-south-1)"]
        CF["⚡ CloudFront CDN (optional)<br/>• on with enable_cloudfront = true"]:::edge
        ALB["🔀 Public Load Balancer (ALB)<br/>• HTTPS 443 ➔ Storefront<br/>• vendor.domain ➔ Vendor Hub<br/>• /v1/* ➔ Backend API"]:::ingress
    end

    subgraph Tier3["3. Private Application Tier (ECS Fargate Containers)"]
        STORE["🛒 Customer Storefront<br/>(Next.js 16 :3000)"]:::app
        VENDOR["📦 Vendor Hub Portal<br/>(Next.js 16 :3000)"]:::app
        API["⚙️ Core Express API<br/>(Node.js :4000)"]:::app
        COPILOT["💬 Shopping Copilot<br/>(Python, private)"]:::app
        CAD["🖨️ CAD Worker<br/>(quote from uploaded files)"]:::app
        WORKER["🔄 Outbox Worker<br/>(Event Poller & Refunds)"]:::app
        ADMIN_APP["📊 Admin Dashboard<br/>(Isolated Internal ALB)"]:::security
    end

    subgraph Tier4["4. Dedicated Storage & Regional Services"]
        RDS[("🗄️ PostgreSQL 16 (Multi-AZ)<br/>Orders • Catalog • Inventory")]:::data
        S3["🪣 S3 Private Uploads<br/>CAD, STL & Product Images"]:::data
        SES["📧 Amazon SES<br/>4-Digit Handover OTPs"]:::data
        PAY["💳 Razorpay<br/>Webhooks & Idempotent Refunds"]:::data
    end

    %% Flows
    CUST -->|Browse & Checkout| CF
    VEND -->|Manage Stock & Orders| CF
    CF --> ALB

    ALB -->|Port 80| STORE
    ALB -->|vendor.domain| VENDOR
    ALB -->|API Calls /v1/*| API

    ADMIN -.->|Zero-SSH Session| ADMIN_APP
    
    STORE --> API
    VENDOR --> API

    API -->|Read / Write| RDS
    API -->|Checked uploads| S3
    
    API -->|Chat| COPILOT
    API -->|Analyse uploads| CAD
    API -.->|Transactional Events| WORKER
    WORKER -->|Send OTP| SES
    WORKER -->|Reconcile & Refund| PAY
```

| Layer | What it is | What it does |
|---|---|---|
| Front door | Public ALB | HTTPS only (TLS 1.2 and 1.3; port 80 redirects). Sends shoppers to the storefront, `vendor.<domain>` to Seller Hub and `/v1/*` to the API. `/v1/admin*` is refused at the ALB. Port 8080 opens only on a stack with no certificate. |
| Edge cache | CloudFront (optional) | Written in Terraform, switched on with `enable_cloudfront = true` in `terraform.tfvars`. Off by default, because AWS must first enable CloudFront on a new account; the domain then points at the ALB. |
| Compute | ECS Fargate | 9 services in private subnets with no public IPs, one container per task: 12 tasks at rest, up to 24 under load (table below). |
| Admin | Internal ALB + SSM bastion | The admin panel is not reachable from the internet; `ops/spaceborn.sh tunnel` opens it through AWS SSM. No SSH, no port 22. |
| Database | RDS PostgreSQL 16 + pgvector | Orders, catalog, stock and product embeddings. Multi-AZ is a Terraform switch (`db_multi_az`). |
| Connection pool | RDS Proxy | Shares a small set of warm database connections across every API and worker task, and rides out a Multi-AZ failover. Migrations connect directly. Switch: `enable_rds_proxy`. |
| Cache | ElastiCache Redis | Catalog cache, rate limits and the Celery queue for CAD jobs. Encrypted in transit (`rediss://`) and at rest. |
| Worker | Outbox poller | Sends handover codes through SES and makes Razorpay refunds, outside the checkout request. |
| AI | Copilot and CAD worker | The copilot answers product questions with Gemini or Amazon Bedrock (`copilot_provider`; the Gemini key is stored with `ops/spaceborn.sh gemini-key`). It runs on ECS, or on Amazon Bedrock AgentCore Runtime with `copilot_host = "agentcore"`; the CAD worker measures an uploaded file and suggests a price the maker confirms. |

## How the backend is built

- **Location decides the store.** The server picks shops from the delivery point, stock, opening state and distance. The client never chooses a store.
- **Transactional outbox.** A change and its events are written in one Postgres transaction; the worker delivers the events, so a slow email or refund never fails a checkout.
- **Drizzle ORM.** Plain reads and writes use Drizzle with types from `src/db/schema.ts`. Locking reads, pgvector and fuzzy search, bulk `unnest` writes and the geo queries stay as SQL on purpose. The SQL files in `services/api/migrations` remain the schema source of truth.
- **Row-level security.** Orders and payments have Postgres policies (`migrations/018`). Each transaction names its caller with `set_config('app.role' / 'app.uid' / 'app.store_id')`, so a customer query sees only that customer's orders and a vendor query only its store's, even without a `where` clause. The worker, webhooks and admins run as the system.
- **Auth on every route.** A test scans every API route and fails the build if one has no auth guard. The 15 that are public on purpose (catalog, location search, the signed payment webhook) are named on a list in that test. Regional admins see only their own cities.
- **Event streams (Amazon MSK).** Five topics and five consumer groups, one per job, each with its own offsets, inbox dedupe and dead letters. Rider pings go through `rider-locations` (keyed by order, 6 partitions) to a `rider-tracking` group in its own service, which saves the newest position per order and pushes it to the customer's map. A `seller-alerts` group turns paid orders into "New order!" toasts in Seller Hub over a live stream. A `trending` group counts product views and purchases into five-minute buckets per area for the "Trending near you" shelf. Design and guarantees: [`docs/event-streams.md`](docs/event-streams.md).
- **Recommendations (Bayesian).** The `recommender` consumer group folds every paid order into count tables (`migrations/019`). `GET /v1/me/recommendations?lat&lng&cart=` ranks nearby in-stock products by a naive-Bayes score: category taste (Dirichlet), usual price range (log-normal), "bought together" with the cart or past orders (Beta-smoothed lift) and popularity. Each term starts at the population average and shifts toward the customer as they order. The storefront shows them as sideways-scrolling shelves: "Buy again" and "Recommended for you" on the home page and "You might have missed" in the cart, each card with a reason chip, delivery time and one-tap Add. Code: `services/api/src/recommend`, `apps/customer-storefront/src/components/RecommendedRail.tsx`.
- **Payments.** Razorpay webhooks are verified by signature; refunds are recorded in a ledger so a retry never pays twice.
- **Encryption.** TLS from the browser to the ALB and from the apps to Postgres (through RDS Proxy) and Redis. RDS, Redis, S3 and Secrets Manager are encrypted at rest.

## Repository layout

```
apps/
  customer-storefront/   Shopping site (Next.js 16)
  vendor-hub/            Seller Hub: orders, stock, listings, live rider location
  admin-panel/           Store and product approval, regions, refunds
services/
  api/                   Express API, outbox worker, migrations, integration tests
  copilot/               Shopping assistant; only the API calls it
  cad-worker/            Measures CAD/STL uploads and suggests a print price
packages/
  web-core/              Shared types, API client and UI pieces
ops/spaceborn.sh         One CLI for the AWS stack
terraform/               All AWS infrastructure
docs/                    Architecture diagram and system reference
```

## Running it locally

Needs Node.js 20 or 22, npm 10 and PostgreSQL 16 with pgvector.

```bash
git clone https://github.com/GuptaOum/Spaceborn-E-commerce.git
cd Spaceborn-E-commerce
npm install
cp services/api/.env.example services/api/.env
```

| Service | Port | Command |
|---|---|---|
| API | 4000 | `npm run dev:api` |
| Outbox worker | – | `npm run dev:worker` |
| Storefront | 3000 | `npm run dev:storefront` |
| Seller Hub | 3001 | `npm run dev:vendor` |
| Admin panel | 3002 | `npm run dev:admin` |
| Kafka consumer groups (optional) | – | `docker compose up -d redis kafka`, set `KAFKA_BROKERS=localhost:9092` in `.env`, then `CONSUMER_GROUPS=analytics,recommender,seller-alerts,trending,rider-tracking npm run dev:consumer -w @spaceborn/api` |

## Tests

```bash
npm run typecheck                      # every workspace
AWS_PROFILE=<profile> bash ops/spaceborn.sh test
```

`spaceborn.sh test` zips the tracked files, runs the API suite on AWS CodeBuild against a real PostgreSQL + pgvector container and prints the result, so no Docker is needed on your machine. The suite covers orders and fulfilment, payments and refunds, the outbox, role checks, row-level security, live tracking, listings, search, the storefront, recommendations and request tracing.

GitHub Actions runs the same full suite on every push, against a pgvector Postgres service container, then builds every app.

## Observability and load

- **One id per request.** The API takes `X-Request-Id` (or the ALB trace id), returns it, and stamps it on every log line, on the outbox events the request writes, and on the Kafka message headers. The worker and the consumer log under the same id, so one search in CloudWatch Logs shows an order's whole path.
- **Alarms** (to the alerts SNS topic): API 5xx, API p95 latency over 1.5 s, an unhealthy API task, database CPU and storage, outbox events given up, Kafka dead letters, the consumer or rider-stream service not running, RDS Proxy borrow latency.
- **Dashboard** (`terraform output dashboard_url`): one CloudWatch page that walks the architecture the way a request travels, with every alarm's state at the top. (1) ALB: requests per app, response codes, API p50/p95/p99. (2) ECS Fargate: running tasks, CPU (with the 70% scale-out line) and memory for all 9 services. (3) Data: Postgres CPU, connections and latency, RDS Proxy connections from tasks vs to Postgres, Redis CPU, memory and hit rate. (4) Events: Kafka traffic per broker, consumer lag, outbox and dead-letter failures. (5) NAT traffic and port errors. Two Logs Insights tables list the slowest requests and the errors from the API, worker and consumers, each with its requestId.
- **Load test.** `spaceborn.sh loadtest [peak]` runs a k6 scenario (`ops/loadtest/shop.js`) from CodeBuild: up to 300 shoppers browsing near the demo stores for about 11 minutes. It fails unless errors stay under 1%, p95 under 800 ms and p99 under 2 s, and reports how many API tasks autoscaling added.

## Operating the AWS stack

| Command | What it does |
|---|---|
| `spaceborn.sh bootstrap` | Creates the Terraform state bucket once |
| `spaceborn.sh up [--demo\|--full]` | Brings the stack back: site working in about 15–18 min, Kafka features by about 30 (details below) |
| `spaceborn.sh kafka-attach` | Creates Kafka if missing, hands its brokers to the services and starts the consumers |
| `spaceborn.sh deploy [tag]` | Rebuilds only the images whose code changed (re-tags the rest), releases them and watches the result |
| `spaceborn.sh rollback [tag]` | Puts every service back on the previous release, without a build or a migration |
| `spaceborn.sh stop` / `start` | Scales services to zero and back to save money |
| `spaceborn.sh migrate` / `seed` | Runs migrations or demo data as one-off tasks |
| `spaceborn.sh demo-orders [email]` | Loads delivered order history for demo shoppers (and optionally your account) so recommendations have data |
| `spaceborn.sh demo-check` | Probes the live stack, then prints the click-through list in [`ops/DEMO-CHECKLIST.md`](ops/DEMO-CHECKLIST.md) |
| `spaceborn.sh loadtest [peak]` | k6 load test from CodeBuild; prints latency, errors and how far the API scaled out |
| `spaceborn.sh tunnel` | Opens the admin panel through SSM |
| `spaceborn.sh status` | Shows what is running |
| `spaceborn.sh destroy` | Deletes the stack after you type `destroy`; what it keeps is listed below |
| `down.sh` | The same as `destroy`, without asking first |

### Turning it on and off: every level, from full power to nothing

Run these from the repository folder. In PowerShell, go there first with `cd D:\spacebornecomm\spacebornecomprod`. The AWS profile comes from `terraform/terraform.tfvars`.

The costs are estimates from AWS list prices for Mumbai (December 2026), before credits, traffic and storage.

| Level | State | Command to get there | Time | Cost (estimate) | Your data |
|---|---|---|---|---|---|
| 6 | **Full power, under load** | `bash ops/spaceborn.sh loadtest 300` (needs level 5 or 4) | 11 min | up to about $1.15 an hour | kept |
| 5 | **Full**: standby database and Redis, two NAT gateways | `bash ops/spaceborn.sh up --full` | site 15–18 min, Kafka about 30 | about $0.85 an hour ($20 a day) | kept |
| 4 | **Demo**: every feature, no standby copies | `bash ops/spaceborn.sh up --demo` | about the same | about $0.67 an hour ($16 a day) | kept |
| 3 | **Parked**: site off, network and Kafka still on | `bash ops/spaceborn.sh stop` | a few minutes | about $0.30–0.40 an hour ($7–10 a day) | kept |
| 2 | **Destroyed**: the normal "off" | `bash ops/spaceborn.sh destroy` | 15–25 min | about $1–3 a month | **database, uploads and chat memory deleted** |
| 1 | **Absolutely dead**: nothing of Spaceborn left | level 2, then the manual clean-up below | about 15 min more | $0 | **everything deleted, images and keys too** |

**Which one to use:** `up --demo` for practice, `up --full` for the real demo, `destroy` when you finish for the day. Use `stop` only for a break of a few hours: it keeps billing, and AWS starts a stopped database again by itself after 7 days.

#### Starting

| From | Command | What happens |
|---|---|---|
| Parked (3) | `bash ops/spaceborn.sh start` | Starts the database and bastion, then scales the services back up. Data is as you left it. |
| Destroyed (2) | `bash ops/spaceborn.sh up --demo` or `up --full` | Rebuilds everything, reuses the stored images, runs migrations and loads the demo products and orders. `up` without a flag repeats your last choice. |
| Demo (4) to full (5), or back | `bash ops/spaceborn.sh up --full` or `up --demo` | Changes the running stack in place. |
| Absolutely dead (1) | see "Coming back from absolutely dead" | First-time setup again. |

After any start:

```bash
bash ops/spaceborn.sh status       # what is running, and the site addresses
bash ops/spaceborn.sh demo-check   # automatic health checks, then the click-through list
```

If Kafka fails while the site is up, run `bash ops/spaceborn.sh kafka-attach`. To put new code on a running stack, commit it and run `bash ops/spaceborn.sh deploy`.

**How a release goes out and comes back.** The storefront and API go blue-green (`terraform/blue_green.tf`): the new version starts next to the old one, the load balancer switches to it once it is healthy, and the old tasks stay for 10 minutes. The other services roll. A release is undone in three ways:

- New tasks crash or fail health checks: the ECS deployment circuit breaker puts the old version back.
- New tasks are healthy but the API or storefront starts returning errors, or the API gets slow: a CloudWatch alarm does the same.
- You decide to: `bash ops/spaceborn.sh rollback`.

If ECS undoes one service, `deploy` puts the others back too, so versions never stay mixed. The database keeps its newer schema, so a migration must stay compatible with the release before it: add first, remove one release later.

#### Stopping

**Park it (level 3).** `bash ops/spaceborn.sh stop` sets every service to zero tasks and stops the database and bastion. The NAT gateways, load balancers, Kafka and Redis cannot be paused, so they keep billing.

**Destroy it (level 2).** `bash ops/spaceborn.sh destroy` asks you to type `destroy`. `bash down.sh` does the same **without asking**. No final database snapshot is taken, so orders and accounts made on the site are gone; `up` loads the demo data again. If it stops halfway, run it again: it carries on from what is left.

What stays so that the next `up` is quick:

- the Terraform state bucket, the container images, and the key and signatures that prove who built them
- the CloudFront distributions, if there are any, so their addresses do not change
- the domain's Route 53 zone and certificates, which Terraform does not own
- the deleted secrets, for a while: AWS holds `spaceborn-prod/app` (Firebase and Razorpay) and, once a stack has used it, `spaceborn-prod/gemini-key` for **30 days**. An `up` in that time restores them. After it they are lost and must be entered again.

To stay destroyed for more than 30 days and keep the app secret, cancel its deletion (about $0.40 a month):

```bash
aws secretsmanager restore-secret --secret-id spaceborn-prod/app --region ap-south-1 --profile <profile>
```

#### Absolutely dead (level 1)

> **There is no undo.** Do this only to leave the project or the AWS account. Run `destroy` first and let it finish; deleting the state bucket while the stack is up leaves everything running with nothing to delete it.
>
> Delete only what is named `spaceborn`. Other projects in the same account have their own servers, disks and buckets.

Run these in **Git Bash**, one block at a time:

```bash
export AWS_PROFILE=<profile> AWS_REGION=ap-south-1 AWS_PAGER=
ACCOUNT=$(aws sts get-caller-identity --query Account --output text)

# 1. Container images
for r in api storefront vendor-hub admin-panel copilot cad-worker; do
  aws ecr delete-repository --repository-name "spaceborn/$r" --force --query repository.repositoryName --output text
done

# 2. Build bucket and image signing key (AWS deletes the key after a 7-day wait)
aws s3 rb "s3://spaceborn-build-$ACCOUNT" --force
KEY=$(aws kms describe-key --key-id alias/spaceborn-prod-image-signing --query KeyMetadata.KeyId --output text) &&
  aws kms schedule-key-deletion --key-id "$KEY" --pending-window-in-days 7

# 3. Secrets, at once and for good (an error for one that does not exist is fine)
for s in app gemini-key copilot-token redis db-app db-api db-cad; do
  aws secretsmanager delete-secret --secret-id "spaceborn-prod/$s" --force-delete-without-recovery
done

# 4. Leftover logs: list them, then delete each with: aws logs delete-log-group --log-group-name <name>
MSYS_NO_PATHCONV=1 aws logs describe-log-groups --query 'logGroups[?contains(logGroupName, `spaceborn`)].logGroupName' --output text
```

Finish in the AWS console, in this order:

1. **CloudFront:** if there are `spaceborn` distributions, disable each one, wait until it is deployed, then delete it.
2. **Certificate Manager:** delete the domain's certificates in Mumbai and in N. Virginia (us-east-1).
3. **Route 53:** delete the domain's records, then its hosted zone ($0.50 a month). Skip this if the domain is used for anything else. The domain itself is registered at Namecheap and is not affected.
4. **S3, last of all:** open `spaceborn-tfstate-…`, choose **Empty**, then **Delete**. It keeps old versions, so it must be emptied first.

On your computer, delete `terraform/ops.auto.tfvars` if it exists. Check **Billing → Bills** two days later: no Spaceborn charges should be added.

#### Coming back from absolutely dead

Recreate the hosted zone and both certificates for the domain, point Namecheap at the zone's name servers, and put the new certificate ARNs in `terraform/terraform.tfvars`. Then:

```bash
bash ops/spaceborn.sh bootstrap    # the Terraform state bucket
bash ops/spaceborn.sh gemini-key   # asks for the Gemini API key (hidden as you paste)
bash ops/spaceborn.sh up --demo    # builds all six images and the whole stack
bash ops/spaceborn.sh secrets      # asks for the Firebase file and Razorpay keys
bash ops/spaceborn.sh deploy       # restarts the services so they read those secrets
```

#### Free, with AWS off

`npm run dev:api`, `dev:storefront`, `dev:vendor` and `dev:admin` run each part on your computer (see "Running it locally" above) and needs no AWS stack.

**How `up` stays fast.** Three things run side by side instead of one after another:

1. **Kafka in its own Terraform state** (`terraform/kafka`). MSK takes 20–30 minutes to create, so after a one-minute step that creates its subnets and security group, it is created in the background. The main stack no longer waits for it: until the brokers are attached, the services run without Kafka, events wait in the outbox, and the consumer services stay at zero tasks. When MSK is ready, `kafka-attach` writes the broker addresses into the task definitions and starts the consumers; the outbox then drains in order.
2. **Images reused, not rebuilt.** Each image is tagged with the commit it was built from. If an image's own files (its folder, plus the root lockfile and `packages/web-core` for Node apps) have not changed since an earlier build, that image is re-tagged in ECR in seconds; only the changed ones go to CodeBuild, and that build runs while Terraform creates the database. `FULL_REBUILD=1` forces all six.
3. **Demo profile** (`up --demo`): single-AZ Postgres and Redis and one NAT gateway, for practice runs. Every feature still runs; only the standby copies are missing. `up --full` goes back to Multi-AZ for the real demo. The choice is remembered in `terraform/ops.auto.tfvars` (gitignored) along with the deployed image tag and Kafka brokers, so a plain `terraform apply` never undoes them.

| Milestone (estimates) | Before | Now |
|---|---|---|
| Site working (shop, Seller Hub, orders) | 45–60 min | about 15–18 min (a bit less with `--demo`) |
| Kafka features live (alerts, rider stream, trending) | 45–60 min | about 28–32 min |

Safeguards: RDS, the ALB and the DynamoDB tables keep deletion protection in production unless `allow_teardown` is set; ECR scans every image on push; secrets live in Secrets Manager.

## Containers and scaling

| Service | At rest | Max | Scales on |
|---|---|---|---|
| API | 2 | 6 | CPU and ALB requests per task |
| Storefront | 2 | 6 | CPU and ALB requests per task |
| Copilot (on ECS) | 1 | 4 | CPU |
| Seller Hub | 1 | 2 | CPU |
| Worker | 2 | 2 | fixed: both drain the outbox; the Kafka relay and sweeps run on one at a time |
| Consumer (analytics, recommender, seller alerts, trending) | 1 | 1 | fixed |
| Rider stream (rider-tracking group) | 1 | 1 | fixed; can grow to 6, one per partition |
| CAD worker, admin panel | 1 each | 1 each | fixed |

ECS adds a task when average CPU passes 70% (`cpu_scale_target`) or, for the API and storefront, when requests per task pass their target. Kafka keeps order per partition, and each partition is read by one member of a group at a time, so adding consumer tasks never reorders one order's events.

**Why the API is its own Express service, not Next.js routes.** Four apps (storefront, Seller Hub, admin panel, copilot) call the same API, so it does not live inside one of them. The same code also runs nonstop as the worker and the Kafka consumer, which Next.js request handlers cannot do. And it scales apart from the pages. Next.js routes could serve the plain request and response endpoints, but the worker and consumer would still need a separate Node service.

## Current status

- The AWS stack is **down** between demos: MSK, Multi-AZ RDS, RDS Proxy and two NAT gateways bill every hour it runs. `spaceborn.sh up` brings it back with the latest code and demo data, and [`ops/DEMO-CHECKLIST.md`](ops/DEMO-CHECKLIST.md) is the run sheet.
- **Tested without AWS:** the whole API suite (245 tests, 29 files) runs against real Postgres with pgvector and DynamoDB Local on every push in GitHub Actions, and on CodeBuild with `ops/spaceborn.sh test`. It covers recommendations, row-level security, the outbox, the consumer groups, per-service database logins and request tracing. CI then builds every app.
- **Proven only by a live run, not yet done:** blue-green releases, rollback on alarms and `spaceborn.sh rollback`, the CloudWatch dashboard and alarms, the load-test numbers and autoscaling, RDS Proxy and Redis TLS in place, and the recommendation shelves in a browser.
- **Time to bring it up** (estimates): the site works about 15–18 minutes into `up`, and the Kafka features join at about 28–32 (see "How `up` stays fast" above). A full demo session with tests, the click-through, the 11-minute load test and teardown (`destroy`, 15–25 minutes) is about 1.5–2 hours.
- **Security review** (December 2026): a source review of the stack and services, with fixes. Findings, fixes, what is still open and how to carry on are in [`docs/security-review/`](docs/security-review/README.md). In short:
  - Kafka clients sign in with IAM and Redis needs an AUTH token.
  - The API, the CAD worker, and the background services (worker, consumer, rider stream) sign in to Postgres with three separate logins, so row-level security and grants apply to each. The API serves requests on a login with no implicit system access: an orders, payments, order items, status history, checkouts or refunds query that does not name its customer, store, admin or the system sees nothing.
  - ECS Exec is off, and with CloudFront on the API only answers requests that came through it.
  - Public routes (search, uploads, unpaid checkouts, live streams) have limits.
  - What is left is mostly account work (root keys, history purge) and HTTPS details.
- **Payments are simulated** during development (`payments_mock = true`). Put the Razorpay keys in Secrets Manager and set it to `false` before taking real orders.
- **CloudFront** was enabled on the AWS account on 18 December 2026 and is set to be created by the next `up`. It has not run live yet.
- Demo on Render: [spacebornecomdemo-1.onrender.com](https://spacebornecomdemo-1.onrender.com)

## What the product does

- The shop delivers its own orders. After dispatch the rider's phone shares its position and the customer follows it on the order page.
- The handover code is made at the door, expires, and locks after repeated wrong guesses.
- A signed-in shopper's cart follows them between devices. DynamoDB holds one item per account (product ids, quantities and a version); names, prices and stock always come from Postgres. A save based on an old version is refused, and the page then merges both carts instead of overwriting one (`services/api/src/cart/store.ts`, `packages/web-core/src/cartSync.ts`). Guests and offline shoppers keep their cart in the browser, and it joins the saved one at sign-in.
- Signed-in shoppers get personal shelves, like a quick-commerce app: "Buy again" and "Recommended for you" on the home page and "You might have missed" in the cart. Each card says why it was picked, shows the delivery time and has a one-tap Add that becomes a −/+ stepper.
- Search forgives typos: "ardiuno" finds Arduino boards, and the page says which spelling it used. It tries the words as typed first, and never "corrects" a part number such as L298N (`services/api/src/catalog/spelling.ts`).
- Sellers see unmet copilot searches inside their delivery radius.
- A fabrication upload can show an instant estimate; the maker sends the real quote and the customer pays only after accepting it.
- Listed prices are what checkout charges. If the total, or a maker's quote, changed since the customer saw it, nothing is charged until they have seen the new amount.
- When a shop cannot close a delivery, an admin can mark an order or print job delivered. It needs a reason and goes in the audit log. There is no volume discount and no GST tax invoice yet.

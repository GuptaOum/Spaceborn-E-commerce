# Spaceborn: system reference

The facts in one place: workspaces, database, security model and AWS resources. For the story of how an
order moves through the system, read [`architecture-guide.html`](architecture-guide.html); for Kafka,
[`event-streams.md`](event-streams.md); for running it, the [main README](../README.md).

## 1. What it is

Location-first quick commerce for makers and robotics teams. Two services share one marketplace:

1. **Parts delivery.** Microcontrollers, sensors, motors and power parts from local shops, brought by the shop's own rider.
2. **Fabrication.** The customer uploads a design (STL, STEP, 3MF, DXF and similar, up to 50 MB a file). A
   local maker quotes in rupees, the customer accepts and pays, and the part is delivered against a code.

## 2. Workspaces

```
apps/customer-storefront   Next.js 16, port 3000   shopping, checkout, tracking, design upload
apps/vendor-hub            Next.js 16, port 3001   orders, stock, listings, quotes, rider location
apps/admin-panel           Next.js 16, port 3002   approvals, regions, refunds, insights (private)
services/api               Express 5, port 4000    the API; the same code runs the worker and Kafka consumers
services/copilot           Python                  shopping assistant; only the API calls it
services/cad-worker        Python, Celery          measures an uploaded design and suggests a price
packages/web-core          shared types, API client, UI pieces
terraform, ops             the AWS stack and the script that runs it
```

The ports are for local development. On AWS each Next.js app listens on 3000 behind a load balancer.

## 3. Database (PostgreSQL 16)

The SQL files in `services/api/migrations` are the source of truth. This is the core of it; the rest
covers the outbox, refunds, reviews, messages, analytics, recommendations and the admin audit log.

```mermaid
erDiagram
    users ||--o| stores : owns
    users ||--o{ checkouts : starts
    checkouts ||--o{ orders : "splits into"
    checkouts ||--o| payments : "paid by"
    stores ||--o{ orders : fulfils
    stores ||--o{ inventory : stocks
    products ||--o{ inventory : "listed in"
    categories ||--o{ products : groups
    orders ||--o{ order_items : contains
    stores ||--o{ service_listings : offers
    service_listings ||--o{ fab_jobs : receives
    users ||--o{ fab_jobs : requests
    fab_jobs ||--o| payments : "paid by"
    fab_jobs ||--o{ fab_files : attaches
    fab_files ||--o| fab_file_analysis : "measured as"

    users {
        text id PK "Firebase user id"
        text email
        user_role role "customer, vendor, admin"
    }
    stores {
        uuid id PK
        text owner_id FK "one store per owner"
        text city
        float latitude
        float longitude
        numeric delivery_radius_km
        store_status status "pending, approved, rejected, suspended"
    }
    products {
        uuid id PK
        text sku
        text name
        text category_id FK
        numeric mrp
        jsonb specs
    }
    inventory {
        uuid store_id PK
        uuid product_id PK
        numeric price
        int stock "never below zero"
    }
    orders {
        uuid id PK
        text customer_id FK
        uuid store_id FK
        order_status status
        numeric grand_total
        text idempotency_key "unique per customer"
    }
```

| Type | Values |
|---|---|
| Order status | `pending_payment`, `placed`, `accepted`, `packing`, `ready_for_pickup`, `out_for_delivery`, `delivered`, `cancelled`, `expired` |
| Fabrication status | `submitted`, `quoted`, `pending_payment`, `in_production`, `ready`, `out_for_delivery`, `delivered`, `declined`, `cancelled`, `expired` |
| Payment status | `created`, `captured`, `failed`, `refund_pending`, `refunded` |
| Service kind | `3d_printing`, `cnc` |

DynamoDB holds two things Postgres does not: signed-in shoppers' carts and the copilot's conversation memory.

**Demo catalog.** 100 products across four demo shops, in Kanpur, Bengaluru, Chennai and Pune.

**Search.** Postgres full-text search over a generated column, ranked together with pgvector similarity,
distance and stock. If nothing matches as typed, misspelled words are fixed against product names and the
search runs once more (`services/api/src/catalog/spelling.ts`).

## 4. Security model

**Roles**

- **Customer:** the default for anyone who signs in through Firebase.
- **Vendor:** owns a store that an admin approved.
- **Admin:** listed in the `admin_members` table, with the cities they may manage. The founding owner's email
  comes from the API's `ADMIN_EMAILS` setting. The check runs in the API on every request and needs a verified
  email; nothing in the browser decides it.

**Controls**

- The public load balancer refuses `/v1/admin*`. The admin panel sits behind an internal load balancer that is
  reached only through a Session Manager tunnel.
- A test fails the build if a route has no auth guard, apart from 15 public ones named on a reviewed list.
- Postgres row-level security limits orders and payments to the calling customer or store.
- **Delivery code.** A 4-digit code is made when the seller asks for it at the door, emailed to the customer
  and shown on their order page. The seller enters it through `POST /v1/vendor/orders/:id/transition`. It
  expires, and it is cleared after repeated wrong guesses. It is stored as plain text in the encrypted database
  and never goes to Kafka.
- There is no seller payout step yet: the platform records payments and refunds only.

## 5. AWS resources (Terraform, `ap-south-1`)

| Resource | Setup |
|---|---|
| Network | VPC `10.20.0.0/16`: public, app and data subnets in two zones, Kafka subnets in three. One NAT gateway per zone. S3 and DynamoDB are reached through VPC endpoints. |
| Compute | ECS Fargate, 9 services, 12 tasks at rest and up to 24 under load; scale-out at 70% CPU |
| Load balancers | Public (HTTPS 443, port 80 redirects, `vendor.<domain>` for Seller Hub) and internal (admin) |
| CloudFront | One distribution for the storefront, one for Seller Hub |
| PostgreSQL | RDS `db.t4g.medium`, Multi-AZ, gp3, encrypted, behind RDS Proxy |
| Redis | ElastiCache `cache.t4g.micro`, encrypted, with an AUTH token |
| Kafka | Amazon MSK, 3 brokers, 5 topics, IAM sign-in, in its own Terraform state |
| Storage | Private S3 bucket (AES-256); DynamoDB tables |
| Bastion | `t4g.nano` with no open port; Session Manager only |
| Images | 6 ECR repositories, immutable tags, scanned on push, signed with a KMS key |
| Builds | CodeBuild builds the images and runs the tests and the load test |

`up --demo` swaps in one NAT gateway and single-zone Postgres and Redis. Deletion protection is on until
`ops/spaceborn.sh destroy` turns it off; that command takes **no final database snapshot**.

## 6. Everyday commands

| Command | What it does |
|---|---|
| `ops/spaceborn.sh deploy` | Builds changed images on CodeBuild, runs migrations, releases the storefront and API blue-green and rolls the rest |
| `ops/spaceborn.sh rollback [tag]` | Puts every service back on the previous release, without a build or a migration |
| `ops/spaceborn.sh tunnel admin` | Opens the admin panel at `http://localhost:8080` |
| `ops/spaceborn.sh stop` / `start` | Parks the stack; NAT, load balancers, Kafka and Redis keep billing |
| `ops/spaceborn.sh destroy` | Deletes the stack; `./down.sh` does the same without asking |

What each level costs and what survives a teardown is in the [main README](../README.md#operating-the-aws-stack).

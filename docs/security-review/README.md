# Security review, December 2026

A source review of the AWS production stack and the services it runs, followed by fixes. Start here.

| File | What it holds |
|---|---|
| [FINDINGS.md](FINDINGS.md) | What the review found: 18 leads and the most relevant hardening notes |
| [FIXES.md](FIXES.md) | What was changed, by commit, and which finding each change closes |
| [PENDING.md](PENDING.md) | What is still open: account actions, HTTPS, remaining hardening, rollout steps |
| [HANDOFF.md](HANDOFF.md) | How to carry on: owner's ground rules, current state, how to check a change, next steps |

## Scope

- In scope: the API, copilot and CAD worker services, the storefront, Seller Hub and admin apps, the
  shared web-core package, Terraform (main stack and `terraform/kafka`), `ops/` scripts, CodeBuild and
  Docker Compose.
- Out of scope by owner decision: Render hosting (`render.yaml`, `render.unified.yaml`,
  `scripts/render-gateway.mjs`). Git history credentials are listed but deprioritized.
- Audited commit: `050b08b`. Fixes are the commits after it on `main`.

## How it was done

- The review was source-only: no target code ran during it, and nothing contacted the live stack.
  Every item is a lead with a code trace, not a confirmed exploit; none was reproduced against AWS.
- Fixes were verified without starting the infrastructure:
  - `terraform validate` on both stacks, and `terraform fmt` clean.
  - `tsc --noEmit` for every workspace.
  - The full API test suite on CodeBuild (`ops/spaceborn.sh test`) against a throwaway pgvector
    Postgres: 20 files, 184 tests, all passing (22 files, 204 tests after the handoff fixes, the API login, the order-table policies, the sweep items and the API, frontend and infrastructure hardening items). This includes new tests for the database logins,
    the open-checkout cap and the demand-signal threshold.
  - `py_compile` on the CAD worker and copilot.
- The only AWS resources created for this work are the CodeBuild project, its IAM role, build bucket
  and log group, used to run the tests.

## Overall result

No confirmed vulnerability. The core authorization design held up: roles and store ownership are
re-read from the database, payment signatures are checked in constant time, and admin, vendor and
customer routes are consistently gated. The risks were in infrastructure defaults (ECS Exec, the ALB
reachable around CloudFront, no auth on Kafka and Redis, one shared database login), unbounded public
routes that turn into cost and availability problems, and a few privacy leaks into vendor-facing data.
All of those are fixed in code. What is left is mostly account-level work and items listed in
[PENDING.md](PENDING.md).

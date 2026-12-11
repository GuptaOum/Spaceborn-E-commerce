# Handoff

For whoever picks this work up next, person or agent. Read [README.md](README.md) for what the review
covered, then this file for how to keep going.

## Ground rules from the owner

- **Do not start the AWS stack.** No `ops/spaceborn.sh up`, no `deploy`, no full `terraform apply`
  unless the owner asks for it. The stack is down on purpose.
- **CodeBuild is allowed for tests.** `ops/spaceborn.sh test` runs the suite in the existing CodeBuild
  project. If that project is missing, recreate only it (see below), never the rest of the stack.
- **No Docker Desktop** on the owner's machine. Anything that needs containers runs on CodeBuild.
- **No AI attribution in commits.** Messages carry no `Co-authored-by:` trailer for a coding tool. Some
  editors add one automatically, so check `git log -1 --format=%B` after every commit.
- **Never copy secrets.** Leave the untracked `.env`, `.env.render`, `terraform/terraform.tfvars`,
  `*.pem` and local MCP config files alone. Never print credentials found in git history, and never
  write the AWS account ID into docs or commits.
- **Priorities.** The AWS production stack and the application code come first. Render hosting and
  git-history cleanup are the owner's to handle (see [PENDING.md](PENDING.md), section 1).

## Current state

- Branch `main`. The review fixes are the commits after `050b08b`. If `git status -sb` shows `main`
  ahead of `personal/main`, they have not been pushed yet; pushing needs the owner's GitHub login.
- AWS (ap-south-1): no services, databases, caches, Kafka, load balancers, NAT gateways or CloudFront
  are running. What exists:
  - CodeBuild project `spaceborn-build`, its IAM role and the `spaceborn-build-<account>` bucket. They
    cost nothing while idle.
  - The Terraform state bucket `spaceborn-tfstate-<account>`.
  - Other projects' resources, such as the stopped `phone-remote` EC2 instance. They are not part of
    Spaceborn; leave them alone.

## Environment notes (owner's Windows machine)

- Use Git Bash for `ops/*.sh`: `& "C:\Program Files\Git\bin\bash.exe" ops/spaceborn.sh test`. The
  `bash` on `PATH` is WSL's and does not see the Windows AWS and Terraform setup.
- PowerShell mangles `\"` inside inline commands. Put anything longer than one line in a script file
  and run that.
- Set `PYTHONUTF8=1` before AWS CLI commands that print logs, or non-ASCII output can crash it.
- `ops/spaceborn.sh` takes credentials from `AWS_PROFILE`, falling back to `aws_profile` in
  `terraform/terraform.tfvars`. The region is `ap-south-1`.

## Checking a change

| Check | Command |
|---|---|
| Types, all workspaces | `npm run typecheck` |
| Unit and integration tests | `ops/spaceborn.sh test` (on CodeBuild, against a throwaway pgvector Postgres) |
| Terraform | `terraform init -backend=false` then `terraform validate`, in `terraform/` and `terraform/kafka/` |
| Terraform formatting | `terraform fmt -check -recursive -list=true terraform` (`-diff` needs a `diff` binary Windows lacks) |
| Python services | `python -m py_compile` on the changed files in `services/cad-worker` and `services/copilot` |

`ops/spaceborn.sh test` uploads the working tree: every tracked file and every untracked file that
`.gitignore` does not exclude. Make sure no secret file sits there un-ignored before running it.

The last full run passed: 20 test files, 184 tests.

### Recreating only the CodeBuild project

If `aws codebuild list-projects` no longer shows `spaceborn-build`, run this from `terraform/` after
`terraform init` with the state bucket:

```bash
terraform apply \
  -target=aws_codebuild_project.build -target=aws_iam_role_policy.codebuild \
  -target=aws_s3_bucket_public_access_block.build \
  -target=aws_s3_bucket_server_side_encryption_configuration.build \
  -target=aws_s3_bucket_lifecycle_configuration.build
```

Read the plan before confirming: it should list only the build project, its role and policy, and the
build bucket with its settings. If the `spaceborn/*` ECR repositories still exist in AWS but not in
state, `terraform import` them first so the plan does not try to recreate them.

## Where the review's code lives

| Area | Files |
|---|---|
| Per-service database logins | `services/api/src/db/logins.ts`, called from `services/api/src/db/migrate.ts`; `terraform/db_logins.tf`, `terraform/rds_proxy.tf` |
| Kafka IAM sign-in | `services/api/src/streams/kafka.ts`, `KAFKA_SASL` in `services/api/src/config.ts`; `terraform/kafka/main.tf`, `terraform/streams_ai.tf` |
| Redis AUTH | `terraform/redis.tf`; the URLs are read from Secrets Manager in `terraform/ecs.tf` |
| Rollout order | `cmd_deploy`, `cmd_up` and `cmd_kafka_attach` in `ops/spaceborn.sh` |
| Secrets kept across teardown | `KEPT_SECRETS` in `ops/cloudfront-keep.sh` |

## Suggested next steps

Code-only items from [PENDING.md](PENDING.md), section 5, that need no AWS and have a clear fix, roughly
in order of value:

1. Call `verifyIdToken` with `checkRevoked`, and remove the token `storeId` fallback in `auth.ts`.
2. Fail API startup when the Razorpay webhook secret is missing, and pass `payment_capture` when
   creating an order.
3. Stop sending `Access-Control-Allow-Credentials` when `CORS_ORIGIN` is `*`.
4. Add `frame-ancestors 'none'` and a baseline CSP to the three Next.js apps; drop the storefront's
   `remotePatterns` wildcard.
5. Make orders row-level security fail closed when a connection names no actor.
6. GitHub Actions: `permissions: contents: read` and actions pinned to commit SHAs.
7. Bind Redis and Kafka to `127.0.0.1` in `docker-compose.yml`.

Add or adjust a test for each code change and run the suite on CodeBuild before committing.

## Keeping these docs current

When an item from [PENDING.md](PENDING.md) is done, remove it there and add it to [FIXES.md](FIXES.md)
under its commit, with the finding number from [FINDINGS.md](FINDINGS.md) where there is one.

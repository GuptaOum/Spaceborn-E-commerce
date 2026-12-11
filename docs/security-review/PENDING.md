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
- Not applied yet: the CAD worker's security group, the `spaceborn-checks` build project and role,
  the MSK disk alarms, the ECS Exec settings and the Kafka task permissions take effect on the next
  `ops/spaceborn.sh up` or deploy. Until then `ops/spaceborn.sh test` falls back to the image-build
  project and says so. The MSK broker setting (`auto.create.topics.enable = false`,
  `log.retention.bytes`) applies on the next `terraform/kafka` apply.
- Scope `ecs:ExecuteCommand` by condition (cluster, and a tag on the task) on the operator identity,
  once there is one other than the root user (see section 1).
- Importing the app secret version stores its values in Terraform state; keep the state bucket tightly
  scoped.
- Sign images at build time (for example AWS Signer or cosign) and verify the signature before
  `reusable_tag` re-tags one. Today only the image-build role can push and tags are immutable.
- The first deploy after the build-inputs change rebuilds the three web images once, since older
  images carry no `in-<hash>` tag yet.
- Pinned versions need updating by hand: base image digests in the Dockerfiles, the CA bundle
  checksums (AWS adds certificates to the RDS bundle now and then, which fails the build until the
  checksum is updated), the Postgres test image and k6.

**API**
- The next deploy must run the migrate task before the API task moves to `spaceborn_api`;
  `ops/spaceborn.sh deploy` already does (migrate first, then the services).
- Search ranks every nearby listing in one query; rank in two stages (keyword and vector shortlist,
  then full scoring) so cost no longer grows with inventory size. Query embeddings are now cached.
- Handover codes stay in plaintext on purpose: the customer's order page shows the code to read out
  to the rider. They are 4 digits, expire, are customer-only under row-level security and lock after
  a few wrong tries. Hashing them would need the code sent by SMS or email instead.

**Frontends**
- The CSP is a baseline (`frame-ancestors`, `base-uri`, `object-src`, `form-action`). Restricting
  `script-src` and `connect-src` needs nonces for Next's inline scripts (which makes every page
  render per request) and an allow-list for Firebase sign-in and Razorpay checkout. Check both flows
  in a browser on a running stack before shipping it: a wrong policy breaks sign-in or payment.

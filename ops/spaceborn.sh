#!/usr/bin/env bash
# Day-to-day operations for the Spaceborn AWS environment.
#
# Usage: ops/spaceborn.sh <command> [argument]
#
#   bootstrap          Create the Terraform state bucket in the current AWS account (run once per account).
#   up                 Bring a destroyed stack back: re-attach the kept CloudFront distributions (same
#                      URLs as before), terraform apply, build and deploy, then load the demo data.
#   stop               Scale every ECS service to 0, stop RDS and the bastion. The VPC, NAT gateway,
#                      load balancers, MSK and Redis keep running (and billing).
#   start              Start RDS and the bastion, scale the services back up.
#   deploy [tag]       Package the committed code, build the images on CodeBuild, apply Terraform with
#                      the new tag, run migrations, then roll the services. Tag defaults to git-<sha>.
#   migrate            Run database migrations only.
#   seed               Load demo categories, products and three demo stores.
#   demo-orders [EMAIL] Load delivered order history for demo shoppers so recommendations have data.
#                      With EMAIL (an account that has signed in once), that account gets a history too.
#   demo-check         Probe the live stack (health, catalog, route guards), then print the click-through
#                      checklist from ops/DEMO-CHECKLIST.md.
#   grant-admin EMAIL  Give an account admin access.
#   status             Show task counts, the database state and the public URLs.
#   destroy            terraform destroy, keeping the state bucket, ECR images and the two CloudFront
#                      distributions (so the storefront and vendor URLs never change).
#   tunnel [admin|db]  Port-forward the admin panel (8080) or Postgres (5433) over SSM.
#   test               Run the API tests, database integration tests included, on CodeBuild against a
#                      throwaway Postgres. Sends the working tree, so uncommitted changes are tested.
#   loadtest [peak]    Load test the live stack from CodeBuild with k6 (default 300 shoppers, ~11 minutes),
#                      then show how far the API scaled out. Watch it on the dashboard_url output.
#   secrets            Prompt for the Firebase service account file and Razorpay keys and store them in
#                      Secrets Manager. Values are typed into this terminal only and never echoed.
#
# AWS credentials come from AWS_PROFILE, defaulting to aws_profile in terraform/terraform.tfvars.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TF_DIR="$ROOT/terraform"
REGION="${AWS_REGION:-ap-south-1}"
CLUSTER="spaceborn-prod"
DB_INSTANCE="spaceborn-prod-db"
BUILD_PROJECT="spaceborn-build"
# name:desired-count when running. Every service is listed so `stop` really stops all compute.
SERVICES="api:2 worker:2 consumer:1 rider-stream:1 copilot:1 cad-worker:1 storefront:2 vendor-hub:1 admin-panel:1"

# The Session Manager plugin installs outside PATH on Windows.
SSM_BIN="/c/Program Files/Amazon/SessionManagerPlugin/bin"
[[ -d "$SSM_BIN" && ":$PATH:" != *":$SSM_BIN:"* ]] && PATH="$SSM_BIN:$PATH"

if [[ -z "${AWS_PROFILE:-}" && -f "$TF_DIR/terraform.tfvars" ]]; then
  AWS_PROFILE="$(sed -nE 's/^[[:space:]]*aws_profile[[:space:]]*=[[:space:]]*"([^"]+)".*/\1/p' "$TF_DIR/terraform.tfvars" | head -n1)"
  [[ -n "$AWS_PROFILE" ]] && export AWS_PROFILE
fi

info() { printf '\033[36m%s\033[0m\n' "$*"; }
ok() { printf '\033[32m%s\033[0m\n' "$*"; }
warn() { printf '\033[33m%s\033[0m\n' "$*"; }
die() { printf '\033[31m%s\033[0m\n' "$*" >&2; exit 1; }

usage() { sed -n '2,31p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit "${1:-0}"; }

aws_() { aws --region "$REGION" "$@"; }
tf() { terraform -chdir="$TF_DIR" "$@"; }
tf_output() { tf output -raw "$1" 2>/dev/null || true; }

account_id() { aws_ sts get-caller-identity --query Account --output text; }
state_bucket() { echo "spaceborn-tfstate-$(account_id)"; }

# The backend bucket is per account, so it is passed at init time instead of being hard-coded.
tf_init() {
  tf init -input=false -reconfigure -backend-config="bucket=$(state_bucket)" >/dev/null
}

# shellcheck source=cloudfront-keep.sh
source "$ROOT/ops/cloudfront-keep.sh"

json_escape() {
  local s="$1"
  s="${s//\\/\\\\}"
  s="${s//\"/\\\"}"
  printf '%s' "$s"
}

network_configuration() {
  local subnets sg
  subnets="$(aws_ ec2 describe-subnets --filters 'Name=tag:Tier,Values=app' --query 'Subnets[].SubnetId' --output text | tr -s '[:space:]' ',')"
  subnets="${subnets%,}"
  sg="$(aws_ ec2 describe-security-groups --filters "Name=group-name,Values=$CLUSTER-api" --query 'SecurityGroups[0].GroupId' --output text)"
  echo "awsvpcConfiguration={subnets=[$subnets],securityGroups=[$sg],assignPublicIp=DISABLED}"
}

bastion_id() {
  aws_ ec2 describe-instances \
    --filters "Name=tag:Name,Values=$CLUSTER-bastion" 'Name=instance-state-name,Values=pending,running,stopping,stopped' \
    --query 'sort_by(Reservations[].Instances[], &LaunchTime)[-1].InstanceId' --output text
}

# Runs a one-off task on the API image and waits for it to exit.
# Usage: one_off_task "<label>" "<KEY=VALUE env, or empty>" command args...
one_off_task() {
  local label="$1" env_pair="$2"
  shift 2
  local cmd="" env="" arg overrides arn exit_code
  for arg in "$@"; do cmd+="${cmd:+,}\"$(json_escape "$arg")\""; done
  local pair
  for pair in $env_pair; do
    env+="${env:+,}{\"name\":\"$(json_escape "${pair%%=*}")\",\"value\":\"$(json_escape "${pair#*=}")\"}"
  done
  # Passed inline rather than as file://: the Windows AWS CLI cannot read Git Bash's /tmp paths.
  overrides="$(printf '{"containerOverrides":[{"name":"migrate","command":[%s],"environment":[%s]}]}' "$cmd" "$env")"

  info "$label ..."
  arn="$(aws_ ecs run-task --cluster "$CLUSTER" --launch-type FARGATE     --task-definition "$CLUSTER-migrate" --network-configuration "$(network_configuration)"     --overrides "$overrides" --query 'tasks[0].taskArn' --output text)"
  aws_ ecs wait tasks-stopped --cluster "$CLUSTER" --tasks "$arn"
  exit_code="$(aws_ ecs describe-tasks --cluster "$CLUSTER" --tasks "$arn" --query 'tasks[0].containers[0].exitCode' --output text)"
  [[ "$exit_code" == "0" ]] || die "$label failed (exit $exit_code). Logs: aws logs tail /ecs/$CLUSTER/migrate --region $REGION"
  ok "$label done."
}

scale_services() {
  local mode="$1" entry name count
  for entry in $SERVICES; do
    name="${entry%%:*}"
    count=0
    [[ "$mode" == "up" ]] && count="${entry##*:}"
    aws_ ecs update-service --cluster "$CLUSTER" --service "$name" --desired-count "$count" \
      --query 'service.serviceName' --output text >/dev/null
    echo "  $name -> $count"
  done
}

open_url() {
  if command -v xdg-open >/dev/null; then xdg-open "$1"
  elif command -v open >/dev/null; then open "$1"
  elif command -v cmd.exe >/dev/null; then cmd.exe /c start "" "$1"
  fi
}

cmd_bootstrap() {
  local bucket
  bucket="$(state_bucket)"
  if aws_ s3api head-bucket --bucket "$bucket" 2>/dev/null; then
    ok "State bucket $bucket already exists."
    return
  fi
  info "Creating Terraform state bucket $bucket"
  aws_ s3api create-bucket --bucket "$bucket" --create-bucket-configuration "LocationConstraint=$REGION" >/dev/null
  aws_ s3api put-bucket-versioning --bucket "$bucket" --versioning-configuration Status=Enabled
  aws_ s3api put-bucket-encryption --bucket "$bucket" \
    --server-side-encryption-configuration '{"Rules":[{"ApplyServerSideEncryptionByDefault":{"SSEAlgorithm":"AES256"}}]}'
  aws_ s3api put-public-access-block --bucket "$bucket" \
    --public-access-block-configuration BlockPublicAcls=true,IgnorePublicAcls=true,BlockPublicPolicy=true,RestrictPublicBuckets=true
  ok "Created $bucket (versioned, encrypted, private)."
}

cmd_up() {
  tf_init
  info "Re-attaching the kept CloudFront distributions"
  adopt_cloudfront
  info "Creating the stack (MSK takes 20-30 minutes, RDS about 10)"
  tf apply -auto-approve -input=false
  cmd_deploy ""
  cmd_seed
  cmd_demo_orders ""
  echo
  ok "Storefront: $(tf_output storefront_url)"
  ok "Vendor hub: $(tf_output vendor_url)"
}

cmd_stop() {
  info "Scaling services to zero"
  scale_services down
  info "Stopping RDS (AWS restarts it automatically after 7 days)"
  aws_ rds stop-db-instance --db-instance-identifier "$DB_INSTANCE" --query 'DBInstance.DBInstanceStatus' --output text >/dev/null 2>&1 ||
    warn "  RDS already stopped or stopping"
  local bastion
  bastion="$(bastion_id)"
  if [[ -n "$bastion" && "$bastion" != "None" ]]; then
    aws_ ec2 stop-instances --instance-ids "$bastion" >/dev/null
    echo "  bastion $bastion stopping"
  fi
  echo
  warn "Parked. The NAT gateway, load balancers, MSK and Redis cannot be paused and keep billing."
  warn "Run 'ops/spaceborn.sh destroy' to stop paying for those too."
}

cmd_start() {
  info "Starting RDS"
  aws_ rds start-db-instance --db-instance-identifier "$DB_INSTANCE" --query 'DBInstance.DBInstanceStatus' --output text >/dev/null 2>&1 ||
    warn "  RDS already available"
  local bastion
  bastion="$(bastion_id)"
  [[ -n "$bastion" && "$bastion" != "None" ]] && aws_ ec2 start-instances --instance-ids "$bastion" >/dev/null
  info "Waiting for the database to accept connections"
  aws_ rds wait db-instance-available --db-instance-identifier "$DB_INSTANCE"
  info "Scaling services up"
  scale_services up
  echo
  ok "Storefront: http://$(tf_output public_url)"
}

cmd_test() {
  local zip build_bucket build_id status stream
  build_bucket="spaceborn-build-$(account_id)"
  info "Packaging the working tree"
  zip="$(mktemp -u).zip"
  # Tracked and new files, without anything .gitignore excludes (node_modules, .env, build output).
  (cd "$ROOT" && git ls-files -co --exclude-standard -z | python -c "
import sys, zipfile
with zipfile.ZipFile(sys.argv[1], 'w', zipfile.ZIP_DEFLATED) as z:
    for name in sys.stdin.buffer.read().decode().split('\0'):
        if name:
            try: z.write(name)
            except FileNotFoundError: pass
" "$zip")
  aws_ s3 cp "$zip" "s3://$build_bucket/src-test.zip" --only-show-errors
  rm -f "$zip"

  info "Running the tests on CodeBuild"
  build_id="$(aws_ codebuild start-build --project-name "$BUILD_PROJECT"     --source-location-override "$build_bucket/src-test.zip" --buildspec-override ops/buildspec-test.yml     --query 'build.id' --output text)"
  while :; do
    sleep 20
    status="$(aws_ codebuild batch-get-builds --ids "$build_id" --query 'builds[0].buildStatus' --output text)"
    echo "  $status"
    [[ "$status" == "IN_PROGRESS" ]] || break
  done
  stream="$(aws_ codebuild batch-get-builds --ids "$build_id" --query 'builds[0].logs.streamName' --output text)"
  PYTHONUTF8=1 MSYS_NO_PATHCONV=1 aws_ logs get-log-events --start-from-head --log-group-name "/aws/codebuild/$BUILD_PROJECT" --log-stream-name "$stream"     --query 'events[].message' --output text | tr '	' '
' | grep -aE 'Test Files|Tests |FAIL|✓ test|× |error TS' | tail -40
  [[ "$status" == "SUCCEEDED" ]] || die "Tests $status. Full log: aws logs tail /aws/codebuild/$BUILD_PROJECT --log-stream-names $stream --region $REGION"
  ok "All tests passed"
}

cmd_loadtest() {
  local peak="${1:-300}" base build_bucket zip build_id status stream before after
  [[ "$peak" =~ ^[0-9]+$ ]] || die "Usage: ops/spaceborn.sh loadtest [peak-shoppers]"
  base="$(tf_output storefront_url)"
  [[ -n "$base" ]] || die "No storefront_url output: is the stack up?"
  build_bucket="spaceborn-build-$(account_id)"
  before="$(aws_ ecs describe-services --cluster "$CLUSTER" --services api --query 'services[0].desiredCount' --output text)"

  zip="$(mktemp -u).zip"
  (cd "$ROOT" && python -c "
import sys, zipfile
with zipfile.ZipFile(sys.argv[1], 'w', zipfile.ZIP_DEFLATED) as z:
    for name in ('ops/buildspec-loadtest.yml', 'ops/loadtest/shop.js'): z.write(name)
" "$zip")
  aws_ s3 cp "$zip" "s3://$build_bucket/src-loadtest.zip" --only-show-errors
  rm -f "$zip"

  info "Load testing $base with up to $peak shoppers (about 11 minutes). Dashboard: $(tf_output dashboard_url)"
  build_id="$(aws_ codebuild start-build --project-name "$BUILD_PROJECT" \
    --source-location-override "$build_bucket/src-loadtest.zip" --buildspec-override ops/buildspec-loadtest.yml \
    --environment-variables-override "name=BASE_URL,value=$base,type=PLAINTEXT" "name=PEAK_VUS,value=$peak,type=PLAINTEXT" \
    --query 'build.id' --output text)"
  while :; do
    sleep 30
    status="$(aws_ codebuild batch-get-builds --ids "$build_id" --query 'builds[0].buildStatus' --output text)"
    after="$(aws_ ecs describe-services --cluster "$CLUSTER" --services api --query 'services[0].desiredCount' --output text)"
    echo "  $status  (API tasks: $after)"
    [[ "$status" == "IN_PROGRESS" ]] || break
  done
  stream="$(aws_ codebuild batch-get-builds --ids "$build_id" --query 'builds[0].logs.streamName' --output text)"
  PYTHONUTF8=1 MSYS_NO_PATHCONV=1 aws_ logs get-log-events --start-from-head --log-group-name "/aws/codebuild/$BUILD_PROJECT" --log-stream-name "$stream" \
    --query 'events[].message' --output text | tr '\t' '\n' | grep -aE 'http_req_duration|http_req_failed|http_reqs|iterations|vus_max|product_page_ms|checks|✓|✗' | tail -30
  echo
  ok "API tasks: $before before the test, $after at the end (scale-in follows over the next minutes)."
  [[ "$status" == "SUCCEEDED" ]] || die "Load test $status: a threshold failed or k6 errored. Full log: aws logs tail /aws/codebuild/$BUILD_PROJECT --log-stream-names $stream --region $REGION"
  ok "Thresholds held: under 1% errors, p95 under 800 ms, p99 under 2 s."
}

cmd_deploy() {
  local tag="${1:-}" zip build_bucket vendor_url build_id status stream entry
  [[ -n "$tag" ]] || tag="git-$(git -C "$ROOT" rev-parse --short HEAD)"
  if [[ -n "$(git -C "$ROOT" status --porcelain)" ]]; then
    warn "Uncommitted changes are not deployed: the build uses the last commit only."
  fi
  build_bucket="spaceborn-build-$(account_id)"

  info "Packaging the last commit"
  zip="$(mktemp -u).zip"
  git -C "$ROOT" archive --format=zip -o "$zip" HEAD
  aws_ s3 cp "$zip" "s3://$build_bucket/src.zip" --only-show-errors
  rm -f "$zip"

  # The vendor hub URL is inlined into the storefront at build time.
  vendor_url="$(tf_output vendor_url)"
  info "Building images on CodeBuild as $tag (vendor hub: $vendor_url)"
  build_id="$(aws_ codebuild start-build --project-name "$BUILD_PROJECT" \
    --environment-variables-override "name=IMAGE_TAG,value=$tag,type=PLAINTEXT" "name=NEXT_PUBLIC_VENDOR_HUB_URL,value=$vendor_url,type=PLAINTEXT" \
    --query 'build.id' --output text)"
  while :; do
    sleep 20
    status="$(aws_ codebuild batch-get-builds --ids "$build_id" --query 'builds[0].buildStatus' --output text)"
    echo "  $status"
    [[ "$status" == "IN_PROGRESS" ]] || break
  done
  if [[ "$status" != "SUCCEEDED" ]]; then
    stream="$(aws_ codebuild batch-get-builds --ids "$build_id" --query 'builds[0].logs.streamName' --output text)"
    die "Build $status. Logs: aws logs tail /aws/codebuild/$BUILD_PROJECT --log-stream-names $stream --region $REGION"
  fi

  info "Pointing the task definitions at $tag"
  tf_init
  adopt_cloudfront
  tf apply -auto-approve -input=false -var "image_tag=$tag"

  one_off_task "Running migrations" "" node dist/db/migrate.js

  info "Rolling the services"
  for entry in $SERVICES; do
    aws_ ecs update-service --cluster "$CLUSTER" --service "${entry%%:*}" --force-new-deployment \
      --query 'service.serviceName' --output text >/dev/null
    echo "  ${entry%%:*}"
  done
  echo
  ok "Deployed $tag. Storefront: http://$(tf_output public_url)"
}

cmd_migrate() { one_off_task "Running migrations" "" node dist/db/migrate.js; }

cmd_seed() { one_off_task "Seeding demo data" "FORCE_SEED=true" node dist/db/seed.js; }

cmd_demo_orders() {
  local email="${1:-}"
  [[ "$email" != *" "* ]] || die "EMAIL must not contain spaces"
  one_off_task "Seeding demo order history" "FORCE_SEED=true${email:+ DEMO_EMAIL=$email}" node dist/db/seed-demo-orders.js
}

# Automated half of the pre-demo checklist; the rest is clicking through ops/DEMO-CHECKLIST.md.
cmd_demo_check() {
  local base failed=0 code body
  base="$(tf_output storefront_url)"
  [[ -n "$base" ]] || die "No storefront_url output: is the stack up?"
  probe() {
    local label="$1" want="$2" url="$3"
    code="$(curl -s -o /dev/null -w '%{http_code}' --max-time 15 "$url" || echo 000)"
    if [[ "$code" == "$want" ]]; then ok "  ok    $label ($code)"; else warn "  FAIL  $label: got $code, want $want"; failed=1; fi
  }
  info "Services"
  cmd_status
  info "Probing $base"
  probe "API health" 200 "$base/v1/health"
  probe "Storefront home page" 200 "$base/"
  probe "Catalog near the Kanpur demo store" 200 "$base/v1/catalog/products?lat=26.4499&lng=80.3319&limit=5"
  probe "Recommendations refuse anonymous callers" 401 "$base/v1/me/recommendations?lat=26.4499&lng=80.3319"
  probe "Admin API blocked at the public ALB" 403 "$base/v1/admin/stores"
  probe "Plain HTTP redirects to HTTPS" 301 "http://${base#https://}/"
  body="$(curl -s --max-time 15 "$base/v1/catalog/products?lat=26.4499&lng=80.3319&limit=5" || true)"
  if [[ "$body" == *'"id"'* ]]; then ok "  ok    Catalog returns products"; else warn "  FAIL  Catalog is empty: run seed"; failed=1; fi
  echo
  sed -n '/^## Click through/,$p' "$ROOT/ops/DEMO-CHECKLIST.md"
  [[ "$failed" == 0 ]] || die "Some automated checks failed; fix them before the demo."
  ok "Automated checks passed. Work through the list above by hand."
}

cmd_grant_admin() {
  [[ -n "${1:-}" ]] || die "Usage: ops/spaceborn.sh grant-admin user@example.com"
  one_off_task "Granting admin role to $1" "" node dist/scripts/grant-admin.js "$1"
}

cmd_status() {
  local names=() entry
  for entry in $SERVICES; do names+=("${entry%%:*}"); done
  aws_ ecs describe-services --cluster "$CLUSTER" --services "${names[@]}" \
    --query 'services[].{name:serviceName,desired:desiredCount,running:runningCount}' --output table
  echo "database  : $(aws_ rds describe-db-instances --db-instance-identifier "$DB_INSTANCE" --query 'DBInstances[0].DBInstanceStatus' --output text)"
  echo "storefront: http://$(tf_output public_url)"
  echo "vendor    : $(tf_output vendor_url)"
  echo "admin     : $(tf_output admin_internal_url) (SSM tunnel only)"
}

cmd_destroy() {
  printf '\033[31m%s\033[0m\n' "This deletes the VPC, load balancers, NAT gateway, RDS, MSK, Redis and all ECS services."
  warn "The Terraform state bucket, the ECR images and the two CloudFront distributions are kept."
  local answer
  read -r -p "Type the word destroy to continue: " answer
  [[ "$answer" == "destroy" ]] || { echo "Cancelled."; return; }
  tf_init
  release_cloudfront
  tf destroy -auto-approve -input=false
}

cmd_tunnel() {
  local target="${1:-admin}" bastion state host remote_port local_port
  [[ "$target" == "admin" || "$target" == "db" ]] || die "Usage: ops/spaceborn.sh tunnel [admin|db]"
  bastion="$(bastion_id)"
  [[ -n "$bastion" && "$bastion" != "None" ]] || die "No bastion instance found."

  state="$(aws_ ec2 describe-instances --instance-ids "$bastion" --query 'Reservations[0].Instances[0].State.Name' --output text)"
  if [[ "$state" != "running" ]]; then
    warn "Bastion $bastion is $state. Starting it..."
    aws_ ec2 start-instances --instance-ids "$bastion" >/dev/null
    aws_ ec2 wait instance-running --instance-ids "$bastion"
    info "Waiting for the SSM agent to connect..."
    sleep 25
  fi

  if [[ "$target" == "admin" ]]; then
    host="$(tf_output admin_internal_url)"; remote_port=80; local_port=8080
    ok "Admin panel will be at http://localhost:$local_port (Ctrl+C closes the tunnel)"
    (sleep 6 && open_url "http://localhost:$local_port") >/dev/null 2>&1 &
  else
    host="$(tf_output db_endpoint)"; remote_port=5432; local_port=5433
    ok "Postgres will be at localhost:$local_port"
    warn "Credentials: aws secretsmanager get-secret-value --secret-id \$(terraform -chdir=terraform output -raw db_master_secret_arn)"
  fi

  aws_ ssm start-session --target "$bastion" \
    --document-name AWS-StartPortForwardingSessionToRemoteHost \
    --parameters "host=$host,portNumber=$remote_port,localPortNumber=$local_port"
}

cmd_secrets() {
  local sa_file key_id key_secret webhook_secret payload
  sa_file="${1:-}"
  [[ -n "$sa_file" ]] || read -r -p "Path to the Firebase service account JSON file: " sa_file
  sa_file="${sa_file//\"/}"
  [[ -f "$sa_file" ]] || die "File not found: $sa_file"
  echo "Paste the Razorpay Key Id (rzp_test_...) and press Enter:"; read -r key_id
  echo "Paste the Razorpay Key Secret and press Enter (it stays hidden):"; read -r -s key_secret; echo
  echo "Razorpay webhook secret, or just press Enter to generate one:"; read -r -s webhook_secret; echo
  if [[ -z "$webhook_secret" && -n "$key_id" ]]; then
    webhook_secret="$(python -c 'import secrets; print(secrets.token_urlsafe(32))')"
    warn "Generated a webhook secret. Paste it into Razorpay > Webhooks when you add the webhook:"
    echo "  $webhook_secret"
  fi
  if [[ -z "$key_id" ]]; then
    warn "No Razorpay key: storing placeholders. Set payments_mock = true in terraform.tfvars until real keys are added."
    key_id="REPLACE_ME"; key_secret="REPLACE_ME"; webhook_secret="REPLACE_ME"
  fi
  [[ "$key_id" == REPLACE_ME || ( "$key_id" == rzp_* && -n "$key_secret" ) ]] || die "Razorpay Key Id must start with rzp_ and the secret cannot be empty."
  payload="$(SA_FILE="$sa_file" KEY_ID="$key_id" KEY_SECRET="$key_secret" WEBHOOK="$webhook_secret" python -c '
import json, os
sa = json.load(open(os.environ["SA_FILE"], encoding="utf-8"))
assert sa.get("type") == "service_account", "not a service account file"
print(json.dumps({
  "FIREBASE_SERVICE_ACCOUNT_JSON": json.dumps(sa),
  "RAZORPAY_KEY_ID": os.environ["KEY_ID"],
  "RAZORPAY_KEY_SECRET": os.environ["KEY_SECRET"],
  "RAZORPAY_WEBHOOK_SECRET": os.environ["WEBHOOK"],
}))')"
  aws_ secretsmanager put-secret-value --secret-id "$CLUSTER/app" --secret-string "$payload" --query VersionId --output text >/dev/null
  ok "Stored in $CLUSTER/app. You can delete $sa_file now."
}

case "${1:-}" in
  bootstrap) cmd_bootstrap ;;
  up) cmd_up ;;
  stop) cmd_stop ;;
  start) cmd_start ;;
  deploy) cmd_deploy "${2:-}" ;;
  migrate) cmd_migrate ;;
  seed) cmd_seed ;;
  demo-orders) cmd_demo_orders "${2:-}" ;;
  demo-check) cmd_demo_check ;;
  grant-admin) cmd_grant_admin "${2:-}" ;;
  status) cmd_status ;;
  destroy) cmd_destroy ;;
  tunnel) cmd_tunnel "${2:-admin}" ;;
  secrets) cmd_secrets "${2:-}" ;;
  test) cmd_test ;;
  loadtest) cmd_loadtest "${2:-}" ;;
  -h | --help | help) usage 0 ;;
  *) usage 1 ;;
esac

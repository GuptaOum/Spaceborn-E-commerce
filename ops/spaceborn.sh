#!/usr/bin/env bash
# Day-to-day operations for the Spaceborn AWS environment.
#
# Usage: ops/spaceborn.sh <command> [argument]
#
#   bootstrap          Create the Terraform state bucket in the current AWS account (run once per account).
#   up [--demo|--full] Bring a destroyed stack back. Kafka (MSK, 20-30 min) is created in the background
#                      while the rest comes up; images unchanged since an earlier build are re-tagged
#                      instead of rebuilt. The site works in about 15-18 minutes; live alerts, rider
#                      tracking and trending join when Kafka is ready (events wait in the outbox).
#                      --demo: single-AZ database and Redis, one NAT gateway (cheaper, a bit faster).
#                      --full: back to terraform.tfvars (Multi-AZ). Without a flag the last choice stays.
#   kafka-attach       Create or update Kafka, give the services its brokers, start the consumers.
#   stop               Scale every ECS service to 0, stop RDS and the bastion. The VPC, NAT gateway,
#                      load balancers, MSK and Redis keep running (and billing).
#   start              Start RDS and the bastion, scale the services back up.
#   deploy [tag]       Build the images whose code changed on CodeBuild (re-tag the rest), run migrations
#                      with the new tag, apply Terraform, then roll the services. Tag defaults to git-<sha>.
#                      FULL_REBUILD=1 rebuilds all six (for example after changing the domain).
#                      The storefront and API go blue-green. If ECS undoes any service, the rest are put
#                      back on the previous release too.
#   rollback [tag]     Put every service back on the previous release (or on tag): no build and no
#                      migrations, the database keeps its newer schema. Stops a release still under way.
#   migrate            Run database migrations only.
#   seed               Load demo categories, products and three demo stores.
#   demo-orders [EMAIL] Load delivered order history for demo shoppers so recommendations have data.
#                      With EMAIL (an account that has signed in once), that account gets a history too.
#   demo-check         Probe the live stack (health, catalog, route guards), then print the click-through
#                      checklist from ops/DEMO-CHECKLIST.md.
#   grant-admin EMAIL  Give an account admin access.
#   status             Show task counts, the database state and the public URLs.
#   destroy [--yes]    terraform destroy (main stack and Kafka together), keeping the state bucket, ECR
#                      images and the two CloudFront distributions (so the URLs never change).
#                      Deleted secrets are restored by the next up. --yes skips the confirmation.
#   tunnel [admin|db]  Port-forward the admin panel (8080) or Postgres (5433) over SSM.
#   test               Run the API tests, database integration tests included, on CodeBuild against a
#                      throwaway Postgres. Sends the working tree, so uncommitted changes are tested.
#   loadtest [peak]    Load test the live stack from CodeBuild with k6 (default 300 shoppers, ~11 minutes),
#                      then show how far the API scaled out. Watch it on the dashboard_url output.
#   secrets            Prompt for the Firebase service account file and Razorpay keys and store them in
#                      Secrets Manager. Values are typed into this terminal only and never echoed.
#   gemini-key         Prompt for the Gemini API key the shopping assistant uses and store it the same way.
#                      Works while the stack is down; a running assistant restarts on the new key.
#
# AWS credentials come from AWS_PROFILE, defaulting to aws_profile in terraform/terraform.tfvars.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TF_DIR="$ROOT/terraform"
REGION="${AWS_REGION:-ap-south-1}"
CLUSTER="spaceborn-prod"
DB_INSTANCE="spaceborn-prod-db"
BUILD_PROJECT="spaceborn-build"
# Tests and load tests: a project whose role cannot push images (terraform/codebuild.tf).
CHECK_PROJECT="spaceborn-checks"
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

usage() { awk 'NR > 1 && /^#/ { sub(/^# ?/, ""); print; next } NR > 1 { exit }' "${BASH_SOURCE[0]}"; exit "${1:-0}"; }

aws_() { aws --region "$REGION" "$@"; }
tf() { terraform -chdir="$TF_DIR" "$@"; }
tf_output() { tf output -raw "$1" 2>/dev/null || true; }

# A path the AWS CLI can open: on Git Bash it is a Windows program and needs C:/..., not /tmp/...
native_path() { if command -v cygpath >/dev/null 2>&1; then cygpath -m "$1"; else echo "$1"; fi; }

# The checks project, or the image-build project on a stack that has not created it yet.
check_project() {
  if aws_ codebuild batch-get-projects --names "$CHECK_PROJECT" --query 'projects[0].name' --output text 2>/dev/null | grep -qx "$CHECK_PROJECT"; then
    echo "$CHECK_PROJECT"
  else
    warn "No $CHECK_PROJECT project yet (apply terraform/codebuild.tf); using $BUILD_PROJECT, which can push images." >&2
    echo "$BUILD_PROJECT"
  fi
}

account_id() { aws_ sts get-caller-identity --query Account --output text; }
state_bucket() { echo "spaceborn-tfstate-$(account_id)"; }

# The backend bucket is per account, so it is passed at init time instead of being hard-coded.
tf_init() {
  tf init -input=false -reconfigure -backend-config="bucket=$(state_bucket)" >/dev/null
}

# Kafka (Amazon MSK) has its own small state so it can be created alongside the main stack.
KAFKA_DIR="$TF_DIR/kafka"
kf() { terraform -chdir="$KAFKA_DIR" "$@"; }
kafka_init() {
  kf init -input=false -reconfigure -backend-config="bucket=$(state_bucket)" >/dev/null
}
# The live cluster's IAM brokers, or nothing when the Kafka stack is not up. Needs kafka_init.
kafka_brokers() {
  local brokers
  brokers="$(kf output -raw bootstrap_brokers_sasl_iam 2>/dev/null || true)"
  [[ "$brokers" == *"No outputs"* || "$brokers" == *"Warning"* ]] && brokers=""
  printf '%s' "$brokers"
}

# Values this script manages live in terraform/ops.auto.tfvars (gitignored). Terraform loads it on
# every run, so even a plain `terraform apply` keeps the deployed image tag, the Kafka brokers and
# the demo profile.
OPS_TFVARS="$TF_DIR/ops.auto.tfvars"
unset_tfvar() {
  [[ -f "$OPS_TFVARS" ]] || return 0
  local rest
  rest="$(grep -v "^$1 = " "$OPS_TFVARS" || true)"
  if [[ -n "$rest" ]]; then printf '%s\n' "$rest" >"$OPS_TFVARS"; else rm -f "$OPS_TFVARS"; fi
}
set_tfvar() {
  unset_tfvar "$1"
  printf '%s = %s\n' "$1" "$2" >>"$OPS_TFVARS"
}
kafka_attached() { [[ -f "$OPS_TFVARS" ]] && grep -q '^kafka_bootstrap = ' "$OPS_TFVARS"; }

copilot_on_agentcore() {
  grep -qsE '^[[:space:]]*copilot_host[[:space:]]*=[[:space:]]*"agentcore"' "$TF_DIR/terraform.tfvars" "$OPS_TFVARS"
}

head_tag() { echo "git-$(git -C "$ROOT" rev-parse --short HEAD)"; }

# repository:source folder. The Node images also copy the root lockfile and packages/web-core.
IMAGES="api:services/api copilot:services/copilot cad-worker:services/cad-worker storefront:apps/customer-storefront vendor-hub:apps/vendor-hub admin-panel:apps/admin-panel"
image_paths() {
  case "$1" in
    copilot | cad-worker) echo "$2" ;;
    *) echo "$2 package.json package-lock.json packages/web-core" ;;
  esac
}

image_exists() {
  aws_ ecr describe-images --repository-name "spaceborn/$1" --image-ids "imageTag=$2" >/dev/null 2>&1
}

is_web_image() {
  case "$1" in storefront | vendor-hub | admin-panel) return 0 ;; *) return 1 ;; esac
}

# A short hash of what a Next.js image inlines besides its files: the NEXT_PUBLIC_* values the build
# project passes (Firebase web config) and the vendor hub URL, which follows domain_name. Changing
# any of them changes the hash, so an image built with the old values is not reused.
web_inputs_hash() {
  local vendor_url="$1" env
  env="$(aws_ codebuild batch-get-projects --names "$BUILD_PROJECT" \
    --query 'projects[0].environment.environmentVariables[?starts_with(name, `NEXT_PUBLIC_`)].[name, value]' \
    --output text | sort)"
  printf '%s\nNEXT_PUBLIC_VENDOR_HUB_URL\t%s\n' "$env" "$vendor_url" | sha256sum | cut -c1-12
}

# True when image $1:$2 carries a valid signature from the image build (buildspec.yml post_build):
# the build bucket holds a KMS signature of "spaceborn/<repo>@<digest>" and KMS confirms it. An image
# pushed any other way, or before signing existed, fails and is rebuilt instead of reused.
verify_image() {
  local repo="$1" tag="$2" digest dir valid
  digest="$(aws_ ecr describe-images --repository-name "spaceborn/$repo" --image-ids "imageTag=$tag" \
    --query 'imageDetails[0].imageDigest' --output text 2>/dev/null)" || return 1
  [[ "$digest" == sha256:* ]] || return 1
  dir="$(mktemp -d)"
  printf 'spaceborn/%s@%s' "$repo" "$digest" >"$dir/message"
  if aws_ s3 cp "s3://spaceborn-build-$(account_id)/signatures/$repo/${digest#sha256:}.sig" "$(native_path "$dir/signature")" \
    --only-show-errors 2>/dev/null; then
    valid="$(aws_ kms verify --key-id "alias/$CLUSTER-image-signing" --message-type RAW --signing-algorithm ECDSA_SHA_256 \
      --message "fileb://$(native_path "$dir/message")" --signature "fileb://$(native_path "$dir/signature")" \
      --query SignatureValid --output text 2>/dev/null || true)"
  fi
  rm -rf "$dir"
  [[ "${valid:-}" == "True" ]]
}

# The newest git-<sha> image of a repository built from a commit whose files for that image are the
# same as HEAD's and that carries the build's signature, so it can be reused as is. With a third
# argument, only an image that also carries an
# in-<hash>-<sha> tag for those build inputs qualifies (web images, see web_inputs_hash).
reusable_tag() {
  local repo="$1" paths="$2" inputs="${3:-}" line t sha
  for line in $(aws_ ecr describe-images --repository-name "spaceborn/$repo" \
    --query 'sort_by(imageDetails[?imageTags], &imagePushedAt)[].join(`,`, imageTags)' --output text 2>/dev/null | tr '\t' '\n' | tac); do
    t="$(tr ',' '\n' <<<"$line" | grep -m1 '^git-')" || continue
    [[ -z "$inputs" || ",$line," == *",in-$inputs-"* ]] || continue
    sha="${t#git-}"
    git -C "$ROOT" cat-file -e "$sha^{commit}" 2>/dev/null || continue
    # shellcheck disable=SC2086
    if git -C "$ROOT" diff --quiet "$sha" HEAD -- $paths; then
      # Same files, but only an image this project's build signed is reused.
      if verify_image "$repo" "$t"; then
        echo "$t"
        return
      fi
      warn "$repo:$t has no valid build signature; not reusing it." >&2
    fi
  done
}

# Records the build inputs on web images tagged $tag, once they exist (see reusable_tag).
INPUT_TAGS=""
tag_build_inputs() {
  local entry repo tag
  for entry in $INPUT_TAGS; do
    repo="${entry%%:*}"
    tag="${entry#*:}"
    image_exists "$repo" "$tag" || continue
    image_exists "$repo" "in-$WEB_INPUTS-${tag#git-}" || retag_image "$repo" "$tag" "in-$WEB_INPUTS-${tag#git-}"
  done
  INPUT_TAGS=""
}

# Adds a tag to an existing image without pulling or pushing layers (seconds, not minutes).
retag_image() {
  local repo="$1" from="$2" to="$3" manifest media
  manifest="$(aws_ ecr batch-get-image --repository-name "spaceborn/$repo" --image-ids "imageTag=$from" --query 'images[0].imageManifest' --output text)"
  media="$(aws_ ecr batch-get-image --repository-name "spaceborn/$repo" --image-ids "imageTag=$from" --query 'images[0].imageManifestMediaType' --output text)"
  aws_ ecr put-image --repository-name "spaceborn/$repo" --image-tag "$to" \
    --image-manifest "$manifest" --image-manifest-media-type "$media" >/dev/null
}

vendor_hub_url() {
  local url domain
  url="$(tf_output vendor_url)"
  if [[ -z "$url" ]]; then
    domain="$(sed -nE 's/^[[:space:]]*domain_name[[:space:]]*=[[:space:]]*"([^"]+)".*/\1/p' "$TF_DIR/terraform.tfvars" | head -n1)"
    [[ -n "$domain" ]] && url="https://vendor.$domain"
  fi
  [[ -n "$url" ]] || die "Cannot tell the vendor hub URL (no Terraform output and no domain_name)."
  echo "$url"
}

# Gets every image to tag $1: already there, re-tagged from an unchanged earlier build, or built on
# CodeBuild. Sets BUILD_ID to the started build (empty when nothing needs building); it does not wait.
BUILD_ID=""
WEB_INPUTS=""
prepare_images() {
  local tag="$1" entry repo dir from build="" zip build_bucket vendor_url inputs
  BUILD_ID=""
  INPUT_TAGS=""
  # The vendor hub URL is inlined into the storefront at build time.
  vendor_url="$(vendor_hub_url)"
  WEB_INPUTS="$(web_inputs_hash "$vendor_url")"
  for entry in $IMAGES; do
    repo="${entry%%:*}"
    dir="${entry#*:}"
    inputs=""
    if is_web_image "$repo"; then
      inputs="$WEB_INPUTS"
      INPUT_TAGS+="${INPUT_TAGS:+ }$repo:$tag"
    fi
    if image_exists "$repo" "$tag"; then
      echo "  $repo: $tag already built"
      continue
    fi
    from=""
    [[ "${FULL_REBUILD:-}" == 1 ]] || from="$(reusable_tag "$repo" "$(image_paths "$repo" "$dir")" "$inputs")"
    if [[ -n "$from" ]]; then
      retag_image "$repo" "$from" "$tag"
      echo "  $repo: unchanged since $from, re-tagged"
    else
      build+="${build:+ }$repo"
    fi
  done
  if [[ -z "$build" ]]; then
    tag_build_inputs
    return 0
  fi

  if [[ -n "$(git -C "$ROOT" status --porcelain)" ]]; then
    warn "Uncommitted changes are not deployed: the build uses the last commit only."
  fi
  build_bucket="spaceborn-build-$(account_id)"
  zip="$(mktemp -u).zip"
  git -C "$ROOT" archive --format=zip -o "$zip" HEAD
  aws_ s3 cp "$zip" "s3://$build_bucket/src.zip" --only-show-errors
  rm -f "$zip"
  info "Building $build on CodeBuild as $tag (vendor hub: $vendor_url)"
  BUILD_ID="$(aws_ codebuild start-build --project-name "$BUILD_PROJECT" \
    --environment-variables-override "name=IMAGE_TAG,value=$tag,type=PLAINTEXT" \
    "name=NEXT_PUBLIC_VENDOR_HUB_URL,value=$vendor_url,type=PLAINTEXT" "name=BUILD_ONLY,value=$build,type=PLAINTEXT" \
    --query 'build.id' --output text)"
}

wait_build() {
  local build_id="$1" status stream
  while :; do
    sleep 20
    status="$(aws_ codebuild batch-get-builds --ids "$build_id" --query 'builds[0].buildStatus' --output text)"
    echo "  build $status"
    [[ "$status" == "IN_PROGRESS" ]] || break
  done
  if [[ "$status" != "SUCCEEDED" ]]; then
    stream="$(aws_ codebuild batch-get-builds --ids "$build_id" --query 'builds[0].logs.streamName' --output text)"
    die "Build $status. Logs: aws logs tail /aws/codebuild/$BUILD_PROJECT --log-stream-names $stream --region $REGION"
  fi
  tag_build_inputs
}

# $SERVICES without the copilot when it runs on Bedrock AgentCore (copilot_host), where ECS has no such service.
ecs_services() {
  local entry status
  for entry in $SERVICES; do
    if [[ "${entry%%:*}" == copilot ]]; then
      status="$(aws_ ecs describe-services --cluster "$CLUSTER" --services copilot --query 'services[0].status' --output text 2>/dev/null || true)"
      [[ "$status" == ACTIVE ]] || continue
    fi
    echo "$entry"
  done
}

roll_services() {
  local entry arn
  for entry in $(ecs_services); do
    # A changed task definition already started a release; forcing a second one would collide with it.
    arn="$(active_release "${entry%%:*}")"
    if [[ -n "$arn" ]]; then
      echo "  ${entry%%:*} (already rolling)"
      continue
    fi
    aws_ ecs update-service --cluster "$CLUSTER" --service "${entry%%:*}" --force-new-deployment \
      --query 'service.serviceName' --output text >/dev/null
    echo "  ${entry%%:*}"
  done
}

# The ARN of a service's release that is still under way, or nothing.
active_release() {
  local arn
  arn="$(aws_ ecs list-service-deployments --cluster "$CLUSTER" --service "$1" \
    --status PENDING IN_PROGRESS STOP_REQUESTED ROLLBACK_REQUESTED ROLLBACK_IN_PROGRESS \
    --query 'serviceDeployments[0].serviceDeploymentArn' --output text)" || die "Could not read the releases of $1."
  [[ "$arn" == None ]] || echo "$arn"
}

# Waits until no service is being released. The storefront and API stay under watch for
# release_bake_minutes after the switch, so this takes 10-15 minutes after a normal deploy.
wait_releases() {
  local entry arn busy deadline=$((SECONDS + 2700))
  while :; do
    busy=""
    for entry in $(ecs_services); do
      arn="$(active_release "${entry%%:*}")"
      [[ -z "$arn" ]] || busy+=" ${entry%%:*}"
    done
    [[ -n "$busy" ]] || return 0
    ((SECONDS < deadline)) || die "Still rolling out after 45 minutes:$busy. Look at the service events in the ECS console."
    echo "  rolling out:$busy"
    sleep 30
  done
}

# Names the services whose newest release since $1 (ISO time) did not succeed. Services without a
# release since then did not change.
failed_releases() {
  local entry status failed=""
  for entry in $(ecs_services); do
    status="$(aws_ ecs list-service-deployments --cluster "$CLUSTER" --service "${entry%%:*}" --created-at "after=$1" \
      --query 'sort_by(serviceDeployments, &createdAt)[-1].status' --output text)" || die "Could not read the releases of ${entry%%:*}."
    [[ "$status" == SUCCESSFUL || "$status" == None ]] || failed+="${failed:+, }${entry%%:*} ($status)"
  done
  echo "$failed"
}

# Releases that finished well on this machine, oldest first (gitignored, like ops.auto.tfvars).
RELEASES="$TF_DIR/releases.log"
record_release() {
  [[ -f "$RELEASES" && "$(tail -n 1 "$RELEASES")" == "$1" ]] || echo "$1" >>"$RELEASES"
}
current_tag() { [[ ! -f "$OPS_TFVARS" ]] || sed -nE 's/^image_tag = "(.*)"$/\1/p' "$OPS_TFVARS"; }
# The newest recorded release other than $1.
previous_release() { [[ ! -f "$RELEASES" ]] || grep -vxF "$1" "$RELEASES" | tail -n 1 || true; }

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
  for entry in $(ecs_services); do
    name="${entry%%:*}"
    count=0
    [[ "$mode" == "up" ]] && count="${entry##*:}"
    # Without brokers the consumers only crash-loop; kafka-attach starts them.
    if [[ "$name" == consumer || "$name" == rider-stream ]] && ! kafka_attached; then count=0; fi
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
  local profile="${1:-}" tag kafka_pid kafka_log start=$SECONDS
  case "$profile" in
    --demo)
      set_tfvar db_multi_az false
      set_tfvar redis_multi_az false
      set_tfvar single_nat_gateway true
      info "Demo profile: single-AZ database and Redis, one NAT gateway"
      ;;
    --full)
      unset_tfvar db_multi_az
      unset_tfvar redis_multi_az
      unset_tfvar single_nat_gateway
      info "Full profile: as terraform.tfvars sets it"
      ;;
    "") ;;
    *) die "Usage: ops/spaceborn.sh up [--demo|--full]" ;;
  esac
  tag="$(head_tag)"
  tf_init
  kafka_init
  info "Re-attaching the kept CloudFront distributions, ECR repositories and secrets"
  adopt_kept
  # A destroyed cluster's brokers are gone and the new ones are attached at the end. On a stack that
  # is still up (say, switching to --demo) keep the live brokers, or this apply would cut the
  # services off Kafka and the consumers would crash-loop until the end.
  local brokers
  brokers="$(kafka_brokers)"
  if [[ -n "$brokers" ]]; then set_tfvar kafka_bootstrap "\"$brokers\""; else unset_tfvar kafka_bootstrap; fi
  set_tfvar image_tag "\"$tag\""

  info "[1/5] The subnets and security group Kafka needs, and the image build project (1-2 minutes)"
  tf apply -auto-approve -input=false \
    -target=aws_route_table_association.msk -target=aws_security_group.kafka \
    -target=aws_codebuild_project.build -target=aws_iam_role_policy.codebuild \
    -target=aws_codebuild_project.checks -target=aws_iam_role_policy.codebuild_checks \
    -target=aws_s3_bucket_public_access_block.build -target=aws_s3_bucket_server_side_encryption_configuration.build

  kafka_log="$KAFKA_DIR/apply.log"
  info "[2/5] Kafka (MSK, 20-30 minutes) starts in the background. Log: terraform/kafka/apply.log"
  kf apply -auto-approve -input=false -no-color -var "aws_account_id=$(account_id)" >"$kafka_log" 2>&1 &
  kafka_pid=$!

  info "[3/5] Images for $tag"
  prepare_images "$tag"

  # ECS retries until an image exists, but AgentCore refuses to create a runtime without one.
  if [[ -n "$BUILD_ID" ]] && ! image_exists copilot "$tag" && copilot_on_agentcore; then
    info "Waiting for the image build: the copilot's AgentCore runtime needs its image first"
    wait_build "$BUILD_ID"
    BUILD_ID=""
  fi

  # Services that are already running would otherwise start the new code on the old schema.
  local fresh=1
  if _in_state "aws_db_instance.main" && _in_state 'aws_ecs_service.service["api"]'; then
    if [[ -n "$BUILD_ID" ]]; then
      info "Waiting for the image build"
      wait_build "$BUILD_ID"
      BUILD_ID=""
    fi
    migrate_first "$tag"
    fresh=""
    info "Letting any release still under way finish"
    wait_releases
  fi

  info "[4/5] The rest of the stack: database, Redis, load balancers, services (about 15 minutes)"
  # New services are created empty: started now they would crash until the images and logins exist.
  tf apply -auto-approve -input=false ${fresh:+-var start_services=false}
  if [[ -n "$BUILD_ID" ]]; then
    info "Waiting for the image build"
    wait_build "$BUILD_ID"
  fi
  # Migrate creates the services' database logins, so the services start only after it.
  cmd_migrate
  if [[ -n "$fresh" ]]; then
    info "Starting the services"
    scale_services up
  else
    info "Restarting the services on the new images and database logins"
    roll_services
  fi
  cmd_seed
  cmd_demo_orders ""
  record_release "$tag"
  echo
  ok "The site is up after $(((SECONDS - start) / 60)) minutes."
  ok "Storefront: $(tf_output storefront_url)"
  ok "Vendor hub: $(tf_output vendor_url)"

  info "[5/5] Waiting for Kafka; live seller alerts, rider tracking and trending start when it is ready"
  if ! wait "$kafka_pid"; then
    tail -n 20 "$kafka_log"
    die "Kafka did not come up (full log: terraform/kafka/apply.log). The site keeps working; retry with: ops/spaceborn.sh kafka-attach"
  fi
  cmd_kafka_attach
  ok "Everything is up after $(((SECONDS - start) / 60)) minutes."
}

cmd_kafka_attach() {
  local brokers
  kafka_init
  # Also brings an existing cluster in line (for example IAM sign-in), not only a missing one.
  info "Applying the Kafka stack (creating MSK takes 20-30 minutes; a cluster already up is quicker)"
  kf apply -auto-approve -input=false -var "aws_account_id=$(account_id)"
  brokers="$(kf output -raw bootstrap_brokers_sasl_iam)"
  info "Attaching Kafka: brokers into the task definitions, then one task for each consumer service"
  tf_init
  info "Letting any release still under way finish"
  wait_releases
  set_tfvar kafka_bootstrap "\"$brokers\""
  tf apply -auto-approve -input=false
  for name in consumer rider-stream; do
    aws_ ecs update-service --cluster "$CLUSTER" --service "$name" --desired-count 1 \
      --query 'service.serviceName' --output text >/dev/null
    echo "  $name -> 1"
  done
  ok "Kafka attached. Events that waited in the outbox are relayed now, in order."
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
  ok "Storefront: $(tf_output storefront_url)"
}

cmd_test() {
  local zip build_bucket build_id status stream project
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
  project="$(check_project)"
  build_id="$(aws_ codebuild start-build --project-name "$project"     --source-location-override "$build_bucket/src-test.zip" --buildspec-override ops/buildspec-test.yml     --query 'build.id' --output text)"
  while :; do
    sleep 20
    status="$(aws_ codebuild batch-get-builds --ids "$build_id" --query 'builds[0].buildStatus' --output text)"
    echo "  $status"
    [[ "$status" == "IN_PROGRESS" ]] || break
  done
  stream="$(aws_ codebuild batch-get-builds --ids "$build_id" --query 'builds[0].logs.streamName' --output text)"
  PYTHONUTF8=1 MSYS_NO_PATHCONV=1 aws_ logs get-log-events --start-from-head --log-group-name "/aws/codebuild/$project" --log-stream-name "$stream"     --query 'events[].message' --output text | tr '	' '
' | grep -aE 'Test Files|Tests |FAIL|✓ test|× |error TS' | tail -40
  [[ "$status" == "SUCCEEDED" ]] || die "Tests $status. Full log: aws logs tail /aws/codebuild/$project --log-stream-names $stream --region $REGION"
  ok "All tests passed"
}

# A pass that lifts the catalog's per-address limits for 30 minutes (services/api/src/lib/guestLimit.ts),
# since every simulated shopper shares CodeBuild's address. The token itself stays on this machine.
loadtest_pass() {
  aws_ secretsmanager get-secret-value --secret-id "$(tf_output copilot_token_secret_arn)" --query SecretString --output text | python -c "
import hashlib, hmac, sys, time
expires = str(int(time.time()) + 1800)
print(expires + '.' + hmac.new(sys.stdin.read().strip().encode(), ('loadtest:' + expires).encode(), hashlib.sha256).hexdigest())"
}

cmd_loadtest() {
  local peak="${1:-300}" base build_bucket zip build_id status stream before after project pass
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

  project="$(check_project)"
  pass="$(loadtest_pass)" || die "Could not read the copilot token to make a load-test pass."
  info "Load testing $base with up to $peak shoppers (about 11 minutes). Dashboard: $(tf_output dashboard_url)"
  build_id="$(aws_ codebuild start-build --project-name "$project" \
    --source-location-override "$build_bucket/src-loadtest.zip" --buildspec-override ops/buildspec-loadtest.yml \
    --environment-variables-override "name=BASE_URL,value=$base,type=PLAINTEXT" "name=PEAK_VUS,value=$peak,type=PLAINTEXT" \
    "name=LOADTEST_PASS,value=$pass,type=PLAINTEXT" \
    --query 'build.id' --output text)"
  while :; do
    sleep 30
    status="$(aws_ codebuild batch-get-builds --ids "$build_id" --query 'builds[0].buildStatus' --output text)"
    after="$(aws_ ecs describe-services --cluster "$CLUSTER" --services api --query 'services[0].desiredCount' --output text)"
    echo "  $status  (API tasks: $after)"
    [[ "$status" == "IN_PROGRESS" ]] || break
  done
  stream="$(aws_ codebuild batch-get-builds --ids "$build_id" --query 'builds[0].logs.streamName' --output text)"
  PYTHONUTF8=1 MSYS_NO_PATHCONV=1 aws_ logs get-log-events --start-from-head --log-group-name "/aws/codebuild/$project" --log-stream-name "$stream" \
    --query 'events[].message' --output text | tr '\t' '\n' | grep -aE 'http_req_duration|http_req_failed|http_reqs|iterations|vus_max|product_page_ms|checks|✓|✗' | tail -30
  echo
  ok "API tasks: $before before the test, $after at the end (scale-in follows over the next minutes)."
  [[ "$status" == "SUCCEEDED" ]] || die "Load test $status: a threshold failed or k6 errored. Full log: aws logs tail /aws/codebuild/$project --log-stream-names $stream --region $REGION"
  ok "Thresholds held: under 1% errors, p95 under 800 ms, p99 under 2 s."
}

# New code may need new columns and the services' database logins must exist before a service uses
# them, so the migrate task (and the secrets and proxy logins it needs) goes before the services move.
migrate_first() {
  info "Migrating with $1 before the services move to it"
  tf apply -auto-approve -input=false \
    -target=aws_ecs_task_definition.migrate -target=aws_iam_role_policy.execution_secrets \
    -target=aws_secretsmanager_secret_version.db_login -target=aws_secretsmanager_secret_version.redis \
    -target=aws_db_proxy.main -target=aws_iam_role_policy.db_proxy
  cmd_migrate
}

cmd_deploy() {
  local tag="${1:-}" before since failed
  [[ -n "$tag" ]] || tag="$(head_tag)"
  info "Images for $tag"
  prepare_images "$tag"
  [[ -z "$BUILD_ID" ]] || wait_build "$BUILD_ID"

  tf_init
  adopt_kept
  info "Letting any release still under way finish"
  wait_releases
  # A bad release goes back to the newest one that finished, not to a tag whose migration failed.
  before="$(current_tag)"
  [[ -z "$before" || -f "$RELEASES" ]] || record_release "$before"
  before="$(previous_release "$tag")"
  set_tfvar image_tag "\"$tag\""
  migrate_first "$tag"

  info "Pointing the task definitions at $tag"
  since="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  tf apply -auto-approve -input=false

  info "Rolling the services"
  roll_services
  info "Watching the release; ECS undoes it if tasks fail or a release alarm goes off (10-15 minutes)"
  wait_releases
  failed="$(failed_releases "$since")"
  if [[ -n "$failed" ]]; then
    warn "Not released: $failed"
    [[ -n "$before" ]] || die "No earlier release to put the other services back on."
    release_tag "$before"
    die "$tag was rolled back; every service is on $before again."
  fi
  record_release "$tag"
  echo
  ok "Deployed $tag. Storefront: $(tf_output storefront_url)"
}

# Puts every service on images that are already built: no build and no migrations.
release_tag() {
  local tag="$1" entry since failed
  for entry in $IMAGES; do
    image_exists "${entry%%:*}" "$tag" || die "There is no ${entry%%:*}:$tag image any more, so $tag cannot be released again."
  done
  set_tfvar image_tag "\"$tag\""
  info "Putting every service on $tag"
  since="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  tf apply -auto-approve -input=false
  wait_releases
  failed="$(failed_releases "$since")"
  [[ -z "$failed" ]] || die "These services did not go to $tag: $failed"
}

cmd_rollback() {
  local tag="${1:-}" now entry arn
  now="$(current_tag)"
  [[ -n "$tag" ]] || tag="$(previous_release "$now")"
  [[ -n "$tag" ]] || die "No earlier release is recorded on this machine. Name one: ops/spaceborn.sh rollback git-<sha>"
  [[ "$tag" != "$now" ]] || die "$tag is already the current release."
  tf_init
  _in_state 'aws_ecs_service.service["api"]' || die "The stack is not up, so there is nothing to roll back."
  for entry in $IMAGES; do
    image_exists "${entry%%:*}" "$tag" || die "There is no ${entry%%:*}:$tag image, so $tag cannot be released."
  done
  for entry in $(ecs_services); do
    arn="$(active_release "${entry%%:*}")"
    [[ -n "$arn" ]] || continue
    echo "  stopping the release of ${entry%%:*}"
    aws_ ecs stop-service-deployment --service-deployment-arn "$arn" --stop-type ROLLBACK >/dev/null ||
      warn "  ${entry%%:*} finished before it could be stopped"
  done
  wait_releases
  release_tag "$tag"
  record_release "$tag"
  ok "Rolled back from ${now:-unknown} to $tag. The database schema was not changed."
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
  probe "Saved carts refuse anonymous callers" 401 "$base/v1/me/cart?lat=26.4499&lng=80.3319"
  if [[ "$(tf_output cloudfront_enabled)" == true ]]; then
    if curl -sI --max-time 15 "$base/" | grep -qi '^via:.*cloudfront'; then ok "  ok    Storefront is served through CloudFront"; else warn "  FAIL  Storefront is not served through CloudFront"; failed=1; fi
  fi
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
  for entry in $(ecs_services); do names+=("${entry%%:*}"); done
  aws_ ecs describe-services --cluster "$CLUSTER" --services "${names[@]}" \
    --query 'services[].{name:serviceName,desired:desiredCount,running:runningCount}' --output table
  echo "kafka     : $(aws_ kafka list-clusters-v2 --cluster-name-filter "$CLUSTER-kafka" --query 'ClusterInfoList[0].State' --output text 2>/dev/null || echo none)"
  echo "database  : $(aws_ rds describe-db-instances --db-instance-identifier "$DB_INSTANCE" --query 'DBInstances[0].DBInstanceStatus' --output text)"
  echo "storefront: $(tf_output storefront_url)"
  echo "vendor    : $(tf_output vendor_url)"
  echo "admin     : $(tf_output admin_internal_url) (SSM tunnel only)"
}

cmd_destroy() {
  printf '\033[31m%s\033[0m\n' "This deletes the VPC, load balancers, NAT gateway, RDS, MSK, Redis and all ECS services."
  warn "The Terraform state bucket, the ECR images, their signing key and signatures, and the two CloudFront distributions are kept."
  if [[ "${1:-}" != "--yes" ]]; then
    local answer
    read -r -p "Type the word destroy to continue: " answer
    [[ "$answer" == "destroy" ]] || { echo "Cancelled."; return; }
  fi
  local kafka_pid kafka_log="$KAFKA_DIR/destroy.log" address protected=()
  tf_init
  kafka_init
  info "Keeping the CloudFront distributions, ECR repositories and image signatures"
  release_kept
  # Production keeps deletion protection on the database, load balancer and DynamoDB tables, and RDS
  # takes a final snapshot. Lift both first, or destroy stops halfway with those still billing. Only
  # what is still in state is targeted, so a re-run after a partial destroy creates nothing.
  for address in aws_db_instance.main aws_lb.public aws_dynamodb_table.ai_memory aws_dynamodb_table.carts; do
    _in_state "$address" && protected+=("-target=$address")
  done
  if ((${#protected[@]})); then
    info "Lifting deletion protection"
    tf apply -auto-approve -input=false -var allow_teardown=true "${protected[@]}"
  fi
  info "Deleting Kafka in the background (log: terraform/kafka/destroy.log)"
  kf destroy -auto-approve -input=false -no-color -var "aws_account_id=$(account_id)" >"$kafka_log" 2>&1 &
  kafka_pid=$!
  if ! tf destroy -auto-approve -input=false -var allow_teardown=true; then
    # Usually the Kafka subnets, still in use until MSK finishes deleting.
    warn "The main stack is not fully gone yet. Waiting for Kafka to finish deleting, then retrying."
    wait "$kafka_pid" || die "Kafka destroy failed: terraform/kafka/destroy.log"
    tf destroy -auto-approve -input=false -var allow_teardown=true
  else
    wait "$kafka_pid" || die "Kafka destroy failed: terraform/kafka/destroy.log"
  fi
  unset_tfvar kafka_bootstrap
  ok "Destroyed. The next 'ops/spaceborn.sh up' reuses the images in ECR."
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
  # The secret never goes on a command line (any local process can read those): Python writes it
  # to a file only this user can read, the AWS CLI reads it from there, and the file is removed.
  local secret_dir secret_file
  secret_dir="$(umask 077 && mktemp -d)"
  secret_file="$secret_dir/app-secret.json"
  # shellcheck disable=SC2064
  trap "rm -rf '$secret_dir'" RETURN
  SA_FILE="$sa_file" KEY_ID="$key_id" KEY_SECRET="$key_secret" WEBHOOK="$webhook_secret" OUT="$secret_file" python -c '
import json, os
sa = json.load(open(os.environ["SA_FILE"], encoding="utf-8"))
assert sa.get("type") == "service_account", "not a service account file"
with open(os.environ["OUT"], "w", encoding="utf-8") as out:
    json.dump({
        "FIREBASE_SERVICE_ACCOUNT_JSON": json.dumps(sa),
        "RAZORPAY_KEY_ID": os.environ["KEY_ID"],
        "RAZORPAY_KEY_SECRET": os.environ["KEY_SECRET"],
        "RAZORPAY_WEBHOOK_SECRET": os.environ["WEBHOOK"],
    }, out)'
  aws_ secretsmanager put-secret-value --secret-id "$CLUSTER/app" \
    --secret-string "file://$(native_path "$secret_file")" --query VersionId --output text >/dev/null
  ok "Stored in $CLUSTER/app. You can delete $sa_file now."
}

cmd_gemini_key() {
  local key secret_dir secret_file name="$CLUSTER/gemini-key" deleted
  echo "Paste the Gemini API key (from aistudio.google.com/apikey) and press Enter (it stays hidden):"
  read -r -s key; echo
  key="${key//[[:space:]]/}"
  [[ ${#key} -ge 20 ]] || die "That does not look like an API key."
  secret_dir="$(umask 077 && mktemp -d)"
  secret_file="$secret_dir/key"
  # shellcheck disable=SC2064
  trap "rm -rf '$secret_dir'" RETURN
  printf '%s' "$key" >"$secret_file"
  if deleted="$(aws_ secretsmanager describe-secret --secret-id "$name" --query DeletedDate --output text 2>/dev/null)"; then
    # A destroyed stack leaves the secret waiting to be deleted.
    [[ "$deleted" == "None" ]] || aws_ secretsmanager restore-secret --secret-id "$name" >/dev/null
    aws_ secretsmanager put-secret-value --secret-id "$name" \
      --secret-string "file://$(native_path "$secret_file")" --query VersionId --output text >/dev/null
  else
    # Not created yet: the next up or deploy takes this secret over (see adopt_secrets).
    aws_ secretsmanager create-secret --name "$name" --description "Gemini API key the copilot uses" \
      --secret-string "file://$(native_path "$secret_file")" --query VersionId --output text >/dev/null
  fi
  ok "Stored in $name."
  if [[ "$(aws_ ecs describe-services --cluster "$CLUSTER" --services copilot --query 'services[0].status' --output text 2>/dev/null || true)" == "ACTIVE" ]]; then
    aws_ ecs update-service --cluster "$CLUSTER" --service copilot --force-new-deployment \
      --query 'service.serviceName' --output text >/dev/null
    ok "Restarting the assistant on the new key."
  else
    info "Nothing to restart: on AgentCore new conversations read the new key, and a stack that is down reads it on the next up."
  fi
}

case "${1:-}" in
  bootstrap) cmd_bootstrap ;;
  up) cmd_up "${2:-}" ;;
  kafka-attach) cmd_kafka_attach ;;
  stop) cmd_stop ;;
  start) cmd_start ;;
  deploy) cmd_deploy "${2:-}" ;;
  rollback) cmd_rollback "${2:-}" ;;
  migrate) cmd_migrate ;;
  seed) cmd_seed ;;
  demo-orders) cmd_demo_orders "${2:-}" ;;
  demo-check) cmd_demo_check ;;
  grant-admin) cmd_grant_admin "${2:-}" ;;
  status) cmd_status ;;
  destroy) cmd_destroy "${2:-}" ;;
  tunnel) cmd_tunnel "${2:-admin}" ;;
  secrets) cmd_secrets "${2:-}" ;;
  gemini-key) cmd_gemini_key ;;
  test) cmd_test ;;
  loadtest) cmd_loadtest "${2:-}" ;;
  -h | --help | help) usage 0 ;;
  *) usage 1 ;;
esac

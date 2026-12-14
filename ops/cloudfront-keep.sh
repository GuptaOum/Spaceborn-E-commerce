# shellcheck shell=bash
# Keeps the CloudFront distributions (and so the public URLs) and the ECR repositories (and so the
# built images) across a full teardown, and takes back the secrets AWS still holds for deletion.
# Source this file with TF_DIR and REGION set, then call release_kept before `terraform destroy`
# and adopt_kept before `terraform apply`.
# The comments must match terraform/cloudfront.tf.

# "address|comment|comment..." Comments are tried in order. The spaceborn-dev names belong to
# distributions created before the stack was renamed to prod; adopting them keeps their URLs and the
# next apply rewrites the comment.
KEPT_DISTRIBUTIONS=(
  'aws_cloudfront_distribution.main[0]|spaceborn-prod storefront and API|spaceborn-dev storefront and API'
  'aws_cloudfront_distribution.vendor[0]|spaceborn-prod vendor hub|spaceborn-dev vendor hub'
)

_in_state() {
  terraform -chdir="$TF_DIR" state list 2>/dev/null | grep -qxF "$1"
}

# Removes the distributions from Terraform state so `destroy` leaves them running in AWS.
release_cloudfront() {
  local entry address
  for entry in "${KEPT_DISTRIBUTIONS[@]}"; do
    address="${entry%%|*}"
    if _in_state "$address"; then
      terraform -chdir="$TF_DIR" state rm -no-color "$address" >/dev/null
      echo "  kept $address (URL survives the teardown)"
    fi
  done
}

# Imports a surviving distribution back into state, so `apply` repoints it at the new load balancer
# instead of creating a new URL.
adopt_cloudfront() {
  local entry address comments comment id
  for entry in "${KEPT_DISTRIBUTIONS[@]}"; do
    address="${entry%%|*}"
    _in_state "$address" && continue
    IFS='|' read -r -a comments <<<"${entry#*|}"
    id=""
    for comment in "${comments[@]}"; do
      id="$(aws cloudfront list-distributions --region "$REGION" \
        --query "DistributionList.Items[?Comment=='$comment'].Id | [0]" --output text)"
      [[ -n "$id" && "$id" != "None" ]] && break
      id=""
    done
    [[ -z "$id" ]] && continue
    terraform -chdir="$TF_DIR" import -input=false -no-color "$address" "$id" >/dev/null
    echo "  re-attached $address -> $id"
  done
}

# Must match local.images in terraform/ecr.tf. Production repositories are not force-deletable, so
# while they are in state every destroy fails on them; out of state, destroy leaves them alone.
KEPT_ECR_REPOS=(api storefront vendor-hub admin-panel copilot cad-worker)

release_ecr() {
  local repo address
  for repo in "${KEPT_ECR_REPOS[@]}"; do
    address="aws_ecr_repository.app[\"$repo\"]"
    if _in_state "$address"; then
      terraform -chdir="$TF_DIR" state rm -no-color "$address" >/dev/null
      echo "  kept spaceborn/$repo (images survive the teardown)"
    fi
  done
}

adopt_ecr() {
  local repo address
  for repo in "${KEPT_ECR_REPOS[@]}"; do
    address="aws_ecr_repository.app[\"$repo\"]"
    _in_state "$address" && continue
    aws ecr describe-repositories --region "$REGION" --repository-names "spaceborn/$repo" >/dev/null 2>&1 || continue
    terraform -chdir="$TF_DIR" import -input=false -no-color "$address" "spaceborn/$repo" >/dev/null
    echo "  re-attached spaceborn/$repo"
  done
}

# "secret address|version address to import, or empty|name". AWS holds a deleted secret's name for its
# recovery window (30 days for the app secret), so creating it again inside that window fails. The
# pending secret is restored and imported instead, which also keeps the real values stored in it. The
# app secret's and Gemini key's versions are imported too, or apply would write REPLACE_ME over them;
# the copilot token, Redis token and database logins are regenerated on every up, so their versions
# are simply written anew.
KEPT_SECRETS=(
  'aws_secretsmanager_secret.app|aws_secretsmanager_secret_version.app|spaceborn-prod/app'
  'aws_secretsmanager_secret.gemini_key|aws_secretsmanager_secret_version.gemini_key|spaceborn-prod/gemini-key'
  'aws_secretsmanager_secret.copilot_token||spaceborn-prod/copilot-token'
  'aws_secretsmanager_secret.redis||spaceborn-prod/redis'
  'aws_secretsmanager_secret.db_login["app"]||spaceborn-prod/db-app'
  'aws_secretsmanager_secret.db_login["api"]||spaceborn-prod/db-api'
  'aws_secretsmanager_secret.db_login["cad"]||spaceborn-prod/db-cad'
)

adopt_secrets() {
  local entry address version_address name rest deleted arn version
  for entry in "${KEPT_SECRETS[@]}"; do
    IFS='|' read -r address version_address name <<<"$entry"
    _in_state "$address" && continue
    rest="$(aws secretsmanager describe-secret --region "$REGION" --secret-id "$name" \
      --query '[DeletedDate, ARN]' --output text 2>/dev/null)" || continue
    read -r deleted arn <<<"$rest"
    if [[ -n "$deleted" && "$deleted" != "None" ]]; then
      aws secretsmanager restore-secret --region "$REGION" --secret-id "$name" >/dev/null
      echo "  restored $name (it was waiting to be deleted)"
    fi
    terraform -chdir="$TF_DIR" import -input=false -no-color "$address" "$arn" >/dev/null
    echo "  re-attached $name"
    [[ -n "$version_address" ]] || continue
    version="$(aws secretsmanager list-secret-version-ids --region "$REGION" --secret-id "$name" \
      --query "Versions[?contains(VersionStages, 'AWSCURRENT')].VersionId | [0]" --output text)"
    if [[ -n "$version" && "$version" != "None" ]]; then
      terraform -chdir="$TF_DIR" import -input=false -no-color "$version_address" "$arn|$version" >/dev/null
    fi
  done
}

release_kept() {
  release_cloudfront
  release_ecr
}

adopt_kept() {
  adopt_cloudfront
  adopt_ecr
  adopt_secrets
}

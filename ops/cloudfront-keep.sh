# shellcheck shell=bash
# Keeps the CloudFront distributions (and so the public URLs) across a full teardown.
# Source this file with TF_DIR and REGION set, then call release_cloudfront before
# `terraform destroy` and adopt_cloudfront before `terraform apply`.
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

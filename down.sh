#!/usr/bin/env bash
# Tears the whole stack down without prompting. Same as `ops/spaceborn.sh destroy`, minus the
# confirmation, for scripted use.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TF_DIR="$ROOT/terraform"
REGION="${AWS_REGION:-ap-south-1}"

# shellcheck source=ops/cloudfront-keep.sh
source "$ROOT/ops/cloudfront-keep.sh"

echo "=================================================="
echo "Spaceborn complete infrastructure teardown"
echo "=================================================="

account_id="$(aws sts get-caller-identity --region "$REGION" --query Account --output text)"
terraform -chdir="$TF_DIR" init -input=false -reconfigure -backend-config="bucket=spaceborn-tfstate-$account_id" >/dev/null

echo "Keeping the CloudFront distributions so the URLs stay the same next time..."
release_cloudfront

echo "Running terraform destroy for everything else..."
terraform -chdir="$TF_DIR" destroy -auto-approve -input=false

echo "=================================================="
echo "Torn down. Only the two idle CloudFront distributions remain (no monthly fee)."
echo "Bring it back with the same URLs: ops/spaceborn.sh up"
echo "=================================================="

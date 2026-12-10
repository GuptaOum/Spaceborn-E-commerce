#!/usr/bin/env bash
# Tears the whole stack down without prompting, for scripted use. Runs `ops/spaceborn.sh destroy`
# with the confirmation skipped, so the two can never drift apart.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
exec "$ROOT/ops/spaceborn.sh" destroy --yes

#!/bin/bash -e

# Verifies the generated state machine keeps its cost and failure semantics
# before deploying for real:
#
# - no Map state (per-release work runs inside the CheckReleases loop, so a run
#   costs about 2 transitions per chunk instead of several per release)
# - CheckReleases loops via the MoreReleases Choice
# - CheckReleases retries only Lambda service errors and DiscogsRateLimited,
#   never States.ALL (403/404 and other non-retryable errors fail fast)
#
# Usage: ./scripts/verify-package.bash [--skip-package]
# (--skip-package inspects an existing .serverless/ output instead of
# repackaging.)

cd "$(dirname "$0")/.."

if [[ "${1:-}" != "--skip-package" ]]; then
  pnpm run package
fi

TEMPLATE=.serverless/cloudformation-template-update-stack.json

fail() {
  echo "VERIFY FAILED: $1" >&2
  exit 1
}

[[ -f "$TEMPLATE" ]] || fail "$TEMPLATE not found - did serverless package run?"

# The ASL is embedded in the template as an escaped JSON string, so quotes
# appear as \" - match both forms.
grep -Eq 'Type\\?": ?\\?"Map' "$TEMPLATE" \
  && fail "generated ASL contains a Map state"
grep -Eq 'MoreReleases' "$TEMPLATE" \
  || fail "MoreReleases Choice missing from generated ASL"
grep -Eq 'DiscogsRateLimited' "$TEMPLATE" \
  || fail "DiscogsRateLimited retry missing from generated ASL"
grep -Eq 'States\.ALL' "$TEMPLATE" \
  && fail "generated ASL retries States.ALL (non-retryable errors must fail fast)"

for zip in checkReleases sendDigest registerMonitor dispatchMonitors; do
  [[ -f ".serverless/discogs-market-monitor-$zip.zip" ]] \
    || fail "$zip package missing"
done

echo "Package verification passed:"
echo "  - ASL has no Map state and loops CheckReleases via MoreReleases"
echo "  - retries limited to Lambda service errors and DiscogsRateLimited"
echo "  - all four function packages built"

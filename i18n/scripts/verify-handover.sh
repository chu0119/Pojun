#!/usr/bin/env bash
# i18n-sync publish job: prove the hand-over is what the sync job made, before the report and before the push.
#
# The gate job runs upstream code in the same job as an artifact upload, so it may be able to replace the hand-over
# artifact. A job's outputs cannot be written by another job, so the sync job records the tip and the sha256 of each
# file it uploads as outputs, and this script recomputes them here.
#
# usage: verify-handover.sh <handover-dir>    (after the bundle was fetched into refs/heads/sync/upstream)
# env:   EXPECTED_TIP, EXPECTED_BUNDLE_SHA256, EXPECTED_CATALOG_SHA256, EXPECTED_BASE_CATALOG_SHA256,
#        EXPECTED_COLLECT_SHA256 (the sync job's outputs)
set -euo pipefail

dir="${1:?usage: verify-handover.sh <handover-dir>}"

fail() {
  echo "::error::$*"
  exit 1
}

sha_re='^[0-9a-f]{64}$'
tip_re='^[0-9a-f]{40}$'
[[ "${EXPECTED_TIP:-}" =~ $tip_re ]] || fail "EXPECTED_TIP $(printf '%q' "${EXPECTED_TIP:-}") is not a commit SHA"

while IFS='|' read -r file var; do
  want="${!var:-}"
  [[ "$want" =~ $sha_re ]] || fail "$var $(printf '%q' "$want") is not a sha256"
  [ -f "$dir/$file" ] || fail "the hand-over has no $file"
  got="$(sha256sum -- "$dir/$file" | cut -d' ' -f1)"
  if [ "$got" != "$want" ]; then
    fail "$file is not the file the sync job uploaded (sha256 $got, expected $want): the hand-over was changed after the sync job; refusing to publish"
  fi
done << 'FILES'
sync.bundle|EXPECTED_BUNDLE_SHA256
catalog.jsonl|EXPECTED_CATALOG_SHA256
base-catalog.jsonl|EXPECTED_BASE_CATALOG_SHA256
collect.json|EXPECTED_COLLECT_SHA256
FILES

if ! tip="$(git rev-parse --verify -q 'refs/heads/sync/upstream^{commit}')"; then
  fail "refs/heads/sync/upstream is missing: fetch the bundle first"
fi
if [ "$tip" != "$EXPECTED_TIP" ]; then
  fail "the bundle's sync/upstream is $tip, but the sync job made $EXPECTED_TIP; refusing to publish"
fi
echo "Hand-over verified: sync/upstream $tip and 4 files match the sync job's record."

#!/usr/bin/env bash
# i18n-sync sync job: refuse a scheduled run while the pipeline is halted.
#
# halt-marker.sh opens an issue labeled i18n-sync-halted when a run paid for translation but did not publish it: the
# next run would start from the same old sync/upstream tip and pay again. While such an issue is open, scheduled runs
# stop here, every time (the marker does not decay and does not depend on the run history, so neither alternating
# refusals nor cancelled runs can hide it). A manual run (workflow_dispatch) is not refused; it closes the issue only
# if it publishes, which it cannot when the halted run had already pushed sync/upstream (the manual run is then a
# noop). How to clear each case: the message below, and i18n/README.md, "Operator guide". It guards accidental spend
# loops, not a hostile upstream. An API error fails: never assume all is well. The issues are read with the REST issues
# endpoint, not `gh issue list` (a search index that can miss an issue opened seconds ago); that endpoint lists pull
# requests too, so items with a `pull_request` key are dropped.
#
# env: GH_TOKEN (the default token; the job has issues: read), GH_REPO (owner/name), EVENT (github.event_name)
set -euo pipefail

LABEL=i18n-sync-halted

fail() {
  echo "::error::$*"
  exit 1
}

if [ "${EVENT:-}" = "workflow_dispatch" ]; then
  echo "Started by hand: a halt does not apply (if this run publishes, it closes the halt issue)."
  exit 0
fi

repo_re='^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$'
[[ "${GH_REPO:-}" =~ $repo_re ]] || fail "GH_REPO $(printf '%q' "${GH_REPO:-}") is not owner/name"
if ! issues="$(gh api "repos/$GH_REPO/issues?labels=$LABEL&state=open&per_page=100")"; then
  fail "could not list the issues labeled $LABEL; refusing to risk paying for translation again"
fi
if ! numbers="$(jq -r 'if type == "array" then [.[] | select(has("pull_request") | not) | .number | tostring] | join(", #") else error("not a list") end' <<< "$issues")"; then
  fail "could not read the issues labeled $LABEL; refusing to risk paying for translation again"
fi
if [ -n "$numbers" ]; then
  fail "i18n-sync is halted by issue #$numbers ($LABEL): a run paid for translation but did not publish it. Fix the cause, then go by how far that run got. Its publish job failed before pushing: re-run that job (no new spend; it needs the run's artifacts, kept 3 days, and GitHub's 30-day re-run window). It stopped before publish, or that re-run is not possible: run the workflow by hand (Actions > i18n-sync > Run workflow), which translates again (one more run's spend). A run that publishes closes the issue. It had pushed sync/upstream: close the issue by hand if the sync PR exists, else re-run the failed publish job; a manual run is then a noop. Re-running all jobs of a scheduled run is expected to be refused again. Details: i18n/README.md, Operator guide."
fi
echo "No open $LABEL issue: not halted."

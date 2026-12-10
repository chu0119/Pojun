#!/usr/bin/env bash
# i18n-sync halt-marker job (runs after every run, `if: always()`): keep the halt issue in step with the run.
#
#   publish succeeded               -> close every open i18n-sync-halted issue, with a comment naming the tag
#   translate ran, no publish       -> open, or refresh in place, ONE issue "i18n-sync halted: <tag>": the next run
#                                      would pay for the same translation again (halt-check.sh refuses scheduled runs)
#   otherwise (noop, conflict, a failure before translate, or translate's exit-2 configuration refusal, made before any
#   request: the sync job does not set translate_ran for it) -> nothing
# A red gate does not halt: publish still opens a draft PR.
# Runs gh and jq only, with the default token (issues: write). The open halt issues are read with the REST issues
# endpoint (as halt-check.sh does, and for the same reason); pull requests it also lists are dropped.
# env: GH_TOKEN, GH_REPO (owner/name), TAG, TRANSLATE_RAN, SYNC_RESULT, GATE_RESULT, PUBLISH_RESULT, RUN_URL
set -euo pipefail

LABEL=i18n-sync-halted

fail() {
  echo "::error::$*"
  exit 1
}

result_re='^[a-z_]*$'
for var in SYNC_RESULT GATE_RESULT PUBLISH_RESULT; do
  [[ "${!var:-}" =~ $result_re ]] || fail "$var $(printf '%q' "${!var:-}") is not a job result"
done
tag_re='^v[0-9]+\.[0-9]+\.[0-9]+$'
url_re='^https://[^[:space:]]+$'
repo_re='^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$'

# The open halt issues' numbers (pull requests dropped), one per line. Explicit `|| return 1`: errexit is off inside
# `if !`.
open_issues() {
  local issues
  [[ "${GH_REPO:-}" =~ $repo_re ]] || return 1
  issues="$(gh api "repos/$GH_REPO/issues?labels=$LABEL&state=open&per_page=100")" || return 1
  jq -r '.[] | select(has("pull_request") | not) | .number' <<< "$issues" || return 1
}

if [ "$PUBLISH_RESULT" = "success" ]; then
  [[ "${TAG:-}" =~ $tag_re ]] || fail "tag $(printf '%q' "${TAG:-}") is not vX.Y.Z"
  if ! numbers="$(open_issues)"; then
    fail "could not list the issues labeled $LABEL"
  fi
  for n in $numbers; do
    [[ "$n" =~ ^[0-9]+$ ]] || fail "unexpected issue number $(printf '%q' "$n")"
    gh issue close "$n" --comment "Cleared: upstream $TAG was published (sync/upstream pushed and the sync PR updated)."
  done
  echo "Published $TAG; closed open halt issue(s): ${numbers:-none}."
  exit 0
fi

if [ "${TRANSLATE_RAN:-}" != "true" ]; then
  echo "Translate did not run and nothing was published: nothing to mark."
  exit 0
fi

[[ "${TAG:-}" =~ $tag_re ]] || fail "tag $(printf '%q' "${TAG:-}") is not vX.Y.Z"
[[ "${RUN_URL:-}" =~ $url_re ]] || fail "RUN_URL $(printf '%q' "${RUN_URL:-}") is not a URL"

err=""
if ! err="$(gh label create "$LABEL" --color b60205 --description "Scheduled i18n-sync runs are refused until this is closed" 2>&1 > /dev/null)"; then
  case "$err" in
    *"already exists"*) ;;
    *)
      printf '%s\n' "$err" >&2
      fail "could not create the label $LABEL"
      ;;
  esac
fi

title="i18n-sync halted: $TAG"
body_file="$(mktemp)"
trap 'rm -f "$body_file"' EXIT
printf '%s\n' \
  "Scheduled \`i18n-sync\` runs are halted. Run $RUN_URL paid for the translation of upstream \`$TAG\` but did not publish it, so the next run would start from the same \`sync/upstream\` and pay again." \
  "" \
  "Job results: sync \`$SYNC_RESULT\`, gate \`$GATE_RESULT\`, publish \`$PUBLISH_RESULT\`." \
  "" \
  "To clear it, fix the cause (see the run), then go by how far this run got:" \
  "" \
  "- Its publish job failed before pushing: re-run that job (no new spend; it needs this run's artifacts, kept 3 days, and GitHub's 30-day re-run window)." \
  "- It stopped before publish, or that re-run is not possible: run the workflow by hand (Actions > i18n-sync > Run workflow). It translates again (one more run's spend). A manual run is not halted; \"Re-run all jobs\" of a scheduled run is expected to be refused again." \
  "- It had pushed \`sync/upstream\` (publish failed after its push): close this issue by hand if the sync PR exists, else re-run the failed publish job of this run. A manual run is then a noop and publishes nothing." \
  "" \
  "A run that publishes closes this issue (a re-run of publish re-runs the halt marker). Details: \`i18n/README.md\`, Operator guide." \
  > "$body_file"

if ! numbers="$(open_issues)"; then
  fail "could not list the issues labeled $LABEL"
fi
first="$(head -n 1 <<< "$numbers")"
if [ -n "$first" ]; then
  [[ "$first" =~ ^[0-9]+$ ]] || fail "unexpected issue number $(printf '%q' "$first")"
  gh issue edit "$first" --title "$title" --body-file "$body_file"
  echo "Refreshed halt issue #$first: $title"
else
  gh issue create --title "$title" --label "$LABEL" --body-file "$body_file"
fi

#!/usr/bin/env bash
# i18n-sync publish job, last step: push the synced branch and open or refresh the single sync PR.
#
# Runs from the trusted checkout of main, with the bot token. It runs git, gh and jq only.
# env: GH_TOKEN         the I18N_BOT_TOKEN secret (gh reads it; git gets it as an auth header, never in argv or a file)
#      GH_REPO          owner/name (gh)
#      TAG              the upstream tag, vX.Y.Z
#      TIP              the sync/upstream commit fetched from the bundle
#      BODY_FILE        the PR body (report CLI)
#      GATE_FILE        gate.json from the gate job
#      RELEASE_CHANGED  true|false: label release-workflow-changed on or off
#      TRANSLATE_RAN    true, or empty: the sync job's output translate_ran
#      TRANSLATION_COMPLETE  true, false or empty: the sync job's output translation_complete ('true' only when
#                       translate ran to the end, not stopped by a cap (spend or request), with no entry rejected twice)
# The PR is a draft iff a gate is not ok, or translate ran and translation_complete is not 'true'.
#      REMOTE           optional, default origin
#
# Everything that can be checked is checked before the push: once sync/upstream carries the tag, the next scheduled
# run is a noop, so a failure after the push leaves no PR until this job is re-run (re-running it is safe: the push is
# then up to date and the PR is created or edited).
set -euo pipefail

BRANCH=sync/upstream
BASE=main
REMOTE="${REMOTE:-origin}"
LABEL=release-workflow-changed
MAX_BODY_BYTES=65000

fail() {
  echo "::error::$*"
  exit 1
}

# Creates a label; "already exists" is the only error tolerated.
ensure_label() {
  local err
  if err="$(gh label create "$1" --color "$2" --description "$3" 2>&1 > /dev/null)"; then return 0; fi
  case "$err" in *"already exists"*) return 0 ;; esac
  printf '%s\n' "$err" >&2
  fail "could not create the label $1"
}

# ---- checks (nothing changes before they all pass) ----
tag_re='^v[0-9]+\.[0-9]+\.[0-9]+$'
[[ "${TAG:-}" =~ $tag_re ]] || fail "tag $(printf '%q' "${TAG:-}") is not vX.Y.Z: refusing to publish"
[ -n "${GH_TOKEN:-}" ] || fail "GH_TOKEN (the I18N_BOT_TOKEN secret) is empty"
sha_re='^[0-9a-f]{40}$'
[[ "${TIP:-}" =~ $sha_re ]] || fail "TIP $(printf '%q' "${TIP:-}") is not a commit SHA"
git cat-file -e "$TIP^{commit}" 2> /dev/null || fail "commit $TIP is not in this clone (fetch the bundle first)"
case "${RELEASE_CHANGED:-}" in
  true | false) ;;
  *) fail "RELEASE_CHANGED must be true or false, not $(printf '%q' "${RELEASE_CHANGED:-}")" ;;
esac
[ -s "${BODY_FILE:-}" ] || fail "the PR body file $(printf '%q' "${BODY_FILE:-}") is missing or empty"
bytes="$(wc -c < "$BODY_FILE" | tr -d ' ')"
if [ "$bytes" -gt "$MAX_BODY_BYTES" ]; then
  fail "PR body is $bytes bytes, over the $MAX_BODY_BYTES-byte limit this script enforces (the report budgets the body in UTF-8 bytes, BODY_LIMIT and SECTION_BYTES in i18n/tools/src/report.mjs: lower them)"
fi
[ -f "${GATE_FILE:-}" ] || fail "gate file $(printf '%q' "${GATE_FILE:-}") is missing: refusing to publish without the gate results"
if ! jq -e 'type == "array" and length > 0 and all(.[]; type == "object" and (.name | type) == "string" and (.ok | type) == "boolean")' \
  "$GATE_FILE" > /dev/null 2>&1; then
  fail "gate file is not a non-empty JSON array of {\"name\": string, \"ok\": boolean}"
fi
draft="$(jq -r 'any(.[]; .ok != true)' "$GATE_FILE")"
case "${TRANSLATE_RAN:-}" in
  true | "") ;;
  *) fail "TRANSLATE_RAN must be true or empty, not $(printf '%q' "${TRANSLATE_RAN:-}")" ;;
esac
case "${TRANSLATION_COMPLETE:-}" in
  true | false | "") ;;
  *) fail "TRANSLATION_COMPLETE must be true, false or empty, not $(printf '%q' "${TRANSLATION_COMPLETE:-}")" ;;
esac
if [ "${TRANSLATE_RAN:-}" = true ] && [ "${TRANSLATION_COMPLETE:-}" != true ]; then
  draft=true
fi

prs="$(gh pr list --head "$BRANCH" --base "$BASE" --state open --json number,isDraft,labels)"
count="$(jq 'length' <<< "$prs")"
if [ "$count" -gt 1 ]; then
  fail "more than one open PR from $BRANCH into $BASE: close all but one"
fi
if [ "$RELEASE_CHANGED" = true ]; then
  ensure_label "$LABEL" d93f0b "Upstream changed .github/workflows/release.yml: review localized-release.yml"
fi

# ---- push: a plain fast-forward, never forced ----
header="$(printf 'x-access-token:%s' "$GH_TOKEN" | base64 | tr -d '\n')"
echo "::add-mask::$header"
if ! GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0="http.https://github.com/.extraheader" GIT_CONFIG_VALUE_0="AUTHORIZATION: basic $header" \
  git -c core.hooksPath=/dev/null push "$REMOTE" "$TIP:refs/heads/$BRANCH"; then
  fail "pushing $BRANCH failed. If git says the push was rejected (not a fast-forward), someone pushed to $BRANCH since this run started: nothing was overwritten, and the next run merges on top of their commit."
fi
unset header

# ---- the PR: one, created or edited in place ----
title="i18n: sync upstream $TAG"
if [ "$count" -eq 0 ]; then
  args=(pr create --head "$BRANCH" --base "$BASE" --title "$title" --body-file "$BODY_FILE")
  if [ "$draft" = true ]; then args+=(--draft); fi
  if [ "$RELEASE_CHANGED" = true ]; then args+=(--label "$LABEL"); fi
  gh "${args[@]}"
  exit 0
fi

number="$(jq -r '.[0].number' <<< "$prs")"
[[ "$number" =~ ^[0-9]+$ ]] || fail "unexpected PR number $(printf '%q' "$number")"
is_draft="$(jq -r '.[0].isDraft' <<< "$prs")"
has_label="$(jq -r --arg l "$LABEL" '.[0].labels | any(.name == $l)' <<< "$prs")"
gh pr edit "$number" --title "$title" --body-file "$BODY_FILE"
if [ "$draft" = true ] && [ "$is_draft" != true ]; then
  gh pr ready "$number" --undo
elif [ "$draft" = false ] && [ "$is_draft" = true ]; then
  gh pr ready "$number"
fi
if [ "$RELEASE_CHANGED" = true ] && [ "$has_label" != true ]; then
  gh pr edit "$number" --add-label "$LABEL"
elif [ "$RELEASE_CHANGED" = false ] && [ "$has_label" = true ]; then
  gh pr edit "$number" --remove-label "$LABEL"
fi
echo "PR #$number refreshed (draft: $draft)."

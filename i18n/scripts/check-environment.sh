#!/usr/bin/env bash
# i18n-sync sync job: refuse to run unless the GitHub environment that holds the secrets admits main only.
#
# I18N_LLM_API_KEY and I18N_BOT_TOKEN are secrets of the environment `i18n-sync`, which only `sync` and `publish`
# declare. Publish pushes sync/upstream, whose tree carries upstream's .github/workflows; a run of those files from
# that branch must not receive the secrets. That holds only while the environment's deployment branches are exactly
# `main`, so this is checked on every run instead of assumed. Any doubt (an API error included) fails.
#
# env: GH_TOKEN (the default token; the job has actions: read), REPO (owner/name)
set -euo pipefail

ENVIRONMENT=i18n-sync

fail() {
  echo "::error::$*"
  exit 1
}
setup="Configure it in Settings > Environments > $ENVIRONMENT: Deployment branches and tags = Selected branches and tags, with exactly one rule, the branch main; put I18N_LLM_API_KEY and I18N_BOT_TOKEN there, not in repository secrets."

[ -n "${REPO:-}" ] || fail "REPO is empty"

if ! env_json="$(gh api "repos/$REPO/environments/$ENVIRONMENT")"; then
  fail "could not read the environment $ENVIRONMENT (missing, or the API refused the default token: a 403/404 may mean this check needs another token). $setup"
fi
if ! jq -e '.deployment_branch_policy.custom_branch_policies == true and .deployment_branch_policy.protected_branches == false' \
  <<< "$env_json" > /dev/null; then
  fail "the environment $ENVIRONMENT does not restrict its deployment branches to selected branches. $setup"
fi

if ! policies="$(gh api "repos/$REPO/environments/$ENVIRONMENT/deployment-branch-policies")"; then
  fail "could not read the deployment branch policies of $ENVIRONMENT (a 403/404 may mean this check needs another token). $setup"
fi
if ! jq -e '.total_count == 1 and (.branch_policies | length) == 1 and .branch_policies[0].name == "main" and ((.branch_policies[0].type // "branch") == "branch")' \
  <<< "$policies" > /dev/null; then
  fail "the environment $ENVIRONMENT must admit exactly one deployment branch, main; it has: $(jq -c '[.branch_policies[]? | {name, type}]' <<< "$policies" 2> /dev/null || echo unreadable). $setup"
fi
echo "Environment $ENVIRONMENT admits main only."

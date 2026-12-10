#!/usr/bin/env bash
# i18n-sync conflict job: open, or refresh in place, the one issue that asks a human to merge an upstream tag by hand.
#
# usage: conflict-issue.sh [merge-conflict | workflow-change]     (default merge-conflict)
#   merge-conflict   the sync CLI reported a merge conflict
#   workflow-change  workflow-guard.sh refused the merged tree; $BLOCKED is its JSON ({"unlisted", "changed", "more"})
#
# Why an issue and not a PR: after a conflict sync/upstream is unchanged, so a PR would have no diff (GitHub refuses
# it); after a refused workflow change nothing was pushed. Runs gh and jq only, with the workflow's default token
# (issues: write).
# env: GH_TOKEN, GH_REPO, TAG (vX.Y.Z), BLOCKED (workflow-change only)
#
# The commands in the issue merge the tag but leave i18n/UPSTREAM alone: the next scheduled sync then finds the tag
# already merged, records it in a bot commit and goes on (patches, translation, gates, PR). Bumping UPSTREAM by hand
# would make every later run a noop until the next upstream release.
set -euo pipefail

LABEL=needs-manual-merge
REASON="${1:-merge-conflict}"

fail() {
  echo "::error::$*"
  exit 1
}

tag_re='^v[0-9]+\.[0-9]+\.[0-9]+$'
[[ "${TAG:-}" =~ $tag_re ]] || fail "tag $(printf '%q' "${TAG:-}") is not vX.Y.Z"
[ -n "${GH_TOKEN:-}" ] || fail "GH_TOKEN is empty"
case "$REASON" in
  merge-conflict | workflow-change) ;;
  *) fail "unknown reason $(printf '%q' "$REASON"): expected merge-conflict or workflow-change" ;;
esac

body_file="$(mktemp)"
trap 'rm -f "$body_file"' EXIT

if [ "$REASON" = workflow-change ]; then
  # The paths come from file names upstream chose. workflow-guard.sh reduced them to [A-Za-z0-9._/ ?-] and 120
  # characters (+ "..."), at most 20 per list; anything else is refused here, so nothing in the issue can close the
  # code block, mention anyone or render markup.
  valid='type == "object" and (.unlisted | type) == "array" and (.changed | type) == "array" and (.more | type) == "number"
    and (.unlisted | length) <= 20 and (.changed | length) <= 20 and ((.unlisted | length) + (.changed | length)) > 0
    and all((.unlisted + .changed)[]; type == "string" and test("^[A-Za-z0-9._/ ?-]{1,123}$"))'
  if ! jq -e "$valid" <<< "${BLOCKED:-}" > /dev/null 2>&1; then
    fail "BLOCKED is not the JSON workflow-guard.sh writes (or holds a path it would not write): refusing to open the issue"
  fi
  unlisted="$(jq -r '.unlisted[], (if .more > 0 then "... and \(.more) more" else empty end)' <<< "$BLOCKED")"
  changed="$(jq -r '.changed[]' <<< "$BLOCKED")"
  [ -n "$unlisted" ] || unlisted="(none)"
  [ -n "$changed" ] || changed="(none)"
  cat > "$body_file" << 'EOF'
The scheduled `i18n-sync` run merged upstream release `@TAG@` locally, then stopped before anything left the job: the merged tree has workflow files that could run before anyone reviewed them. **Nothing was pushed, no PR was opened and nothing was translated.** Every run stops at the same check, and refreshes this issue, until it is resolved.

A workflow file on `sync/upstream` runs on the push of that branch and on the sync PR, with whatever `permissions:` it declares: `contents: write` can create a Release or a `v*` tag, `packages: write` can push the image. Upstream's `release.yml`, `ci.yml` and `macos-install-smoke.yml` are disabled in this repository, so their content does not matter. Every other file is checked against the allowlist `i18n/upstream-workflows.txt` on `main`.

Files under `.github/workflows/` that are not on the allowlist (added or renamed; unusual characters shown as `?`):

```text
@UNLISTED@
```

Files of this pipeline that the merge changed (they may change only on `main`):

```text
@CHANGED@
```

What to do:

1. **A file not on the allowlist.** Read it in upstream's release `@TAG@`: in a clone of this repository, `git fetch --no-tags <I18N_UPSTREAM_URL> +refs/tags/@TAG@:refs/upstream/@TAG@`. Replace `<I18N_UPSTREAM_URL>` with the repository variable of that name. The paths above are cleaned (`?` for unusual characters, long names cut), so get the real names with `git ls-tree -r --name-only refs/upstream/@TAG@ -- .github/workflows`, and quote each path in the commands below (`git show 'refs/upstream/@TAG@:<path>'`). If a name contains ' ; $ or a backtick, tab-complete it instead of pasting. Then decide:
   - **It may run here:** add its file name to `i18n/upstream-workflows.txt` on `main` (a normal PR), then start a run by hand (Actions > i18n-sync > Run workflow). From then on it runs on every push of `sync/upstream` and on the sync PR. The allowlist trusts a name, not content. Unless you accept that every future upstream version of this file runs before review, disable it (`gh workflow disable <file>`) once it appears in Actions after its first run, and confirm it shows `disabled_manually`.
   - **It must not run:** keep it off `sync/upstream`: merge the tag by hand and delete the file in the merge. Run these from the repository root, with `<path>` replaced by each real path (one `git rm` line per file):

     ```bash
     git fetch origin
     git switch sync/upstream || git switch -c sync/upstream origin/main
     git merge --no-edit origin/main
     git fetch --no-tags <I18N_UPSTREAM_URL> +refs/tags/@TAG@:refs/upstream/@TAG@
     git merge --no-commit refs/upstream/@TAG@
     git rm -f -- '<path>'
     git commit --no-edit
     (set -o pipefail; git show origin/main:i18n/scripts/workflow-guard.sh | bash) && git push origin sync/upstream
     ```

     `git rm -f` is needed because the merge has staged the file. The last line runs the workflow guard as it is on `main` (a tag cannot replace that copy) and pushes only if it passes (it prints `Workflow files: all on ...`); it needs git and jq. Do not edit `i18n/UPSTREAM`: the next run records the tag and goes on. A later upstream release that changes the file arrives as a merge-conflict issue (modify/delete): `git rm` it again and run the guard before pushing.
2. **A file of this pipeline changed.** Find the commit: `git log origin/main..refs/upstream/@TAG@ -- '<path>'`, or a commit on `sync/upstream`. Our workflows and the allowlist change only on `main`: merge the tag by hand keeping `main`'s version of the file (after the merge, `git checkout origin/main -- '<path>'` and `git commit`; run the guard as above before pushing), or revert that commit on `sync/upstream`.

Close this issue once the sync PR for `@TAG@` is open. Details: `i18n/README.md`, Operator guide.
EOF
  body="$(cat "$body_file")"
  body="${body//@TAG@/$TAG}"
  body="${body//@UNLISTED@/$unlisted}"
  body="${body//@CHANGED@/$changed}"
  printf '%s\n' "$body" > "$body_file"
  title="i18n: upstream $TAG changes workflow files"
  description="The upstream sync stopped on a merge conflict or an unreviewed workflow file"
else
  cat > "$body_file" << 'EOF'
The scheduled `i18n-sync` run could not merge upstream release `@TAG@` into `sync/upstream`: git reported a merge conflict, and no tool or model resolves conflicts. Nothing was pushed and `sync/upstream` is unchanged.

To merge it by hand, run these commands in a fresh, full (not shallow) clone of this repository. Replace `<I18N_UPSTREAM_URL>` with the value of the repository variable `I18N_UPSTREAM_URL` (Settings > Secrets and variables > Actions > Variables).

```bash
git fetch origin
git switch sync/upstream || git switch -c sync/upstream origin/main
git merge --no-edit origin/main
git fetch --no-tags <I18N_UPSTREAM_URL> +refs/tags/@TAG@:refs/upstream/@TAG@
git merge --no-edit refs/upstream/@TAG@
(set -o pipefail; git show origin/main:i18n/scripts/workflow-guard.sh | bash) && git push origin sync/upstream
```

When a `git merge` stops on a conflict, resolve the files, `git add` them and `git commit`, then go on with the next command. Either merge can conflict: the conflict may come from merging `main` into the branch rather than from the tag.

The last line runs the workflow guard as it is on `main` (`i18n/scripts/workflow-guard.sh`; a merged tag cannot replace that copy) and pushes only if it passes (it prints `Workflow files: all on ...`). It checks, as the sync job does, that every file under `.github/workflows/` is on `i18n/upstream-workflows.txt` of `origin/main` and that our workflows and that list are `main`'s (it needs git and jq; run it from the repository root). A merge can bring a workflow that would run, with its own permissions, on the push before anyone reviewed it. A conflict on a workflow file upstream changed but this branch had deleted (modify/delete) leaves upstream's file in the tree: keep it deleted unless it is on the allowlist.

If the guard refuses, nothing is pushed.
For a file it says is not on the allowlist: either `git rm -f -- '<path>'`, `git commit`, and run the guard line again; or allow the name on `main` (`i18n/upstream-workflows.txt`, a normal PR), then `git fetch origin`, `git merge --no-edit origin/main` and run the guard line again.
For a file it says differs from main: `git checkout origin/main -- '<path>'`, `git commit`, and run the guard line again.

Do **not** edit `i18n/UPSTREAM`, and do not push any tag. The next scheduled run (every 30 minutes) finds `@TAG@` already merged, records it in `i18n/UPSTREAM`, applies the release patches, translates, runs the gates and opens or refreshes the sync PR. If `i18n/UPSTREAM` on `sync/upstream` already says `@TAG@`, the run treats the tag as synced and does nothing until the next upstream release.

Every run that hits this conflict refreshes this issue. Close it once the sync PR for `@TAG@` is open.
EOF
  body="$(cat "$body_file")"
  printf '%s\n' "${body//@TAG@/$TAG}" > "$body_file"
  title="i18n: upstream $TAG needs a manual merge"
  description="The upstream sync stopped on a merge conflict"
fi

err=""
if ! err="$(gh label create "$LABEL" --color b60205 --description "$description" 2>&1 > /dev/null)"; then
  case "$err" in
    *"already exists"*) ;;
    *)
      printf '%s\n' "$err" >&2
      fail "could not create the label $LABEL"
      ;;
  esac
fi

issues="$(gh issue list --label "$LABEL" --state open --json number,title --limit 100)"
number="$(jq -r --arg t "$title" '[.[] | select(.title == $t) | .number] | first // empty' <<< "$issues")"
if [ -n "$number" ]; then
  gh issue edit "$number" --body-file "$body_file"
  echo "Refreshed issue #$number: $title"
else
  gh issue create --title "$title" --label "$LABEL" --body-file "$body_file"
fi

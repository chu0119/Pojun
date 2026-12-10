#!/usr/bin/env bash
# i18n-sync sync job, after the local merge and before anything leaves the job (push, PR, translation, artifact):
# refuse a merged tree whose workflow files could run before anyone reviewed them.
#
# A workflow file on sync/upstream runs on the push of that branch and on its PR, with whatever `permissions:` it
# declares (contents: write can create a Release or a v* tag, packages: write can push the image). Upstream's three
# workflows are disabled in this repository (the preflight checks it), and a disabled workflow does not run whatever
# its content, so upstream may edit them. Anything else is refused:
#   unlisted  a file under .github/workflows/ whose name is not in i18n/upstream-workflows.txt (an added or renamed
#             workflow, a .yaml, a subdirectory, or .github/workflows itself not a directory)
#   changed   one of our four workflows, or the allowlist itself, differs from origin/main
# The allowlist is read from origin/main, never from the merged tree (upstream controls that one). This script runs
# from the merged tree, after the tools guard has checked that i18n/scripts is main's.
#
# On refusal: ::error:: lines, then `blocked=<one line of JSON>` to $GITHUB_OUTPUT, then exit 1. The JSON is
# {"unlisted": [...], "changed": [...], "more": n}: at most MAX_PATHS paths per list ("more" counts the unlisted ones
# left out), each cut at MAX_LEN characters, every character outside [A-Za-z0-9._/ -] replaced by "?" (a file name can
# hold a newline, a backtick or markup, and it ends up in an issue). conflict-issue.sh turns it into the issue.
# cwd: the repository root, on the merged sync/upstream (anywhere else it refuses: its pathspecs are relative to the
# cwd, so from a subdirectory it would see no workflow file and pass). Runs git and jq only.
set -euo pipefail

BASE=refs/remotes/origin/main
ALLOWLIST=i18n/upstream-workflows.txt
DIR=.github/workflows
OURS=("$DIR/i18n-ci.yml" "$DIR/i18n-release.yml" "$DIR/i18n-sync.yml" "$DIR/localized-release.yml" "$ALLOWLIST")
MAX_PATHS=20
MAX_LEN=120

fail() {
  echo "::error::$*"
  exit 1
}

prefix="$(git rev-parse --show-prefix 2> /dev/null)" || fail "not inside a git repository: run this from the repository root"
[ -z "$prefix" ] || fail "run this from the repository root, not from $prefix"

# A path as it may be shown: safe characters only, bounded length.
safe() {
  local p
  p="$(printf '%s' "$1" | LC_ALL=C tr -c 'A-Za-z0-9._/ -' '?')"
  if [ "${#p}" -gt "$MAX_LEN" ]; then p="${p:0:MAX_LEN}..."; fi
  printf '%s' "$p"
}

# ---- the allowlist, from main ----
if ! list="$(git show "$BASE:$ALLOWLIST" 2> /dev/null)"; then
  fail "cannot read $ALLOWLIST from origin/main: it must be on main (it names every file allowed under $DIR/)"
fi
allowed=()
name_re='^[A-Za-z0-9._-]+\.ya?ml$'
while IFS= read -r line || [ -n "$line" ]; do
  line="${line%%#*}"
  line="${line#"${line%%[![:space:]]*}"}"
  line="${line%"${line##*[![:space:]]}"}"
  [ -n "$line" ] || continue
  [[ "$line" =~ $name_re ]] || fail "$ALLOWLIST on main has a line that is not a workflow file name: $(safe "$line")"
  allowed+=("$line")
done <<< "$list"

is_allowed() {
  local a
  for a in "${allowed[@]}"; do
    if [ "$1" = "$a" ]; then return 0; fi
  done
  return 1
}

# ---- (a) every file under .github/workflows of the merged tree is on the list ----
tree="$(mktemp)"
trap 'rm -f "$tree"' EXIT
git ls-tree -r -z --name-only HEAD -- "$DIR" > "$tree"
unlisted=()
total=0
while IFS= read -r -d '' path; do
  name="${path#"$DIR"/}"
  if [ "$name" != "$path" ] && [[ "$name" != */* ]] && is_allowed "$name"; then continue; fi
  total=$((total + 1))
  if [ "${#unlisted[@]}" -lt "$MAX_PATHS" ]; then unlisted+=("$(safe "$path")"); fi
done < "$tree"

# ---- (b) ours and the allowlist are main's ----
changed=()
for f in "${OURS[@]}"; do
  status=0
  git diff --quiet "$BASE" HEAD -- "$f" || status=$?
  case "$status" in
    0) ;;
    1) changed+=("$f") ;;
    *) fail "git diff failed (exit $status) for $f" ;;
  esac
done

if [ "$total" -eq 0 ] && [ "${#changed[@]}" -eq 0 ]; then
  echo "Workflow files: all on $ALLOWLIST (read from main); ours and the allowlist unchanged."
  exit 0
fi

for p in ${unlisted[@]+"${unlisted[@]}"}; do
  echo "::error::$p is not on $ALLOWLIST (main): a workflow there would run on the push of sync/upstream before review"
done
if [ "$total" -gt "${#unlisted[@]}" ]; then echo "::error::... and $((total - ${#unlisted[@]})) more file(s) not on $ALLOWLIST"; fi
for p in ${changed[@]+"${changed[@]}"}; do
  echo "::error::$p differs from main: it may change only on main"
done
json="$(jq -cn --argjson more "$((total - ${#unlisted[@]}))" \
  --argjson unlisted "$(jq -cn '$ARGS.positional' --args ${unlisted[@]+"${unlisted[@]}"})" \
  --argjson changed "$(jq -cn '$ARGS.positional' --args ${changed[@]+"${changed[@]}"})" \
  '{unlisted: $unlisted, changed: $changed, more: $more}')"
if [ -n "${GITHUB_OUTPUT:-}" ]; then echo "blocked=$json" >> "$GITHUB_OUTPUT"; fi
echo "::error::Nothing was pushed or translated. The conflict job opens an issue (label needs-manual-merge) saying what to do."
exit 1

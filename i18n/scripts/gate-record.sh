#!/usr/bin/env bash
# i18n-sync gate job, last step (`if: always()`): write the gate results for the publish job.
#
# usage: gate-record.sh <out-dir> <dist-dir>
#   <out-dir>/gate.json       [{"name": ..., "ok": true|false}, ...] in the fixed order below (the PR shows it)
#   <out-dir>/size-delta.txt  per-locale export size, e.g. "zh 1234 kB, en 1250 kB, ja 1251 kB, ko 1249 kB"
#
# Each gate step's `outcome` arrives in its OUTCOME_* variable (the workflow passes `steps.<id>.outcome` via env).
# Only "success" is ok: failure, cancelled, skipped (a gate that never ran proved nothing) and empty are not.
# RELEASE_CHANGED is the sync job's fingerprint result: only "false" is ok.
# A red gate is not this script's failure (the PR becomes a draft). It fails only on its own bookkeeping: an OUTCOME_*
# variable that was not passed at all means the workflow and this list disagree.
set -euo pipefail

out="${1:?usage: gate-record.sh <out-dir> <dist-dir>}"
dist="${2:?usage: gate-record.sh <out-dir> <dist-dir>}"

# The gates, one "name|variable" per line, in the order the PR lists them.
json="["
while IFS='|' read -r name var; do
  if [ -z "${!var+x}" ]; then
    echo "::error::$var was not passed to gate-record.sh: the workflow's env and this script's gate list disagree"
    exit 1
  fi
  outcome="${!var}"
  if [ "$outcome" = "success" ]; then ok=true; else ok=false; fi
  echo "$name: ${outcome:-(no outcome)}"
  json="$json{\"name\": \"$name\", \"ok\": $ok}, "
done << 'GATES'
go mod download|OUTCOME_GO_MOD
go build ./...|OUTCOME_GO_BUILD
go vet ./...|OUTCOME_GO_VET
go test -p 1 ./... (PostgreSQL)|OUTCOME_GO_TEST
web npm ci|OUTCOME_WEB_NPM_CI
web tsc --noEmit|OUTCOME_WEB_TSC
web npm test|OUTCOME_WEB_TEST
i18n tools npm test|OUTCOME_I18N_TEST
build-locales zh,en,ja,ko|OUTCOME_BUILD_LOCALES
installer build|OUTCOME_INSTALLER_BUILD
installer language smoke|OUTCOME_INSTALLER_SMOKE
embedded dist smoke (embedui)|OUTCOME_EMBEDUI_SMOKE
self-update probe (POJUN_UPDATE_REPO)|OUTCOME_PROBE
GATES

if [ "${RELEASE_CHANGED:-}" = "false" ]; then ok=true; else ok=false; fi
echo "upstream release.yml unchanged: $ok"
json="$json{\"name\": \"upstream release.yml unchanged\", \"ok\": $ok}]"

sizes=""
for loc in zh en ja ko; do
  if [ -d "$dist/$loc" ]; then
    part="$loc $(du -sk "$dist/$loc" | cut -f1) kB"
  else
    part="$loc missing"
  fi
  sizes="${sizes:+$sizes, }$part"
done

mkdir -p "$out"
printf '%s\n' "$json" > "$out/gate.json"
printf '%s\n' "$sizes" > "$out/size-delta.txt"
echo "size: $sizes"

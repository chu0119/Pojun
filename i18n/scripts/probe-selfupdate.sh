#!/usr/bin/env bash
# i18n-sync gate job: prove, on the synced tree and before any version is burned, that build.sh passes
# POJUN_UPDATE_REPO into the binary (the repository the binary self-updates from). The same check as the R64 probe in
# localized-release.yml: build.sh uses -trimpath, so `go version -m` does not show -ldflags; instead a build with a
# value only this run uses must carry it, and a build without the override must not.
#
# usage: probe-selfupdate.sh <work-dir>      (run from the repository root)
# env:   PROBE  a value only this run uses (the workflow passes ci-probe/<run_id>-<run_attempt>)
#        POJUN_* build knobs as in localized-release.yml (POJUN_SKIP_FRONTEND=1 needs server/webui/dist)
# Both builds go under <work-dir>, never into dist/.
set -euo pipefail

work="${1:?usage: probe-selfupdate.sh <work-dir>}"
probe="${PROBE:?PROBE (a value only this run uses) is required}"

fail() {
  echo "::error::$*"
  exit 1
}

POJUN_UPDATE_REPO="$probe" POJUN_OUTPUT_DIR="$work/probe" ./build.sh --target linux/amd64
env -u POJUN_UPDATE_REPO POJUN_OUTPUT_DIR="$work/control" ./build.sh --target linux/amd64

probe_bin="$work/probe/pojun-linux-amd64/pojun"
control_bin="$work/control/pojun-linux-amd64/pojun"
[ -f "$probe_bin" ] || fail "the probe binary $probe_bin is missing (does build.sh honour POJUN_OUTPUT_DIR?)"
[ -f "$control_bin" ] || fail "the control binary $control_bin is missing (does build.sh honour POJUN_OUTPUT_DIR?)"

hits="$(grep -a -c -F -- "$probe" "$probe_bin" || true)"
if [ "${hits:-0}" -lt 1 ]; then
  fail "POJUN_UPDATE_REPO did not reach the probe binary: build.sh is not patched (apply-patches)?"
fi
if grep -a -q -F -- "$probe" "$control_bin"; then
  fail "a build without POJUN_UPDATE_REPO carries the probe value"
fi
echo "POJUN_UPDATE_REPO reaches the binary ($hits hit(s)); a build without it does not carry the probe value."

// Fake command-line tools for the workflow and script tests (Task 15b): no network, every call recorded.
//
// fakeGh(dir) writes a fake `gh` into dir. Every call appends one JSON line to $FAKE_GH_LOG:
//   {argv, ghToken: "set" | "unset", ghRepo, body?}   (body = the content of --body-file, so a test can check it)
// The token VALUE is never logged; a test that finds the token in the log has found the script passing it in argv.
// Answers are keyed by the first two arguments ("pr list", "label create", "api repos/o/r/...", ...):
//   FAKE_GH_OUT  = JSON {key: text printed on stdout}
//   FAKE_GH_FAIL = JSON {key: {stderr, code}}  (exit with `code`, default 1, after printing `stderr`)
//
// loggingGit(dir) writes a `git` that appends its argv (shell-quoted) to $FAKE_GIT_LOG, writes any GIT_CONFIG_KEY_n /
// GIT_CONFIG_VALUE_n pairs it receives to $FAKE_GIT_SINK (kept apart from the log: they may carry the auth header),
// then runs the real git.

import { execFileSync } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

const FAKE_GH = `#!/usr/bin/env node
const fs = require("node:fs");
const argv = process.argv.slice(2);
const entry = { argv, ghToken: process.env.GH_TOKEN ? "set" : "unset", ghRepo: process.env.GH_REPO ?? null };
const bi = argv.indexOf("--body-file");
if (bi >= 0) entry.body = fs.readFileSync(argv[bi + 1], "utf8");
fs.appendFileSync(process.env.FAKE_GH_LOG, JSON.stringify(entry) + "\\n");
const key = argv.slice(0, 2).join(" ");
const fail = JSON.parse(process.env.FAKE_GH_FAIL || "{}");
if (fail[key]) {
  process.stderr.write(fail[key].stderr + "\\n");
  process.exit(fail[key].code ?? 1);
}
const out = JSON.parse(process.env.FAKE_GH_OUT || "{}");
if (out[key] !== undefined) process.stdout.write(out[key] + "\\n");
`;

export async function fakeGh(dir) {
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "gh"), FAKE_GH, { mode: 0o755 });
  return dir;
}

export async function loggingGit(dir) {
  const realGit = execFileSync("bash", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  await mkdir(dir, { recursive: true });
  await writeFile(
    join(dir, "git"),
    `#!/usr/bin/env bash
{ printf 'git'; printf ' %q' "$@"; printf '\\n'; } >> "$FAKE_GIT_LOG"
if [ -n "\${GIT_CONFIG_COUNT:-}" ]; then
  i=0
  while [ "$i" -lt "$GIT_CONFIG_COUNT" ]; do
    k="GIT_CONFIG_KEY_$i"
    v="GIT_CONFIG_VALUE_$i"
    printf '%s=%s\\n' "\${!k}" "\${!v}" >> "$FAKE_GIT_SINK"
    i=$((i + 1))
  done
fi
exec "${realGit}" "$@"
`,
    { mode: 0o755 },
  );
  return dir;
}

/** The parsed $FAKE_GH_LOG lines (an absent log = no call). */
export function ghCalls(text) {
  return text
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l));
}

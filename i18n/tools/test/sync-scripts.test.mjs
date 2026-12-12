// Task 15b: the shell scripts the i18n-sync workflow runs (i18n/scripts/*.sh), executed for real with bash.
//
// `gh` is a fake that records every call (test/helpers/fake-bin.mjs); `git` is the real one, against local bare
// repositories. No network, no sleeps. probe-selfupdate.sh needs Go and build.sh for real; here build.sh is a fake that
// writes a "binary", so what is proven is the script's own logic (which builds, which env, which checks), not Go.

import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { fakeGh, ghCalls, loggingGit } from "./helpers/fake-bin.mjs";
import { fill } from "./helpers/synth-catalog.mjs";
import { Catalog } from "../src/catalog.mjs";
import { collectProject } from "../src/extract/collect.mjs";
import { deriveReport, renderPrBody } from "../src/report.mjs";

const execFileP = promisify(execFile);
const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const SCRIPTS = join(ROOT, "i18n/scripts");
const CLI = fileURLToPath(new URL("../src/cli.mjs", import.meta.url));

const made = [];
after(() => Promise.all(made.map((d) => rm(d, { recursive: true, force: true }))));
const tmp = async (prefix) => {
  const d = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  made.push(d);
  return d;
};

const HOME = await tmp("pojun-scripts-home-");
/** Hermetic: no inherited GIT_*, GITHUB_*, RUNNER_*, GH_* values, no global or system git config. */
const baseEnv = () => {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) if (!/^(GIT_|GITHUB_|RUNNER_|GH_|FAKE_|POJUN_)/.test(k)) env[k] = v;
  return { ...env, HOME, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0" };
};

const git = async (cwd, ...args) => (await execFileP("git", args, { cwd, env: baseEnv() })).stdout.trim();
const commitAll = (cwd, msg, who = "t") =>
  git(cwd, "-c", `user.name=${who}`, "-c", `user.email=${who}@example.com`, "commit", "-q", "--allow-empty", "-m", msg);

/** Run an i18n/scripts script with bash; resolves to {code, stdout, stderr}. */
async function runScript(name, { cwd, env = {}, args = [] }) {
  try {
    const { stdout, stderr } = await execFileP("bash", ["--noprofile", "--norc", join(SCRIPTS, name), ...args], {
      cwd,
      env: { ...baseEnv(), ...env },
      maxBuffer: 64 << 20,
    });
    return { code: 0, stdout, stderr };
  } catch (err) {
    return { code: err.code, stdout: err.stdout ?? "", stderr: err.stderr ?? "" };
  }
}

/** A dir with a fake gh (and optionally the logging git) and the log paths; `env` puts them first on PATH. */
async function shims({ withGit = false } = {}) {
  const dir = await tmp("pojun-scripts-shim-");
  const bin = await fakeGh(join(dir, "bin"));
  if (withGit) await loggingGit(bin);
  const log = join(dir, "gh.log");
  const gitLog = join(dir, "git.log");
  const sink = join(dir, "git.sink");
  const env = (extra = {}) => ({
    ...extra,
    PATH: `${bin}:${extra.PATH ?? process.env.PATH}`,
    FAKE_GH_LOG: log,
    FAKE_GIT_LOG: gitLog,
    FAKE_GIT_SINK: sink,
    ...(extra.FAKE_GH_OUT && typeof extra.FAKE_GH_OUT !== "string" ? { FAKE_GH_OUT: JSON.stringify(extra.FAKE_GH_OUT) } : {}),
    ...(extra.FAKE_GH_FAIL && typeof extra.FAKE_GH_FAIL !== "string" ? { FAKE_GH_FAIL: JSON.stringify(extra.FAKE_GH_FAIL) } : {}),
  });
  const read = async (p) => (existsSync(p) ? readFile(p, "utf8") : "");
  return { env, calls: async () => ghCalls(await read(log)), gitLog: () => read(gitLog), sink: () => read(sink) };
}

// An obviously fake token, longer than 76 characters once base64-encoded with its prefix (GNU base64 wraps at 76).
const TOKEN = `fake-bot-token-${"0123456789".repeat(10)}`;
const HEADER_B64 = Buffer.from(`x-access-token:${TOKEN}`).toString("base64");

// ---- pr-publish.sh -----------------------------------------------------------------------------------------------

const ALL_OK = [
  { name: "go build ./...", ok: true },
  { name: "upstream release.yml unchanged", ok: true },
];
const ONE_RED = [
  { name: "go build ./...", ok: true },
  { name: "go test -p 1 ./... (PostgreSQL)", ok: false },
];

/**
 * The publish situation: a bare origin whose main is c1 and whose sync/upstream is c1 too (an older sync), and a work
 * clone of main that holds refs/heads/sync/upstream at TIP = c1 + a merge + a bot commit (what the bundle fetch leaves).
 * `human` pushes a reviewer commit onto origin's sync/upstream after that, so TIP is no longer a fast-forward.
 */
async function publishRepo({ human = false, branchOnOrigin = true } = {}) {
  const dir = await tmp("pojun-pub-");
  const origin = join(dir, "origin.git");
  const seed = join(dir, "seed");
  const work = join(dir, "work");
  await git(dir, "init", "-q", "--bare", "-b", "main", origin);
  await git(dir, "init", "-q", "-b", "main", seed);
  await writeFile(join(seed, "a.txt"), "a\n");
  await git(seed, "add", "a.txt");
  await commitAll(seed, "c1");
  await git(seed, "push", "-q", origin, "main");
  if (branchOnOrigin) await git(seed, "push", "-q", origin, "main:refs/heads/sync/upstream");
  await git(dir, "clone", "-q", origin, work);
  await git(work, "checkout", "-q", "--detach");
  await git(work, "checkout", "-q", "-b", "side");
  await writeFile(join(work, "side.txt"), "side\n");
  await git(work, "add", "side.txt");
  await commitAll(work, "side");
  await git(work, "checkout", "-q", "--detach", "main");
  await git(work, "-c", "user.name=t", "-c", "user.email=t@example.com", "merge", "-q", "--no-ff", "-m", "merge", "side");
  await writeFile(join(work, "i18n.txt"), "catalog\n");
  await git(work, "add", "i18n.txt");
  await commitAll(work, "bot");
  const tip = await git(work, "rev-parse", "HEAD");
  await git(work, "update-ref", "refs/heads/sync/upstream", tip);
  await git(work, "checkout", "-q", "main");
  await git(work, "branch", "-q", "-D", "side");
  if (human) {
    const h = join(dir, "human");
    await git(dir, "clone", "-q", "-b", "sync/upstream", origin, h);
    await writeFile(join(h, "human.txt"), "human\n");
    await git(h, "add", "human.txt");
    await commitAll(h, "human", "reviewer");
    await git(h, "push", "-q", "origin", "sync/upstream");
  }
  return { dir, origin, work, tip };
}

const originBranch = async (origin) => {
  try {
    return await git(origin, "rev-parse", "--verify", "-q", "refs/heads/sync/upstream");
  } catch {
    return null;
  }
};

async function publish(repo, { gate = ALL_OK, body = "## body\n", tag = "v1.2.3", releaseChanged = "false", gh = {}, withGit = false, env = {} } = {}) {
  const s = await shims({ withGit });
  const files = await tmp("pojun-pub-files-");
  const bodyFile = join(files, "pr-body.md");
  const gateFile = join(files, "gate.json");
  if (body !== null) await writeFile(bodyFile, body);
  if (gate !== null) await writeFile(gateFile, typeof gate === "string" ? gate : JSON.stringify(gate));
  const before = await originBranch(repo.origin);
  const res = await runScript("pr-publish.sh", {
    cwd: repo.work,
    env: s.env({
      GH_TOKEN: TOKEN,
      GH_REPO: "some-owner/some-repo",
      TAG: tag,
      TIP: repo.tip,
      BODY_FILE: bodyFile,
      GATE_FILE: gateFile,
      RELEASE_CHANGED: releaseChanged,
      FAKE_GH_OUT: { "pr list": "[]", ...gh.out },
      FAKE_GH_FAIL: gh.fail ?? {},
      ...env,
    }),
  });
  return { ...res, calls: await s.calls(), gitLog: await s.gitLog(), sink: await s.sink(), before, after: await originBranch(repo.origin), bodyFile };
}

const argvs = (calls) => calls.map((c) => c.argv);
const has = (calls, ...prefix) => calls.some((c) => prefix.every((p, i) => c.argv[i] === p));
const PR = (fields) => JSON.stringify([{ number: 5, isDraft: false, labels: [], ...fields }]);

describe("pr-publish.sh", () => {
  test("no open PR: lists, pushes the tip as a fast-forward, then creates a ready PR (every gate ok)", async () => {
    const repo = await publishRepo();
    const r = await publish(repo);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.equal(r.after, repo.tip, "origin's sync/upstream is the tip");
    assert.deepEqual(argvs(r.calls), [
      ["pr", "list", "--head", "sync/upstream", "--base", "main", "--state", "open", "--json", "number,isDraft,labels"],
      ["pr", "create", "--head", "sync/upstream", "--base", "main", "--title", "i18n: sync upstream v1.2.3", "--body-file", r.bodyFile],
    ]);
    assert.equal(r.calls[1].body, "## body\n");
    for (const c of r.calls) {
      assert.equal(c.ghToken, "set", "gh gets the token from GH_TOKEN");
      assert.equal(c.ghRepo, "some-owner/some-repo");
    }
  });

  test("a red gate: the new PR is a draft", async () => {
    const r = await publish(await publishRepo(), { gate: ONE_RED });
    assert.equal(r.code, 0, r.stdout + r.stderr);
    const create = r.calls.find((c) => c.argv[1] === "create");
    assert.ok(create.argv.includes("--draft"));
  });

  // R83: a run stopped by the spend cap, or with entries rejected twice, publishes a draft (the sync job's trusted
  // output translation_complete, 'true' only for a complete translation).
  test("translate ran but did not complete: the new PR is a draft even with every gate ok", async () => {
    const r = await publish(await publishRepo(), { env: { TRANSLATE_RAN: "true", TRANSLATION_COMPLETE: "false" } });
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.ok(r.calls.find((c) => c.argv[1] === "create").argv.includes("--draft"));
  });

  test("translate ran and the output is missing: a draft (only 'true' means complete)", async () => {
    const r = await publish(await publishRepo(), { env: { TRANSLATE_RAN: "true", TRANSLATION_COMPLETE: "" } });
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.ok(r.calls.find((c) => c.argv[1] === "create").argv.includes("--draft"));
  });

  test("translate ran and completed, every gate ok: ready; an open ready PR is turned into a draft when incomplete", async () => {
    const ready = await publish(await publishRepo(), { env: { TRANSLATE_RAN: "true", TRANSLATION_COMPLETE: "true" } });
    assert.equal(ready.code, 0, ready.stdout + ready.stderr);
    assert.ok(!ready.calls.find((c) => c.argv[1] === "create").argv.includes("--draft"));
    const undo = await publish(await publishRepo(), { env: { TRANSLATE_RAN: "true", TRANSLATION_COMPLETE: "false" }, gh: { out: { "pr list": PR({}) } } });
    assert.equal(undo.code, 0, undo.stdout + undo.stderr);
    assert.ok(has(undo.calls, "pr", "ready", "5", "--undo"));
  });

  for (const [what, env] of [
    ["TRANSLATE_RAN not true or empty", { TRANSLATE_RAN: "yes" }],
    ["TRANSLATION_COMPLETE not true, false or empty", { TRANSLATE_RAN: "true", TRANSLATION_COMPLETE: "True" }],
  ]) {
    test(`${what}: fails before anything`, async () => {
      const r = await publish(await publishRepo(), { env });
      assert.notEqual(r.code, 0);
      assert.match(r.stdout, /::error::/);
      assert.deepEqual(r.calls, []);
    });
  }

  test("release.yml changed: the label is created (`already exists` tolerated) before the push and put on the new PR", async () => {
    const repo = await publishRepo();
    const r = await publish(repo, {
      releaseChanged: "true",
      gh: { fail: { "label create": { stderr: 'label with name "release-workflow-changed" already exists; use `--force` to update its color and description' } } },
    });
    assert.equal(r.code, 0, r.stdout + r.stderr);
    const label = r.calls.find((c) => c.argv[0] === "label");
    assert.deepEqual(label.argv.slice(0, 3), ["label", "create", "release-workflow-changed"]);
    const create = r.calls.find((c) => c.argv[1] === "create" && c.argv[0] === "pr");
    const i = create.argv.indexOf("--label");
    assert.equal(create.argv[i + 1], "release-workflow-changed");
  });

  test("label creation fails for another reason: fails before the push, no PR call", async () => {
    const repo = await publishRepo();
    const r = await publish(repo, { releaseChanged: "true", gh: { fail: { "label create": { stderr: "HTTP 403: Resource not accessible by personal access token" } } } });
    assert.notEqual(r.code, 0);
    assert.match(r.stdout, /::error::.*release-workflow-changed/);
    assert.equal(r.after, r.before, "nothing pushed");
    assert.ok(!has(r.calls, "pr", "create") && !has(r.calls, "pr", "edit"));
  });

  test("one open PR: edited in place (title, body), never re-created; a ready PR with green gates stays ready", async () => {
    const r = await publish(await publishRepo(), { gh: { out: { "pr list": PR({}) } } });
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.deepEqual(argvs(r.calls).slice(1), [["pr", "edit", "5", "--title", "i18n: sync upstream v1.2.3", "--body-file", r.bodyFile]]);
  });

  test("one open ready PR, red gate: turned back into a draft", async () => {
    const r = await publish(await publishRepo(), { gate: ONE_RED, gh: { out: { "pr list": PR({}) } } });
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.ok(has(r.calls, "pr", "ready", "5", "--undo"));
  });

  test("one open draft PR, green gates: marked ready; red gates: left a draft (no ready call)", async () => {
    const green = await publish(await publishRepo(), { gh: { out: { "pr list": PR({ isDraft: true }) } } });
    assert.equal(green.code, 0, green.stdout + green.stderr);
    const ready = green.calls.filter((c) => c.argv[1] === "ready");
    assert.deepEqual(argvs(ready), [["pr", "ready", "5"]]);
    const red = await publish(await publishRepo(), { gate: ONE_RED, gh: { out: { "pr list": PR({ isDraft: true }) } } });
    assert.equal(red.code, 0);
    assert.ok(!red.calls.some((c) => c.argv[1] === "ready"));
  });

  test("labels follow release_changed on an existing PR: added when true, removed when false, untouched otherwise", async () => {
    const lbl = [{ name: "release-workflow-changed" }];
    const add = await publish(await publishRepo(), { releaseChanged: "true", gh: { out: { "pr list": PR({}) } } });
    assert.ok(has(add.calls, "pr", "edit", "5", "--add-label", "release-workflow-changed"));
    const keep = await publish(await publishRepo(), { releaseChanged: "true", gh: { out: { "pr list": PR({ labels: lbl }) } } });
    assert.ok(!keep.calls.some((c) => c.argv.includes("--add-label") || c.argv.includes("--remove-label")));
    const remove = await publish(await publishRepo(), { releaseChanged: "false", gh: { out: { "pr list": PR({ labels: lbl }) } } });
    assert.ok(has(remove.calls, "pr", "edit", "5", "--remove-label", "release-workflow-changed"));
    const none = await publish(await publishRepo(), { releaseChanged: "false", gh: { out: { "pr list": PR({}) } } });
    assert.ok(!none.calls.some((c) => c.argv.includes("--remove-label") || c.argv[0] === "label"));
  });

  test("two open PRs from sync/upstream: fails before the push", async () => {
    const repo = await publishRepo();
    const two = JSON.stringify([{ number: 5, isDraft: false, labels: [] }, { number: 6, isDraft: false, labels: [] }]);
    const r = await publish(repo, { gh: { out: { "pr list": two } } });
    assert.notEqual(r.code, 0);
    assert.match(r.stdout, /::error::.*more than one open PR/);
    assert.equal(r.after, r.before);
  });

  test("first sync (no sync/upstream on origin yet): the branch is created", async () => {
    const repo = await publishRepo({ branchOnOrigin: false });
    const r = await publish(repo);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.equal(r.before, null);
    assert.equal(r.after, repo.tip);
  });

  test("a reviewer pushed to sync/upstream meanwhile: the non-fast-forward push FAILS loud, origin keeps the human commit, no PR call", async () => {
    const repo = await publishRepo({ human: true });
    const r = await publish(repo);
    assert.notEqual(r.code, 0);
    assert.match(r.stdout, /::error::.*someone pushed to sync\/upstream/);
    assert.equal(r.after, r.before, "the human commit is still the tip");
    assert.notEqual(r.after, repo.tip);
    assert.ok(!has(r.calls, "pr", "create") && !has(r.calls, "pr", "edit"));
  });

  test("a body over 65000 bytes fails before the push with a clear message; exactly 65000 bytes passes", async () => {
    const over = await publish(await publishRepo(), { body: "字".repeat(21667) }); // 65001 bytes, 21667 characters
    assert.notEqual(over.code, 0);
    assert.match(over.stdout, /::error::PR body is 65001 bytes, over the 65000-byte limit/);
    assert.equal(over.after, over.before);
    assert.deepEqual(over.calls, []);
    const exact = await publish(await publishRepo(), { body: "a".repeat(65000) });
    assert.equal(exact.code, 0, exact.stdout + exact.stderr);
  });

  // R77: the report budgets the body in UTF-8 bytes, which is what this script measures. A CJK character is 3 bytes,
  // so a body budgeted in characters can pass the report and be refused here, after the translation was paid for.
  test("a CJK-heavy body from the real report (real web/src keys, long ja/ko values) passes the 65000-byte check", async () => {
    const { candidates } = await collectProject(join(ROOT, "web/src"));
    const keys = [...new Set(candidates.map((c) => c.key))].sort((a, b) => b.length - a.length || (a < b ? -1 : 1));
    const translated = keys.slice(0, 400);
    const catalog = Catalog.fromJsonl(
      translated
        .map((k) => JSON.stringify({ k, en: fill(k, "x"), ja: `${fill(k, "あ")}${"あ".repeat(200)}`, ko: `${fill(k, "가")}${"가".repeat(200)}`, locked: false, refs: ["web/src/a.tsx", "web/src/b.tsx"], since: "v1.2.3" }))
        .join("\n"),
    );
    const collected = { candidates: keys.slice(0, 1000).map((key) => ({ key })), skipped: [{ file: "a.tsx", line: 1, text: "甲", reason: "regex" }] };
    const body = renderPrBody(deriveReport({ tag: "v1.2.3", catalog, baseCatalog: new Catalog(), collected, gate: ALL_OK, sizeDelta: "zh 1 kB" }));
    // Without a byte budget the 200 new rows alone would be far over the limit: the precondition that makes this bite.
    const rowBytes = catalog.rows().slice(0, 200).reduce((n, r) => n + Buffer.byteLength(r.k + r.en + r.ja + r.ko), 0);
    assert.ok(rowBytes > 65000, `fixture too small: ${rowBytes} bytes in 200 rows`);
    const r = await publish(await publishRepo(), { body });
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.ok(has(r.calls, "pr", "create"));
    assert.equal(r.calls.at(-1).body, body);
  });

  for (const tag of ["v1.2", "1.2.3", "v1.2.3-rc1", "v1.2.3\nx", "", "v1.2.3;id", "../v1.2.3"]) {
    test(`tag ${JSON.stringify(tag)}: refused before anything (no gh call, no push)`, async () => {
      const r = await publish(await publishRepo(), { tag });
      assert.notEqual(r.code, 0);
      assert.match(r.stdout, /::error::tag .* is not vX\.Y\.Z/);
      assert.deepEqual(r.calls, []);
      assert.equal(r.after, r.before);
    });
  }

  for (const [what, gate] of [
    ["missing", null],
    ["not JSON", "{"],
    ["not an array", '{"name":"x","ok":true}'],
    ["empty", "[]"],
    ["ok not a boolean", '[{"name":"x","ok":"true"}]'],
  ]) {
    test(`gate file ${what}: fails before anything`, async () => {
      const r = await publish(await publishRepo(), { gate });
      assert.notEqual(r.code, 0);
      assert.match(r.stdout, /::error::gate file/);
      assert.deepEqual(r.calls, []);
      assert.equal(r.after, r.before);
    });
  }

  for (const [what, env] of [
    ["GH_TOKEN empty", { GH_TOKEN: "" }],
    ["TIP not a SHA", { TIP: "sync/upstream" }],
    ["TIP not in the clone", { TIP: "1".repeat(40) }],
    ["RELEASE_CHANGED not true/false", { RELEASE_CHANGED: "" }],
  ]) {
    test(`${what}: fails before anything`, async () => {
      const r = await publish(await publishRepo(), { env });
      assert.notEqual(r.code, 0);
      assert.match(r.stdout, /::error::/);
      assert.deepEqual(r.calls, []);
      assert.equal(r.after, r.before);
    });
  }

  test("an empty body file fails before anything", async () => {
    const r = await publish(await publishRepo(), { body: "" });
    assert.notEqual(r.code, 0);
    assert.deepEqual(r.calls, []);
  });

  test("the token never reaches argv, logs or output; the push gets it as a github.com-scoped auth header via env", async () => {
    const repo = await publishRepo();
    // GNU base64 wraps at 76 columns, BSD base64 does not: a wrapping base64 first on PATH makes the header's newline
    // removal matter on every host.
    const wrap = await tmp("pojun-b64-");
    const realB64 = (await execFileP("bash", ["-c", "command -v base64"])).stdout.trim();
    await writeFile(join(wrap, "base64"), `#!/usr/bin/env bash\n"${realB64}" "$@" | fold -w 76\n`, { mode: 0o755 });
    const r = await publish(repo, { withGit: true, releaseChanged: "true", gate: ONE_RED, env: { PATH: `${wrap}:${process.env.PATH}` } });
    assert.equal(r.code, 0, r.stdout + r.stderr);
    for (const [where, text] of [
      ["gh log", JSON.stringify(r.calls)],
      ["git argv log", r.gitLog],
      ["stderr", r.stderr],
    ]) {
      assert.ok(!text.includes(TOKEN), `raw token in ${where}`);
      assert.ok(!text.includes(HEADER_B64), `encoded token in ${where}`);
    }
    assert.ok(!r.stdout.includes(TOKEN), "raw token on stdout");
    const b64Lines = r.stdout.split("\n").filter((l) => l.includes(HEADER_B64));
    assert.deepEqual(b64Lines, [`::add-mask::${HEADER_B64}`], "the encoded token appears only in its mask command");
    assert.equal(r.sink.trim(), `http.https://github.com/.extraheader=AUTHORIZATION: basic ${HEADER_B64}`);
    const push = r.gitLog.split("\n").filter((l) => / push /.test(l));
    assert.deepEqual(push, [`git -c core.hooksPath=/dev/null push origin ${repo.tip}:refs/heads/sync/upstream`]);
  });
});

// ---- workflow-guard.sh -------------------------------------------------------------------------------------------

const WORKFLOWS = ["release.yml", "ci.yml", "macos-install-smoke.yml", "i18n-ci.yml", "i18n-release.yml", "i18n-sync.yml", "localized-release.yml"];

/**
 * The sync job after the local merge: origin's main holds the seven workflows and the real allowlist; the work clone is
 * on sync/upstream, where `change(work)` (the "merge") has been committed.
 */
async function guardRepo(change, { allowlist, script = false } = {}) {
  const dir = await tmp("pojun-guard-");
  const origin = join(dir, "origin.git");
  const work = join(dir, "work");
  await git(dir, "init", "-q", "--bare", "-b", "main", origin);
  await git(dir, "init", "-q", "-b", "main", work);
  await mkdir(join(work, ".github/workflows"), { recursive: true });
  await mkdir(join(work, "i18n"));
  for (const f of WORKFLOWS) await writeFile(join(work, ".github/workflows", f), `name: ${f}\n`);
  if (script) {
    await mkdir(join(work, "i18n/scripts"), { recursive: true });
    await writeFile(join(work, "i18n/scripts/workflow-guard.sh"), await readFile(join(SCRIPTS, "workflow-guard.sh")));
  }
  if (allowlist !== false) await writeFile(join(work, "i18n/upstream-workflows.txt"), allowlist ?? (await readFile(join(ROOT, "i18n/upstream-workflows.txt"), "utf8")));
  else await writeFile(join(work, "i18n/.keep"), "");
  await git(work, "add", "-A");
  await commitAll(work, "main");
  await git(work, "remote", "add", "origin", origin);
  await git(work, "push", "-q", "origin", "main");
  await git(work, "fetch", "-q", "origin");
  await git(work, "checkout", "-q", "-b", "sync/upstream");
  // A change that returns "staged" has written the index itself (a file the case-insensitive macOS file system cannot hold).
  if ((await change(work)) !== "staged") await git(work, "add", "-A");
  await commitAll(work, "merge upstream");
  const out = join(dir, "github-output");
  await writeFile(out, "");
  const r = await runScript("workflow-guard.sh", { cwd: work, env: { GITHUB_OUTPUT: out } });
  const output = await readFile(out, "utf8");
  const m = /^blocked=(.*)$/m.exec(output);
  return { ...r, output, blocked: m ? JSON.parse(m[1]) : null, dir, origin, work };
}
const wf = (work, name, text = "on: push\n") => mkdir(dirname(join(work, ".github/workflows", name)), { recursive: true }).then(() => writeFile(join(work, ".github/workflows", name), text));

describe("workflow-guard.sh: no unreviewed workflow file leaves the sync job (R78)", () => {
  test("only allowed files, ours unchanged, an upstream workflow edited: passes, nothing written to the output", async () => {
    const r = await guardRepo((w) => wf(w, "ci.yml", "name: ci\n# edited upstream\n"));
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.equal(r.output, "");
  });

  for (const [what, change, unlisted] of [
    ["an added workflow", (w) => wf(w, "new.yml"), [".github/workflows/new.yml"]],
    ["an added .yaml", (w) => wf(w, "ci.yaml"), [".github/workflows/ci.yaml"]],
    ["a workflow in a subdirectory with an allowed name", (w) => wf(w, "sub/release.yml"), [".github/workflows/sub/release.yml"]],
    [
      "a name differing only in case",
      async (w) => {
        const sha = await git(w, "rev-parse", "HEAD:.github/workflows/release.yml");
        await git(w, "update-index", "--add", "--cacheinfo", `100644,${sha},.github/workflows/Release.yml`);
        return "staged";
      },
      [".github/workflows/Release.yml"],
    ],
    ["release.yml renamed", (w) => git(w, "mv", ".github/workflows/release.yml", ".github/workflows/release-v2.yml"), [".github/workflows/release-v2.yml"]],
  ]) {
    test(`${what}: refused, the path named in the one-line output`, async () => {
      const r = await guardRepo(change);
      assert.notEqual(r.code, 0);
      assert.match(r.stdout, /::error::/);
      assert.deepEqual(r.blocked, { unlisted, changed: [], more: 0 });
      assert.equal(r.output.split("\n").filter(Boolean).length, 1, "one output line");
    });
  }

  test(".github/workflows replaced by a file: refused", async () => {
    const r = await guardRepo(async (w) => {
      await rm(join(w, ".github/workflows"), { recursive: true });
      await writeFile(join(w, ".github/workflows"), "not a directory\n");
    });
    assert.notEqual(r.code, 0);
    assert.deepEqual(r.blocked.unlisted, [".github/workflows"]);
  });

  for (const f of ["i18n-ci.yml", "i18n-release.yml", "i18n-sync.yml", "localized-release.yml"]) {
    test(`our ${f} changed by the merge: refused`, async () => {
      const r = await guardRepo((w) => wf(w, f, "name: hijacked\n"));
      assert.notEqual(r.code, 0);
      assert.deepEqual(r.blocked, { unlisted: [], changed: [`.github/workflows/${f}`], more: 0 });
    });
  }

  test("our i18n-sync.yml deleted by the merge: refused", async () => {
    const r = await guardRepo((w) => rm(join(w, ".github/workflows/i18n-sync.yml")));
    assert.notEqual(r.code, 0);
    assert.deepEqual(r.blocked.changed, [".github/workflows/i18n-sync.yml"]);
  });

  test("the merge adds a workflow AND allows it in its own copy of the allowlist: both refused (the list is main's)", async () => {
    const r = await guardRepo(async (w) => {
      await wf(w, "new.yml");
      const list = await readFile(join(w, "i18n/upstream-workflows.txt"), "utf8");
      await writeFile(join(w, "i18n/upstream-workflows.txt"), `${list}new.yml\n`);
    });
    assert.notEqual(r.code, 0);
    assert.deepEqual(r.blocked, { unlisted: [".github/workflows/new.yml"], changed: ["i18n/upstream-workflows.txt"], more: 0 });
  });

  test("a hostile file name (newline, backtick, mention, markup, a newline that names an allowed file): refused, and only a safe form leaves", async () => {
    const name = "x`@everyone <img src=y>\nci.yml";
    const r = await guardRepo((w) => wf(w, name));
    assert.notEqual(r.code, 0);
    assert.equal(r.output.split("\n").filter(Boolean).length, 1, "one output line");
    assert.equal(r.blocked.unlisted.length, 1);
    const [p] = r.blocked.unlisted;
    assert.match(p, /^[A-Za-z0-9._\/ ?-]+$/, p);
    assert.ok(!r.stdout.includes("@everyone") && !r.stdout.includes("<img"), "nor in the log");
    // What the conflict job does with it: the issue names the safe form inside a code block.
    const issue = await conflictIssue({ args: ["workflow-change"], env: { BLOCKED: JSON.stringify(r.blocked) } });
    assert.equal(issue.code, 0, issue.stdout + issue.stderr);
    assert.ok(issue.calls.at(-1).body.includes(`\`\`\`text\n${p}\n\`\`\``));
  });

  test("many offending files: at most 20 named, the rest counted; a long name is cut", async () => {
    const r = await guardRepo(async (w) => {
      for (let i = 0; i < 25; i++) await wf(w, `n${String(i).padStart(2, "0")}.yml`);
      await wf(w, `${"a".repeat(200)}.yml`);
    });
    assert.notEqual(r.code, 0);
    assert.equal(r.blocked.unlisted.length, 20);
    assert.equal(r.blocked.more, 6);
    assert.ok(r.blocked.unlisted.every((p) => p.length <= 123), "cut at 120 characters plus ...");
    const issue = await conflictIssue({ args: ["workflow-change"], env: { BLOCKED: JSON.stringify(r.blocked) } });
    assert.equal(issue.code, 0, issue.stdout + issue.stderr);
    assert.match(issue.calls.at(-1).body, /\n\.\.\. and 6 more\n```/);
  });

  // R88: the pathspecs are relative to the cwd, so from a subdirectory the guard would see no workflow at all and pass.
  // The issue's line (main's copy, piped) runs from wherever the human stands.
  const pipedGuard = "(set -o pipefail; git show origin/main:i18n/scripts/workflow-guard.sh | bash)";
  const human = () => ({ ...baseEnv(), GIT_AUTHOR_NAME: "reviewer", GIT_AUTHOR_EMAIL: "reviewer@example.com", GIT_COMMITTER_NAME: "reviewer", GIT_COMMITTER_EMAIL: "reviewer@example.com" });
  const sh = (line, cwd) => execFileP("bash", ["-c", line], { cwd, env: human() }).then((r) => ({ code: 0, ...r }), (e) => ({ code: e.code, stdout: e.stdout ?? "", stderr: e.stderr ?? "" }));

  test("run from a subdirectory (main's copy piped, as the issue says) with an unlisted workflow in HEAD: refused, never a false pass", async () => {
    const r = await guardRepo((w) => wf(w, "evil.yml"), { script: true });
    for (const sub of ["i18n", "i18n/scripts", ".github/workflows"]) {
      const res = await sh(pipedGuard, join(r.work, sub));
      assert.equal(res.code, 1, `${sub}: ${res.stdout}${res.stderr}`);
      assert.match(res.stdout, new RegExp(`::error::run this from the repository root, not from ${sub.replace(".", "\\.")}/`));
      assert.doesNotMatch(res.stdout, /Workflow files: all on/);
    }
    const root = await sh(pipedGuard, r.work);
    assert.equal(root.code, 1);
    assert.match(root.stdout, /evil\.yml is not on/);
  });

  test("run outside any git repository: fails loud", async () => {
    const res = await runScript("workflow-guard.sh", { cwd: await tmp("pojun-guard-nogit-") });
    assert.equal(res.code, 1, res.stdout + res.stderr);
    assert.match(res.stdout, /::error::not inside a git repository/);
  });

  // The remedies the merge-conflict issue gives for a refusal, each run for real and ending in a pass and a push.
  test("remedy for 'not on the allowlist' by allowing it: the name on main, fetch, merge main, the guard line passes and pushes", async () => {
    const r = await guardRepo((w) => wf(w, "new.yml"), { script: true });
    assert.equal(r.code, 1);
    const main = join(r.dir, "main-pr");
    await git(r.dir, "clone", "-q", r.origin, main);
    const list = await readFile(join(main, "i18n/upstream-workflows.txt"), "utf8");
    await writeFile(join(main, "i18n/upstream-workflows.txt"), `${list}new.yml\n`);
    await git(main, "add", "-A");
    await commitAll(main, "allow new.yml");
    await git(main, "push", "-q", "origin", "main");
    const before = await sh(pipedGuard, r.work);
    assert.equal(before.code, 1, "allowing on main alone does not pass: the branch's allowlist must be main's too");
    for (const line of ["git fetch origin", "git merge --no-edit origin/main", `${pipedGuard} && git push origin sync/upstream`]) {
      const res = await sh(line, r.work);
      assert.equal(res.code, 0, `${line}: ${res.stdout}${res.stderr}`);
    }
    assert.match(await git(r.origin, "ls-tree", "-r", "--name-only", "refs/heads/sync/upstream", "--", ".github/workflows/new.yml"), /new\.yml/);
  });

  test("remedy for 'differs from main': checkout main's copy, commit, the guard line passes and pushes (git rm -f would not)", async () => {
    const r = await guardRepo((w) => wf(w, "i18n-sync.yml", "name: hijacked\n"), { script: true });
    assert.equal(r.code, 1);
    for (const line of ["git rm -q -f -- '.github/workflows/i18n-sync.yml'", "git commit -q -m delete"]) assert.equal((await sh(line, r.work)).code, 0, line);
    assert.equal((await sh(pipedGuard, r.work)).code, 1, "deleting a file of ours still differs from main");
    for (const line of ["git checkout origin/main -- '.github/workflows/i18n-sync.yml'", "git commit -q -m restore", `${pipedGuard} && git push origin sync/upstream`]) {
      const res = await sh(line, r.work);
      assert.equal(res.code, 0, `${line}: ${res.stdout}${res.stderr}`);
    }
    assert.equal(await git(r.origin, "show", "refs/heads/sync/upstream:.github/workflows/i18n-sync.yml"), "name: i18n-sync.yml");
  });

  test("the allowlist missing on main: fails loud, no output (nothing to tell the issue)", async () => {
    const r = await guardRepo(() => {}, { allowlist: false });
    assert.notEqual(r.code, 0);
    assert.match(r.stdout, /::error::cannot read i18n\/upstream-workflows\.txt from origin\/main/);
    assert.equal(r.output, "");
  });

  test("an allowlist line that is not a workflow file name: fails loud (a typo must not allow something else)", async () => {
    const r = await guardRepo(() => {}, { allowlist: "release.yml\nci.yml\nmacos-install-smoke.yml\ni18n-ci.yml\ni18n-release.yml\ni18n-sync.yml\nlocalized-release.yml\n*.yml\n" });
    assert.notEqual(r.code, 0);
    assert.match(r.stdout, /::error::i18n\/upstream-workflows\.txt/);
    assert.equal(r.output, "");
  });
});

// ---- conflict-issue.sh -------------------------------------------------------------------------------------------

async function conflictIssue({ tag = "v1.2.3", gh = {}, env = {}, args = [] } = {}) {
  const s = await shims();
  const cwd = await tmp("pojun-conflict-");
  const res = await runScript("conflict-issue.sh", {
    cwd,
    args,
    env: s.env({ GH_TOKEN: "fake-default-token", GH_REPO: "some-owner/some-repo", TAG: tag, FAKE_GH_OUT: { "issue list": "[]", ...gh.out }, FAKE_GH_FAIL: gh.fail ?? {}, ...env }),
  });
  return { ...res, calls: await s.calls() };
}

const TITLE = "i18n: upstream v1.2.3 needs a manual merge";
const GUARD_AND_PUSH = "(set -o pipefail; git show origin/main:i18n/scripts/workflow-guard.sh | bash) && git push origin sync/upstream";
/** The commands of the (first) ```bash block of an issue body, indented or not, one per line. */
const bashBlockLines = (body) => {
  const m = /```bash\n([\s\S]*?)\n\s*```/.exec(body);
  assert.ok(m, "the body has a ```bash block");
  return m[1].split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#"));
};

describe("conflict-issue.sh", () => {
  test("no open issue: ensures the label, then creates ONE issue with the title, label and the merge instructions", async () => {
    const r = await conflictIssue();
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.deepEqual(r.calls[0].argv.slice(0, 3), ["label", "create", "needs-manual-merge"]);
    assert.deepEqual(r.calls[1].argv, ["issue", "list", "--label", "needs-manual-merge", "--state", "open", "--json", "number,title", "--limit", "100"]);
    assert.equal(r.calls.length, 3);
    const create = r.calls[2];
    assert.deepEqual(create.argv.slice(0, 6), ["issue", "create", "--title", TITLE, "--label", "needs-manual-merge"]);
    assert.equal(create.argv[6], "--body-file");
    const body = create.body;
    assert.match(body, /git fetch --no-tags <I18N_UPSTREAM_URL> \+refs\/tags\/v1\.2\.3:refs\/upstream\/v1\.2\.3/);
    assert.match(body, /git merge --no-edit refs\/upstream\/v1\.2\.3/);
    assert.match(body, /git push origin sync\/upstream/);
    assert.match(body, /Do \*\*not\*\* edit `i18n\/UPSTREAM`/);
    assert.match(body, /next scheduled run/);
    assert.doesNotMatch(body, /@TAG@|chu0119|shidevil|https:\/\/github\.com\/[^ )]*\/[^ )]*\.git/);
    assert.ok(r.calls.every((c) => c.ghToken === "set"));
  });

  test("an open issue with the same title: its body is refreshed in place, nothing created", async () => {
    const r = await conflictIssue({ gh: { out: { "issue list": JSON.stringify([{ number: 3, title: "something else" }, { number: 9, title: TITLE }]) } } });
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.deepEqual(r.calls.at(-1).argv.slice(0, 4), ["issue", "edit", "9", "--body-file"]);
    assert.ok(!has(r.calls, "issue", "create"));
  });

  test("only an older tag's issue is open: a new one is created for this tag", async () => {
    const r = await conflictIssue({ gh: { out: { "issue list": JSON.stringify([{ number: 3, title: "i18n: upstream v1.2.2 needs a manual merge" }]) } } });
    assert.equal(r.code, 0);
    assert.ok(has(r.calls, "issue", "create"));
    assert.ok(!has(r.calls, "issue", "edit"));
  });

  test("label creation fails for another reason than `already exists`: fails, no issue call", async () => {
    const ok = await conflictIssue({ gh: { fail: { "label create": { stderr: 'label with name "needs-manual-merge" already exists' } } } });
    assert.equal(ok.code, 0);
    const bad = await conflictIssue({ gh: { fail: { "label create": { stderr: "HTTP 403: Resource not accessible by integration" } } } });
    assert.notEqual(bad.code, 0);
    assert.ok(!bad.calls.some((c) => c.argv[0] === "issue"));
  });

  test("the reason merge-conflict given explicitly: the same issue as without a reason", async () => {
    const plain = await conflictIssue();
    const explicit = await conflictIssue({ args: ["merge-conflict"] });
    assert.equal(explicit.code, 0, explicit.stdout + explicit.stderr);
    assert.deepEqual(argvs(explicit.calls).map((a) => a.slice(0, 4)), argvs(plain.calls).map((a) => a.slice(0, 4)));
    assert.equal(explicit.calls.at(-1).body, plain.calls.at(-1).body);
  });

  // R86: a hand merge must not push a tree the workflow guard never checked (a hostile upstream can pair a conflict
  // with a new workflow). Both bodies run the guard after the merges and before the push.
  // R87: main's copy of the guard (a hostile tag could carry its own), fed on stdin; pipefail so that a failing
  // `git show` cannot look like a pass; chained to the push so that a pasted block never pushes after a refusal.
  for (const reason of ["merge-conflict", "workflow-change"]) {
    test(`${reason} body: the push is chained to main's guard, after the merges, in a pasteable bash block`, async () => {
      const env = reason === "workflow-change" ? { BLOCKED: JSON.stringify({ unlisted: [".github/workflows/new.yml"], changed: [], more: 0 }) } : {};
      const r = await conflictIssue({ args: [reason], env });
      assert.equal(r.code, 0, r.stdout + r.stderr);
      const lines = bashBlockLines(r.calls.at(-1).body);
      assert.equal(lines.at(-1), GUARD_AND_PUSH, "the last command: the guard, then the push only if it passed");
      assert.equal(lines.filter((l) => l.includes("git push")).length, 1, "no other push");
      assert.ok(lines.findIndex((l) => /^git merge /.test(l)) < lines.length - 1);
      assert.ok(!lines.some((l) => l.includes("bash i18n/scripts/workflow-guard.sh")), "never the merged tree's copy");
    });
  }

  test("merge-conflict body: what to do when the guard refuses, right there (no workflow-change issue is open on this path)", async () => {
    const body = (await conflictIssue()).calls.at(-1).body;
    assert.ok(
      body.includes(
        [
          "If the guard refuses, nothing is pushed.",
          "For a file it says is not on the allowlist: either `git rm -f -- '<path>'`, `git commit`, and run the guard line again; or allow the name on `main` (`i18n/upstream-workflows.txt`, a normal PR), then `git fetch origin`, `git merge --no-edit origin/main` and run the guard line again.",
          "For a file it says differs from main: `git checkout origin/main -- '<path>'`, `git commit`, and run the guard line again.",
        ].join("\n"),
      ),
    );
  });

  // A merge commit opens an editor, which would swallow the pasted lines after it.
  for (const reason of ["merge-conflict", "workflow-change"]) {
    test(`${reason} body: every pasted merge that can make a merge commit has --no-edit`, async () => {
      const env = reason === "workflow-change" ? { BLOCKED: JSON.stringify({ unlisted: [".github/workflows/new.yml"], changed: [], more: 0 }) } : {};
      const lines = bashBlockLines((await conflictIssue({ args: [reason], env })).calls.at(-1).body).filter((l) => /^git merge /.test(l));
      assert.ok(lines.includes("git merge --no-edit origin/main"), lines.join("\n"));
      for (const l of lines) assert.match(l, /^git merge --no-(edit|commit) /, l);
    });
  }

  test("workflow-change body, item 2: a pipeline file is restored from main with git checkout, and the guard runs before pushing", async () => {
    const r = await conflictIssue({ args: ["workflow-change"], env: { BLOCKED: JSON.stringify({ unlisted: [], changed: [".github/workflows/i18n-sync.yml"], more: 0 }) } });
    assert.match(r.calls.at(-1).body, /\n2\. \*\*A file of this pipeline changed\.\*\*[^\n]*`git checkout origin\/main -- '<path>'`[^\n]*run the guard as above before pushing/);
  });

  test("an unknown reason: refused, no gh call", async () => {
    const r = await conflictIssue({ args: ["other"] });
    assert.notEqual(r.code, 0);
    assert.deepEqual(r.calls, []);
  });

  describe("reason workflow-change (workflow-guard.sh refused the merged tree)", () => {
    const WTITLE = "i18n: upstream v1.2.3 changes workflow files";
    const BLOCKED = JSON.stringify({ unlisted: [".github/workflows/new.yml", ".github/workflows/x??everyone ?img src?y??ci.yml"], changed: [".github/workflows/i18n-sync.yml"], more: 3 });
    const workflowIssue = (blocked = BLOCKED, extra = {}) => conflictIssue({ args: ["workflow-change"], env: { BLOCKED: blocked }, ...extra });

    test("one issue (label needs-manual-merge) naming every path in a code block, the count left out, and what to do", async () => {
      const r = await workflowIssue();
      assert.equal(r.code, 0, r.stdout + r.stderr);
      const create = r.calls.at(-1);
      assert.deepEqual(create.argv.slice(0, 6), ["issue", "create", "--title", WTITLE, "--label", "needs-manual-merge"]);
      const body = create.body;
      assert.match(body, /```text\n\.github\/workflows\/new\.yml\n\.github\/workflows\/x\?\?everyone \?img src\?y\?\?ci\.yml\n\.\.\. and 3 more\n```/);
      assert.match(body, /```text\n\.github\/workflows\/i18n-sync\.yml\n```/);
      assert.match(body, /Nothing was pushed/);
      assert.match(body, /i18n\/upstream-workflows\.txt/);
      assert.match(body, /Run workflow/);
      assert.doesNotMatch(body, /@TAG@|@PATHS|chu0119|shidevil/);
    });

    test("allowing a file: the allowlist trusts a name, not content, so the issue says to disable it once it appears", async () => {
      const body = (await workflowIssue()).calls.at(-1).body;
      assert.ok(
        body.includes(
          "The allowlist trusts a name, not content. Unless you accept that every future upstream version of this file runs before review, disable it (`gh workflow disable <file>`) once it appears in Actions after its first run, and confirm it shows `disabled_manually`.",
        ),
      );
    });

    test("deleting a file: a later release that changes it is a merge-conflict issue (modify/delete), never 'stops here again'", async () => {
      const body = (await workflowIssue()).calls.at(-1).body;
      assert.doesNotMatch(body, /stops here again/);
      assert.match(body, /A later upstream release that changes the file arrives as a merge-conflict issue \(modify\/delete\): `git rm` it again and run the guard before pushing\./);
    });

    test("a name with ' ; $ or a backtick is to be tab-completed, never pasted between quotes", async () => {
      const body = (await workflowIssue()).calls.at(-1).body;
      assert.ok(body.includes("If a name contains ' ; $ or a backtick, tab-complete it instead of pasting."));
    });

    test("a pipeline file changed (item 2): the guard is run before pushing", async () => {
      const body = (await workflowIssue()).calls.at(-1).body;
      assert.match(body, /\n2\. \*\*A file of this pipeline changed\.\*\*[^\n]*run the guard as above before pushing/);
    });

    test("the shown paths are cleaned, so the issue says how to get the real names and to quote them", async () => {
      const body = (await workflowIssue()).calls.at(-1).body;
      assert.ok(body.includes("`git ls-tree -r --name-only refs/upstream/v1.2.3 -- .github/workflows`"));
      assert.match(body, /[Qq]uote/);
    });

    test("an open issue with that title is refreshed in place", async () => {
      const r = await workflowIssue(BLOCKED, { gh: { out: { "issue list": JSON.stringify([{ number: 4, title: WTITLE }]) } } });
      assert.equal(r.code, 0, r.stdout + r.stderr);
      assert.deepEqual(r.calls.at(-1).argv.slice(0, 4), ["issue", "edit", "4", "--body-file"]);
    });

    for (const [what, blocked] of [
      ["missing", ""],
      ["not JSON", "{"],
      ["a path with a backtick", JSON.stringify({ unlisted: [".github/workflows/a`b.yml"], changed: [], more: 0 })],
      ["a path with a newline", JSON.stringify({ unlisted: [".github/workflows/a\nb.yml"], changed: [], more: 0 })],
      ["a path with @", JSON.stringify({ unlisted: [".github/workflows/@everyone.yml"], changed: [], more: 0 })],
      ["a path too long", JSON.stringify({ unlisted: [`.github/workflows/${"a".repeat(130)}.yml`], changed: [], more: 0 })],
      ["more than 20 paths", JSON.stringify({ unlisted: Array.from({ length: 21 }, (_, i) => `.github/workflows/n${i}.yml`), changed: [], more: 0 })],
      ["nothing to report", JSON.stringify({ unlisted: [], changed: [], more: 0 })],
      ["more not a count", JSON.stringify({ unlisted: [".github/workflows/n.yml"], changed: [], more: "3" })],
    ]) {
      test(`BLOCKED ${what}: refused before any issue call`, async () => {
        const r = await workflowIssue(blocked);
        assert.notEqual(r.code, 0);
        assert.ok(!r.calls.some((c) => c.argv[0] === "issue"));
      });
    }
  });

  for (const tag of ["v1.2", "", "v1.2.3\nx", "v1.2.3`id`"]) {
    test(`tag ${JSON.stringify(tag)}: refused, no gh call`, async () => {
      const r = await conflictIssue({ tag });
      assert.notEqual(r.code, 0);
      assert.deepEqual(r.calls, []);
    });
  }

  // The issue's commands, run for real: upstream U has v1.0.0 and v1.1.0; our main changed app.txt where v1.1.0 also
  // changed it, so `sync` reports a conflict. A human follows the issue on a fresh clone; the next sync must be
  // `ready` (the tag recorded by the bot, so the pipeline translates and publishes). Bumping i18n/UPSTREAM by hand
  // instead makes every later run a noop: that is why the issue says not to.
  describe("following the issue's commands", () => {
    const BOT = "pojun-i18n-bot <pojun-i18n-bot@users.noreply.github.com>";
    const author = (who) => ["-c", `user.name=${who}`, "-c", `user.email=${who}@example.com`];

    /**
     * `older`: origin already has a sync/upstream from an earlier sync, and main moved on after it. `evil`: the conflicting
     * release also adds a workflow (what a hostile upstream would do, so that the hand merge pushes it).
     */
    async function conflicted({ older = false, evil = false, conflict = true } = {}) {
      const dir = await tmp("pojun-conflict-real-");
      const U = join(dir, "upstream");
      const O = join(dir, "origin.git");
      const seed = join(dir, "seed");
      await git(dir, "init", "-q", "-b", "main", U);
      await writeFile(join(U, "app.txt"), "app 1.0\n");
      await git(U, "add", "app.txt");
      await commitAll(U, "upstream 1.0");
      await git(U, "-c", "user.name=t", "-c", "user.email=t@example.com", "tag", "-a", "v1.0.0", "-m", "v1.0.0");
      await git(dir, "clone", "-q", "--no-tags", U, seed);
      await mkdir(join(seed, "i18n/scripts"), { recursive: true });
      await writeFile(join(seed, "i18n/UPSTREAM"), "v1.0.0\n");
      await writeFile(join(seed, "app.txt"), "app 1.0, ours\n");
      // What main really holds for the guard the issue tells the human to run: the script, the allowlist, the workflows.
      await writeFile(join(seed, "i18n/scripts/workflow-guard.sh"), await readFile(join(SCRIPTS, "workflow-guard.sh")));
      await writeFile(join(seed, "i18n/upstream-workflows.txt"), await readFile(join(ROOT, "i18n/upstream-workflows.txt")));
      await mkdir(join(seed, ".github/workflows"), { recursive: true });
      for (const f of WORKFLOWS) await writeFile(join(seed, ".github/workflows", f), `name: ${f}\n`);
      await git(seed, "add", "-A");
      await commitAll(seed, "ours");
      await git(dir, "init", "-q", "--bare", "-b", "main", O);
      await git(seed, "push", "-q", O, "main");
      if (older) {
        await git(seed, "checkout", "-q", "-b", "sync/upstream");
        await writeFile(join(seed, "notes.txt"), "older sync\n");
        await git(seed, "add", "notes.txt");
        await commitAll(seed, "older sync");
        await git(seed, "push", "-q", O, "sync/upstream");
        await git(seed, "checkout", "-q", "main");
        await writeFile(join(seed, "main.txt"), "main moved\n");
        await git(seed, "add", "main.txt");
        await commitAll(seed, "main moved");
        await git(seed, "push", "-q", O, "main");
      }
      if (conflict) await writeFile(join(U, "app.txt"), "app 1.1\n");
      else await writeFile(join(U, "other.txt"), "upstream 1.1\n");
      if (evil) {
        await mkdir(join(U, ".github/workflows"), { recursive: true });
        await writeFile(join(U, ".github/workflows/evil.yml"), "on: push\npermissions:\n  contents: write\n");
      }
      await git(U, "add", "-A");
      await commitAll(U, "upstream 1.1");
      await git(U, "-c", "user.name=t", "-c", "user.email=t@example.com", "tag", "-a", "v1.1.0", "-m", "v1.1.0");
      return { dir, U, O };
    }

    const sync = async (dir, O, U, name) => {
      const W = join(dir, name);
      await git(dir, "clone", "-q", O, W);
      const { stdout } = await execFileP("node", [CLI, "sync", "--repo-dir", W, "--upstream-url", U, "--bot-author", BOT], { env: baseEnv() });
      return { W, result: JSON.parse(stdout) };
    };

    /** The ```bash block of the issue body, placeholders filled in. */
    async function issueCommands(U) {
      const r = await conflictIssue({ tag: "v1.1.0" });
      assert.equal(r.code, 0, r.stdout + r.stderr);
      const body = r.calls.at(-1).body;
      const block = /```bash\n([\s\S]*?)```/.exec(body);
      assert.ok(block, "the body has a ```bash block");
      return block[1]
        .split("\n")
        .filter((l) => l.trim() && !l.trim().startsWith("#"))
        .map((l) => l.replaceAll("<I18N_UPSTREAM_URL>", U));
    }

    /** Run the commands in a fresh clone as a human; a `git merge` that stops on a conflict is resolved and committed. */
    async function followAsHuman(dir, O, U, { bump = false } = {}) {
      const H = join(dir, "human");
      await git(dir, "clone", "-q", O, H);
      for (const line of await issueCommands(U)) {
        const env = { ...baseEnv(), GIT_AUTHOR_NAME: "reviewer", GIT_AUTHOR_EMAIL: "reviewer@example.com", GIT_COMMITTER_NAME: "reviewer", GIT_COMMITTER_EMAIL: "reviewer@example.com" };
        try {
          await execFileP("bash", ["-c", line], { cwd: H, env });
        } catch (err) {
          if (!/^git merge /.test(line)) throw new Error(`${line}: ${err.stdout}${err.stderr}`);
          assert.match(await git(H, "ls-files", "-u"), /app\.txt/, `${line} failed without a conflict: ${err.stderr}`);
          await writeFile(join(H, "app.txt"), "app 1.1, ours\n");
          if (bump) await writeFile(join(H, "i18n/UPSTREAM"), "v1.1.0\n");
          await git(H, "add", "-A");
          await git(H, ...author("reviewer"), "commit", "-q", "--no-edit");
        }
      }
      return H;
    }

    test("resolving as the issue says (UPSTREAM untouched): the next sync is `ready` and records the tag", async () => {
      const { dir, U, O } = await conflicted();
      assert.deepEqual((await sync(dir, O, U, "run1")).result, { status: "conflict", tag: "v1.1.0" });
      await followAsHuman(dir, O, U);
      const { W, result } = await sync(dir, O, U, "run2");
      assert.deepEqual(result, { status: "ready", tag: "v1.1.0", branch: "sync/upstream" });
      assert.equal((await readFile(join(W, "i18n/UPSTREAM"), "utf8")).trim(), "v1.1.0");
      assert.equal(await git(W, "log", "-1", "--format=%s"), "i18n: record upstream v1.1.0");
      assert.equal(await readFile(join(W, "app.txt"), "utf8"), "app 1.1, ours\n", "the human resolution is kept");
    });

    test("the same with an older sync/upstream on origin and main moved since: switch to it, merge main, merge the tag", async () => {
      const { dir, U, O } = await conflicted({ older: true });
      assert.deepEqual((await sync(dir, O, U, "run1")).result, { status: "conflict", tag: "v1.1.0" });
      const H = await followAsHuman(dir, O, U);
      assert.equal(await git(H, "rev-list", "--count", "--merges", "origin/main..sync/upstream"), "2", "main and the tag merged");
      const { W, result } = await sync(dir, O, U, "run2");
      assert.deepEqual(result, { status: "ready", tag: "v1.1.0", branch: "sync/upstream" });
      assert.equal(await git(W, "log", "-1", "--format=%s"), "i18n: record upstream v1.1.0");
      for (const [f, text] of [["app.txt", "app 1.1, ours\n"], ["notes.txt", "older sync\n"], ["main.txt", "main moved\n"]]) {
        assert.equal(await readFile(join(W, f), "utf8"), text, f);
      }
    });

    test("a conflicting release that also adds a workflow: the guard in the issue's commands stops the human before the push", async () => {
      const { dir, U, O } = await conflicted({ evil: true });
      assert.deepEqual((await sync(dir, O, U, "run1")).result, { status: "conflict", tag: "v1.1.0" });
      await assert.rejects(followAsHuman(dir, O, U), (err) => err.message.startsWith(`${GUARD_AND_PUSH}: `) && /evil\.yml is not on/.test(err.message));
      assert.equal(await git(O, "for-each-ref", "refs/heads/sync/upstream"), "", "nothing was pushed");
    });

    test("the chained guard line with no guard on origin/main (git show fails): no push (pipefail)", async () => {
      const { dir, O } = await conflicted();
      const H = join(dir, "human-noguard");
      await git(dir, "clone", "-q", O, H);
      await git(H, "checkout", "-q", "-b", "sync/upstream");
      const res = await execFileP("bash", ["-c", GUARD_AND_PUSH.replace("workflow-guard.sh", "no-such-guard.sh")], { cwd: H, env: baseEnv() }).catch((e) => e);
      assert.notEqual(res.code ?? 0, 0);
      assert.equal(await git(O, "for-each-ref", "refs/heads/sync/upstream"), "");
    });

    // R87 (a): the workflow-change issue's "must not run" block, run for real on a tag that ADDS an unlisted workflow.
    // `git merge --no-commit` stages the added file, so a plain `git rm` refuses; `git rm -f` must be what it says.
    test("workflow-change, it must not run: the issue's block merges the tag without the added workflow, the guard passes, the push lands, the next sync records the tag", async () => {
      const { dir, U, O } = await conflicted({ evil: true, conflict: false });
      const r = await conflictIssue({ tag: "v1.1.0", args: ["workflow-change"], env: { BLOCKED: JSON.stringify({ unlisted: [".github/workflows/evil.yml"], changed: [], more: 0 }) } });
      assert.equal(r.code, 0, r.stdout + r.stderr);
      const lines = bashBlockLines(r.calls.at(-1).body).map((l) => l.replaceAll("<I18N_UPSTREAM_URL>", U).replaceAll("<path>", ".github/workflows/evil.yml"));
      const H = join(dir, "human-wf");
      await git(dir, "clone", "-q", O, H);
      const env = { ...baseEnv(), GIT_AUTHOR_NAME: "reviewer", GIT_AUTHOR_EMAIL: "reviewer@example.com", GIT_COMMITTER_NAME: "reviewer", GIT_COMMITTER_EMAIL: "reviewer@example.com" };
      for (const line of lines) {
        const res = await execFileP("bash", ["-c", line], { cwd: H, env }).catch((e) => e);
        assert.ok(!(res instanceof Error), `${line}: ${res.stdout ?? ""}${res.stderr ?? ""}`);
        if (line.includes("workflow-guard.sh")) assert.match(res.stdout, /Workflow files: all on/);
      }
      assert.equal(await git(O, "ls-tree", "-r", "--name-only", "refs/heads/sync/upstream", "--", ".github/workflows/evil.yml"), "", "pushed without the workflow");
      assert.equal(await git(O, "rev-parse", "--verify", "-q", "refs/heads/sync/upstream:other.txt").then(() => "yes"), "yes", "the rest of the tag is merged");
      const { result } = await sync(dir, O, U, "run-after-wf");
      assert.deepEqual(result, { status: "ready", tag: "v1.1.0", branch: "sync/upstream" });
    });

    test("bumping i18n/UPSTREAM by hand instead: the next sync is a noop (nothing would ever translate or publish)", async () => {
      const { dir, U, O } = await conflicted();
      await sync(dir, O, U, "run1");
      await followAsHuman(dir, O, U, { bump: true });
      assert.deepEqual((await sync(dir, O, U, "run2")).result, { status: "noop" });
    });
  });
});

// ---- gate-record.sh ----------------------------------------------------------------------------------------------

const GATE_VARS = [
  ["go mod download", "OUTCOME_GO_MOD"],
  ["go build ./...", "OUTCOME_GO_BUILD"],
  ["go vet ./...", "OUTCOME_GO_VET"],
  ["go test -p 1 ./... (PostgreSQL)", "OUTCOME_GO_TEST"],
  ["web npm ci", "OUTCOME_WEB_NPM_CI"],
  ["web tsc --noEmit", "OUTCOME_WEB_TSC"],
  ["web npm test", "OUTCOME_WEB_TEST"],
  ["i18n tools npm test", "OUTCOME_I18N_TEST"],
  ["build-locales zh,en,ja,ko", "OUTCOME_BUILD_LOCALES"],
  ["installer build", "OUTCOME_INSTALLER_BUILD"],
  ["installer language smoke", "OUTCOME_INSTALLER_SMOKE"],
  ["embedded dist smoke (embedui)", "OUTCOME_EMBEDUI_SMOKE"],
  ["self-update probe (POJUN_UPDATE_REPO)", "OUTCOME_PROBE"],
];
const GATE_ORDER = [...GATE_VARS.map(([n]) => n), "upstream release.yml unchanged"];

async function gateRecord({ outcomes = {}, releaseChanged = "false", locales = ["zh", "en", "ja", "ko"], drop = [] } = {}) {
  const dir = await tmp("pojun-gate-");
  const dist = join(dir, "dist");
  for (const loc of locales) {
    await mkdir(join(dist, loc, "_next"), { recursive: true });
    await writeFile(join(dist, loc, "index.html"), "x".repeat(10000));
  }
  const env = { RELEASE_CHANGED: releaseChanged };
  for (const [, v] of GATE_VARS) if (!drop.includes(v)) env[v] = outcomes[v] ?? "success";
  const out = join(dir, "out");
  const res = await runScript("gate-record.sh", { cwd: dir, env, args: [out, dist] });
  const read = async (f) => (existsSync(join(out, f)) ? readFile(join(out, f), "utf8") : null);
  return { ...res, dist, json: await read("gate.json"), size: await read("size-delta.txt") };
}

describe("gate-record.sh", () => {
  test("all green: every gate ok, in the fixed order, as a JSON array of {name, ok}", async () => {
    const r = await gateRecord();
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual(JSON.parse(r.json), GATE_ORDER.map((name) => ({ name, ok: true })));
  });

  test("only `success` is ok: failure, skipped, cancelled and an empty outcome are not", async () => {
    const r = await gateRecord({
      outcomes: { OUTCOME_GO_BUILD: "failure", OUTCOME_GO_VET: "skipped", OUTCOME_GO_TEST: "cancelled", OUTCOME_WEB_TSC: "", OUTCOME_PROBE: "Success" },
    });
    assert.equal(r.code, 0, r.stderr);
    const bad = JSON.parse(r.json).filter((g) => !g.ok).map((g) => g.name);
    assert.deepEqual(bad, ["go build ./...", "go vet ./...", "go test -p 1 ./... (PostgreSQL)", "web tsc --noEmit", "self-update probe (POJUN_UPDATE_REPO)"]);
  });

  for (const [rc, ok] of [["false", true], ["true", false], ["", false], ["False", false]]) {
    test(`release_changed=${JSON.stringify(rc)}: "upstream release.yml unchanged" is ${ok}`, async () => {
      const r = await gateRecord({ releaseChanged: rc });
      assert.equal(r.code, 0, r.stderr);
      assert.deepEqual(JSON.parse(r.json).at(-1), { name: "upstream release.yml unchanged", ok });
    });
  }

  test("size-delta.txt: du -sk per locale, in zh, en, ja, ko order", async () => {
    const r = await gateRecord();
    const kb = async (loc) => (await execFileP("du", ["-sk", join(r.dist, loc)])).stdout.split(/\s/)[0];
    assert.equal(r.size, `zh ${await kb("zh")} kB, en ${await kb("en")} kB, ja ${await kb("ja")} kB, ko ${await kb("ko")} kB\n`);
  });

  test("a missing locale dir is reported as missing, not a failure of the recorder", async () => {
    const r = await gateRecord({ locales: ["zh", "en"] });
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.size, /^zh \d+ kB, en \d+ kB, ja missing, ko missing\n$/);
  });

  test("an outcome variable not passed at all is a wiring bug: the recorder fails and writes no gate.json", async () => {
    const r = await gateRecord({ drop: ["OUTCOME_GO_VET"] });
    assert.notEqual(r.code, 0);
    assert.match(r.stdout + r.stderr, /OUTCOME_GO_VET/);
    assert.equal(r.json, null);
  });

  test("installer build|OUTCOME_INSTALLER_BUILD and installer language smoke|OUTCOME_INSTALLER_SMOKE appear in gate.json, in order, after build-locales and before embedded dist smoke", async () => {
    const r = await gateRecord();
    assert.equal(r.code, 0, r.stderr);
    const names = JSON.parse(r.json).map((g) => g.name);
    const iBuild = names.indexOf("installer build");
    const iSmoke = names.indexOf("installer language smoke");
    const iLocales = names.indexOf("build-locales zh,en,ja,ko");
    const iEmbedui = names.indexOf("embedded dist smoke (embedui)");
    assert.ok(iBuild > -1 && iSmoke > -1, "both names present");
    assert.ok(iLocales < iBuild && iBuild < iSmoke && iSmoke < iEmbedui, names.join(", "));
  });

  test("a missing OUTCOME_INSTALLER_BUILD or OUTCOME_INSTALLER_SMOKE is a wiring bug (no gate.json written)", async () => {
    for (const v of ["OUTCOME_INSTALLER_BUILD", "OUTCOME_INSTALLER_SMOKE"]) {
      const r = await gateRecord({ drop: [v] });
      assert.notEqual(r.code, 0, v);
      assert.match(r.stdout + r.stderr, new RegExp(v));
      assert.equal(r.json, null, v);
    }
  });
});

// ---- probe-selfupdate.sh -----------------------------------------------------------------------------------------

/** Run the probe with a fake build.sh (a "binary" holding the repo it was built for) in a scratch repo root. */
async function probe(fakeBuild, { env = {} } = {}) {
  const dir = await tmp("pojun-probe-");
  await writeFile(join(dir, "build.sh"), `#!/usr/bin/env bash\nset -eu\n${fakeBuild}\n`, { mode: 0o755 });
  const work = join(dir, "work");
  const res = await runScript("probe-selfupdate.sh", { cwd: dir, env: { PROBE: "ci-probe/42-1", ...env }, args: [work] });
  return { ...res, dir, work };
}
const writesRepo = (repoExpr) =>
  `[ "$1" = "--target" ] && [ "$2" = "linux/amd64" ] || exit 9\nout="\${POJUN_OUTPUT_DIR:-dist}/pojun-linux-amd64"; mkdir -p "$out"; printf 'bin\\0%s\\0bin' "${repoExpr}" > "$out/pojun"`;

describe("probe-selfupdate.sh (fake build.sh; Go is not on this host)", () => {
  test("passes when build.sh honours POJUN_UPDATE_REPO and POJUN_OUTPUT_DIR", async () => {
    const r = await probe(writesRepo("${POJUN_UPDATE_REPO:-owner/name}"));
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.ok(!existsSync(join(r.dir, "dist")), "never writes dist/ (what ships)");
  });

  test("the control build never sees POJUN_UPDATE_REPO, even when the caller exported it", async () => {
    const r = await probe(writesRepo("${POJUN_UPDATE_REPO:-owner/name}"), { env: { POJUN_UPDATE_REPO: "ci-probe/42-1" } });
    assert.equal(r.code, 0, r.stdout + r.stderr);
  });

  test("fails when the override does not reach the binary (an unpatched build.sh)", async () => {
    const r = await probe(writesRepo("upstream/default"));
    assert.notEqual(r.code, 0);
    assert.match(r.stdout, /::error::POJUN_UPDATE_REPO did not reach the probe binary/);
  });

  test("fails when a build without the override carries the probe value", async () => {
    // A build.sh that remembers the last value it was given.
    const sticky = `state="$PWD/.last"; [ -n "\${POJUN_UPDATE_REPO:-}" ] && echo "$POJUN_UPDATE_REPO" > "$state"\nrepo="$(cat "$state")"\n${writesRepo("$repo")}`;
    const r = await probe(sticky);
    assert.notEqual(r.code, 0);
    assert.match(r.stdout, /::error::.*without POJUN_UPDATE_REPO carries the probe value/);
  });

  test("fails when a binary is missing (written to dist/ instead of POJUN_OUTPUT_DIR)", async () => {
    const r = await probe(`mkdir -p dist/pojun-linux-amd64; printf '%s' "\${POJUN_UPDATE_REPO:-x}" > dist/pojun-linux-amd64/pojun`);
    assert.notEqual(r.code, 0);
    assert.match(r.stdout, /::error::.* is missing/);
  });

  test("a failing build.sh fails the probe; PROBE unset fails before building", async () => {
    assert.notEqual((await probe("exit 3")).code, 0);
    const dir = await tmp("pojun-probe-noenv-");
    await writeFile(join(dir, "build.sh"), `#!/usr/bin/env bash\ntouch "$PWD/built"\n`, { mode: 0o755 });
    const r = await runScript("probe-selfupdate.sh", { cwd: dir, args: [join(dir, "work")] });
    assert.notEqual(r.code, 0);
    assert.ok(!existsSync(join(dir, "built")));
  });
});

// ---- check-environment.sh ----------------------------------------------------------------------------------------

const ENV_API = "api repos/some-owner/some-repo/environments/i18n-sync";
const POLICY_API = "api repos/some-owner/some-repo/environments/i18n-sync/deployment-branch-policies";
const ENV_OK = JSON.stringify({ name: "i18n-sync", deployment_branch_policy: { protected_branches: false, custom_branch_policies: true } });
const policies = (...names) =>
  JSON.stringify({ total_count: names.length, branch_policies: names.map((n, i) => (typeof n === "string" ? { id: i + 1, name: n, type: "branch" } : n)) });

async function checkEnvironment({ out = {}, fail = {} } = {}) {
  const s = await shims();
  const res = await runScript("check-environment.sh", {
    cwd: await tmp("pojun-envchk-"),
    env: s.env({ GH_TOKEN: "fake-default-token", REPO: "some-owner/some-repo", FAKE_GH_OUT: { [ENV_API]: ENV_OK, [POLICY_API]: policies("main"), ...out }, FAKE_GH_FAIL: fail }),
  });
  return { ...res, calls: await s.calls() };
}

describe("check-environment.sh: the secrets' environment admits main only", () => {
  test("custom branch policies with exactly one rule, the branch main: passes, after two GETs", async () => {
    const r = await checkEnvironment();
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.deepEqual(argvs(r.calls), [
      ["api", "repos/some-owner/some-repo/environments/i18n-sync"],
      ["api", "repos/some-owner/some-repo/environments/i18n-sync/deployment-branch-policies"],
    ]);
  });

  for (const [what, out, re] of [
    ["no branch policy at all (any branch may deploy)", { [ENV_API]: JSON.stringify({ name: "i18n-sync", deployment_branch_policy: null }) }, /does not restrict/],
    ["protected branches instead of a custom list", { [ENV_API]: JSON.stringify({ deployment_branch_policy: { protected_branches: true, custom_branch_policies: false } }) }, /does not restrict/],
    ["neither flag (no restriction)", { [ENV_API]: JSON.stringify({ deployment_branch_policy: { protected_branches: false, custom_branch_policies: false } }) }, /does not restrict/],
    ["both flags true", { [ENV_API]: JSON.stringify({ deployment_branch_policy: { protected_branches: true, custom_branch_policies: true } }) }, /does not restrict/],
    ["no policy listed", { [POLICY_API]: policies() }, /exactly one deployment branch, main/],
    ["two policies", { [POLICY_API]: policies("main", "sync/upstream") }, /exactly one deployment branch, main/],
    ["a wildcard instead of main", { [POLICY_API]: policies("*") }, /exactly one deployment branch, main/],
    ["the wrong name", { [POLICY_API]: policies("master") }, /exactly one deployment branch, main/],
    ["a tag rule named main", { [POLICY_API]: policies({ id: 1, name: "main", type: "tag" }) }, /exactly one deployment branch, main/],
    ["not JSON", { [POLICY_API]: "<html>" }, /exactly one deployment branch, main/],
  ]) {
    test(`${what}: fails loud, saying what to configure`, async () => {
      const r = await checkEnvironment({ out });
      assert.notEqual(r.code, 0);
      assert.match(r.stdout, re);
      assert.match(r.stdout, /Settings > Environments > i18n-sync.*not in repository secrets/);
    });
  }

  for (const [what, key] of [["the environment", ENV_API], ["its policies", POLICY_API]]) {
    test(`reading ${what} fails (404/403): fails loud, naming the token as a possible cause`, async () => {
      const r = await checkEnvironment({ fail: { [key]: { stderr: "HTTP 404: Not Found", code: 1 } } });
      assert.notEqual(r.code, 0);
      assert.match(r.stdout, /::error::could not read .*another token/);
    });
  }
});

// ---- halt-check.sh ----------------------------------------------------------------------------------------------

const HALT = JSON.stringify([{ number: 42, title: "i18n-sync halted: v1.2.3" }]);
// The REST issues endpoint (not `gh issue list`, which reads an eventually consistent search index). It returns pull
// requests too: an item with a `pull_request` key is a PR, never a halt issue.
const HALT_API = "api repos/some-owner/some-repo/issues?labels=i18n-sync-halted&state=open&per_page=100";
const HALT_ARGV = ["api", "repos/some-owner/some-repo/issues?labels=i18n-sync-halted&state=open&per_page=100"];
const HALT_PR = JSON.stringify([{ number: 77, title: "a PR labeled i18n-sync-halted", pull_request: { url: "https://api.github.com/x" } }]);

async function haltCheck({ issues = "[]", event = "schedule", fail = {}, env = {} } = {}) {
  const s = await shims();
  const res = await runScript("halt-check.sh", {
    cwd: await tmp("pojun-haltchk-"),
    env: s.env({ GH_TOKEN: "fake-default-token", GH_REPO: "some-owner/some-repo", EVENT: event, FAKE_GH_OUT: { [HALT_API]: issues }, FAKE_GH_FAIL: fail, ...env }),
  });
  return { ...res, calls: await s.calls() };
}

describe("halt-check.sh: scheduled runs stop while a halt issue is open", () => {
  test("no open halt issue: passes, after one REST listing of the label", async () => {
    const r = await haltCheck();
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.deepEqual(argvs(r.calls), [HALT_ARGV]);
  });

  test("only a pull request carries the label: not halted (the issues endpoint lists PRs too)", async () => {
    const r = await haltCheck({ issues: HALT_PR });
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /not halted/);
  });

  test("GH_REPO not owner/name: refuses before any call", async () => {
    const r = await haltCheck({ env: { GH_REPO: "some-owner/some-repo/../x" } });
    assert.notEqual(r.code, 0);
    assert.deepEqual(r.calls, []);
  });

  test("an open halt issue: refuses, naming it and how to clear it", async () => {
    const r = await haltCheck({ issues: HALT });
    assert.notEqual(r.code, 0);
    // Each way out is keyed on how far the halted run got (only a run that did not push can be cleared by a manual run).
    assert.match(
      r.stdout,
      /::error::i18n-sync is halted by issue #42 .*publish job failed before pushing: re-run that job \(no new spend; .*kept 3 days.*30-day re-run window\)\. It stopped before publish, or that re-run is not possible: run the workflow by hand .*translates again \(one more run's spend\)\. A run that publishes closes the issue\. It had pushed sync\/upstream: close the issue by hand if the sync PR exists, else re-run the failed publish job; a manual run is then a noop\. Re-running all jobs of a scheduled run is expected to be refused again\./,
    );
  });

  test("three consecutive scheduled runs with the issue still open: all three refuse (a refusal does not re-arm it)", async () => {
    for (let n = 0; n < 3; n++) assert.notEqual((await haltCheck({ issues: HALT })).code, 0, `run ${n + 1}`);
  });

  test("cancelled or refused runs cannot hide the halt: the check reads only the open issue, never the run history", async () => {
    const r = await haltCheck({ issues: HALT });
    assert.notEqual(r.code, 0);
    assert.ok(r.calls.every((c) => c.argv.join(" ") === HALT_ARGV.join(" ")), "no run list / run view");
  });

  test("workflow_dispatch: bypassed without any API call", async () => {
    const r = await haltCheck({ issues: HALT, event: "workflow_dispatch" });
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.deepEqual(r.calls, []);
  });

  test("the listing fails or is unreadable: refuses (never assumes all is well)", async () => {
    const failed = await haltCheck({ fail: { [HALT_API]: { stderr: "HTTP 403", code: 1 } } });
    assert.notEqual(failed.code, 0);
    assert.match(failed.stdout, /::error::could not list/);
    for (const issues of ["<html>", '{"number":1}']) {
      const r = await haltCheck({ issues });
      assert.notEqual(r.code, 0, issues);
      assert.match(r.stdout, /::error::could not read/);
    }
  });
});

// ---- halt-marker.sh ---------------------------------------------------------------------------------------------

const RUN_URL = "https://github.com/some-owner/some-repo/actions/runs/900";

async function haltMarker({ publish = "failure", translateRan = "true", tag = "v1.2.3", issues = "[]", fail = {}, env = {} } = {}) {
  const s = await shims();
  const res = await runScript("halt-marker.sh", {
    cwd: await tmp("pojun-haltmark-"),
    env: s.env({
      GH_TOKEN: "fake-default-token",
      GH_REPO: "some-owner/some-repo",
      TAG: tag,
      TRANSLATE_RAN: translateRan,
      SYNC_RESULT: "success",
      GATE_RESULT: "success",
      PUBLISH_RESULT: publish,
      RUN_URL,
      FAKE_GH_OUT: { [HALT_API]: issues },
      FAKE_GH_FAIL: fail,
      ...env,
    }),
  });
  return { ...res, calls: await s.calls() };
}

describe("halt-marker.sh", () => {
  test("translate ran and publish failed, no halt issue yet: ensures the label and creates ONE issue", async () => {
    const r = await haltMarker();
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.deepEqual(r.calls[0].argv.slice(0, 3), ["label", "create", "i18n-sync-halted"]);
    assert.deepEqual(r.calls[1].argv, HALT_ARGV);
    assert.equal(r.calls.length, 3);
    const create = r.calls[2];
    assert.deepEqual(create.argv.slice(0, 7), ["issue", "create", "--title", "i18n-sync halted: v1.2.3", "--label", "i18n-sync-halted", "--body-file"]);
    assert.ok(create.body.includes(RUN_URL));
    assert.match(create.body, /sync `success`, gate `success`, publish `failure`/);
    assert.match(
      create.body,
      /publish job failed before pushing: re-run that job \(no new spend; .*kept 3 days.*30-day re-run window\)\.\n- It stopped before publish, or that re-run is not possible: run the workflow by hand .*It translates again \(one more run's spend\)\. .*"Re-run all jobs" of a scheduled run is expected to be refused again\.\n- It had pushed `sync\/upstream` .*close this issue by hand if the sync PR exists, else re-run the failed publish job of this run\. A manual run is then a noop and publishes nothing\.\n\nA run that publishes closes this issue/,
    );
  });

  test("a second failing run refreshes the same issue in place (never a second one), under the new tag", async () => {
    const r = await haltMarker({ tag: "v1.2.4", issues: HALT });
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.ok(!has(r.calls, "issue", "create"));
    const edit = r.calls.at(-1);
    assert.deepEqual(edit.argv.slice(0, 6), ["issue", "edit", "42", "--title", "i18n-sync halted: v1.2.4", "--body-file"]);
  });

  test("publish succeeded (a manual run included): every open halt issue is closed with a comment naming the tag", async () => {
    const two = JSON.stringify([{ number: 42, title: "a" }, { number: 43, title: "b" }]);
    const r = await haltMarker({ publish: "success", issues: two });
    assert.equal(r.code, 0, r.stdout + r.stderr);
    const closes = r.calls.filter((c) => c.argv[1] === "close");
    assert.deepEqual(closes.map((c) => c.argv.slice(0, 4)), [["issue", "close", "42", "--comment"], ["issue", "close", "43", "--comment"]]);
    assert.match(closes[0].argv[4], /v1\.2\.3/);
    assert.ok(!r.calls.some((c) => c.argv[0] === "label" || c.argv[1] === "create" || c.argv[1] === "edit"));
  });

  test("a pull request carrying the label is never taken for the halt issue: not edited when halting, not closed when clearing", async () => {
    const halting = await haltMarker({ issues: HALT_PR });
    assert.equal(halting.code, 0, halting.stdout + halting.stderr);
    assert.ok(has(halting.calls, "issue", "create"));
    assert.ok(!halting.calls.some((c) => c.argv.includes("77")));
    const clearing = await haltMarker({ publish: "success", issues: HALT_PR });
    assert.equal(clearing.code, 0, clearing.stdout + clearing.stderr);
    assert.ok(!clearing.calls.some((c) => c.argv[1] === "close"));
  });

  test("publish succeeded with no halt issue open: nothing closed", async () => {
    const r = await haltMarker({ publish: "success" });
    assert.equal(r.code, 0);
    assert.ok(!r.calls.some((c) => c.argv[1] === "close"));
  });

  for (const [what, opts] of [
    ["noop (translate skipped, publish skipped)", { translateRan: "", publish: "skipped", tag: "" }],
    ["a failure before translate", { translateRan: "", publish: "skipped" }],
    ["a conflict", { translateRan: "", publish: "skipped", tag: "v1.2.3" }],
  ]) {
    test(`${what}: nothing at all`, async () => {
      const r = await haltMarker(opts);
      assert.equal(r.code, 0, r.stdout + r.stderr);
      assert.deepEqual(r.calls, []);
    });
  }

  test("a red gate does not halt: publish still succeeded, so nothing is opened", async () => {
    const r = await haltMarker({ publish: "success", env: { GATE_RESULT: "failure" } });
    assert.equal(r.code, 0);
    assert.ok(!r.calls.some((c) => c.argv[1] === "create" || c.argv[1] === "edit"));
  });

  test("label creation: `already exists` tolerated, anything else fails before any issue call", async () => {
    const ok = await haltMarker({ fail: { "label create": { stderr: 'label with name "i18n-sync-halted" already exists' } } });
    assert.equal(ok.code, 0, ok.stdout + ok.stderr);
    const bad = await haltMarker({ fail: { "label create": { stderr: "HTTP 403: Resource not accessible by integration" } } });
    assert.notEqual(bad.code, 0);
    assert.ok(!bad.calls.some((c) => c.argv[0] === "issue"));
  });

  for (const [what, opts] of [
    ["a bad tag when halting", { tag: "v1.2" }],
    ["a bad tag when clearing", { publish: "success", tag: "v1.2.3\nx" }],
    ["a bad run URL", { env: { RUN_URL: "javascript:alert(1)" } }],
    ["a job result that is not one", { env: { SYNC_RESULT: "success; rm" } }],
  ]) {
    test(`${what}: fails, no issue written`, async () => {
      const r = await haltMarker(opts);
      assert.notEqual(r.code, 0);
      assert.ok(!r.calls.some((c) => ["create", "edit", "close"].includes(c.argv[1])));
    });
  }

  test("listing the halt issues fails: fails loud (when halting and when clearing)", async () => {
    for (const publish of ["failure", "success"]) {
      const r = await haltMarker({ publish, fail: { [HALT_API]: { stderr: "HTTP 502", code: 1 } } });
      assert.notEqual(r.code, 0, publish);
      assert.match(r.stdout, /::error::could not list the issues labeled i18n-sync-halted/);
    }
  });
});

// ---- verify-handover.sh ------------------------------------------------------------------------------------------

/** A publish clone with refs/heads/sync/upstream fetched, a hand-over dir, and the expected values the sync job recorded. */
async function handover() {
  const repo = await publishRepo();
  const dir = join(repo.dir, "handover");
  await mkdir(dir);
  const files = { "sync.bundle": "bundle bytes", "catalog.jsonl": '{"k":"保存"}\n', "base-catalog.jsonl": "", "collect.json": '{"candidates":[]}\n' };
  for (const [f, text] of Object.entries(files)) await writeFile(join(dir, f), text);
  const sha = (text) => createHash("sha256").update(text).digest("hex");
  const expected = {
    EXPECTED_TIP: repo.tip,
    EXPECTED_BUNDLE_SHA256: sha(files["sync.bundle"]),
    EXPECTED_CATALOG_SHA256: sha(files["catalog.jsonl"]),
    EXPECTED_BASE_CATALOG_SHA256: sha(files["base-catalog.jsonl"]),
    EXPECTED_COLLECT_SHA256: sha(files["collect.json"]),
  };
  const verify = (env = {}) => runScript("verify-handover.sh", { cwd: repo.work, env: { ...expected, ...env }, args: [dir] });
  return { repo, dir, expected, verify };
}

describe("verify-handover.sh", () => {
  test("files and tip as the sync job recorded them: passes", async () => {
    const h = await handover();
    const r = await h.verify();
    assert.equal(r.code, 0, r.stdout + r.stderr);
  });

  for (const f of ["sync.bundle", "catalog.jsonl", "base-catalog.jsonl", "collect.json"]) {
    test(`${f} replaced after the sync job: refuses`, async () => {
      const h = await handover();
      await writeFile(join(h.dir, f), "tampered\n");
      const r = await h.verify();
      assert.notEqual(r.code, 0);
      assert.match(r.stdout, new RegExp(`::error::${f.replace(".", "\\.")} is not the file the sync job uploaded`));
    });
    test(`${f} missing: refuses`, async () => {
      const h = await handover();
      await rm(join(h.dir, f));
      assert.notEqual((await h.verify()).code, 0);
    });
  }

  test("the bundle's sync/upstream is not the tip the sync job made: refuses", async () => {
    const h = await handover();
    const other = await git(h.repo.work, "rev-parse", "main");
    const r = await h.verify({ EXPECTED_TIP: other });
    assert.notEqual(r.code, 0);
    assert.match(r.stdout, /::error::the bundle's sync\/upstream is [0-9a-f]{40}, but the sync job made/);
  });

  test("no sync/upstream fetched: refuses", async () => {
    const h = await handover();
    await git(h.repo.work, "update-ref", "-d", "refs/heads/sync/upstream");
    assert.notEqual((await h.verify()).code, 0);
  });

  for (const [what, env] of [
    ["tip empty (an output never set)", { EXPECTED_TIP: "" }],
    ["tip not 40 hex", { EXPECTED_TIP: "main" }],
    ["a sha256 empty", { EXPECTED_CATALOG_SHA256: "" }],
    ["a sha256 upper-case or short", { EXPECTED_COLLECT_SHA256: "ABC" }],
  ]) {
    test(`${what}: refuses before comparing`, async () => {
      const h = await handover();
      const r = await h.verify(env);
      assert.notEqual(r.code, 0);
      assert.match(r.stdout, /::error::EXPECTED_[A-Z0-9_]+ .* is not a (commit SHA|sha256)/);
    });
  }
});

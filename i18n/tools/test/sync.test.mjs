// Task 14: the git layer of the upstream sync (src/sync.mjs) and its CLI commands `sync` and `lock-human-edits`.
//
// Every test builds its own repositories under the OS temp dir: U = the upstream (tags vX.Y.Z), O = our origin (a clone of
// U plus our i18n/ files), W = the working clone the tool runs in (so refs/remotes/origin/* exist), and where needed H, a
// second clone used to push a reviewer's commit to origin/sync/upstream. The upstream URL is a local path: no network.
// Git is hermetic for this whole process (node --test runs each file in its own process): no global or system config,
// HOME in a temp dir, no inherited GIT_DIR / author variables, so the tool's own git calls see the same clean setup.

import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Catalog } from "../src/catalog.mjs";
import { humanEditedKeys, newestUpstreamTag, parseBotAuthor, parseLsRemoteTags, runGit, syncOnce } from "../src/sync.mjs";

const execFileP = promisify(execFile);
const CLI = fileURLToPath(new URL("../src/cli.mjs", import.meta.url));

const HOME = await realpath(await mkdtemp(join(tmpdir(), "pojun-sync-home-")));
for (const k of Object.keys(process.env)) {
  if (/^GIT_/.test(k)) delete process.env[k];
}
Object.assign(process.env, {
  HOME,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_TERMINAL_PROMPT: "0",
  GIT_CONFIG_COUNT: "1",
  GIT_CONFIG_KEY_0: "core.autocrlf",
  GIT_CONFIG_VALUE_0: "false",
});

const roots = [HOME];
after(() => Promise.all(roots.map((r) => rm(r, { recursive: true, force: true }))));

const BOT = "pojun-i18n-bot <i18n-bot@users.noreply.github.com>";
const BOT_EMAIL = "i18n-bot@users.noreply.github.com";
const FIXTURE = { name: "Fixture", email: "fixture@example.com" };
const HUMAN = { name: "Reviewer", email: "reviewer@example.com" };

/** Run git for the fixture (never against the real repository: cwd is always a temp repo). */
async function g(cwd, args, who = FIXTURE) {
  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: who.name,
    GIT_AUTHOR_EMAIL: who.email,
    GIT_COMMITTER_NAME: who.name,
    GIT_COMMITTER_EMAIL: who.email,
    GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z",
    GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z",
  };
  const { stdout } = await execFileP("git", args, { cwd, env, maxBuffer: 64 << 20 });
  return stdout;
}
const trim = (s) => s.trim();

/** Write files (null deletes) and commit them as `who`. */
async function commit(cwd, files, message, who = FIXTURE) {
  for (const [rel, body] of Object.entries(files)) {
    if (body === null) {
      await g(cwd, ["rm", "-q", "--", rel]);
      continue;
    }
    await mkdir(dirname(join(cwd, rel)), { recursive: true });
    await writeFile(join(cwd, rel), body);
    await g(cwd, ["add", "--", rel]);
  }
  await g(cwd, ["commit", "-q", "-m", message], who);
  return trim(await g(cwd, ["rev-parse", "HEAD"]));
}

const row = (k, extra = {}) => ({ k, locked: false, refs: [], since: "v0.4.130", ...extra });
const catalogText = (rows) => {
  const c = Catalog.fromJsonl(rows.map((r) => JSON.stringify(r)).join("\n"));
  return c.toJsonl();
};

async function newRoot() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pojun-sync-")));
  roots.push(root);
  return root;
}

/** U with v0.4.130 (annotated), O = U + our i18n files on main, W = clone of O. */
async function topology() {
  const root = await newRoot();
  const U = join(root, "upstream");
  const O = join(root, "origin");
  const W = join(root, "work");
  await g(root, ["init", "-q", "-b", "main", U]);
  await commit(U, { "app.txt": "app 130\n", "README.md": "upstream readme\n" }, "upstream 130");
  await g(U, ["tag", "-a", "v0.4.130", "-m", "v0.4.130"]);
  await g(root, ["clone", "-q", "--no-tags", U, O]);
  await commit(
    O,
    {
      "i18n/UPSTREAM": "v0.4.130\n",
      "i18n/catalog.jsonl": catalogText([row("保存", { en: "Save", ja: "保存する", ko: "저장" })]),
      "ours.txt": "ours\n",
    },
    "ours: i18n",
  );
  await g(root, ["clone", "-q", "--no-tags", O, W]);
  return { root, U, O, W };
}

/** A new upstream release: one commit, annotated tag. */
async function release(U, tag, files = { [`file-${tag}.txt`]: `${tag}\n` }) {
  await commit(U, files, `upstream ${tag}`);
  await g(U, ["tag", "-a", tag, "-m", tag]);
}

/** A second clone of O whose sync/upstream gets a reviewer commit pushed to origin. Returns that commit. */
async function pushHumanCommitToOrigin(root, O, name, files) {
  const H = join(root, name);
  await g(root, ["clone", "-q", "--no-tags", O, H]);
  const hasRemote = await refExists(H, "refs/remotes/origin/sync/upstream");
  await g(H, hasRemote ? ["checkout", "-q", "sync/upstream"] : ["checkout", "-q", "-b", "sync/upstream"]);
  const sha = await commit(H, files, "reviewer: fix translation", HUMAN);
  await g(H, ["push", "-q", "origin", "sync/upstream"]);
  return sha;
}

async function refExists(cwd, ref) {
  try {
    await g(cwd, ["rev-parse", "--verify", "--quiet", ref]);
    return true;
  } catch {
    return false;
  }
}
async function isAncestor(cwd, a, b) {
  try {
    await g(cwd, ["merge-base", "--is-ancestor", a, b]);
    return true;
  } catch {
    return false;
  }
}
const rev = async (cwd, r) => trim(await g(cwd, ["rev-parse", r]));
const branchOf = async (cwd) => trim(await g(cwd, ["rev-parse", "--abbrev-ref", "HEAD"]));
const status = (cwd) => g(cwd, ["status", "--porcelain"]);
const upstreamAt = async (cwd, r) => g(cwd, ["show", `${r}:i18n/UPSTREAM`]);
const refsUnder = async (cwd, prefix) => trim(await g(cwd, ["for-each-ref", "--format=%(refname)", prefix]));

async function assertNoTagRefs(W) {
  assert.equal(trim(await g(W, ["tag"])), "", "git tag must stay empty");
  assert.equal(await refsUnder(W, "refs/tags"), "", "refs/tags must stay empty");
}

const sync = (W, U, extra = {}) => syncOnce({ repoDir: W, upstreamUrl: U, botAuthor: BOT, ...extra });

// ---- pure helpers --------------------------------------------------------------------------------

describe("newestUpstreamTag", () => {
  test("the brief's vector: numeric compare, junk and suffixed tags ignored", () => {
    assert.equal(newestUpstreamTag(["v0.4.99", "v0.4.130", "v0.4.100", "junk", "v0.4.130-rc1"]), "v0.4.130");
  });
  test("v1.0.0 is newer than v0.99.99 (numeric per component, not string order)", () => {
    assert.equal(newestUpstreamTag(["v0.99.99", "v1.0.0", "v0.100.0"]), "v1.0.0");
  });
  test("nothing usable -> null", () => {
    assert.equal(newestUpstreamTag([]), null);
    assert.equal(newestUpstreamTag(["junk", "v0.5", "V0.4.1", "0.4.1", "v0.4.1^{}", " v0.4.1", "v0.4.1\n", "refs/tags/v0.4.1"]), null);
  });
});

describe("parseLsRemoteTags", () => {
  test("strips refs/tags/ and the peeled ^{} suffix, de-duplicates, ignores other refs and blank lines", () => {
    const out = [
      "aaa\trefs/tags/v0.4.129",
      "bbb\trefs/tags/v0.4.130",
      "ccc\trefs/tags/v0.4.130^{}",
      "ddd\trefs/heads/main",
      "",
      "eee\trefs/tags/junk",
      "fff\trefs/tags/junk^{}",
    ].join("\n");
    assert.deepEqual(parseLsRemoteTags(out), ["v0.4.129", "v0.4.130", "junk"]);
  });
  test("its output feeds newestUpstreamTag (a peeled duplicate does not become a separate candidate)", () => {
    assert.equal(newestUpstreamTag(parseLsRemoteTags("a\trefs/tags/v0.4.131^{}\nb\trefs/tags/v0.4.131\n")), "v0.4.131");
  });
});

describe("parseBotAuthor", () => {
  test("Name <email>", () => {
    assert.deepEqual(parseBotAuthor(BOT), { name: "pojun-i18n-bot", email: BOT_EMAIL });
  });
  for (const bad of ["", "pojun-i18n-bot", "<a@b.c>", "bot <not-an-email>", "bot <a@b.c> trailing", "bot\n<a@b.c>", "b<o>t <a@b.c>", 7]) {
    test(`rejects ${JSON.stringify(bad)}`, () => {
      assert.throws(() => parseBotAuthor(bad), /bot author/);
    });
  }
});

// ---- syncOnce ------------------------------------------------------------------------------------

describe("syncOnce: nothing new", () => {
  test("TestSyncNoop: newest upstream tag == i18n/UPSTREAM -> noop, nothing touched", async () => {
    const { U, W } = await topology();
    const before = await rev(W, "HEAD");
    assert.deepEqual(await sync(W, U), { status: "noop" });
    assert.equal(await branchOf(W), "main");
    assert.equal(await rev(W, "HEAD"), before);
    assert.equal(await refExists(W, "refs/heads/sync/upstream"), false);
    assert.equal(await refsUnder(W, "refs/upstream"), "", "a noop fetches nothing");
    await assertNoTagRefs(W);
  });

  test("never downgrades: upstream's newest is older than i18n/UPSTREAM -> noop", async () => {
    const { U, W } = await topology();
    await commit(W, { "i18n/UPSTREAM": "v0.4.140\n" }, "ahead");
    await release(U, "v0.4.131");
    assert.deepEqual(await sync(W, U), { status: "noop" });
    assert.equal(await refExists(W, "refs/heads/sync/upstream"), false);
  });

  test("TestSyncTwiceSameTagIsNoop: the second run on the same tag is a noop (an open PR is idempotent)", async () => {
    const { U, W } = await topology();
    await release(U, "v0.4.131");
    assert.deepEqual(await sync(W, U), { status: "ready", tag: "v0.4.131", branch: "sync/upstream" });
    const head = await rev(W, "refs/heads/sync/upstream");
    assert.deepEqual(await sync(W, U), { status: "noop" });
    assert.equal(await rev(W, "refs/heads/sync/upstream"), head);
    // The same holds when only the remote-tracking branch carries the synced tag (fresh CI checkout).
    await g(W, ["push", "-q", "origin", "sync/upstream"]);
    const fresh = join(dirname(W), "fresh");
    await g(dirname(W), ["clone", "-q", "--no-tags", join(dirname(W), "origin"), fresh]);
    assert.deepEqual(await sync(fresh, U), { status: "noop" });
  });

  test("an upstream with no vX.Y.Z tag at all throws (a wrong URL is not 'nothing new')", async () => {
    const { root, W } = await topology();
    const empty = join(root, "empty");
    await g(root, ["init", "-q", "-b", "main", empty]);
    await commit(empty, { "x.txt": "x\n" }, "x");
    await g(empty, ["tag", "junk"]);
    await assert.rejects(sync(W, empty), /no vX\.Y\.Z tag/);
  });
});

describe("syncOnce: merging a new tag", () => {
  test("TestSyncMergesCleanTag: a bot merge commit that also records i18n/UPSTREAM", async () => {
    const { U, W } = await topology();
    await release(U, "v0.4.131", { "app.txt": "app 131\n", "new.txt": "new upstream file\n" });
    const upstreamCommit = await rev(U, "v0.4.131^{commit}");
    assert.equal(await refsUnder(W, "refs/tags"), "", "fixture precondition: no tags in W");

    const result = await sync(W, U);

    assert.deepEqual(result, { status: "ready", tag: "v0.4.131", branch: "sync/upstream" });
    assert.equal(await branchOf(W), "sync/upstream");
    const parents = trim(await g(W, ["rev-list", "--parents", "-n", "1", "HEAD"])).split(" ");
    assert.equal(parents.length, 3, "HEAD is a merge commit");
    assert.equal(parents[2], upstreamCommit, "second parent is the upstream tag's commit");
    assert.equal(parents[1], await rev(W, "refs/heads/main"), "first parent is main (branch created from base)");
    assert.equal(trim(await g(W, ["log", "-1", "--format=%ae|%an|%s"])), `${BOT_EMAIL}|pojun-i18n-bot|i18n: merge upstream v0.4.131`);
    assert.equal(await upstreamAt(W, "HEAD"), "v0.4.131\n");
    const changed = trim(await g(W, ["diff", "--name-only", "HEAD^1", "HEAD"])).split("\n");
    assert.ok(changed.includes("i18n/UPSTREAM"), "UPSTREAM changed in the merge commit itself");
    assert.equal(await readFile(join(W, "new.txt"), "utf8"), "new upstream file\n");
    assert.equal(await readFile(join(W, "app.txt"), "utf8"), "app 131\n");
    assert.equal(await status(W), "");
    assert.equal(await rev(W, "refs/upstream/v0.4.131^{commit}"), upstreamCommit);
    await assertNoTagRefs(W);
    assert.equal(await rev(W, "refs/heads/main"), await rev(W, "refs/remotes/origin/main"), "main is untouched");
  });

  test("an upstream tag already contained in the branch records UPSTREAM in a plain bot commit", async () => {
    const { U, W } = await topology();
    await g(U, ["tag", "-a", "v0.4.131", "-m", "same commit as v0.4.130", "v0.4.130^{commit}"]);
    assert.deepEqual(await sync(W, U), { status: "ready", tag: "v0.4.131", branch: "sync/upstream" });
    assert.equal(trim(await g(W, ["log", "-1", "--format=%ae|%s|%p"])).split("|").slice(0, 2).join("|"), `${BOT_EMAIL}|i18n: record upstream v0.4.131`);
    assert.equal(trim(await g(W, ["rev-list", "--parents", "-n", "1", "HEAD"])).split(" ").length, 2, "not a merge");
    assert.equal(await upstreamAt(W, "HEAD"), "v0.4.131\n");
    assert.equal(await status(W), "");
  });

  test("tag-shaped junk on the upstream is ignored; the newest vX.Y.Z is merged", async () => {
    const { U, W } = await topology();
    await release(U, "v0.4.131");
    for (const t of ["v0.4.999-rc1", "v0.5", "junk", "V0.4.200", "v0.4.200.1"]) await g(U, ["tag", t]);
    assert.deepEqual(await sync(W, U), { status: "ready", tag: "v0.4.131", branch: "sync/upstream" });
    assert.equal(await refsUnder(W, "refs/upstream"), "refs/upstream/v0.4.131", "only the chosen tag was fetched");
  });

  test("base falls back to refs/remotes/origin/main when there is no local main; neither -> throws", async () => {
    const { U, W } = await topology();
    await release(U, "v0.4.131");
    await g(W, ["checkout", "-q", "--detach"]);
    await g(W, ["branch", "-q", "-D", "main"]);
    assert.deepEqual(await sync(W, U), { status: "ready", tag: "v0.4.131", branch: "sync/upstream" });
    assert.equal(trim(await g(W, ["rev-list", "--parents", "-n", "1", "HEAD"])).split(" ")[1], await rev(W, "refs/remotes/origin/main"));

    const { U: U2, W: W2 } = await topology();
    await release(U2, "v0.4.131");
    await g(W2, ["checkout", "-q", "--detach"]);
    await g(W2, ["branch", "-q", "-D", "main"]);
    await g(W2, ["update-ref", "-d", "refs/remotes/origin/main"]);
    await assert.rejects(sync(W2, U2), /no base branch/);
  });
});

describe("syncOnce: conflicts and failures", () => {
  test("TestSyncConflictStopsBeforeTranslation: conflict status, clean tree, UPSTREAM unchanged, no MERGE_HEAD", async () => {
    const { U, W } = await topology();
    await commit(W, { "app.txt": "our local change\n" }, "ours: touch app.txt");
    await release(U, "v0.4.131", { "app.txt": "upstream change\n" });

    assert.deepEqual(await sync(W, U), { status: "conflict", tag: "v0.4.131" });

    assert.equal(await branchOf(W), "sync/upstream");
    assert.equal(await status(W), "");
    assert.equal(existsSync(join(W, ".git", "MERGE_HEAD")), false);
    assert.equal(await readFile(join(W, "i18n/UPSTREAM"), "utf8"), "v0.4.130\n");
    assert.equal(await upstreamAt(W, "HEAD"), "v0.4.130\n");
    assert.equal(await rev(W, "HEAD"), await rev(W, "refs/heads/main"), "nothing was committed");
    await assertNoTagRefs(W);
  });

  test("unrelated histories throw with git's message (exit 128 is not a conflict) and leave a clean tree", async () => {
    const { root, W } = await topology();
    const stranger = join(root, "stranger");
    await g(root, ["init", "-q", "-b", "main", stranger]);
    await commit(stranger, { "app.txt": "other project\n" }, "unrelated");
    await g(stranger, ["tag", "-a", "v0.4.131", "-m", "v0.4.131"]);

    await assert.rejects(sync(W, stranger), (err) => {
      assert.match(err.message, /refusing to merge unrelated histories/);
      assert.doesNotMatch(err.message, /^conflict/);
      return true;
    });
    assert.equal(await status(W), "");
    assert.equal(existsSync(join(W, ".git", "MERGE_HEAD")), false);
    assert.equal(await upstreamAt(W, "HEAD"), "v0.4.130\n");
  });

  test("a conflict while merging main into the branch is reported as conflict", async () => {
    const { U, W } = await topology();
    await release(U, "v0.4.131");
    assert.equal((await sync(W, U)).status, "ready");
    const human = await commit(W, { "ours.txt": "reviewer version\n" }, "reviewer edit", HUMAN);
    await g(W, ["checkout", "-q", "main"]);
    await commit(W, { "ours.txt": "main version\n" }, "main edit");
    await release(U, "v0.4.132");

    assert.deepEqual(await sync(W, U), { status: "conflict", tag: "v0.4.132" });

    assert.equal(await branchOf(W), "sync/upstream");
    assert.equal(await rev(W, "HEAD"), human, "branch unchanged");
    assert.equal(await status(W), "");
    assert.equal(existsSync(join(W, ".git", "MERGE_HEAD")), false);
  });

  test("a dirty tracked working tree throws before anything is touched", async () => {
    const { U, W } = await topology();
    await release(U, "v0.4.131");
    await writeFile(join(W, "README.md"), "edited, not committed\n");
    const before = await rev(W, "HEAD");
    await assert.rejects(sync(W, U), /uncommitted changes/);
    assert.equal(await branchOf(W), "main");
    assert.equal(await rev(W, "HEAD"), before);
    assert.equal(await refExists(W, "refs/heads/sync/upstream"), false);
    assert.equal(await refsUnder(W, "refs/upstream"), "");
    assert.equal(await readFile(join(W, "README.md"), "utf8"), "edited, not committed\n");
  });

  test("an untracked file does not count as dirty", async () => {
    const { U, W } = await topology();
    await release(U, "v0.4.131");
    await writeFile(join(W, "scratch.log"), "untracked\n");
    assert.equal((await sync(W, U)).status, "ready");
  });

  test("missing or corrupt i18n/UPSTREAM on the base throws", async () => {
    const { U, W } = await topology();
    await release(U, "v0.4.131");
    await commit(W, { "i18n/UPSTREAM": "latest\n" }, "corrupt");
    await assert.rejects(sync(W, U), /i18n\/UPSTREAM .*not a vX\.Y\.Z/);
    await commit(W, { "i18n/UPSTREAM": null }, "remove");
    await assert.rejects(sync(W, U), /i18n\/UPSTREAM is missing/);
  });

  test("an upstream URL starting with '-' throws before any git command", async () => {
    const calls = [];
    const git = (args, cwd) => {
      calls.push(args);
      return runGit(args, cwd);
    };
    const { W } = await topology();
    await assert.rejects(syncOnce({ repoDir: W, upstreamUrl: "--upload-pack=touch /tmp/pwned", botAuthor: BOT, git }), /must not start with "-"/);
    assert.deepEqual(calls, []);
  });

  test("an invalid bot author throws before any git command", async () => {
    const calls = [];
    const { U, W } = await topology();
    await assert.rejects(syncOnce({ repoDir: W, upstreamUrl: U, botAuthor: "bot", git: (a) => calls.push(a) }), /bot author/);
    assert.deepEqual(calls, []);
  });

  test("repoDir must be the top of a work tree, not a subdirectory", async () => {
    const { U, W } = await topology();
    await assert.rejects(sync(join(W, "i18n"), U), /not the top of a git work tree/);
  });

  test("a shallow clone throws (ancestry answers would be wrong)", async () => {
    const { root, U, O } = await topology();
    await release(U, "v0.4.131");
    const S = join(root, "shallow");
    await g(root, ["clone", "-q", "--no-tags", "--depth", "1", `file://${O}`, S]);
    await assert.rejects(sync(S, U), /shallow/);
  });
});

describe("syncOnce: an existing sync/upstream branch is never reset", () => {
  test("TestSyncKeepsHumanCommit: a reviewer commit on the local branch survives a sync to a newer tag", async () => {
    const { U, W } = await topology();
    await release(U, "v0.4.131");
    assert.equal((await sync(W, U)).status, "ready");
    const human = await commit(W, { "i18n/catalog.jsonl": catalogText([row("保存", { en: "Save now", ja: "保存する", ko: "저장" })]) }, "reviewer", HUMAN);
    await release(U, "v0.4.132");

    assert.deepEqual(await sync(W, U), { status: "ready", tag: "v0.4.132", branch: "sync/upstream" });

    assert.ok(await isAncestor(W, human, "refs/heads/sync/upstream"), "the reviewer commit is still in the branch");
    assert.equal(trim(await g(W, ["rev-list", "--parents", "-n", "1", "HEAD"])).split(" ")[1], human, "merged on top of it");
    assert.equal(await upstreamAt(W, "HEAD"), "v0.4.132\n");
    assert.match(await readFile(join(W, "i18n/catalog.jsonl"), "utf8"), /Save now/);
  });

  test("a reviewer commit only on origin/sync/upstream (no local branch) survives", async () => {
    const { root, U, O, W } = await topology();
    const human = await pushHumanCommitToOrigin(root, O, "reviewer", { "ours.txt": "reviewed\n" });
    await g(W, ["fetch", "-q", "origin"]);
    assert.equal(await refExists(W, "refs/heads/sync/upstream"), false);
    await release(U, "v0.4.131");

    assert.deepEqual(await sync(W, U), { status: "ready", tag: "v0.4.131", branch: "sync/upstream" });

    assert.ok(await isAncestor(W, human, "refs/heads/sync/upstream"));
    assert.equal(await branchOf(W), "sync/upstream");
  });

  test("local behind origin -> fast-forwarded, the reviewer commit from origin survives", async () => {
    const { root, U, O, W } = await topology();
    await release(U, "v0.4.131");
    assert.equal((await sync(W, U)).status, "ready");
    await g(W, ["push", "-q", "origin", "sync/upstream"]);
    const human = await pushHumanCommitToOrigin(root, O, "reviewer", { "ours.txt": "reviewed\n" });
    await g(W, ["fetch", "-q", "origin"]);
    await release(U, "v0.4.132");

    assert.deepEqual(await sync(W, U), { status: "ready", tag: "v0.4.132", branch: "sync/upstream" });
    assert.ok(await isAncestor(W, human, "refs/heads/sync/upstream"));
  });

  test("local ahead of origin -> local kept", async () => {
    const { U, W } = await topology();
    await release(U, "v0.4.131");
    assert.equal((await sync(W, U)).status, "ready");
    await g(W, ["push", "-q", "origin", "sync/upstream"]);
    const human = await commit(W, { "ours.txt": "local review\n" }, "reviewer", HUMAN);
    await release(U, "v0.4.132");

    assert.deepEqual(await sync(W, U), { status: "ready", tag: "v0.4.132", branch: "sync/upstream" });
    assert.ok(await isAncestor(W, human, "refs/heads/sync/upstream"));
  });

  test("local and origin diverged -> throws before fetching or checking anything out", async () => {
    const { root, U, O, W } = await topology();
    await release(U, "v0.4.131");
    assert.equal((await sync(W, U)).status, "ready");
    await g(W, ["push", "-q", "origin", "sync/upstream"]);
    await pushHumanCommitToOrigin(root, O, "reviewer", { "ours.txt": "remote review\n" });
    const local = await commit(W, { "README.md": "local review\n" }, "reviewer 2", HUMAN);
    await g(W, ["checkout", "-q", "main"]);
    await g(W, ["fetch", "-q", "origin"]);
    await release(U, "v0.4.132");

    await assert.rejects(sync(W, U), /diverged/);
    assert.equal(await rev(W, "refs/heads/sync/upstream"), local);
    assert.equal(await branchOf(W), "main");
    assert.equal(await refExists(W, "refs/upstream/v0.4.132"), false);
    assert.equal(await status(W), "");
  });

  test("local behind an origin branch that already synced the newest tag -> noop (last-synced is the newer of both tips)", async () => {
    const { root, U, O, W } = await topology();
    await release(U, "v0.4.131");
    assert.equal((await sync(W, U)).status, "ready");
    await g(W, ["push", "-q", "origin", "sync/upstream"]);
    await release(U, "v0.4.132");
    // Another runner synced v0.4.132 and pushed it; this clone's local branch is still at v0.4.131.
    const other = join(root, "other-runner");
    await g(root, ["clone", "-q", "--no-tags", O, other]);
    assert.equal((await sync(other, U)).status, "ready");
    await g(other, ["push", "-q", "origin", "sync/upstream"]);
    await g(W, ["fetch", "-q", "origin"]);
    const local = await rev(W, "refs/heads/sync/upstream");

    assert.deepEqual(await sync(W, U), { status: "noop" });
    assert.equal(await rev(W, "refs/heads/sync/upstream"), local);
  });

  test("a branch behind main gets main merged in first (bot-authored), so it never goes stale", async () => {
    const { U, W } = await topology();
    await release(U, "v0.4.131");
    assert.equal((await sync(W, U)).status, "ready");
    await g(W, ["checkout", "-q", "main"]);
    await commit(W, { "ours.txt": "main moved on\n" }, "main: new work");
    await release(U, "v0.4.132");

    assert.deepEqual(await sync(W, U), { status: "ready", tag: "v0.4.132", branch: "sync/upstream" });

    assert.ok(await isAncestor(W, "refs/heads/main", "refs/heads/sync/upstream"), "main is merged into the branch");
    const log = trim(await g(W, ["log", "--format=%s|%ae", "refs/heads/main..refs/heads/sync/upstream"])).split("\n");
    assert.ok(log.includes(`i18n: merge main into sync/upstream|${BOT_EMAIL}`), log.join("\n"));
    assert.equal(await readFile(join(W, "ours.txt"), "utf8"), "main moved on\n");
    await assertNoTagRefs(W);
  });
});

// ---- the git commands the tool runs ---------------------------------------------------------------

// restore: only `restore --staged --worktree -- i18n/UPSTREAM`, to undo a failed record commit (never reset).
const ALLOWED = new Set(["ls-remote", "rev-parse", "status", "cat-file", "merge-base", "fetch", "checkout", "merge", "ls-files", "add", "commit", "restore"]);
const FORBIDDEN = ["push", "reset", "tag", "--force", "-f", "-D", "-d", "-B", "--hard", "--delete", "--mirror", "branch", "update-ref", "--tags"];

function recordingGit() {
  const calls = [];
  return {
    calls,
    git: (args, cwd) => {
      calls.push([...args]);
      return runGit(args, cwd);
    },
  };
}

function subcommand(args) {
  let i = 0;
  while (args[i] === "-c") i += 2;
  return args[i];
}

function assertSafe(calls, U, tag) {
  assert.ok(calls.length > 0);
  for (const args of calls) {
    const sub = subcommand(args);
    assert.ok(ALLOWED.has(sub), `unexpected git ${sub}: ${JSON.stringify(args)}`);
    for (const bad of FORBIDDEN) {
      if (bad === "--tags" && sub === "ls-remote") continue; // listing tags is read-only; fetching them is forbidden
      assert.ok(!args.includes(bad), `forbidden ${bad} in ${JSON.stringify(args)}`);
    }
  }
  const fetches = calls.filter((a) => subcommand(a) === "fetch");
  assert.deepEqual(fetches, [["fetch", "--no-tags", "--", U, `+refs/tags/${tag}:refs/upstream/${tag}`]]);
  const lsRemote = calls.filter((a) => subcommand(a) === "ls-remote");
  assert.deepEqual(lsRemote, [["ls-remote", "--tags", "--", U]]);
}

describe("syncOnce: recorded git commands", () => {
  test("a ready flow (with a main-into-branch merge) runs only allowed commands and the exact fetch", async () => {
    const { U, W } = await topology();
    await release(U, "v0.4.131");
    assert.equal((await sync(W, U)).status, "ready");
    await g(W, ["checkout", "-q", "main"]);
    await commit(W, { "ours.txt": "main moved on\n" }, "main: new work");
    await release(U, "v0.4.132");
    const { calls, git } = recordingGit();
    assert.equal((await sync(W, U, { git })).status, "ready");
    assertSafe(calls, U, "v0.4.132");
    assert.equal(calls.filter((a) => subcommand(a) === "commit").length, 2, "main merge + upstream merge");
    for (const a of calls.filter((x) => subcommand(x) === "commit")) {
      assert.ok(a.includes("commit.gpgsign=false"));
      assert.ok(a.includes(`--author=${BOT}`));
    }
    const committing = calls.filter((a) => subcommand(a) === "commit" || (subcommand(a) === "merge" && !a.includes("--abort")));
    assert.ok(committing.length >= 4);
    for (const a of committing) assert.ok(a.includes("core.hooksPath=/dev/null"), `hooks not disabled: ${JSON.stringify(a)}`);
  });

  test("a conflict flow runs only allowed commands and the exact fetch", async () => {
    const { U, W } = await topology();
    await commit(W, { "app.txt": "our local change\n" }, "ours");
    await release(U, "v0.4.131", { "app.txt": "upstream change\n" });
    const { calls, git } = recordingGit();
    assert.equal((await sync(W, U, { git })).status, "conflict");
    assertSafe(calls, U, "v0.4.131");
    assert.ok(calls.some((a) => subcommand(a) === "merge" && a.includes("--abort")));
    assert.ok(!calls.some((a) => subcommand(a) === "commit"));
  });
});

// ---- a bot commit that fails ----------------------------------------------------------------------
// A commit can fail after a successful `merge --no-commit` (a hook, a full disk, a lock). The repository must then be
// exactly as before the call: no MERGE_HEAD, nothing staged, UPSTREAM unchanged; otherwise every later run refuses.

/** Wraps the real runner; a `commit` whose message starts with `prefix` fails like a rejecting hook (exit 1). */
function failingCommitGit(prefix) {
  const calls = [];
  return {
    calls,
    git: (args, cwd) => {
      calls.push([...args]);
      if (subcommand(args) === "commit" && args.some((a) => a.startsWith(prefix))) {
        return Promise.reject(Object.assign(new Error("git commit failed (exit 1): injected: hook says no"), { code: 1 }));
      }
      return runGit(args, cwd);
    },
  };
}

async function assertRestored(W, { tip, upstream }) {
  assert.equal(existsSync(join(W, ".git", "MERGE_HEAD")), false, "no merge left in progress");
  assert.equal(await status(W), "", "nothing staged or modified");
  assert.equal(await rev(W, "refs/heads/sync/upstream"), tip, "branch tip unchanged");
  assert.equal(await readFile(join(W, "i18n/UPSTREAM"), "utf8"), upstream);
  assert.equal(await upstreamAt(W, "HEAD"), upstream);
  assert.equal(await branchOf(W), "sync/upstream");
}

describe("syncOnce: a failing bot commit restores the repository", () => {
  test("the main-into-branch merge commit fails -> merge aborted, rethrown; the next run succeeds", async () => {
    const { U, W } = await topology();
    await release(U, "v0.4.131");
    assert.equal((await sync(W, U)).status, "ready");
    const tip = await rev(W, "refs/heads/sync/upstream");
    await g(W, ["checkout", "-q", "main"]);
    await commit(W, { "ours.txt": "main moved on\n" }, "main: new work");
    await release(U, "v0.4.132");
    const { calls, git } = failingCommitGit("i18n: merge main into");

    await assert.rejects(sync(W, U, { git }), /committing "i18n: merge main into sync\/upstream" failed.*injected: hook says no/);

    await assertRestored(W, { tip, upstream: "v0.4.131\n" });
    assert.ok(calls.some((a) => subcommand(a) === "merge" && a.includes("--abort")));
    assert.ok(!calls.some((a) => FORBIDDEN.some((bad) => bad !== "--tags" && a.includes(bad))));
    assert.deepEqual(await sync(W, U), { status: "ready", tag: "v0.4.132", branch: "sync/upstream" });
  });

  test("the upstream merge commit fails -> merge aborted (UPSTREAM included), rethrown; the next run succeeds", async () => {
    const { U, W } = await topology();
    await release(U, "v0.4.131", { "new.txt": "new\n" });
    const { git } = failingCommitGit("i18n: merge upstream");

    await assert.rejects(sync(W, U, { git }), /committing "i18n: merge upstream v0\.4\.131" failed.*injected: hook says no/);

    await assertRestored(W, { tip: await rev(W, "refs/heads/main"), upstream: "v0.4.130\n" });
    assert.equal(existsSync(join(W, "new.txt")), false, "the merged file is gone again");
    assert.deepEqual(await sync(W, U), { status: "ready", tag: "v0.4.131", branch: "sync/upstream" });
  });

  test("the record commit (tag already contained, no merge) fails -> UPSTREAM restored, rethrown", async () => {
    const { U, W } = await topology();
    await g(U, ["tag", "-a", "v0.4.131", "-m", "same commit as v0.4.130", "v0.4.130^{commit}"]);
    const { calls, git } = failingCommitGit("i18n: record upstream");

    await assert.rejects(sync(W, U, { git }), /committing "i18n: record upstream v0\.4\.131" failed.*injected: hook says no/);

    await assertRestored(W, { tip: await rev(W, "refs/heads/main"), upstream: "v0.4.130\n" });
    assert.deepEqual(calls.filter((a) => subcommand(a) === "restore"), [["restore", "--staged", "--worktree", "--", "i18n/UPSTREAM"]]);
    assert.deepEqual(await sync(W, U), { status: "ready", tag: "v0.4.131", branch: "sync/upstream" });
  });

  test("when the restore fails too, the error names both failures and asks for manual cleanup", async () => {
    const { U, W } = await topology();
    await g(U, ["tag", "-a", "v0.4.131", "-m", "same commit", "v0.4.130^{commit}"]);
    const { git: failing } = failingCommitGit("i18n: record upstream");
    const git = (args, cwd) =>
      subcommand(args) === "restore" ? Promise.reject(Object.assign(new Error("git restore failed (exit 128): injected restore failure"), { code: 128 })) : failing(args, cwd);
    await assert.rejects(sync(W, U, { git }), (err) => {
      assert.match(err.message, /injected: hook says no/);
      assert.match(err.message, /injected restore failure/);
      assert.match(err.message, /manual cleanup/);
      return true;
    });
  });
});

describe("syncOnce: hooks are disabled for the bot's merges and commits", () => {
  for (const hook of ["pre-commit", "commit-msg"]) {
    test(`a ${hook} hook that always fails (core.hooksPath from the environment) does not stop the sync`, async (t) => {
      const { root, U, W } = await topology();
      await release(U, "v0.4.131");
      assert.equal((await sync(W, U)).status, "ready");
      await g(W, ["checkout", "-q", "main"]);
      await commit(W, { "ours.txt": "main moved on\n" }, "main: new work");
      await release(U, "v0.4.132");
      const hooks = join(root, `hooks-${hook}`);
      await mkdir(hooks);
      await writeFile(join(hooks, hook), "#!/bin/sh\necho 'hook says no' >&2\nexit 1\n", { mode: 0o755 });

      // Like a developer's global core.hooksPath, but through the environment so the rest of the file stays hermetic.
      const saved = { ...process.env };
      t.after(() => {
        for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
        Object.assign(process.env, saved);
      });
      Object.assign(process.env, { GIT_CONFIG_COUNT: "2", GIT_CONFIG_KEY_1: "core.hooksPath", GIT_CONFIG_VALUE_1: hooks });
      await assert.rejects(commit(W, { "probe.txt": "x\n" }, "probe"), /hook says no/, "the hook is live for a plain commit");
      await g(W, ["rm", "-q", "--cached", "--", "probe.txt"]);
      await rm(join(W, "probe.txt"));

      assert.deepEqual(await sync(W, U), { status: "ready", tag: "v0.4.132", branch: "sync/upstream" });
      assert.ok(await isAncestor(W, "refs/heads/main", "refs/heads/sync/upstream"), "the main merge commit was made too");
      assert.equal(await status(W), "");
    });
  }
});

// ---- humanEditedKeys -------------------------------------------------------------------------------

/**
 * main has rows; sync/upstream carries one commit per rule. Expected human-edited keys: 乙 (ja changed), 丙 (bot's name,
 * other email), 庚 (added with text), 壬 (side-branch commit), 癸 (edited, later deleted by a human).
 */
async function humanRepo() {
  const root = await newRoot();
  const R = join(root, "repo");
  await g(root, ["init", "-q", "-b", "main", R]);
  const base = {
    甲: row("甲", { en: "A" }),
    乙: row("乙", { en: "B", ja: "B-ja" }),
    丙: row("丙", { en: "C" }),
    丁: row("丁", { en: "D" }),
    戊: row("戊", { en: "E" }),
    己: row("己", { en: "F" }),
    壬: row("壬", { en: "I" }),
    子: row("子", { en: "J" }),
    癸: row("癸", { en: "K" }),
    丑: row("丑", { en: "L" }),
  };
  let rows = { ...base };
  const write = () => ({ "i18n/catalog.jsonl": catalogText(Object.values(rows)) });
  await commit(R, { ...write(), "README.md": "r\n" }, "main");
  await g(R, ["checkout", "-q", "-b", "sync/upstream"]);
  const edit = async (change, message, who) => {
    change();
    return commit(R, write(), message, who);
  };
  await edit(() => (rows.甲 = row("甲", { en: "A2" })), "bot translation", { name: "pojun-i18n-bot", email: BOT_EMAIL });
  await edit(() => (rows.乙 = row("乙", { en: "B", ja: "B-ja2" })), "human ja", HUMAN);
  await edit(() => (rows.丙 = row("丙", { en: "C2" })), "same name, other email", { name: "pojun-i18n-bot", email: "someone@example.com" });
  await edit(() => (rows.丁 = row("丁", { en: "D2" })), "bot, upper-case email", { name: "x", email: BOT_EMAIL.toUpperCase() });
  await edit(() => (rows.戊 = row("戊", { en: "E", locked: true, refs: ["web/src/x.tsx"], since: "v0.4.131", stale: "v0.4.131" })), "metadata only", HUMAN);
  await edit(() => delete rows.己, "delete a row", HUMAN);
  await edit(() => {
    rows.庚 = row("庚", { en: "G" });
    rows.辛 = row("辛");
  }, "add rows", HUMAN);
  await commit(R, { "README.md": "not the catalog\n" }, "docs only", HUMAN);
  // Side branch with a human edit, merged with a merge commit that itself changes 子 (an "evil merge": not examined).
  await g(R, ["checkout", "-q", "-b", "side"]);
  await edit(() => (rows.壬 = row("壬", { en: "I", ko: "I-ko" })), "side edit", HUMAN);
  await g(R, ["checkout", "-q", "sync/upstream"]);
  await g(R, ["merge", "-q", "--no-ff", "--no-commit", "side"], HUMAN); // result = side's catalog (`rows` already holds it)
  rows.子 = row("子", { en: "J2" });
  await writeFile(join(R, "i18n/catalog.jsonl"), catalogText(Object.values(rows)));
  await g(R, ["add", "--", "i18n/catalog.jsonl"]);
  await g(R, ["commit", "-q", "-m", "merge side, resolving by hand"], HUMAN);
  await edit(() => (rows.癸 = row("癸", { en: "K2" })), "edit then", HUMAN);
  await edit(() => delete rows.癸, "delete", HUMAN);
  // A human edit on main after the branch point is not part of base..branch.
  await g(R, ["checkout", "-q", "main"]);
  rows = { ...base, 丑: row("丑", { en: "L2" }) };
  await commit(R, write(), "main edit", HUMAN);
  await g(R, ["checkout", "-q", "sync/upstream"]);
  return R;
}

const EXPECTED_HUMAN = ["乙", "丙", "庚", "壬", "癸"].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

describe("humanEditedKeys", () => {
  test("only en|ja|ko changes by non-bot authors, de-duplicated and sorted; merges and bot commits ignored", async () => {
    const R = await humanRepo();
    assert.deepEqual(await humanEditedKeys({ repoDir: R, base: "main", branch: "sync/upstream", botAuthor: BOT }), EXPECTED_HUMAN);
  });

  test("the bot is decided by e-mail alone, case-insensitively", async () => {
    const R = await humanRepo();
    const keys = await humanEditedKeys({ repoDir: R, base: "main", branch: "sync/upstream", botAuthor: `Other Name <${BOT_EMAIL.toUpperCase()}>` });
    assert.deepEqual(keys, EXPECTED_HUMAN, "甲 and 丁 are the bot's whatever the name; 丙 is human despite the bot's name");
  });

  test("a catalog first created by a human counts every row with text (absent before = empty)", async () => {
    const root = await newRoot();
    const R = join(root, "repo");
    await g(root, ["init", "-q", "-b", "main", R]);
    await commit(R, { "README.md": "r\n" }, "root");
    await g(R, ["checkout", "-q", "-b", "sync/upstream"]);
    await commit(R, { "i18n/catalog.jsonl": catalogText([row("新", { ko: "신" }), row("空")]) }, "human creates catalog", HUMAN);
    assert.deepEqual(await humanEditedKeys({ repoDir: R, base: "main", branch: "sync/upstream", botAuthor: BOT }), ["新"]);
  });

  test("a root commit (no parent) is handled", async () => {
    const root = await newRoot();
    const R = join(root, "repo");
    await g(root, ["init", "-q", "-b", "main", R]);
    await commit(R, { "i18n/catalog.jsonl": catalogText([row("根", { en: "root" })]) }, "root", HUMAN);
    // An orphan base, so base..main contains main's root commit.
    await g(R, ["checkout", "-q", "--orphan", "base"]);
    await g(R, ["rm", "-q", "-r", "--cached", "."]);
    await commit(R, { "other.txt": "x\n" }, "orphan base");
    assert.deepEqual(await humanEditedKeys({ repoDir: R, base: "base", branch: "main", botAuthor: BOT }), ["根"]);
  });

  test("bad arguments throw", async () => {
    const R = await humanRepo();
    await assert.rejects(humanEditedKeys({ repoDir: R, base: "-x", branch: "sync/upstream", botAuthor: BOT }), /must not start with "-"/);
    await assert.rejects(humanEditedKeys({ repoDir: R, base: "main", branch: "nope", botAuthor: BOT }), /unknown ref "nope"/);
    await assert.rejects(humanEditedKeys({ repoDir: R, base: "main", branch: "sync/upstream", botAuthor: "bot" }), /bot author/);
  });

  test("a broken catalog in a human commit throws, naming the commit", async () => {
    const root = await newRoot();
    const R = join(root, "repo");
    await g(root, ["init", "-q", "-b", "main", R]);
    await commit(R, { "i18n/catalog.jsonl": catalogText([row("好", { en: "ok" })]) }, "main");
    await g(R, ["checkout", "-q", "-b", "sync/upstream"]);
    const bad = await commit(R, { "i18n/catalog.jsonl": "{not json\n" }, "broken", HUMAN);
    await assert.rejects(humanEditedKeys({ repoDir: R, base: "main", branch: "sync/upstream", botAuthor: BOT }), new RegExp(`${bad.slice(0, 12)}.*catalog line 1`));
  });
});

// ---- CLI -------------------------------------------------------------------------------------------

async function cli(args) {
  try {
    const { stdout, stderr } = await execFileP(process.execPath, [CLI, ...args], { env: process.env });
    return { code: 0, stdout, stderr };
  } catch (err) {
    return { code: err.code, stdout: err.stdout, stderr: err.stderr };
  }
}

describe("cli sync", () => {
  test("ready, then noop: exactly one line of JSON on stdout, exit 0", async () => {
    const { U, W } = await topology();
    await release(U, "v0.4.131");
    const first = await cli(["sync", "--repo-dir", W, "--upstream-url", U, "--bot-author", BOT]);
    assert.equal(first.code, 0, first.stderr);
    assert.equal(first.stdout, '{"status":"ready","tag":"v0.4.131","branch":"sync/upstream"}\n');
    const second = await cli(["sync", "--repo-dir", W, "--upstream-url", U, "--bot-author", BOT]);
    assert.equal(second.code, 0, second.stderr);
    assert.equal(second.stdout, '{"status":"noop"}\n');
  });

  test("conflict is a status, not a failure: exit 0", async () => {
    const { U, W } = await topology();
    await commit(W, { "app.txt": "ours\n" }, "ours");
    await release(U, "v0.4.131", { "app.txt": "theirs\n" });
    const r = await cli(["sync", "--repo-dir", W, "--upstream-url", U, "--bot-author", BOT]);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.stdout, '{"status":"conflict","tag":"v0.4.131"}\n');
  });

  test("a failure exits 1 with one error line and nothing on stdout", async () => {
    const { U, W } = await topology();
    await release(U, "v0.4.131");
    await writeFile(join(W, "README.md"), "dirty\n");
    const r = await cli(["sync", "--repo-dir", W, "--upstream-url", U, "--bot-author", BOT]);
    assert.equal(r.code, 1);
    assert.equal(r.stdout, "");
    assert.match(r.stderr, /^error: .*uncommitted changes/);
  });

  test("usage mistakes exit 2", async () => {
    const r = await cli(["sync", "--repo-dir", "/nowhere", "--upstream-url", "/x"]);
    assert.equal(r.code, 2);
    assert.match(r.stderr, /missing required option --bot-author/);
  });
});

describe("cli lock-human-edits", () => {
  test("locks the human-edited keys still in the repo's catalog (a since-deleted key does not crash it)", async () => {
    const R = await humanRepo();
    const r = await cli(["lock-human-edits", "--repo-dir", R, "--base", "main", "--branch", "sync/upstream", "--bot-author", BOT]);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.stdout, "locked 4 human-edited key(s); 1 no longer in the catalog\n");
    assert.doesNotMatch(r.stdout, /\p{Script=Han}/u, "keys are not printed");
    const catalog = Catalog.fromJsonl(await readFile(join(R, "i18n/catalog.jsonl"), "utf8"));
    const locked = catalog.rows().filter((x) => x.locked).map((x) => x.k);
    assert.deepEqual(locked, ["乙", "丙", "庚", "壬", "戊"].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)), "戊 was already locked by the human");
    assert.equal(catalog.get("癸"), undefined);
  });

  test("--catalog points at another file; the repo's catalog is left alone", async () => {
    const R = await humanRepo();
    const repoCatalog = await readFile(join(R, "i18n/catalog.jsonl"), "utf8");
    const other = join(dirname(R), "elsewhere.jsonl");
    await writeFile(other, catalogText([row("乙", { en: "B" }), row("无关", { en: "x" })]));
    const r = await cli(["lock-human-edits", "--repo-dir", R, "--base", "main", "--branch", "sync/upstream", "--bot-author", BOT, "--catalog", other]);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.stdout, "locked 1 human-edited key(s); 4 no longer in the catalog\n");
    assert.equal(await readFile(join(R, "i18n/catalog.jsonl"), "utf8"), repoCatalog);
    const c = Catalog.fromJsonl(await readFile(other, "utf8"));
    assert.equal(c.get("乙").locked, true);
    assert.equal(c.get("无关").locked, false);
  });

  test("errors exit 1", async () => {
    const R = await humanRepo();
    const r = await cli(["lock-human-edits", "--repo-dir", R, "--base", "main", "--branch", "missing-branch", "--bot-author", BOT]);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /unknown ref/);
  });
});

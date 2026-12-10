// Task 17: end-to-end rehearsal of one sync cycle (spec 7.9 #1, #5, #7), with the real modules on scratch repositories.
//
// U is a fixture upstream with tags v0.4.130, v0.4.131 and (later) a conflicting v0.4.132; O is our origin (U at v0.4.130
// plus our i18n files and one fork edit); W is the working clone the pipeline runs in. The upstream URL is a local path
// and the model is a fake client that counts its calls: no network, no real LLM, no sleeps.
//
// runSyncCycle mirrors the sync job of .github/workflows/i18n-sync.yml from the sync step to "Commit the catalog":
// sync; only when it reports `ready`: lock-human-edits, collect, translate, commit the catalog as the bot. It leaves
// out what has no bearing on the catalog (preflight, apply-patches, the release.yml fingerprint, the hand-over). In the
// workflow the `ready` gate is each step's `if:`, which workflows.test.mjs pins; here it is this function's early return.
//
// Git is hermetic for this process, as in sync.test.mjs: no global or system config (this machine has global hooks),
// HOME in a temp dir, no inherited GIT_* variables.

import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { collectProject } from "../src/extract/collect.mjs";
import { Catalog, loadCatalog, saveCatalog } from "../src/catalog.mjs";
import { humanEditedKeys, syncOnce } from "../src/sync.mjs";
import { runTranslation } from "../src/translate.mjs";

const execFileP = promisify(execFile);

const HOME = await realpath(await mkdtemp(join(tmpdir(), "pojun-e2e-home-")));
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
const ROOT = await realpath(await mkdtemp(join(tmpdir(), "pojun-e2e-")));
after(() => Promise.all([HOME, ROOT].map((r) => rm(r, { recursive: true, force: true }))));

const BOT_NAME = "pojun-i18n-bot";
const BOT_EMAIL = "pojun-i18n-bot@users.noreply.github.com";
const BOT = `${BOT_NAME} <${BOT_EMAIL}>`; // the workflow's I18N_BOT_AUTHOR
const FIXTURE = { name: "Fixture", email: "fixture@example.com" };
const HUMAN = { name: "Reviewer", email: "reviewer@example.com" };
const BOT_WHO = { name: BOT_NAME, email: BOT_EMAIL };
// cli.mjs REF_PREFIX: catalog refs are repository paths, collect's are relative to web/src.
const REF_PREFIX = "web/src/";
const LANGS = ["en", "ja", "ko"];
const glossary = { terms: [{ zh: "任务", en: "task", ja: "タスク", ko: "작업" }] };

/** Run git for the fixture (cwd is always a scratch repo, never the real one). */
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
const rev = async (cwd, r) => trim(await g(cwd, ["rev-parse", r]));

/** Write files and commit them as `who`. */
async function commit(cwd, files, message, who = FIXTURE) {
  for (const [rel, body] of Object.entries(files)) {
    await mkdir(dirname(join(cwd, rel)), { recursive: true });
    await writeFile(join(cwd, rel), body);
    await g(cwd, ["add", "--", rel]);
  }
  await g(cwd, ["commit", "-q", "-m", message], who);
}

async function release(U, tag, files) {
  await commit(U, files, `upstream ${tag}`);
  await g(U, ["tag", "-a", tag, "-m", tag]);
}

// ---- the fake model -----------------------------------------------------------------------------

// Every translation passes the real validator (no Han in en/ko, kana in ja, glossary term 任务 rendered, length ratio).
const DICT = {
  任务列表: { en: "Task list", ja: "タスク一覧", ko: "작업 목록" },
  保存: { en: "Save", ja: "保存する", ko: "저장" },
  取消: { en: "Cancel", ja: "キャンセル", ko: "취소" },
  开始扫描: { en: "Start scan", ja: "スキャン開始", ko: "스캔 시작" },
  扫描目标: { en: "Scan target", ja: "スキャン対象", ko: "스캔 대상" },
  立即开始扫描: { en: "Start scan now", ja: "今すぐスキャン開始", ko: "지금 스캔 시작" },
  停止扫描: { en: "Stop scan", ja: "スキャン停止", ko: "스캔 중지" },
  导出报告: { en: "Export report", ja: "レポートを出力", ko: "보고서 내보내기" },
};

/** A fake LlmClient: answers from DICT and records every request (target language and the texts asked for). */
function fakeClient() {
  const calls = [];
  return {
    calls,
    async complete({ user }) {
      const { target_language: lang, items } = JSON.parse(user);
      calls.push({ lang, texts: items.map((it) => it.text) });
      return { text: JSON.stringify({ items: items.map((it) => ({ id: it.id, text: DICT[it.text][lang] })) }), usd: 0.01 };
    },
  };
}

// ---- the workflow-equivalent glue -------------------------------------------------------------------

/**
 * One run of the sync job (see the file comment). Returns the sync result and the steps that ran after it.
 * @param {{repoDir: string, upstreamUrl: string, client: {complete: Function}}} a
 */
async function runSyncCycle({ repoDir, upstreamUrl, client }) {
  const sync = await syncOnce({ repoDir, upstreamUrl, botAuthor: BOT });
  const steps = [];
  if (sync.status !== "ready") return { sync, steps };

  // lock-human-edits --base origin/main --branch sync/upstream (cli.mjs lockHumanEditsCommand)
  const catalogPath = join(repoDir, "i18n/catalog.jsonl");
  const edited = await humanEditedKeys({ repoDir, base: "origin/main", branch: "sync/upstream", botAuthor: BOT });
  const catalog = await loadCatalog(catalogPath);
  const present = edited.filter((k) => catalog.get(k) !== undefined);
  if (present.length > 0) {
    catalog.lock(present);
    await saveCatalog(catalogPath, catalog);
  }
  steps.push("lock-human-edits");

  // collect --root web/src
  const { candidates } = await collectProject(join(repoDir, "web/src"));
  steps.push("collect");

  // translate (cli.mjs translate): release from the checked-out i18n/UPSTREAM, refs prefixed web/src/, the catalog
  // saved in the end
  const release = (await readFile(join(repoDir, "i18n/UPSTREAM"), "utf8")).trim();
  const fresh = await loadCatalog(catalogPath);
  try {
    await runTranslation({ catalog: fresh, candidates, release, refPrefix: REF_PREFIX, glossary, langs: LANGS, client, maxUsd: 100 });
  } finally {
    await saveCatalog(catalogPath, fresh);
  }
  steps.push("translate");

  // Commit the catalog (as the workflow's step: only when it changed, hooks off, as the bot)
  if ((await g(repoDir, ["status", "--porcelain", "--", "i18n/catalog.jsonl"])).trim() !== "") {
    await g(repoDir, ["add", "--", "i18n/catalog.jsonl"]);
    await g(repoDir, ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", "commit", "-q", "-m", `i18n: translate upstream ${sync.tag}`], BOT_WHO);
  }
  steps.push("commit-catalog");
  return { sync, steps };
}

// ---- fixture ------------------------------------------------------------------------------------

const PAGE_130 = `export default function Page() {
  return (
    <main>
      <h1>任务列表</h1>
      <button>保存</button>
      <button>取消</button>
      <p>开始扫描</p>
      <span>扫描目标</span>
    </main>
  );
}
`;
// v0.4.131 edits one string (开始扫描 -> 立即开始扫描) and adds one (停止扫描) in a new file, which also uses the locked
// string 扫描目标: an unlocked row would get that file in its refs and a ko request.
const PAGE_131 = PAGE_130.replace("<p>开始扫描</p>", "<p>立即开始扫描</p>");
const SCAN_131 = `export function ScanBar() {
  return (
    <div>
      <button>停止扫描</button>
      <span>扫描目标</span>
    </div>
  );
}
`;

const keyOf = (line) => JSON.parse(line).k;
const linesByKey = (text) => new Map(text.split("\n").filter((l) => l !== "").map((l) => [keyOf(l), l]));

/**
 * U at v0.4.130, O = U + our fork edit to README.md + i18n/UPSTREAM + a catalog seeded by the same pipeline (collect +
 * runTranslation at v0.4.130), then a human commit that locks 扫描目标 with a reviewed en and no ko. O also has a
 * sync/upstream from an earlier review: main plus a reviewer's commit that changes 保存's en and does not lock it, so the
 * sync's lock-human-edits step has something to lock. W = a clone of O. Then U gets v0.4.131.
 */
async function fixture() {
  const U = join(ROOT, "upstream");
  const O = join(ROOT, "origin");
  const W = join(ROOT, "work");
  await g(ROOT, ["init", "-q", "-b", "main", U]);
  await release(U, "v0.4.130", { "README.md": "upstream readme\n", "web/src/app/page.tsx": PAGE_130 });
  await g(ROOT, ["clone", "-q", "--no-tags", U, O]);

  const seed = fakeClient();
  const { candidates } = await collectProject(join(O, "web/src"));
  const catalog = new Catalog();
  await runTranslation({ catalog, candidates, release: "v0.4.130", refPrefix: REF_PREFIX, glossary, langs: LANGS, client: seed, maxUsd: 100 });
  await commit(O, { "README.md": "Pojun English readme\n", "i18n/UPSTREAM": "v0.4.130\n", "i18n/catalog.jsonl": catalog.toJsonl() }, "ours: i18n", BOT_WHO);

  const seeded = catalog.toJsonl();
  const locked = JSON.parse(linesByKey(seeded).get("扫描目标"));
  const reviewed = seeded.replace(
    JSON.stringify(locked),
    JSON.stringify({ k: locked.k, en: "Scan targets (reviewed)", ja: locked.ja, locked: true, refs: locked.refs, since: locked.since }),
  );
  assert.notEqual(reviewed, seeded);
  await commit(O, { "i18n/catalog.jsonl": reviewed }, "reviewer: fix and lock 扫描目标", HUMAN);
  await g(O, ["checkout", "-q", "-b", "sync/upstream"]);
  const save = JSON.parse(linesByKey(reviewed).get("保存"));
  await commit(O, { "i18n/catalog.jsonl": reviewed.replace(JSON.stringify(save), JSON.stringify({ ...save, en: "Save now" })) }, "reviewer: reword 保存", HUMAN);
  await g(O, ["checkout", "-q", "main"]);
  await g(ROOT, ["clone", "-q", "--no-tags", O, W]);

  await release(U, "v0.4.131", { "web/src/app/page.tsx": PAGE_131, "web/src/app/scan/bar.tsx": SCAN_131 });
  return { U, O, W, seedCalls: seed.calls };
}

const catalogOf = (W) => readFile(join(W, "i18n/catalog.jsonl"), "utf8");

// ---- the rehearsal --------------------------------------------------------------------------------

describe("e2e rehearsal: upstream v0.4.130 -> v0.4.131 -> conflicting v0.4.132", () => {
  // The steps share one fixture and run in order (node:test runs the tests of a describe sequentially).
  /** @type {Awaited<ReturnType<typeof fixture>>} */
  let f;
  let before; // the catalog text on origin's sync/upstream, before the first sync
  let afterFirst; // W's catalog text after the first cycle

  test("fixture: main's catalog was seeded by the same pipeline; one row is locked by a human, one edited on sync/upstream", async () => {
    f = await fixture();
    before = await g(f.W, ["show", "origin/sync/upstream:i18n/catalog.jsonl"]);
    assert.deepEqual(JSON.parse(linesByKey(before).get("保存")), { ...JSON.parse(linesByKey(await catalogOf(f.W)).get("保存")), en: "Save now" });
    assert.equal(JSON.parse(linesByKey(before).get("保存")).locked, false);
    assert.equal(f.seedCalls.length, 3, "seeding: one request per language");
    const rows = linesByKey(before);
    assert.deepEqual([...rows.keys()], ["任务列表", "保存", "取消", "开始扫描", "扫描目标"].sort());
    assert.deepEqual(JSON.parse(rows.get("扫描目标")), {
      k: "扫描目标",
      en: "Scan targets (reviewed)",
      ja: "スキャン対象",
      locked: true,
      refs: ["web/src/app/page.tsx"],
      since: "v0.4.130",
    });
  });

  test("§7.9 #1 #7: v0.4.131 -> ready; exactly 2 rows added (new + changed); untouched rows byte-identical; locked row unchanged", async () => {
    const client = fakeClient();
    const result = await runSyncCycle({ repoDir: f.W, upstreamUrl: f.U, client });
    assert.deepEqual(result.sync, { status: "ready", tag: "v0.4.131", branch: "sync/upstream" });
    assert.deepEqual(result.steps, ["lock-human-edits", "collect", "translate", "commit-catalog"]);
    assert.equal((await g(f.W, ["show", "HEAD:i18n/UPSTREAM"])).trim(), "v0.4.131");

    // Only the two new keys are requested, once per language, in one batch each; the locked key never is.
    assert.deepEqual(client.calls, LANGS.map((lang) => ({ lang, texts: ["停止扫描", "立即开始扫描"] })));

    afterFirst = await catalogOf(f.W);
    assert.equal(await g(f.W, ["show", "HEAD:i18n/catalog.jsonl"]), afterFirst, "the catalog is committed");
    const was = linesByKey(before);
    const now = linesByKey(afterFirst);
    assert.equal(now.size, was.size + 2, "exactly two rows added");
    assert.deepEqual([...now.keys()].filter((k) => !was.has(k)).sort(), ["停止扫描", "立即开始扫描"]);
    for (const k of ["停止扫描", "立即开始扫描"]) {
      const file = k === "停止扫描" ? "web/src/app/scan/bar.tsx" : "web/src/app/page.tsx";
      assert.deepEqual(JSON.parse(now.get(k)), { k, ...DICT[k], locked: false, refs: [file], since: "v0.4.131" });
    }
    // The edited string's old row is the one existing row that changes: it is marked stale, nothing else.
    assert.equal(now.get("开始扫描"), was.get("开始扫描").replace(/\}$/, ',"stale":"v0.4.131"}'));
    // The reviewer's edit on sync/upstream is kept and now locked (lock-human-edits), and nothing else about it changes.
    assert.equal(now.get("保存"), JSON.stringify({ ...JSON.parse(was.get("保存")), locked: true }));
    // Every other existing row, the locked one included, is byte-identical (the locked one although its key is now
    // also used in scan/bar.tsx and it has no ko).
    for (const k of ["任务列表", "取消", "扫描目标"]) assert.equal(now.get(k), was.get(k), k);
    assert.equal((await g(f.W, ["status", "--porcelain", "--untracked-files=no"])).trim(), "");
  });

  test("idempotence: a second cycle is a noop, and translating the same state again asks nothing and writes the same bytes", async () => {
    const client = fakeClient();
    const head = await rev(f.W, "HEAD");
    const result = await runSyncCycle({ repoDir: f.W, upstreamUrl: f.U, client });
    assert.deepEqual(result, { sync: { status: "noop" }, steps: [] });
    assert.equal(await rev(f.W, "HEAD"), head);

    // The translate step alone, on the same tree and catalog (as a re-run of the job would do it).
    const catalogPath = join(f.W, "i18n/catalog.jsonl");
    const catalog = await loadCatalog(catalogPath);
    const { candidates } = await collectProject(join(f.W, "web/src"));
    const report = await runTranslation({ catalog, candidates, release: "v0.4.131", refPrefix: REF_PREFIX, glossary, langs: LANGS, client, maxUsd: 100 });
    await saveCatalog(catalogPath, catalog);
    assert.deepEqual(report.requested, { en: 0, ja: 0, ko: 0 });
    assert.equal(client.calls.length, 0, "zero client calls");
    assert.equal(await catalogOf(f.W), afterFirst, "catalog bytes unchanged");
  });

  test("§7.9 #5: a conflicting v0.4.132 -> conflict, clean tree, HEAD and catalog unchanged, zero client calls", async () => {
    // v0.4.132 edits the README line our fork changed (the conflict) and adds 导出报告 to page.tsx, which on its own would
    // merge cleanly: a merge left half done would bring that new string into the tree.
    await release(f.U, "v0.4.132", {
      "README.md": "upstream readme v0.4.132\n",
      "web/src/app/page.tsx": PAGE_131.replace("<button>取消</button>", "<button>取消</button>\n      <button>导出报告</button>"),
    });
    const client = fakeClient();
    const head = await rev(f.W, "HEAD");
    const result = await runSyncCycle({ repoDir: f.W, upstreamUrl: f.U, client });
    assert.deepEqual(result, { sync: { status: "conflict", tag: "v0.4.132" }, steps: [] });
    assert.equal(client.calls.length, 0, "no translation spend on a conflict");
    assert.equal(await rev(f.W, "HEAD"), head);
    assert.equal(trim(await g(f.W, ["rev-parse", "--abbrev-ref", "HEAD"])), "sync/upstream");
    assert.equal(await g(f.W, ["status", "--porcelain"]), "", "the tree is clean");
    await assert.rejects(g(f.W, ["rev-parse", "--verify", "--quiet", "MERGE_HEAD"]), "no merge in progress");
    assert.equal(await catalogOf(f.W), afterFirst);
    assert.equal(trim(await g(f.W, ["for-each-ref", "--format=%(refname)", "refs/tags"])), "", "no upstream tag reached refs/tags");

    // The driver skips translate on a conflict, as the workflow's `if:` does (pinned by workflows.test.mjs, not run
    // here). Even a translate that ran anyway would pay nothing: the aborted merge left no new string in the tree.
    const misgated = fakeClient();
    const catalogPath = join(f.W, "i18n/catalog.jsonl");
    const catalog = await loadCatalog(catalogPath);
    const { candidates } = await collectProject(join(f.W, "web/src"));
    assert.ok(!candidates.some((c) => c.key === "导出报告"), "v0.4.132's new string is not in the tree");
    await runTranslation({ catalog, candidates, release: "v0.4.131", refPrefix: REF_PREFIX, glossary, langs: LANGS, client: misgated, maxUsd: 100 });
    await saveCatalog(catalogPath, catalog);
    assert.equal(misgated.calls.length, 0, "a mis-gated translate on the post-conflict tree makes no request");
    assert.equal(await g(f.W, ["status", "--porcelain"]), "", "and leaves the tree clean");
  });
});

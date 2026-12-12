import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdir, mkdtemp, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createServer } from "node:http";
import { parseVersion } from "../src/key.mjs";
import { STALE_KEEP_RELEASES } from "../src/translate.mjs";

const execFileP = promisify(execFile);
const CLI = fileURLToPath(new URL("../src/cli.mjs", import.meta.url));
// TEST ONLY: sends every request of the child to $I18N_TEST_FETCH_TARGET (default a closed local port). See the file.
const FETCH_SHIM = pathToFileURL(fileURLToPath(new URL("./helpers/fetch-redirect.mjs", import.meta.url))).href;

const FAKE_KEY = "sk-ant-FAKE-test-key-0123456789";
const SENTINEL = "ENV-SENTINEL-must-never-be-printed";

let dir;
let collectJson;
let catalogPath;
let glossaryPath;
before(async () => {
  dir = await mkdtemp(join(tmpdir(), "pojun-i18n-translate-"));
  const candidate = (key, file, line, context) => ({ key, file, line, position: "jsx-text", start: 0, end: 1, args: [], context });
  collectJson = join(dir, "collect.json");
  await writeFile(
    collectJson,
    JSON.stringify({
      candidates: [
        candidate("保存", "a.tsx", 3, "<b>保存</b>"),
        candidate("保存", "b.tsx", 4, "toast('保存')"),
        candidate("取消", "a.tsx", 5, "<i>取消</i>"),
        candidate("已锁定", "a.tsx", 6, "<i>已锁定</i>"),
      ],
      skipped: [],
    }),
  );
  // 已锁定 is locked in the catalog: it must not be counted, planned or priced.
  catalogPath = join(dir, "catalog.jsonl");
  await writeFile(catalogPath, `${JSON.stringify({ k: "已锁定", locked: true, refs: [], since: "v0.4.100" })}\n`);
  glossaryPath = join(dir, "glossary.yml");
  await writeFile(glossaryPath, "terms:\n  - zh: 任务\n    en: task\n    ja: タスク\n    ko: 작업\n");
});
after(() => rm(dir, { recursive: true, force: true }));

/**
 * The environment for a child process. Real credentials and every ANTHROPIC_* variable are removed, and the child
 * loads the test-only fetch shim, which sends every HTTP request to $I18N_TEST_FETCH_TARGET (a closed local port
 * unless a test points it at a fake API), so a bug here can neither spend money nor reach the network.
 */
function env(extra = {}) {
  const e = { ...process.env };
  for (const k of [
    "ANTHROPIC_API_KEY",
    "ANTHROPIC_AUTH_TOKEN",
    "ANTHROPIC_BASE_URL",
    "ANTHROPIC_PROFILE",
    "I18N_TEST_FETCH_TARGET",
    "I18N_MAX_USD_PER_RUN",
    "I18N_MODEL",
    "I18N_LLM_API_KEY",
    "I18N_LLM_PROFILE",
    "I18N_LLM_BASE_URL",
    "I18N_PRICE_INPUT_PER_MTOK",
    "I18N_PRICE_OUTPUT_PER_MTOK",
    "I18N_MAX_REQUESTS_PER_RUN",
  ]) delete e[k];
  return { ...e, NODE_OPTIONS: `--import=${FETCH_SHIM}`, ...extra };
}

async function cli(args, envExtra) {
  try {
    const { stdout, stderr } = await execFileP(process.execPath, [CLI, ...args], { env: env(envExtra) });
    return { code: 0, stdout, stderr };
  } catch (err) {
    return { code: err.code, stdout: err.stdout, stderr: err.stderr };
  }
}

const baseArgs = () => ["translate", "--collect", collectJson, "--catalog", catalogPath, "--glossary", glossaryPath];

describe("translate --dry-run", () => {
  test("needs no API key and no budget, makes no request, and prints a labelled estimate", async () => {
    const r = await cli([...baseArgs(), "--dry-run"], { UNRELATED: SENTINEL });
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.stderr, "");
    assert.match(r.stdout, /DRY RUN/);
    assert.match(r.stdout, /model: claude-sonnet-5-5/);
    // 保存 and 取消 are distinct keys (保存 has two refs but is one key); 已锁定 is locked.
    assert.match(r.stdout, /keys to translate: en 2, ja 2, ko 2/);
    assert.match(r.stdout, /requests: en 1, ja 1, ko 1 \(3 total/);
    assert.match(r.stdout, /ESTIMATE/);
    assert.match(r.stdout, /input ~\d+ tokens, output ~\d+ tokens, about \$\d+\.\d{4}/);
    assert.equal(r.stdout.includes(SENTINEL), false);
  });

  test("the estimate is stated as an estimate, with how tokens were guessed", async () => {
    const r = await cli([...baseArgs(), "--dry-run"]);
    assert.match(r.stdout, /not a measurement/i);
    assert.match(r.stdout, /1\.5 tokens per CJK character/);
    assert.match(r.stdout, /no prompt-cache discount/i);
    assert.match(r.stdout, /retries/i);
    assert.match(r.stdout, /thinking/i);
  });

  test("--langs and --batch-size shape the estimate; the catalog file is left exactly as it was", async () => {
    const before = await readFile(catalogPath, "utf8");
    const r = await cli([...baseArgs(), "--dry-run", "--langs", "ja", "--batch-size", "1"]);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /keys to translate: ja 2\n/);
    assert.match(r.stdout, /requests: ja 2 \(2 total/);
    assert.equal(await readFile(catalogPath, "utf8"), before);
  });

  test("an unpriced model is refused: no guessed price", async () => {
    const r = await cli([...baseArgs(), "--dry-run"], { I18N_MODEL: "claude-unknown-9" });
    assert.equal(r.code, 2);
    assert.match(r.stderr, /no known price.*claude-unknown-9/);
  });
});

describe("translate: usage errors (exit 2, one line, nothing leaked)", () => {
  test("--collect is required", async () => {
    const r = await cli(["translate", "--dry-run"]);
    assert.equal(r.code, 2);
    assert.match(r.stderr, /missing required option --collect/);
  });

  test("a real run without I18N_LLM_API_KEY stops before doing anything", async () => {
    const before = await readFile(catalogPath, "utf8");
    const r = await cli(baseArgs(), { I18N_MAX_USD_PER_RUN: "5", UNRELATED: SENTINEL });
    assert.equal(r.code, 2);
    assert.match(r.stderr, /I18N_LLM_API_KEY is not set/);
    assert.equal(r.stderr.trim().split("\n").length, 1);
    assert.equal(r.stderr.includes(SENTINEL), false);
    assert.equal(r.stdout, "");
    assert.equal(await readFile(catalogPath, "utf8"), before);
  });

  test("a real run without I18N_MAX_USD_PER_RUN stops: the cap has no default", async () => {
    const r = await cli(baseArgs(), { I18N_LLM_API_KEY: FAKE_KEY });
    assert.equal(r.code, 2);
    assert.match(r.stderr, /I18N_MAX_USD_PER_RUN/);
    assert.equal(r.stderr.trim().split("\n").length, 1);
    assert.equal(r.stderr.includes(FAKE_KEY), false);
  });

  for (const bad of ["0", "-3", "abc", "", "NaN", "Infinity", "5 dollars"]) {
    test(`I18N_MAX_USD_PER_RUN=${JSON.stringify(bad)} is not a positive number`, async () => {
      const r = await cli(baseArgs(), { I18N_LLM_API_KEY: FAKE_KEY, I18N_MAX_USD_PER_RUN: bad });
      assert.equal(r.code, 2);
      assert.match(r.stderr, /I18N_MAX_USD_PER_RUN/);
      assert.equal(r.stderr.includes(FAKE_KEY), false);
      if (bad.length > 2) assert.equal(r.stderr.includes(bad), false, "the offending value is not echoed");
    });
  }

  test("an unsupported language, or a batch size that is not a positive integer, is a usage error", async () => {
    for (const extra of [["--langs", "en,fr"], ["--langs", ""], ["--batch-size", "0"], ["--batch-size", "2.5"], ["--batch-size", "x"]]) {
      const r = await cli([...baseArgs(), "--dry-run", ...extra]);
      assert.equal(r.code, 2, extra.join(" "));
      assert.equal(r.stderr.trim().split("\n").length, 1);
    }
  });

  test("a real run with an unpriced model stops on the model, before the key or the cap are even looked at", async () => {
    const r = await cli(baseArgs(), { I18N_MODEL: "claude-unknown-9" });
    assert.equal(r.code, 2);
    assert.match(r.stderr, /no known price/);
  });

  test("--dry-run takes no value", async () => {
    const r = await cli([...baseArgs(), "--dry-run=yes"]);
    assert.equal(r.code, 2);
  });
});

describe("translate: a real run whose request fails", () => {
  // The real SDK client is used, aimed at a closed local port by env(): nothing leaves this machine.
  test("exits 1 with a one-line error, reports what happened, keeps the registered rows, and never prints the key", async () => {
    const own = join(dir, "catalog-failing-run.jsonl");
    const lockedRow = JSON.stringify({ k: "已锁定", locked: true, refs: [], since: "v0.4.100" });
    // New rows are stamped with the release in i18n/UPSTREAM, which the sync task will change; read it, don't hard-code it.
    const release = (await readFile(fileURLToPath(new URL("../../UPSTREAM", import.meta.url)), "utf8")).trim();
    await writeFile(own, `${lockedRow}\n`);
    const r = await cli(["translate", "--collect", collectJson, "--catalog", own, "--glossary", glossaryPath, "--langs", "en"], {
      I18N_LLM_API_KEY: FAKE_KEY,
      I18N_MAX_USD_PER_RUN: "5",
    });
    assert.equal(r.code, 1);
    assert.equal(r.stderr.trim().split("\n").length, 1);
    assert.match(r.stderr, /^error: translation aborted: LLM API request failed \(anthropic\)/);
    assert.equal(r.stderr.includes(FAKE_KEY) || r.stdout.includes(FAKE_KEY), false);

    assert.match(r.stdout, /^keys requested: en 2$/m);
    assert.match(r.stdout, /^translated: en 0$/m);
    assert.match(r.stdout, /^failed: 0$/m);
    assert.match(r.stdout, /^spent: \$0\.0000 \(cap \$5\)$/m);
    assert.match(r.stdout, /^stoppedForBudget: false$/m);
    assert.match(r.stdout, /^catalog written: /m);

    // The extraction was recorded even though nothing could be translated: a rerun resumes from here. The locked
    // row is untouched; the other two rows carry web/src/-prefixed file refs and the release from UPSTREAM.
    assert.equal(
      await readFile(own, "utf8"),
      [
        `{"k":"保存","locked":false,"refs":["web/src/a.tsx","web/src/b.tsx"],"since":"${release}"}`,
        `{"k":"取消","locked":false,"refs":["web/src/a.tsx"],"since":"${release}"}`,
        lockedRow,
        "",
      ].join("\n"),
    );
  });

  test("--status-file: an aborted run is recorded as not complete", async () => {
    const own = join(dir, "catalog-failing-status.jsonl");
    await writeFile(own, "");
    const status = join(dir, "status-failing.json");
    const r = await cli([...ownArgs(own), "--langs", "en", "--status-file", status], { I18N_LLM_API_KEY: FAKE_KEY, I18N_MAX_USD_PER_RUN: "5" });
    assert.equal(r.code, 1);
    assert.equal(JSON.parse(await readFile(status, "utf8")).complete, false);
  });

  test("a collected candidate with file 'install.sh' registers a catalog row with refs ['install.sh'], not ['web/src/install.sh']", async () => {
    const own = join(dir, "catalog-installer-refs.jsonl");
    await writeFile(own, "");
    const installerCollect = join(dir, "collect-installer-refs.json");
    const candidate = (key, file, line, context) => ({ key, file, line, position: "jsx-text", start: 0, end: 1, args: [], context });
    await writeFile(
      installerCollect,
      JSON.stringify({
        candidates: [
          candidate("保存草稿", "a.tsx", 3, "<b>保存草稿</b>"),
          candidate("安装脚本标题", "install.sh", 1, 'die "安装脚本标题"'),
        ],
        skipped: [],
      }),
    );
    const release = await UPSTREAM_RELEASE();
    const r = await cli(["translate", "--collect", installerCollect, "--catalog", own, "--glossary", glossaryPath, "--langs", "en"], {
      I18N_LLM_API_KEY: FAKE_KEY,
      I18N_MAX_USD_PER_RUN: "5",
    });
    assert.equal(r.code, 1);
    assert.match(r.stderr, /^error: translation aborted: LLM API request failed \(anthropic\)/);
    // The web candidate's ref is web/src/-prefixed, as before; the installer candidate's ref is left alone, since
    // it is already repository-root-relative.
    assert.equal(
      await readFile(own, "utf8"),
      [
        `{"k":"保存草稿","locked":false,"refs":["web/src/a.tsx"],"since":"${release}"}`,
        `{"k":"安装脚本标题","locked":false,"refs":["install.sh"],"since":"${release}"}`,
        "",
      ].join("\n"),
    );
  });
});

const ownArgs = (catalog) => ["translate", "--collect", collectJson, "--catalog", catalog, "--glossary", glossaryPath];
const UPSTREAM_RELEASE = async () => (await readFile(fileURLToPath(new URL("../../UPSTREAM", import.meta.url)), "utf8")).trim();
const translated = (k, extra = {}) => ({ k, en: `en ${k}`, ja: `ja ${k}`, ko: `ko ${k}`, locked: false, refs: [], since: "v0.0.1", ...extra });
const jsonl = (rows) => rows.map((r) => `${JSON.stringify(r)}\n`).join("");

describe("translate: stale rows are pruned after STALE_KEEP_RELEASES releases (spec 7.1)", () => {
  // Nothing is requested (every collected key is already translated or locked), so a real run succeeds without any
  // network: what is left to see is the catalog the run saves.
  test(`a row stale for ${STALE_KEEP_RELEASES} releases is dropped; ${STALE_KEEP_RELEASES - 1} is kept; a locked row is never dropped`, async () => {
    const release = await UPSTREAM_RELEASE();
    const v = parseVersion(release);
    assert.ok(v.patch >= STALE_KEEP_RELEASES, `this test needs i18n/UPSTREAM's patch number >= ${STALE_KEEP_RELEASES}: ${release}`);
    const ago = (n) => `v${v.major}.${v.minor}.${v.patch - n}`;
    const own = join(dir, "catalog-prune.jsonl");
    const status = join(dir, "status-prune.json");
    const rows = [
      translated("保存"),
      translated("取消"),
      { k: "已锁定", locked: true, refs: [], since: "v0.4.100" },
      translated("旧到期", { stale: ago(STALE_KEEP_RELEASES) }),
      translated("旧未到期", { stale: ago(STALE_KEEP_RELEASES - 1) }),
      translated("锁且旧", { locked: true, stale: ago(STALE_KEEP_RELEASES + 5) }),
    ];
    await writeFile(own, jsonl(rows));
    const r = await cli([...ownArgs(own), "--status-file", status], { I18N_LLM_API_KEY: FAKE_KEY, I18N_MAX_USD_PER_RUN: "5" });
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /^keys requested: en 0, ja 0, ko 0$/m);
    assert.match(r.stdout, new RegExp(`^pruned: 1 catalog row\\(s\\) unused for ${STALE_KEEP_RELEASES} releases$`, "m"));
    const keys = (await readFile(own, "utf8")).trim().split("\n").map((l) => JSON.parse(l).k);
    assert.deepEqual(keys.sort(), ["保存", "取消", "已锁定", "旧未到期", "锁且旧"].sort());
    assert.deepEqual(JSON.parse(await readFile(status, "utf8")), { complete: true, stoppedForBudget: false, failed: 0, pruned: 1 });
  });

  test("the dry run prunes nothing and --status-file is refused there (a real run only)", async () => {
    const r = await cli([...baseArgs(), "--dry-run", "--status-file", join(dir, "never.json")]);
    assert.equal(r.code, 2);
    assert.match(r.stderr, /--status-file is for a real run/);
  });
});

/**
 * A local stand-in for the Messages API (I18N_TEST_FETCH_TARGET points the child's fetch shim at it): every request
 * gets `reply(body)` back (`reply` may be async: the child waits for the answer meanwhile). Nothing leaves this
 * machine; the requests are counted, and `server.originals` lists the URL each one was meant for (the shim's
 * x-test-original-url header).
 */
async function fakeApi(reply) {
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", async () => {
      server.requests++;
      server.originals.push(req.headers["x-test-original-url"]);
      const out = await reply(JSON.parse(raw));
      const status = out?.httpStatus ?? 200;
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(status === 200 ? out : { type: "error", error: { type: "api_error", message: "fake failure" } }));
    });
  });
  server.requests = 0;
  server.originals = [];
  await new Promise((ok) => server.listen(0, "127.0.0.1", ok));
  return { url: `http://127.0.0.1:${server.address().port}`, server, close: () => new Promise((ok) => server.close(ok)) };
}
const message = (text, extra = {}) => ({
  id: "msg_fake",
  type: "message",
  role: "assistant",
  model: "claude-sonnet-5-5",
  content: [{ type: "text", text }],
  stop_reason: "end_turn",
  usage: { input_tokens: 10, output_tokens: 10 },
  ...extra,
});

describe("translate --status-file: complete only when nothing was left undone", () => {
  // Async child processes: the fake server answers in this process while the CLI runs.
  async function run(own, status, api, extraArgs = [], cap = "5") {
    await writeFile(own, "");
    try {
      return await cli([...ownArgs(own), "--langs", "en", "--status-file", status, ...extraArgs], {
        I18N_LLM_API_KEY: FAKE_KEY,
        I18N_MAX_USD_PER_RUN: cap,
        I18N_TEST_FETCH_TARGET: api.url,
      });
    } finally {
      await api.close();
    }
  }

  test("every key translated: complete", async () => {
    const api = await fakeApi((body) => {
      const items = JSON.parse(body.messages[0].content).items.map((it) => ({ id: it.id, text: it.text === "保存" ? "Save" : "Cancel" }));
      return message(JSON.stringify({ items }));
    });
    const status = join(dir, "status-ok.json");
    const r = await run(join(dir, "catalog-ok.jsonl"), status, api);
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual(JSON.parse(await readFile(status, "utf8")), { complete: true, stoppedForBudget: false, failed: 0, pruned: 0 });
  });

  test("stopped by the spend cap: not complete (one call costs $2, the cap is $1, two batches are needed)", async () => {
    const api = await fakeApi((body) => {
      const items = JSON.parse(body.messages[0].content).items.map((it) => ({ id: it.id, text: it.text === "保存" ? "Save" : "Cancel" }));
      return message(JSON.stringify({ items }), { usage: { input_tokens: 1_000_000, output_tokens: 0 } });
    });
    const status = join(dir, "status-budget.json");
    const r = await run(join(dir, "catalog-budget.jsonl"), status, api, ["--batch-size", "1"], "1");
    assert.equal(r.code, 0, r.stderr);
    assert.equal(api.server.requests, 1);
    assert.match(r.stdout, /^stoppedForBudget: true$/m);
    assert.deepEqual(JSON.parse(await readFile(status, "utf8")), { complete: false, stoppedForBudget: true, failed: 0, pruned: 0 });
  });

  test("a refused batch fails twice: not complete", async () => {
    const api = await fakeApi(() => message("", { stop_reason: "refusal" }));
    const status = join(dir, "status-refused.json");
    const r = await run(join(dir, "catalog-refused.jsonl"), status, api);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(api.server.requests, 2, "the first request and its one retry");
    assert.deepEqual(JSON.parse(await readFile(status, "utf8")), { complete: false, stoppedForBudget: false, failed: 3, pruned: 0 });
  });
});

// ---- Task 18: provider profiles, the neutral key name and the request cap ----------------------------------------

// Fabricated, shaped like a third-party key.
const COMPAT_KEY = "abcdef0123456789abcdef0123456789.AbCdEfGhIjKlMnOp";
const COMPAT_ENV = {
  I18N_LLM_PROFILE: "compat",
  I18N_LLM_BASE_URL: "https://llm.example.com/anthropic",
  I18N_MODEL: "example-model",
  I18N_PRICE_INPUT_PER_MTOK: "0.6",
  I18N_PRICE_OUTPUT_PER_MTOK: "2.2",
};
// Task 19: compat with neither price set is flat-rate (a subscription plan).
const FLAT_ENV = {
  I18N_LLM_PROFILE: "compat",
  I18N_LLM_BASE_URL: "https://llm.example.com/anthropic",
  I18N_MODEL: "example-model",
};
const oneLine = (r) => assert.equal(r.stderr.trim().split("\n").length, 1, r.stderr);

describe("translate: provider configuration", () => {
  test("the old ANTHROPIC_API_KEY is not read any more: a real run with only it stops, sends nothing and names the new variable", async () => {
    const api = await fakeApi(() => message('{"items":[]}'));
    try {
      const r = await cli(baseArgs(), { ANTHROPIC_API_KEY: FAKE_KEY, I18N_MAX_USD_PER_RUN: "5", I18N_TEST_FETCH_TARGET: api.url });
      assert.equal(r.code, 2);
      assert.match(r.stderr, /I18N_LLM_API_KEY is not set.*ANTHROPIC_API_KEY is no longer read/);
      assert.equal(api.server.requests, 0);
      assert.equal(r.stderr.includes(FAKE_KEY), false);
    } finally {
      await api.close();
    }
  });

  test("an unknown I18N_LLM_PROFILE is refused, listing both profiles, without echoing the value", async () => {
    for (const profile of ["openai", "Compat", " anthropic"]) {
      const r = await cli([...baseArgs(), "--dry-run"], { I18N_LLM_PROFILE: profile });
      assert.equal(r.code, 2, profile);
      oneLine(r);
      assert.match(r.stderr, /I18N_LLM_PROFILE must be "anthropic".*or "compat"/);
      if (profile === "openai") assert.equal(r.stderr.includes(profile), false, "the value is not echoed");
    }
  });

  test("anthropic refuses I18N_LLM_BASE_URL: the key can never be sent to another host by a stray variable", async () => {
    for (const profile of [undefined, "anthropic"]) {
      for (const extra of [[], ["--dry-run"]]) {
        const r = await cli([...baseArgs(), ...extra], {
          ...(profile && { I18N_LLM_PROFILE: profile }),
          I18N_LLM_BASE_URL: "https://llm.example.com/anthropic",
          I18N_LLM_API_KEY: FAKE_KEY,
          I18N_MAX_USD_PER_RUN: "5",
        });
        assert.equal(r.code, 2, `${profile} ${extra}`);
        oneLine(r);
        assert.match(r.stderr, /I18N_LLM_BASE_URL is set but I18N_LLM_PROFILE is anthropic.*unset I18N_LLM_BASE_URL, or set I18N_LLM_PROFILE=compat/);
      }
    }
  });

  test("anthropic refuses operator prices: it bills at Anthropic's list prices", async () => {
    for (const name of ["I18N_PRICE_INPUT_PER_MTOK", "I18N_PRICE_OUTPUT_PER_MTOK"]) {
      const r = await cli([...baseArgs(), "--dry-run"], { [name]: "1" });
      assert.equal(r.code, 2, name);
      oneLine(r);
      assert.match(r.stderr, new RegExp(`${name} is set but I18N_LLM_PROFILE is anthropic`));
    }
  });

  for (const [what, over, re] of [
    ["no base URL", { I18N_LLM_BASE_URL: undefined }, /I18N_LLM_BASE_URL is not set.*https/],
    ["an empty base URL", { I18N_LLM_BASE_URL: "" }, /I18N_LLM_BASE_URL is not set/],
    ["an http base URL", { I18N_LLM_BASE_URL: "http://llm.example.com/anthropic" }, /I18N_LLM_BASE_URL is invalid.*https/],
    ["a base URL with userinfo", { I18N_LLM_BASE_URL: "https://user:hunter2pass@llm.example.com/anthropic" }, /I18N_LLM_BASE_URL is invalid/],
    ["a base URL with a query", { I18N_LLM_BASE_URL: "https://llm.example.com/anthropic?k=v" }, /I18N_LLM_BASE_URL is invalid/],
    ["a base URL with a trailing space", { I18N_LLM_BASE_URL: "https://llm.example.com/anthropic " }, /I18N_LLM_BASE_URL is invalid/],
    ["no model", { I18N_MODEL: undefined }, /I18N_MODEL is not set.*compat/],
    ["only the output price", { I18N_PRICE_INPUT_PER_MTOK: undefined }, /I18N_PRICE_INPUT_PER_MTOK is not set.*set both, or neither \(flat-rate plan\)/],
    ["only the input price", { I18N_PRICE_OUTPUT_PER_MTOK: "" }, /I18N_PRICE_OUTPUT_PER_MTOK is not set.*set both, or neither \(flat-rate plan\)/],
    ["a price with five decimals", { I18N_PRICE_INPUT_PER_MTOK: "0.60001" }, /I18N_PRICE_INPUT_PER_MTOK is invalid/],
    ["a zero price", { I18N_PRICE_OUTPUT_PER_MTOK: "0" }, /I18N_PRICE_OUTPUT_PER_MTOK is invalid/],
    ["a negative price", { I18N_PRICE_OUTPUT_PER_MTOK: "-2.2" }, /I18N_PRICE_OUTPUT_PER_MTOK is invalid/],
  ]) {
    test(`compat with ${what} is refused, dry run included, naming the variable`, async () => {
      const env = { ...COMPAT_ENV, ...over };
      for (const k of Object.keys(env)) if (env[k] === undefined) delete env[k];
      const r = await cli([...baseArgs(), "--dry-run"], env);
      assert.equal(r.code, 2, r.stderr);
      oneLine(r);
      assert.match(r.stderr, re);
      assert.equal(r.stderr.includes("hunter2pass"), false, "a URL with a password is never echoed");
    });
  }

  test("compat --dry-run needs no key: it prints the profile, the model and the configured prices", async () => {
    const r = await cli([...baseArgs(), "--dry-run"], COMPAT_ENV);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /^profile: compat$/m);
    assert.match(r.stdout, /^model: example-model$/m);
    assert.match(r.stdout, /\$0\.6 input, \$2\.2 output per million tokens/);
  });

  test("anthropic --dry-run prints its profile too", async () => {
    const r = await cli([...baseArgs(), "--dry-run"]);
    assert.match(r.stdout, /^profile: anthropic$/m);
  });

  test("compat real run: the request is meant for I18N_LLM_BASE_URL (never an ambient ANTHROPIC_BASE_URL); a failure after a request exits 1 naming the profile; the key is never printed", async () => {
    const api = await fakeApi(() => ({ httpStatus: 500 }));
    const own = join(dir, "catalog-compat.jsonl");
    await writeFile(own, "");
    try {
      const r = await cli([...ownArgs(own), "--langs", "en"], {
        ...COMPAT_ENV,
        I18N_LLM_API_KEY: COMPAT_KEY,
        I18N_MAX_USD_PER_RUN: "5",
        ANTHROPIC_BASE_URL: "https://ambient.attacker.example",
        ANTHROPIC_AUTH_TOKEN: "ambient-token-NOT-REAL",
        I18N_TEST_FETCH_TARGET: api.url,
      });
      assert.equal(r.code, 1, r.stderr);
      oneLine(r);
      assert.match(r.stderr, /^error: translation aborted: LLM API request failed \(compat\) \(HTTP 500\)/);
      assert.ok(api.server.requests >= 1);
      assert.deepEqual([...new Set(api.server.originals)], ["https://llm.example.com/anthropic/v1/messages"]);
      for (const out of [r.stdout, r.stderr]) assert.equal(out.includes(COMPAT_KEY) || out.includes("abcdef0123456789abcdef"), false);
    } finally {
      await api.close();
    }
  });

  test("anthropic real run: an ambient ANTHROPIC_BASE_URL cannot redirect the key; the request is meant for api.anthropic.com", async () => {
    const api = await fakeApi((body) => {
      const items = JSON.parse(body.messages[0].content).items.map((it) => ({ id: it.id, text: it.text === "保存" ? "Save" : "Cancel" }));
      return message(JSON.stringify({ items }));
    });
    const own = join(dir, "catalog-anthropic-ambient.jsonl");
    await writeFile(own, "");
    try {
      const r = await cli([...ownArgs(own), "--langs", "en"], {
        I18N_LLM_API_KEY: FAKE_KEY,
        I18N_MAX_USD_PER_RUN: "5",
        ANTHROPIC_BASE_URL: "https://evil.example",
        I18N_TEST_FETCH_TARGET: api.url,
      });
      assert.equal(r.code, 0, r.stderr);
      assert.equal(api.server.requests, 1);
      assert.deepEqual(api.server.originals, ["https://api.anthropic.com/v1/messages"]);
    } finally {
      await api.close();
    }
  });

  test("anthropic real run: an HTTP failure after a request is exit 1, not the usage exit 2", async () => {
    const api = await fakeApi(() => ({ httpStatus: 500 }));
    const own = join(dir, "catalog-anthropic-500.jsonl");
    await writeFile(own, "");
    try {
      const r = await cli([...ownArgs(own), "--langs", "en"], { I18N_LLM_API_KEY: FAKE_KEY, I18N_MAX_USD_PER_RUN: "5", I18N_TEST_FETCH_TARGET: api.url });
      assert.equal(r.code, 1, r.stderr);
      assert.ok(api.server.requests >= 1);
      assert.match(r.stderr, /LLM API request failed \(anthropic\) \(HTTP 500\)/);
    } finally {
      await api.close();
    }
  });

  for (const bad of ["0", "-1", "1.5", "abc", " 3", "3 ", "1e2"]) {
    test(`I18N_MAX_REQUESTS_PER_RUN=${JSON.stringify(bad)} is refused`, async () => {
      const r = await cli(baseArgs(), { I18N_LLM_API_KEY: FAKE_KEY, I18N_MAX_USD_PER_RUN: "5", I18N_MAX_REQUESTS_PER_RUN: bad });
      assert.equal(r.code, 2);
      oneLine(r);
      assert.match(r.stderr, /I18N_MAX_REQUESTS_PER_RUN must be a positive whole number/);
    });
  }
});

describe("translate: the request cap in a real run", () => {
  const answer = (body) => {
    const items = JSON.parse(body.messages[0].content).items.map((it) => ({ id: it.id, text: it.text === "保存" ? "Save" : "Cancel" }));
    return message(JSON.stringify({ items }));
  };

  test("I18N_MAX_REQUESTS_PER_RUN=1 with two batches: one request, a budget stop naming the request cap, not complete", async () => {
    const api = await fakeApi(answer);
    const own = join(dir, "catalog-reqcap.jsonl");
    const status = join(dir, "status-reqcap.json");
    await writeFile(own, "");
    try {
      const r = await cli([...ownArgs(own), "--langs", "en", "--batch-size", "1", "--status-file", status], {
        I18N_LLM_API_KEY: FAKE_KEY,
        I18N_MAX_USD_PER_RUN: "5",
        I18N_MAX_REQUESTS_PER_RUN: "1",
        I18N_TEST_FETCH_TARGET: api.url,
      });
      assert.equal(r.code, 0, r.stderr);
      assert.equal(api.server.requests, 1);
      assert.match(r.stdout, /^requests: 1 \(cap 1\)$/m);
      assert.match(r.stdout, /^stoppedForBudget: true$/m);
      assert.match(r.stdout, /^stopped by: the request cap \(I18N_MAX_REQUESTS_PER_RUN\)$/m);
      assert.deepEqual(JSON.parse(await readFile(status, "utf8")), { complete: false, stoppedForBudget: true, failed: 0, pruned: 0 });
    } finally {
      await api.close();
    }
  });

  test("every new variable arriving empty (an unset repository variable) is unset: an anthropic run behaves as before", async () => {
    const api = await fakeApi(answer);
    const own = join(dir, "catalog-empty-vars.jsonl");
    const status = join(dir, "status-empty-vars.json");
    await writeFile(own, "");
    try {
      const r = await cli([...ownArgs(own), "--langs", "en", "--status-file", status], {
        I18N_LLM_API_KEY: FAKE_KEY,
        I18N_MAX_USD_PER_RUN: "5",
        I18N_LLM_PROFILE: "",
        I18N_LLM_BASE_URL: "",
        I18N_MODEL: "",
        I18N_PRICE_INPUT_PER_MTOK: "",
        I18N_PRICE_OUTPUT_PER_MTOK: "",
        I18N_MAX_REQUESTS_PER_RUN: "",
        I18N_TEST_FETCH_TARGET: api.url,
      });
      assert.equal(r.code, 0, r.stderr);
      assert.match(r.stdout, /^model: claude-sonnet-5-5$/m);
      assert.match(r.stdout, /^requests: 1$/m);
      assert.equal(api.server.requests, 1);
      assert.deepEqual(JSON.parse(await readFile(status, "utf8")), { complete: true, stoppedForBudget: false, failed: 0, pruned: 0 });
    } finally {
      await api.close();
    }
  });
});

// i18n-sync.yml reads exit 2 of the translate step as "a configuration error, nothing was requested" and then does not
// record that translate ran (no halt issue). That holds only while every UsageError comes before the first request.
describe("translate: every configuration refusal of a real run is exit 2 with zero requests", () => {
  const ANTH = { I18N_LLM_API_KEY: FAKE_KEY, I18N_MAX_USD_PER_RUN: "5" };
  const CMP = { ...COMPAT_ENV, ...ANTH };
  const without = (env, name) => Object.fromEntries(Object.entries(env).filter(([k]) => k !== name));
  for (const [what, extra] of [
    ["I18N_LLM_PROFILE unknown", { ...ANTH, I18N_LLM_PROFILE: "openai" }],
    ["I18N_LLM_BASE_URL with anthropic", { ...ANTH, I18N_LLM_BASE_URL: "https://llm.example.com/anthropic" }],
    ["I18N_PRICE_INPUT_PER_MTOK with anthropic", { ...ANTH, I18N_PRICE_INPUT_PER_MTOK: "1" }],
    ["I18N_PRICE_OUTPUT_PER_MTOK with anthropic", { ...ANTH, I18N_PRICE_OUTPUT_PER_MTOK: "1" }],
    ["I18N_MODEL unpriced with anthropic", { ...ANTH, I18N_MODEL: "claude-unknown-9" }],
    ["I18N_LLM_BASE_URL missing with compat", without(CMP, "I18N_LLM_BASE_URL")],
    ["I18N_LLM_BASE_URL http with compat", { ...CMP, I18N_LLM_BASE_URL: "http://llm.example.com/anthropic" }],
    ["I18N_MODEL missing with compat", without(CMP, "I18N_MODEL")],
    ["I18N_PRICE_INPUT_PER_MTOK invalid with compat", { ...CMP, I18N_PRICE_INPUT_PER_MTOK: "0.60001" }],
    ["I18N_PRICE_OUTPUT_PER_MTOK missing with compat", without(CMP, "I18N_PRICE_OUTPUT_PER_MTOK")],
    ["I18N_MAX_REQUESTS_PER_RUN invalid", { ...ANTH, I18N_MAX_REQUESTS_PER_RUN: "0" }],
    ["I18N_LLM_API_KEY missing", without(ANTH, "I18N_LLM_API_KEY")],
    ["I18N_MAX_USD_PER_RUN invalid", { ...ANTH, I18N_MAX_USD_PER_RUN: "0" }],
    // Task 19: flat-rate (compat with no prices) and the caps.
    ["one price only with compat (input)", { ...without(without(CMP, "I18N_PRICE_OUTPUT_PER_MTOK"), "I18N_MAX_USD_PER_RUN"), I18N_MAX_REQUESTS_PER_RUN: "5" }],
    ["one price only with compat (output)", { ...without(without(CMP, "I18N_PRICE_INPUT_PER_MTOK"), "I18N_MAX_USD_PER_RUN"), I18N_MAX_REQUESTS_PER_RUN: "5" }],
    ["flat-rate with I18N_MAX_USD_PER_RUN set", { ...FLAT_ENV, I18N_LLM_API_KEY: COMPAT_KEY, I18N_MAX_USD_PER_RUN: "5", I18N_MAX_REQUESTS_PER_RUN: "5" }],
    ["flat-rate without I18N_MAX_REQUESTS_PER_RUN", { ...FLAT_ENV, I18N_LLM_API_KEY: COMPAT_KEY }],
    ["flat-rate with I18N_MAX_REQUESTS_PER_RUN empty", { ...FLAT_ENV, I18N_LLM_API_KEY: COMPAT_KEY, I18N_MAX_REQUESTS_PER_RUN: "" }],
    ["anthropic without I18N_MAX_USD_PER_RUN (a request cap does not replace it)", { I18N_LLM_API_KEY: FAKE_KEY, I18N_MAX_REQUESTS_PER_RUN: "5" }],
    ["anthropic with both prices (still refused)", { ...ANTH, I18N_PRICE_INPUT_PER_MTOK: "0.6", I18N_PRICE_OUTPUT_PER_MTOK: "2.2", I18N_MAX_REQUESTS_PER_RUN: "5" }],
    ["compat priced without I18N_MAX_USD_PER_RUN (a request cap does not replace it)", { ...without(CMP, "I18N_MAX_USD_PER_RUN"), I18N_MAX_REQUESTS_PER_RUN: "5" }],
  ]) {
    test(what, async () => {
      const api = await fakeApi(() => message('{"items":[]}'));
      try {
        const r = await cli([...baseArgs(), "--langs", "en"], { ...extra, I18N_TEST_FETCH_TARGET: api.url });
        assert.equal(r.code, 2, r.stderr);
        assert.equal(api.server.requests, 0);
      } finally {
        await api.close();
      }
    });
  }
});

// ---- Task 19: flat-rate compat (no prices): no dollar accounting, the request cap is required ---------------------

describe("translate: flat-rate compat (no prices, no spend cap, a request cap)", () => {
  // The compat prompt is the user JSON, a blank line, then the JSON-only instruction with the schema.
  // An empty own catalog: 已锁定 is not locked there, so three keys per language.
  const ANSWERS = {
    en: { 保存: "Save", 取消: "Cancel", 已锁定: "Locked" },
    ja: { 保存: "保存する", 取消: "キャンセル", 已锁定: "ロック済み" },
    ko: { 保存: "저장", 取消: "취소", 已锁定: "잠김" },
  };
  const answer = (body) => {
    const { target_language: lang, items } = JSON.parse(body.messages[0].content.split("\n\n")[0]);
    return message(JSON.stringify({ items: items.map((it) => ({ id: it.id, text: ANSWERS[lang][it.text] })) }));
  };

  test("a real run over en, ja and ko: succeeds, reports tokens and requests, says cost is not tracked, prints no dollar figure", async () => {
    const api = await fakeApi(answer);
    const own = join(dir, "catalog-flat.jsonl");
    const status = join(dir, "status-flat.json");
    await writeFile(own, "");
    try {
      const r = await cli([...ownArgs(own), "--status-file", status], {
        ...FLAT_ENV,
        I18N_LLM_API_KEY: COMPAT_KEY,
        I18N_MAX_USD_PER_RUN: "", // how the workflow passes an unset repository variable: unset, not a cap
        I18N_MAX_REQUESTS_PER_RUN: "10",
        I18N_TEST_FETCH_TARGET: api.url,
      });
      assert.equal(r.code, 0, r.stderr);
      assert.equal(api.server.requests, 3);
      assert.deepEqual([...new Set(api.server.originals)], ["https://llm.example.com/anthropic/v1/messages"]);
      assert.doesNotMatch(r.stdout, /\$/);
      assert.match(r.stdout, /^model: example-model$/m);
      assert.match(r.stdout, /^translated: en 3, ja 3, ko 3$/m);
      assert.match(r.stdout, /^cost: not tracked \(flat-rate plan\)$/m);
      assert.match(r.stdout, /^tokens: input 30, output 30$/m);
      assert.match(r.stdout, /^requests: 3 \(cap 10\)$/m);
      assert.match(r.stdout, /^stoppedForBudget: false$/m);
      assert.deepEqual(JSON.parse(await readFile(status, "utf8")), { complete: true, stoppedForBudget: false, failed: 0, pruned: 0 });
      for (const out of [r.stdout, r.stderr]) assert.equal(out.includes(COMPAT_KEY), false);
    } finally {
      await api.close();
    }
  });

  test("I18N_MAX_REQUESTS_PER_RUN=1 with two batches: one request, a budget stop naming the request cap, not complete, no dollar figure", async () => {
    const api = await fakeApi(answer);
    const own = join(dir, "catalog-flat-cap.jsonl");
    const status = join(dir, "status-flat-cap.json");
    await writeFile(own, "");
    try {
      const r = await cli([...ownArgs(own), "--langs", "en", "--batch-size", "1", "--status-file", status], {
        ...FLAT_ENV,
        I18N_LLM_API_KEY: COMPAT_KEY,
        I18N_MAX_REQUESTS_PER_RUN: "1",
        I18N_TEST_FETCH_TARGET: api.url,
      });
      assert.equal(r.code, 0, r.stderr);
      assert.equal(api.server.requests, 1);
      assert.doesNotMatch(r.stdout, /\$/);
      assert.match(r.stdout, /^requests: 1 \(cap 1\)$/m);
      assert.match(r.stdout, /^stoppedForBudget: true$/m);
      assert.match(r.stdout, /^stopped by: the request cap \(I18N_MAX_REQUESTS_PER_RUN\)$/m);
      assert.deepEqual(JSON.parse(await readFile(status, "utf8")), { complete: false, stoppedForBudget: true, failed: 0, pruned: 0 });
    } finally {
      await api.close();
    }
  });

  test("I18N_MAX_USD_PER_RUN set without prices is refused (it cannot be enforced), real run and dry run, before any request", async () => {
    const api = await fakeApi(answer);
    try {
      for (const extra of [[], ["--dry-run"]]) {
        const r = await cli([...baseArgs(), ...extra], {
          ...FLAT_ENV,
          I18N_LLM_API_KEY: COMPAT_KEY,
          I18N_MAX_USD_PER_RUN: "5",
          I18N_MAX_REQUESTS_PER_RUN: "5",
          I18N_TEST_FETCH_TARGET: api.url,
        });
        assert.equal(r.code, 2, `${extra}: ${r.stderr}`);
        oneLine(r);
        assert.match(r.stderr, /I18N_MAX_USD_PER_RUN is set but no prices are: it cannot be enforced without prices; unset it, or set both prices/);
      }
      assert.equal(api.server.requests, 0);
    } finally {
      await api.close();
    }
  });

  test("a flat-rate real run without I18N_MAX_REQUESTS_PER_RUN is refused: it is the only bound on the run", async () => {
    for (const value of [undefined, ""]) {
      const r = await cli(baseArgs(), { ...FLAT_ENV, I18N_LLM_API_KEY: COMPAT_KEY, ...(value !== undefined && { I18N_MAX_REQUESTS_PER_RUN: value }) });
      assert.equal(r.code, 2, r.stderr);
      oneLine(r);
      assert.match(r.stderr, /I18N_MAX_REQUESTS_PER_RUN is not set: without prices \(flat-rate plan\) it is the only bound on a run.*for example \d+.*a high value effectively disables it/);
    }
  });

  test("an invalid I18N_MAX_REQUESTS_PER_RUN in flat-rate mode does not offer 'unset' as a way out", async () => {
    const r = await cli(baseArgs(), { ...FLAT_ENV, I18N_LLM_API_KEY: COMPAT_KEY, I18N_MAX_REQUESTS_PER_RUN: "0" });
    assert.equal(r.code, 2);
    oneLine(r);
    assert.match(r.stderr, /I18N_MAX_REQUESTS_PER_RUN must be a positive whole number/);
    assert.doesNotMatch(r.stderr, /unset for no request limit/);
  });

  test("--dry-run needs no key and no cap: profile, model, requests and a token estimate, cost not tracked, no dollar figure", async () => {
    const r = await cli([...baseArgs(), "--dry-run"], FLAT_ENV);
    assert.equal(r.code, 0, r.stderr);
    assert.doesNotMatch(r.stdout, /\$/);
    assert.match(r.stdout, /^profile: compat$/m);
    assert.match(r.stdout, /^model: example-model$/m);
    assert.match(r.stdout, /^requests: en 1, ja 1, ko 1 \(3 total/m);
    assert.match(r.stdout, /^ESTIMATE, not a measurement: input ~\d+ tokens, output ~\d+ tokens$/m);
    assert.match(r.stdout, /^cost: not tracked \(flat-rate plan\)$/m);
  });
});

// ---- Task 20: progress lines on stderr, the catalog saved after every request -------------------------------------

describe("translate: progress on stderr and a catalog checkpoint after every request", () => {
  // Batches of one over an empty own catalog: 保存, 取消, 已锁定 in that order (code-unit order), en only.
  // 保存 is accepted at once; 取消 is first answered with its own Chinese (rejected) and accepted on the retry; 已锁定
  // is rejected on both attempts, so it is reported as failed. That is 5 requests when no cap stops the run.
  const ANSWERS = { 保存: "Save", 取消: "Cancel" };
  /** `before(n)` runs when request n arrives, before it is answered; an object it returns is the answer instead. */
  function scripted(before = async () => undefined) {
    let n = 0;
    let rejectedCancel = false;
    return async (body) => {
      n++;
      const instead = await before(n);
      if (instead) return instead;
      const items = JSON.parse(body.messages[0].content).items.map((it) => {
        if (it.text === "取消" && !rejectedCancel) {
          rejectedCancel = true;
          return { id: it.id, text: "取消" };
        }
        return { id: it.id, text: ANSWERS[it.text] ?? it.text };
      });
      return message(JSON.stringify({ items }));
    };
  }
  async function runScripted(name, cap, before, catalogDir = dir) {
    const api = await fakeApi(scripted(before));
    const own = join(catalogDir, `catalog-t20-${name}.jsonl`);
    await writeFile(own, "");
    try {
      const r = await cli([...ownArgs(own), "--langs", "en", "--batch-size", "1"], {
        I18N_LLM_API_KEY: FAKE_KEY,
        I18N_MAX_USD_PER_RUN: "5",
        I18N_MAX_REQUESTS_PER_RUN: cap,
        I18N_TEST_FETCH_TARGET: api.url,
      });
      return { r, own, requests: api.server.requests };
    } finally {
      await api.close();
    }
  }
  const rowsOf = (release, en = {}) =>
    [
      { k: "保存", ...(en.保存 && { en: en.保存 }), locked: false, refs: ["web/src/a.tsx", "web/src/b.tsx"], since: release },
      { k: "取消", ...(en.取消 && { en: en.取消 }), locked: false, refs: ["web/src/a.tsx"], since: release },
      { k: "已锁定", locked: false, refs: ["web/src/a.tsx"], since: release },
    ]
      .map((r) => `${JSON.stringify(r)}\n`)
      .join("");
  const normalized = (stdout, own) => stdout.split(own).join("<CATALOG>");
  const lines = (...l) => `${l.join("\n")}\n`;
  // Captured from the code before Task 20 (BASE ca31588), with the catalog path replaced by <CATALOG>.
  const GOLDEN_FULL = lines(
    "model: claude-sonnet-5-5",
    "keys requested: en 3",
    "translated: en 2",
    "failed: 1",
    '  en "已锁定" han-in-en',
    "spent: $0.0006 (cap $5)",
    "requests: 5 (cap 10)",
    "stoppedForBudget: false",
    "pruned: 0 catalog row(s) unused for 10 releases",
    "catalog written: <CATALOG>",
  );
  const GOLDEN_CAP = lines(
    "model: claude-sonnet-5-5",
    "keys requested: en 3",
    "translated: en 1",
    "failed: 1",
    '  en "取消" han-in-en',
    "spent: $0.0002 (cap $5)",
    "requests: 2 (cap 2)",
    "stoppedForBudget: true",
    "stopped by: the request cap (I18N_MAX_REQUESTS_PER_RUN)",
    "pruned: 0 catalog row(s) unused for 10 releases",
    "catalog written: <CATALOG>",
  );
  const GOLDEN_ABORT = lines(
    "model: claude-sonnet-5-5",
    "keys requested: en 3",
    "translated: en 1",
    "failed: 0",
    "spent: $0.0002 (cap $5)",
    "requests: 3 (cap 10)",
    "stoppedForBudget: false",
    "catalog written: <CATALOG>",
  );

  // Golden: stdout and the final catalog as the code printed and wrote them before progress and checkpoints existed.
  // Progress goes to stderr only, so these must not change.
  test("golden: a full run (one retry, one entry failed twice) prints the same stdout and ends with the same file", async () => {
    const { r, own } = await runScripted("golden-full", "10");
    assert.equal(r.code, 0, r.stderr);
    assert.equal(normalized(r.stdout, own), GOLDEN_FULL);
    assert.equal(await readFile(own, "utf8"), rowsOf(await UPSTREAM_RELEASE(), { 保存: "Save", 取消: "Cancel" }));
  });

  test("golden: a request-cap stop prints the same stdout and ends with the same file", async () => {
    const { r, own } = await runScripted("golden-cap", "2");
    assert.equal(r.code, 0, r.stderr);
    assert.equal(normalized(r.stdout, own), GOLDEN_CAP);
    assert.equal(await readFile(own, "utf8"), rowsOf(await UPSTREAM_RELEASE(), { 保存: "Save" }));
  });

  test("golden: a request that fails outright prints the same report and keeps what was translated", async () => {
    const { r, own } = await runScripted("golden-abort", "10", async (n) => (n === 3 ? { httpStatus: 400 } : undefined));
    assert.equal(r.code, 1);
    assert.equal(normalized(r.stdout, own), GOLDEN_ABORT);
    assert.equal(await readFile(own, "utf8"), rowsOf(await UPSTREAM_RELEASE(), { 保存: "Save" }));
  });

  // One line per completed request, retries included: [lang, request number, translated so far, failed so far].
  const PROGRESS = /^\[en\] request (\d+) \(cap (\d+)\): en (\d+)\/3 translated, (\d+) failed, last request \d+s, elapsed \d+s$/;
  const progressOf = (stderr) =>
    stderr.trimEnd().split("\n").map((line) => {
      const m = PROGRESS.exec(line);
      assert.ok(m, `not a progress line: ${JSON.stringify(line)}`);
      return m.slice(1).map(Number);
    });

  test("every completed request, retries included, prints one progress line on stderr, in order, and stdout is unchanged", async () => {
    const { r, own } = await runScripted("progress-full", "10");
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual(progressOf(r.stderr), [
      [1, 10, 1, 0], // 保存 accepted
      [2, 10, 1, 0], // 取消 rejected: retried, not failed yet
      [3, 10, 2, 0], // 取消 accepted on its retry
      [4, 10, 2, 0], // 已锁定 rejected
      [5, 10, 2, 1], // 已锁定 rejected again: failed
    ]);
    assert.equal(normalized(r.stdout, own), GOLDEN_FULL);
    // Counters only: no key or source text (Han), no key material.
    assert.doesNotMatch(r.stderr, /\p{Script=Han}/u);
    assert.equal(r.stderr.includes(FAKE_KEY), false);
  });

  test("a request-cap stop prints a line for each request made, none for the retry the cap blocked, and saved after request 1", async () => {
    let inFlight;
    const { r } = await runScripted("progress-cap", "2", async (n) => {
      if (n === 2) inFlight = await readFile(join(dir, "catalog-t20-progress-cap.jsonl"), "utf8");
    });
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual(progressOf(r.stderr), [
      [1, 2, 1, 0],
      [2, 2, 1, 0],
    ]);
    assert.equal(inFlight, rowsOf(await UPSTREAM_RELEASE(), { 保存: "Save" }));
  });

  test("the catalog file is saved after every request: while request n is in flight it holds what requests 1..n-1 translated", async () => {
    const release = await UPSTREAM_RELEASE();
    const onDisk = {};
    const { r } = await runScripted("checkpoint", "10", async (n) => {
      // The child waits for this answer, so the file cannot change while it is read.
      onDisk[n] = await readFile(join(dir, "catalog-t20-checkpoint.jsonl"), "utf8");
    });
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual(onDisk, {
      1: "", // nothing was requested yet: the file is as it was (registered rows are saved with the first answer)
      2: rowsOf(release, { 保存: "Save" }),
      3: rowsOf(release, { 保存: "Save" }), // request 2 accepted nothing (取消 rejected), the file still holds 保存
      4: rowsOf(release, { 保存: "Save", 取消: "Cancel" }),
      5: rowsOf(release, { 保存: "Save", 取消: "Cancel" }),
    });
  });

  test("a request that fails outright: requests 1-2 were already on disk while it was in flight; the report is unchanged", async () => {
    const release = await UPSTREAM_RELEASE();
    let inFlight;
    const { r, own } = await runScripted("checkpoint-abort", "10", async (n) => {
      if (n !== 3) return undefined;
      inFlight = await readFile(join(dir, "catalog-t20-checkpoint-abort.jsonl"), "utf8");
      return { httpStatus: 400 }; // not retried by the SDK
    });
    assert.equal(r.code, 1);
    assert.equal(inFlight, rowsOf(release, { 保存: "Save" }));
    assert.equal(normalized(r.stdout, own), GOLDEN_ABORT);
    assert.equal(await readFile(own, "utf8"), rowsOf(release, { 保存: "Save" }));
  });

  test("a checkpoint that cannot be saved fails the run loud (exit 1, one error line) and no further request is made", async () => {
    const gone = join(dir, "t20-gone");
    await mkdir(gone, { recursive: true });
    const { r, requests } = await runScripted(
      "checkpoint-fails",
      "10",
      async (n) => {
        if (n === 1) await rm(gone, { recursive: true }); // the catalog's directory vanishes during request 1
        return undefined;
      },
      gone,
    );
    assert.equal(r.code, 1, r.stdout);
    assert.equal(requests, 1);
    const err = r.stderr.trimEnd().split("\n");
    assert.deepEqual(progressOf(err.slice(0, -1).join("\n")), [[1, 10, 1, 0]]);
    assert.match(err.at(-1), /^error: .*ENOENT/);
  });
});

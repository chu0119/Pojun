// i18n/scripts/han-audit.mjs: the instrument for acceptance 7.9 #4 ("every non-zh page renders without Chinese except
// entries listed as untranslated"). It must find Chinese where a user sees it (HTML text, attributes, JS strings), not
// where nobody does (scripts in HTML, comments, regex literals), and --list / --json must give every entry, so the list
// can be compared with collect.json and the catalog (i18n/README.md, acceptance #4).

import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT = fileURLToPath(new URL("../../scripts/han-audit.mjs", import.meta.url));

function run(args) {
  return new Promise((resolve) => {
    execFile(process.execPath, [SCRIPT, ...args], (err, stdout, stderr) => resolve({ code: err ? err.code : 0, stdout, stderr }));
  });
}

const EN_HTML = `<!DOCTYPE html><html lang="en"><head><title>任务列表</title>
<script>self.__next_f.push([1,"脚本里的中文"])</script><style>.x::after{content:"样式"}</style></head>
<body><!-- 注释 --><p>Hello</p><p>
  保存 </p><img alt="图片" title='提示'><span>スキャン</span><option>中文</option><option>日本語</option>
<p>保存</p></body></html>`;
// Minified-JS shapes: a string, an escaped string, a template with a substitution, a regex literal with a quote and Han
// inside, a comment, kana only, and a Japanese string with kanji and kana.
const EN_JS = `let a="取消",b="\\u5220\\u9664",c=\`共\${n}项\`,d=/[\\"扫描]/,e="ok";/* 注释 */ // 行注释
const f="スキャン",g="スキャン対象";`;

let dist;
before(async () => {
  dist = await mkdtemp(join(tmpdir(), "pojun-han-audit-"));
  const files = {
    "zh/index.html": "<p>中文页面</p>",
    "en/index.html": EN_HTML,
    "en/_next/static/chunks/a.js": EN_JS,
    "en/_next/static/chunks/a.txt": "0:[\"RSC 载荷\"]", // RSC payloads are not audited
    "ja/index.html": "<p>スキャン対象</p><p>设置</p>",
  };
  for (const [rel, body] of Object.entries(files)) {
    await mkdir(dirname(join(dist, rel)), { recursive: true });
    await writeFile(join(dist, rel), body);
  }
});
after(() => rm(dist, { recursive: true, force: true }));

const EN_ENTRIES = [
  { kind: "html-text", text: "任务列表" },
  { kind: "html-text", text: "保存" },
  { kind: "attr", text: "图片" },
  { kind: "attr", text: "提示" },
  { kind: "js", text: "スキャン対象" }, // en: Han with kana still counts (only ja exempts it); U+30B9 sorts first
  { kind: "js", text: "共{0}项" }, // a template: substitutions become {0}, {1}, as in catalog keys
  { kind: "js", text: "删除" }, // the escaped string, decoded
  { kind: "js", text: "取消" },
];

describe("han-audit --json", () => {
  test("every distinct entry per locale, by kind then text; zh is not audited unless named", async () => {
    const r = await run([dist, "--json"]);
    assert.equal(r.code, 0, r.stderr);
    const doc = JSON.parse(r.stdout);
    assert.deepEqual(Object.keys(doc), ["en", "ja"]);
    assert.deepEqual(doc.en, EN_ENTRIES);
    // ja: kanji with kana is Japanese; Han without kana is counted.
    assert.deepEqual(doc.ja, [{ kind: "html-text", text: "设置" }]);
  });

  test("what is NOT counted: script and style contents, comments, regex literals, kana only, the switcher's native names, .txt payloads", async () => {
    const texts = JSON.parse((await run([dist, "--json", "en"])).stdout).en.map((e) => e.text);
    for (const absent of ["脚本里的中文", "样式", "注释", "扫描", "RSC 载荷"]) assert.ok(!texts.some((t) => t.includes(absent)), absent);
    for (const absent of ["スキャン", "中文", "日本語"]) assert.ok(!texts.includes(absent), absent);
  });

  test("a locale named explicitly is audited, zh included", async () => {
    const doc = JSON.parse((await run([dist, "--json", "zh"])).stdout);
    assert.deepEqual(doc, { zh: [{ kind: "html-text", text: "中文页面" }] });
  });
});

describe("han-audit --list and the default summary", () => {
  test("--list prints one line per entry: kind, then the text as JSON", async () => {
    const r = await run([dist, "--list", "en"]);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.stdout, ["en: 8 entries", ...EN_ENTRIES.map((e) => `  ${e.kind}\t${JSON.stringify(e.text)}`), ""].join("\n"));
  });

  test("the default output is a per-locale count with a sample", async () => {
    const r = await run([dist, "en"]);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /^en: 1 html files, 1 js files; 8 entries: html-text 2, attr 2, js 4\n/);
    assert.match(r.stdout, /\n {2}html-text\t"保存"\n/);
  });
});

describe("han-audit: usage and failures", () => {
  for (const [what, extra] of [
    ["no dist dir", null],
    ["an unknown option", ["--all"]],
    ["--list with --json", ["--list", "--json"]],
  ]) {
    test(`${what}: exit 2, usage on stderr`, async () => {
      const r = await run(extra === null ? [] : [dist, ...extra]);
      assert.equal(r.code, 2);
      assert.match(r.stderr, /usage: node i18n\/scripts\/han-audit\.mjs/);
      assert.equal(r.stdout, "");
    });
  }

  test("a missing dist or locale dir: exit 1, one line", async () => {
    for (const args of [[join(dist, "nope")], [dist, "ko"]]) {
      const r = await run(args);
      assert.equal(r.code, 1, args.join(" "));
      assert.match(r.stderr, /^error: /);
      assert.equal(r.stderr.trim().split("\n").length, 1);
    }
  });
});

// Shapes the fixture above does not have; each test here fails if the audit stops seeing one of them (and would then
// silently drop entries from a #4 audit).
describe("han-audit: entries the audit must not lose", () => {
  let gaps;
  before(async () => {
    gaps = await mkdtemp(join(tmpdir(), "pojun-han-audit-gaps-"));
    const files = {
      // One text in all three kinds; an HTML comment that holds a tag around Han text and an escaped `>`.
      "en/index.html": `<p>保存</p><img alt="保存"><!-- <b>注释段</b> 1 &gt; 0 --><p>ok</p>`,
      // The same text as a JS string; a plain backtick string (no substitution); a template whose substitution holds
      // two more strings.
      "en/a.js": "let a=\"保存\",b=`纯模板`,c=`前${x?\"甲\":\"乙\"}后`;",
    };
    for (const [rel, body] of Object.entries(files)) {
      await mkdir(dirname(join(gaps, rel)), { recursive: true });
      await writeFile(join(gaps, rel), body);
    }
  });
  after(() => rm(gaps, { recursive: true, force: true }));
  const entries = async () => JSON.parse((await run([gaps, "--json", "en"])).stdout).en;

  test("one text in three kinds is three entries (an entry is a kind and a text)", async () => {
    assert.deepEqual((await entries()).filter((e) => e.text === "保存").map((e) => e.kind), ["html-text", "attr", "js"]);
  });

  test("a plain backtick string (no substitution) is a js entry", async () => {
    assert.ok((await entries()).some((e) => e.kind === "js" && e.text === "纯模板"));
  });

  test("strings inside a template's substitution are entries too, besides the template itself", async () => {
    const texts = (await entries()).map((e) => e.text);
    for (const t of ["前{0}后", "甲", "乙"]) assert.ok(texts.includes(t), t);
  });

  test("an HTML comment is skipped whole, even when it holds a tag and an escaped >", async () => {
    assert.ok(!(await entries()).some((e) => e.text.includes("注释段")));
  });
});

describe("han-audit without i18n/tools/node_modules", () => {
  test("one line saying to run npm ci in i18n/tools, exit 1 (no stack trace); usage errors still exit 2", async () => {
    const root = await mkdtemp(join(tmpdir(), "pojun-han-audit-nomod-"));
    try {
      await mkdir(join(root, "scripts"));
      await mkdir(join(root, "tools"));
      await writeFile(join(root, "tools/package.json"), "{}\n");
      await copyFile(SCRIPT, join(root, "scripts/han-audit.mjs"));
      const copy = (args) =>
        new Promise((resolve) => {
          const env = { ...process.env, HOME: root };
          delete env.NODE_PATH;
          execFile(process.execPath, [join(root, "scripts/han-audit.mjs"), ...args], { env }, (err, stdout, stderr) => resolve({ code: err ? err.code : 0, stdout, stderr }));
        });
      const r = await copy([root]);
      assert.equal(r.code, 1);
      assert.equal(r.stderr.trim().split("\n").length, 1, r.stderr);
      assert.match(r.stderr, /^error: .*typescript.*npm ci.*i18n\/tools/);
      const usage = await copy([]);
      assert.equal(usage.code, 2);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

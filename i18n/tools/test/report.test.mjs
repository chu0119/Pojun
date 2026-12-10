// Task 14: the sync PR body (src/report.mjs) and the `report` CLI command.
//
// The body is markdown that GitHub renders, may notify people, and carries model output and file contents: untrusted.
// The hostile-row tests check it the way GitHub would read it: GFM table rows are split on every pipe that is not
// backslash-escaped (micromark's rule, so a backslash before a pipe matters), and CommonMark code spans are matched by
// backtick runs of equal length.

import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Catalog } from "../src/catalog.mjs";
import { BODY_LIMIT, SECTION_BYTES, deriveReport, renderPrBody } from "../src/report.mjs";

const execFileP = promisify(execFile);
const CLI = fileURLToPath(new URL("../src/cli.mjs", import.meta.url));

const bytes = (s) => Buffer.byteLength(s, "utf8");
const EMPTY = { tag: "v0.4.131", newRows: [], changedRows: 0, skipped: [], failed: [], multiRefKeys: [], gate: [] };
const render = (over) => renderPrBody({ ...EMPTY, ...over });

/** CommonMark code spans: a run of n backticks opens, the next run of exactly n closes. */
function splitCodeSpans(line) {
  const spans = [];
  let outside = "";
  let i = 0;
  while (i < line.length) {
    if (line[i] !== "`") {
      outside += line[i++];
      continue;
    }
    let n = 0;
    while (line[i + n] === "`") n++;
    let j = i + n;
    let close = -1;
    while (j < line.length) {
      if (line[j] !== "`") {
        j++;
        continue;
      }
      let m = 0;
      while (line[j + m] === "`") m++;
      if (m === n) {
        close = j;
        break;
      }
      j += m;
    }
    if (close === -1) {
      outside += "`".repeat(n);
      i += n;
      continue;
    }
    spans.push(line.slice(i + n, close));
    i = close + n;
  }
  return { outside, spans };
}

/** GFM table cells, micromark's way: a backslash escapes the next character; any other pipe separates cells. */
function cells(line) {
  const out = [];
  let cur = "";
  for (let i = 0; i < line.length; i++) {
    if (line[i] === "\\" && i + 1 < line.length) {
      cur += line[i] + line[i + 1];
      i++;
    } else if (line[i] === "|") {
      out.push(cur);
      cur = "";
    } else cur += line[i];
  }
  out.push(cur);
  return out.slice(1, -1); // rows start and end with a pipe
}

/** Every table keeps its header's column count down to its last row, and every row is a complete row. */
function assertTablesIntact(body) {
  let width = null;
  for (const line of body.split("\n")) {
    if (!line.startsWith("|")) {
      width = null;
      continue;
    }
    assert.ok(line.endsWith("|"), `row does not end with a pipe: ${line}`);
    const n = cells(line).length;
    if (width === null) width = n;
    else assert.equal(n, width, `row has ${n} cells, header ${width}: ${line}`);
  }
}

const section = (body, heading) => {
  const start = body.indexOf(`### ${heading}`);
  assert.notEqual(start, -1, `no section ${heading}`);
  const next = body.indexOf("\n### ", start + 4);
  return body.slice(start, next === -1 ? undefined : next);
};

const TOKEN = `ghp_${"A1b2".repeat(9)}`;
const HOSTILE = [
  TOKEN,
  "@everyone",
  "</details>",
  "![x](http://example.com/x.png)",
  "``a`b``",
  "\n| injected | row |\n",
  "back\\|slash",
  "ANTHROPIC_API_KEY=sk-ant-api03-SECRETSECRET",
  "I18N_LLM_API_KEY=",
  "github_pat_11ABCDEF_xyz",
  "<script>alert(1)</script>",
].join(" ");

describe("renderPrBody: content", () => {
  test("lists gate results, failed entries, skipped counts by reason, multi-ref keys, size, counts and new rows", () => {
    const body = render({
      newRows: [{ k: "保存", en: "Save", ja: "保存する", ko: "저장" }, { k: "取消", en: "Cancel" }],
      changedRows: 3,
      skipped: [
        { file: "a.tsx", line: 1, text: "甲", reason: "unsupported-shape" },
        { file: "a.tsx", line: 2, text: "乙", reason: "regex" },
        { file: "a.tsx", line: 3, text: "丙", reason: "case-label" },
        { file: "a.tsx", line: 4, text: "丁", reason: "unsupported-shape" },
        { file: "a.tsx", line: 5, text: "戊", reason: "case-label" },
        { file: "a.tsx", line: 6, text: "己", reason: "compared-value" },
      ],
      failed: [{ k: "删除", lang: "ja", errors: ["placeholder-mismatch", "han-in-output"] }],
      multiRefKeys: ["保存"],
      sizeDelta: "+1.2 MB",
      gate: [
        { name: "go build", ok: true },
        { name: "next build (en)", ok: true },
      ],
    });
    assert.match(body, /^## Upstream sync: v0\.4\.131\n/);
    assert.doesNotMatch(body, /do not merge/, "all gates ok: no banner");
    assert.match(section(body, "Gate"), /\| ` go build ` \| ✅ passed \|/);
    assert.match(section(body, "Gate"), /\| ` next build \(en\) ` \| ✅ passed \|/);
    assert.match(section(body, "Failed translations"), /\| ` 删除 ` \| ` ja ` \| ` placeholder-mismatch; han-in-output ` \|/);
    const skippedRows = section(body, "Skipped strings").split("\n").filter((l) => l.startsWith("| `"));
    assert.deepEqual(skippedRows, [
      "| ` case-label ` | 2 |",
      "| ` unsupported-shape ` | 2 |",
      "| ` compared-value ` | 1 |",
      "| ` regex ` | 1 |",
    ], "by count descending, then by reason");
    assert.match(section(body, "Skipped strings"), /6 sites/);
    assert.match(section(body, "Keys used in more than one file"), /\| ` 保存 ` \|/);
    assert.match(section(body, "Size"), /` \+1\.2 MB `/);
    assert.match(section(body, "Catalog"), /New rows: 2\n- Changed rows: 3/);
    assert.match(section(body, "New rows"), /\| ` 保存 ` \| ` Save ` \| ` 保存する ` \| ` 저장 ` \|/);
    assert.match(section(body, "New rows"), /\| ` 取消 ` \| ` Cancel ` \| — \| — \|/);
    assertTablesIntact(body);
  });

  test("small important sections come first, the new-rows table last", () => {
    const body = render({ newRows: [{ k: "保存" }], failed: [{ k: "x", lang: "en", errors: ["e"] }], gate: [{ name: "g", ok: true }] });
    const order = ["## Upstream sync", "### Gate", "### Failed translations", "### Skipped strings", "### Keys used in more than one file", "### Size", "### Catalog", "### New rows"].map((h) => body.indexOf(h));
    assert.ok(order.every((x) => x >= 0), JSON.stringify(order));
    assert.deepEqual([...order].sort((a, b) => a - b), order);
  });

  test("a failed gate puts a do-not-merge banner right under the heading", () => {
    const body = render({ gate: [{ name: "go test", ok: true }, { name: "tsc", ok: false }] });
    assert.equal(body.split("\n")[2], "> ⚠️ gate failed — do not merge");
    assert.match(section(body, "Gate"), /\| ` tsc ` \| ❌ failed \|/);
    assert.match(section(body, "Gate"), /\| ` go test ` \| ✅ passed \|/);
  });

  test("an incomplete translation run (spend cap, or entries rejected twice) puts a draft banner under the heading", () => {
    const body = render({ translationComplete: false, gate: [{ name: "go test", ok: true }] });
    assert.equal(body.split("\n")[2], "> ⚠️ translation incomplete — this PR is a draft: the run stopped at the spend cap or the request cap, or some translations were rejected twice (see Failed translations). Which cap stopped it, and the requests and tokens or dollars it used, are in the sync run's Translate step log (`stopped by:`, `requests:`, `tokens:` or `spent:`).");
    for (const complete of [true, undefined]) assert.doesNotMatch(render({ translationComplete: complete }), /translation incomplete/);
    const both = render({ translationComplete: false, gate: [{ name: "tsc", ok: false }] });
    assert.match(both, /gate failed — do not merge/);
    assert.match(both, /translation incomplete/);
  });

  // Task 19 (characterization, GREEN by design): the publish job does not know the provider mode, so the body must read
  // right for a flat-rate run (no prices, request cap only) as well: the banner names the request cap, and the body
  // carries no dollar figure or spend wording that would only fit a priced run.
  test("a flat-rate run's draft PR: the banner names the request cap and points at the Translate step log; no dollar figure, USD, price or 'spent:' value", () => {
    const body = render({ translationComplete: false, gate: [{ name: "go test", ok: true }] });
    const banner = body.split("\n")[2];
    assert.match(banner, /the request cap/);
    // The PR body cannot know the mode or the run's figures (publish gets only translation_complete): it points there.
    assert.match(banner, /Which cap stopped it, and the requests and tokens or dollars it used, are in the sync run's Translate step log \(`stopped by:`, `requests:`, `tokens:` or `spent:`\)\./);
    // Only the log label `spent:` may appear (in the pointer), never a figure.
    assert.doesNotMatch(body.replace("`spent:`", ""), /\$|USD|spent|I18N_MAX_USD_PER_RUN|price/i);
  });

  test("the catalog section counts the rows the run removed (pruned stale rows)", () => {
    assert.match(section(render({ removedRows: 4 }), "Catalog"), /- Changed rows: 0\n- Removed rows: 4/);
    assert.match(section(render({}), "Catalog"), /- Removed rows: 0/);
  });

  test("an ok that is not exactly true counts as failed", () => {
    const body = render({ gate: [{ name: "x", ok: "yes" }] });
    assert.match(body, /gate failed — do not merge/);
  });

  test("an empty gate list says gate: not run (and is no green light)", () => {
    const body = render({ gate: [] });
    assert.match(body, /gate: not run/);
    assert.doesNotMatch(body, /✅/);
  });

  test("nothing to report renders explicit nones, and an absent size delta says so", () => {
    const body = render({});
    assert.match(section(body, "Failed translations"), /None\./);
    assert.match(section(body, "Skipped strings"), /None\./);
    assert.match(section(body, "Keys used in more than one file"), /None\./);
    assert.match(section(body, "Size"), /Not measured\./);
    assert.match(section(body, "New rows"), /None\./);
  });

  test("invalid input throws", () => {
    assert.throws(() => render({ tag: "v0.4.131\n@everyone" }), /tag/);
    assert.throws(() => render({ tag: "latest" }), /tag/);
    assert.throws(() => render({ newRows: "x" }), /newRows/);
    assert.throws(() => render({ changedRows: -1 }), /changedRows/);
    assert.throws(() => render({ gate: undefined }), /gate/);
    assert.throws(() => render({ removedRows: -1 }), /removedRows/);
    assert.throws(() => render({ translationComplete: "false" }), /translationComplete/);
  });
});

describe("renderPrBody: hostile text", () => {
  const hostileBody = () =>
    render({
      newRows: [{ k: HOSTILE, en: HOSTILE, ja: HOSTILE, ko: HOSTILE }],
      changedRows: 1,
      skipped: [{ file: "x", line: 1, text: HOSTILE, reason: HOSTILE }],
      failed: [{ k: HOSTILE, lang: HOSTILE, errors: [HOSTILE, HOSTILE] }],
      multiRefKeys: [HOSTILE],
      sizeDelta: HOSTILE,
      gate: [{ name: HOSTILE, ok: false }],
    });

  test("no secret-looking token or the key's variable name survives anywhere", () => {
    const body = hostileBody();
    for (const s of ["ghp_", "A1b2A1b2", "ANTHROPIC_API_KEY", "I18N_LLM_API_KEY", "sk-ant-", "SECRETSECRET", "github_pat_"]) {
      assert.ok(!body.includes(s), `${s} leaked`);
    }
    assert.match(body, /\[redacted\]/);
  });

  test("everything hostile is inside code spans; the text outside them is ours", () => {
    const body = hostileBody();
    let spansWithMention = 0;
    for (const line of body.split("\n")) {
      const { outside, spans } = splitCodeSpans(line);
      for (const bad of ["@", "<", ">", "![", "http", "injected"]) {
        // ">" only opens our banner quote; anything else would be markup.
        if (bad === ">" && line.startsWith("> ⚠️")) continue;
        assert.ok(!outside.includes(bad), `${JSON.stringify(bad)} outside a code span: ${line}`);
      }
      spansWithMention += spans.filter((s) => s.includes("@everyone") && s.includes("</details>") && s.includes("⏎")).length;
    }
    assert.ok(spansWithMention >= 8, `the hostile text is present (escaped), not dropped: ${spansWithMention}`);
    assert.ok(!body.split("\n").some((l) => l.startsWith("| injected")), "a newline in a value cannot start a row");
  });

  test("tables keep their shape: pipes are escaped, a backslash before a pipe cannot unescape it", () => {
    const body = hostileBody();
    assertTablesIntact(body);
    assert.match(body, /back\\\\\\\|slash/, "the backslash run before the pipe is doubled, then the pipe escaped");
  });

  test("the code-span fence is longer than any backtick run inside, and content round-trips", () => {
    const value = "a ``` b `c` ``d";
    const body = render({ multiRefKeys: [value], newRows: [{ k: "`edge`" }] });
    const line = body.split("\n").find((l) => l.includes("``` b"));
    const { spans } = splitCodeSpans(line);
    assert.deepEqual(spans, [` ${value} `], "one span, padded by one space each side (CommonMark strips them)");
    assert.match(line, /^\| ```` a ``` b `c` ``d ```` \|$/);
    const edge = body.split("\n").find((l) => l.includes("edge"));
    assert.deepEqual(splitCodeSpans(edge).spans[0], " `edge` ");
  });

  test("cells are cut at 200 characters with an ellipsis, a token on the cut still redacted", () => {
    const long = "长".repeat(500);
    const straddle = `${"x".repeat(197)} ghp_ZZZZZZZZZZZZ`; // the token starts before the cut and ends after it
    const body = render({ newRows: [{ k: long, en: straddle }] });
    const row = body.split("\n").find((l) => l.includes("长长"));
    const [k, en] = splitCodeSpans(row).spans;
    assert.equal(k, ` ${"长".repeat(200)}… `);
    assert.ok(!en.includes("ghp_") && !en.includes("ZZZZ"), en);
    assert.ok([...en.trim()].length <= 201);
  });
});

describe("renderPrBody: size", () => {
  test("row tables are capped, the rest pointed at the catalog diff", () => {
    const newRows = Array.from({ length: 250 }, (_, i) => ({ k: `键${i}`, en: `key ${i}` }));
    const failed = Array.from({ length: 130 }, (_, i) => ({ k: `键${i}`, lang: "ko", errors: ["e"] }));
    const body = render({ newRows, failed });
    const newSection = section(body, "New rows");
    assert.equal(newSection.split("\n").filter((l) => l.startsWith("| `")).length, 200);
    assert.match(newSection, /… and 50 more \(see the `i18n\/catalog\.jsonl` diff\)/);
    const failedSection = section(body, "Failed translations");
    assert.equal(failedSection.split("\n").filter((l) => l.startsWith("| `")).length, 100);
    assert.match(failedSection, /… and 30 more/);
    assert.match(failedSection, /Failed translations \(130\)/);
  });

  test("5000 long new rows: at most BODY_LIMIT UTF-8 bytes, everything before the new rows intact, the cut stated", () => {
    assert.equal(BODY_LIMIT, 60000);
    const text = (i, lang) => `${lang} ${i} ${"翻译文本".repeat(80)}`;
    const newRows = Array.from({ length: 5000 }, (_, i) => ({ k: `键${i}${"长".repeat(250)}`, en: text(i, "en"), ja: text(i, "ja"), ko: text(i, "ko") }));
    const common = {
      changedRows: 7,
      skipped: [{ file: "a", line: 1, text: "甲", reason: "regex" }],
      failed: Array.from({ length: 40 }, (_, i) => ({ k: `失败${i}`, lang: "en", errors: ["han-in-output"] })),
      multiRefKeys: ["键1", "键2"],
      sizeDelta: "+3.4 MB",
      gate: [{ name: "go build", ok: true }, { name: "tsc", ok: false }],
    };
    const big = render({ ...common, newRows });
    const small = render({ ...common, newRows: [] });
    assert.ok(bytes(big) <= BODY_LIMIT, `${bytes(big)} bytes`);
    const cut = small.indexOf("### Catalog");
    assert.equal(big.slice(0, cut), small.slice(0, cut), "heading, banner, gate, failed, skipped, multi-ref and size untouched");
    assert.match(big, /New rows: 5000/);
    // The new-rows table stops at its byte budget and says how many rows it left out; shown + left out = all.
    const rows = section(big, "New rows").split("\n").filter((l) => l.startsWith("| `")).length;
    const left = Number(/… and (\d+) more \(see the `i18n\/catalog\.jsonl` diff\)\n$/.exec(big)?.[1]);
    assert.ok(rows > 0 && rows < 200, `${rows} rows shown`);
    assert.equal(rows + left, 5000);
    assertTablesIntact(big);
  });

  // Every list is capped in bytes as well as in rows, so the body fits GitHub's limit in any script (a CJK character
  // is 3 bytes), and no list can push another out of the body.
  test("every list section stays within its byte budget and says honestly how many rows it left out", () => {
    const cjk = (i) => `${i} ${"漏洞扫描任务".repeat(40)}`; // a 200+ character cell, about 720 bytes
    const n = 150;
    const body = render({
      newRows: Array.from({ length: n }, (_, i) => ({ k: cjk(i), en: cjk(i), ja: cjk(i), ko: cjk(i) })),
      failed: Array.from({ length: n }, (_, i) => ({ k: cjk(i), lang: "ja", errors: [cjk(i)] })),
      skipped: Array.from({ length: n }, (_, i) => ({ file: "a", line: i, text: "甲", reason: cjk(i) })),
      multiRefKeys: Array.from({ length: n }, (_, i) => cjk(i)),
      gate: Array.from({ length: 30 }, (_, i) => ({ name: cjk(i), ok: true })),
    });
    assert.ok(bytes(body) <= BODY_LIMIT, `${bytes(body)} bytes`);
    for (const [heading, budget, total] of [
      ["Gate", SECTION_BYTES.gate, 30],
      ["Failed translations", SECTION_BYTES.failed, n],
      ["Skipped strings", SECTION_BYTES.skipped, n],
      ["Keys used in more than one file", SECTION_BYTES.multiRef, n],
      ["New rows", BODY_LIMIT, n],
    ]) {
      const text = section(body, heading);
      const tableText = text.slice(text.indexOf("\n| "));
      assert.ok(bytes(tableText) <= budget, `${heading}: ${bytes(tableText)} bytes > ${budget}`);
      const shown = text.split("\n").filter((l) => l.startsWith("| `")).length;
      const left = Number(/… and (\d+) more/.exec(text)?.[1] ?? 0);
      assert.ok(shown > 0, `${heading}: no row at all`);
      assert.equal(shown + left, total, `${heading}: ${shown} shown + ${left} left out`);
    }
    assertTablesIntact(body);
  });
});

// ---- deriveReport --------------------------------------------------------------------------------

const row = (k, extra = {}) => ({ k, locked: false, refs: ["web/src/a.tsx"], since: "v0.4.130", ...extra });
const catalogOf = (rows) => Catalog.fromJsonl(rows.map((r) => JSON.stringify(r)).join("\n"));

const BASE_ROWS = [
  row("旧", { en: "Old", ja: "古い", ko: "옛" }),
  row("改", { en: "Before", ja: "前", ko: "전" }),
  row("同", { en: "Same", ja: "同じ", ko: "같음" }),
  row("锁", { en: "Locked", locked: true }),
  row("剪", { en: "Pruned", stale: "v0.4.100" }), // pruned by the run: not in ROWS
];
const ROWS = [
  row("旧", { en: "Old", ja: "古い", ko: "옛" }),
  row("改", { en: "After", ja: "前", ko: "전" }),
  row("同", { en: "Same", ja: "同じ", ko: "같음", refs: ["web/src/a.tsx", "web/src/b.tsx"], since: "v0.4.131" }),
  row("锁", { en: "Locked", locked: true }),
  row("新一", { en: "New one", ja: "", refs: ["web/src/a.tsx", "web/src/b.tsx"], since: "v0.4.131" }),
  row("新二", { since: "v0.4.131" }),
];
const candidate = (key) => ({ key, file: "a.tsx", line: 1, position: "jsx-text", start: 0, end: 1, args: [], context: "" });
const COLLECTED = {
  candidates: ["新一", "旧", "新一", "新二", "锁", "缺"].map(candidate),
  skipped: [{ file: "a.tsx", line: 9, text: "正则", reason: "regex" }],
};

describe("deriveReport", () => {
  test("new rows, changed count, multi-ref new keys and per-language failures come from the catalogs", () => {
    const gate = [{ name: "go build", ok: true }];
    const derived = deriveReport({ tag: "v0.4.131", catalog: catalogOf(ROWS), baseCatalog: catalogOf(BASE_ROWS), collected: COLLECTED, gate, sizeDelta: "+1 KB" });
    const NO = ["no translation in catalog (renders Chinese)"];
    assert.deepEqual(derived, {
      tag: "v0.4.131",
      newRows: [{ k: "新一", en: "New one", ja: "" }, { k: "新二" }],
      changedRows: 1, // 改 only: 同 changed refs/since, not text
      removedRows: 1, // 剪
      skipped: COLLECTED.skipped,
      multiRefKeys: ["新一"], // 同 has two refs but is not new
      failed: [
        { k: "新一", lang: "ja", errors: NO }, // "" is no translation
        { k: "新一", lang: "ko", errors: NO },
        { k: "新二", lang: "en", errors: NO },
        { k: "新二", lang: "ja", errors: NO },
        { k: "新二", lang: "ko", errors: NO },
        { k: "缺", lang: "en", errors: NO }, // not in the catalog at all
        { k: "缺", lang: "ja", errors: NO },
        { k: "缺", lang: "ko", errors: NO },
        { k: "锁", lang: "ja", errors: NO }, // locked does not make it translated
        { k: "锁", lang: "ko", errors: NO },
      ],
      sizeDelta: "+1 KB",
      gate,
    });
  });

  test("a duplicated candidate key is reported once per language", () => {
    const collected = { candidates: ["缺", "缺", "缺"].map(candidate), skipped: [] };
    const derived = deriveReport({ tag: "v0.4.131", catalog: catalogOf([]), baseCatalog: catalogOf([]), collected, gate: [] });
    assert.equal(derived.failed.length, 3);
  });

  test("a collect file without candidates or skipped arrays throws", () => {
    for (const collected of [{}, { candidates: [] }, { skipped: [] }, { candidates: [{}], skipped: [] }]) {
      assert.throws(() => deriveReport({ tag: "v0.4.131", catalog: catalogOf([]), baseCatalog: catalogOf([]), collected, gate: [] }), /collect/);
    }
  });
});

// ---- Task 18: the exact value of the LLM key -------------------------------------------------------

// Fabricated, shaped like a third-party key: none of the token patterns matches it.
const COMPAT_KEY = "abcdef0123456789abcdef0123456789.AbCdEfGhIjKlMnOp";

describe("renderPrBody: secretValues", () => {
  const leaky = (over = {}) =>
    render({
      newRows: [{ k: "保存", en: `Save ${COMPAT_KEY}` }],
      failed: [{ k: COMPAT_KEY, lang: "en", errors: [`401 Bearer ${COMPAT_KEY}`] }],
      sizeDelta: COMPAT_KEY,
      gate: [{ name: COMPAT_KEY, ok: true }],
      ...over,
    });

  test("a key shaped like no known pattern never survives when its value is given", () => {
    const body = leaky({ secretValues: [COMPAT_KEY] });
    assert.equal(body.includes(COMPAT_KEY), false);
    assert.equal(body.includes("abcdef0123456789abcdef0123456789"), false);
    assert.match(body, /\[redacted\]/);
  });

  test("a cut cell cannot keep a prefix of the key: the value is removed before cutting", () => {
    const body = render({ newRows: [{ k: "保存", en: `${"x".repeat(180)}${COMPAT_KEY}` }], secretValues: [COMPAT_KEY] });
    assert.equal(body.includes(COMPAT_KEY.slice(0, 20)), false);
  });

  test("values shorter than 8 characters, empty or missing are ignored (they would shred ordinary text)", () => {
    assert.equal(render({ newRows: [{ k: "保存", en: "Save" }], secretValues: ["Save", "", undefined] }).includes("Save"), true);
  });
});

// ---- CLI -----------------------------------------------------------------------------------------

describe("cli report", () => {
  let dir;
  before(async () => {
    dir = await mkdtemp(join(tmpdir(), "pojun-report-"));
    await writeFile(join(dir, "catalog.jsonl"), catalogOf(ROWS).toJsonl());
    await writeFile(join(dir, "base.jsonl"), catalogOf(BASE_ROWS).toJsonl());
    await writeFile(join(dir, "collect.json"), JSON.stringify(COLLECTED));
    await writeFile(join(dir, "gate.json"), JSON.stringify([{ name: "go build", ok: true }, { name: "tsc", ok: false }]));
    await writeFile(join(dir, "bad-gate.json"), JSON.stringify([{ name: "go build", ok: "true" }]));
  });
  after(() => rm(dir, { recursive: true, force: true }));

  async function cli(args, env = process.env) {
    try {
      const { stdout, stderr } = await execFileP(process.execPath, [CLI, "report", ...args], { env });
      return { code: 0, stdout, stderr };
    } catch (err) {
      return { code: err.code, stdout: err.stdout, stderr: err.stderr };
    }
  }
  const files = () => ["--catalog", join(dir, "catalog.jsonl"), "--base-catalog", join(dir, "base.jsonl"), "--collect", join(dir, "collect.json")];

  test("writes the body derived from the files", async () => {
    const out = join(dir, "out", "body.md");
    const r = await cli(["--tag", "v0.4.131", ...files(), "--out", out, "--gate-file", join(dir, "gate.json"), "--size-delta", "+2 KB"]);
    assert.equal(r.code, 0, r.stderr);
    const body = await readFile(out, "utf8");
    assert.equal(r.stdout, `wrote ${out} (${bytes(body)} bytes)\n`);
    assert.match(body, /^## Upstream sync: v0\.4\.131/);
    assert.match(body, /gate failed — do not merge/);
    assert.match(body, /New rows: 2\n- Changed rows: 1\n- Removed rows: 1/);
    assert.match(body, /Failed translations \(10\)/);
    assert.doesNotMatch(body, /translation incomplete/);
    assert.match(body, /` \+2 KB `/);
    assert.match(body, /\| ` regex ` \| 1 \|/);
  });

  test("--translation-complete false: the draft banner; true: none; anything else is a usage error", async () => {
    const out = join(dir, "incomplete.md");
    const r = await cli(["--tag", "v0.4.131", ...files(), "--out", out, "--translation-complete", "false"]);
    assert.equal(r.code, 0, r.stderr);
    assert.match(await readFile(out, "utf8"), /translation incomplete/);
    const ok = await cli(["--tag", "v0.4.131", ...files(), "--out", out, "--translation-complete", "true"]);
    assert.equal(ok.code, 0, ok.stderr);
    assert.doesNotMatch(await readFile(out, "utf8"), /translation incomplete/);
    const bad = await cli(["--tag", "v0.4.131", ...files(), "--out", out, "--translation-complete", "yes"]);
    assert.equal(bad.code, 2);
    assert.match(bad.stderr, /--translation-complete/);
  });

  test("the exact value of I18N_LLM_API_KEY, when it is set, is redacted from the body", async () => {
    const leak = join(dir, "leak.jsonl");
    await writeFile(leak, catalogOf([...ROWS, { k: "泄露", en: `oops ${COMPAT_KEY}`, locked: false, refs: ["a.tsx"], since: "v0.4.131" }]).toJsonl());
    const out = join(dir, "leak.md");
    const r = await cli(["--tag", "v0.4.131", "--catalog", leak, "--base-catalog", join(dir, "base.jsonl"), "--collect", join(dir, "collect.json"), "--out", out], {
      ...process.env,
      I18N_LLM_API_KEY: COMPAT_KEY,
    });
    assert.equal(r.code, 0, r.stderr);
    const body = await readFile(out, "utf8");
    assert.match(body, /oops \[redacted\]/);
    assert.equal(body.includes(COMPAT_KEY), false);
  });

  test("without --gate-file the gate is not run", async () => {
    const out = join(dir, "nogate.md");
    const r = await cli(["--tag", "v0.4.131", ...files(), "--out", out]);
    assert.equal(r.code, 0, r.stderr);
    assert.match(await readFile(out, "utf8"), /gate: not run/);
  });

  test("a malformed gate file or tag exits 1; a missing option exits 2", async () => {
    const bad = await cli(["--tag", "v0.4.131", ...files(), "--out", join(dir, "x.md"), "--gate-file", join(dir, "bad-gate.json")]);
    assert.equal(bad.code, 1);
    assert.match(bad.stderr, /gate file/);
    const tag = await cli(["--tag", "latest", ...files(), "--out", join(dir, "x.md")]);
    assert.equal(tag.code, 1);
    assert.match(tag.stderr, /tag/);
    const missing = await cli(["--tag", "v0.4.131", ...files()]);
    assert.equal(missing.code, 2);
    assert.match(missing.stderr, /missing required option --out/);
  });
});

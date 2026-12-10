import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, mkdir, writeFile, readFile, rm, access } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { collectProject, collectSources } from "../src/extract/collect.mjs";
import { summarize, formatSummary } from "../src/extract/census.mjs";

const execFileP = promisify(execFile);
const CLI = fileURLToPath(new URL("../src/cli.mjs", import.meta.url));

const made = [];
after(() => Promise.all(made.map((dir) => rm(dir, { recursive: true, force: true }))));

/** A temp tree from {relative/path: text}. Files are written in the object's key order. */
async function tree(files) {
  const root = await mkdtemp(join(tmpdir(), "pojun-i18n-"));
  made.push(root);
  for (const [name, text] of Object.entries(files)) {
    const file = join(root, name);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, text);
  }
  return root;
}

// One toast per file: a ui-call candidate whose key is the text, valid in .ts and .tsx alike.
const ui = (text) => `export const f = () => toast(${JSON.stringify(text)});\n`;
const keysOf = (r) => r.candidates.map((c) => c.key);

describe("collectProject: which files are read", () => {
  test("mock dirs, *.test.* and *.d.ts are ignored, and an ignored file is never even parsed", async () => {
    const root = await tree({
      "lib/mock/data.ts": "this is {{{ not typescript", // would reject if it were parsed (R28)
      "lib/a.test.ts": ui("测试一"),
      "lib/b.test.tsx": ui("测试二"),
      "lib/types.d.ts": ui("声明"),
      "lib/real.ts": ui("真实"),
    });
    const r = await collectProject(root);
    assert.deepEqual(r.files, ["lib/real.ts"]);
    assert.deepEqual(keysOf(r), ["真实"]);
  });

  test("the language switcher is ignored (its native language names are never translated); a similar name is not", async () => {
    const options = '<option value="zh">中文</option>';
    const page = (body) => `export const L = () => <select>${body}</select>;\n`;
    const root = await tree({
      "components/language-switcher.tsx": page(options),
      "components/my-language-switcher.tsx": page('<option value="x">甲</option>'),
      "components/language-switcher-extra.tsx": page('<option value="y">乙</option>'),
      "components/language-switcher/index.tsx": page('<option value="z">丙</option>'),
    });
    const r = await collectProject(root);
    assert.deepEqual(r.files, ["components/language-switcher-extra.tsx", "components/language-switcher/index.tsx", "components/my-language-switcher.tsx"]);
    assert.deepEqual(keysOf(r), ["乙", "丙", "甲"]);
  });

  test("node_modules, .next and out are ignored at any depth", async () => {
    const root = await tree({
      "node_modules/pkg/index.ts": ui("包"),
      "web/node_modules/x.ts": ui("嵌套包"),
      ".next/server.ts": ui("构建"),
      "out/index.ts": ui("导出"),
      "pkg/out/deep.ts": ui("深层导出"),
      "kept.ts": ui("保留"),
    });
    const r = await collectProject(root);
    assert.deepEqual(r.files, ["kept.ts"]);
    assert.deepEqual(keysOf(r), ["保留"]);
  });

  test("patterns match whole path segments, and the dot in a glob is a dot: look-alikes are collected", async () => {
    // Each would be dropped by a substring match (`out`, `mock`) or by an unescaped `.` in `*.d.ts` / `*.test.*`.
    const root = await tree({
      "layout/page.ts": ui("布局"),
      "checkout/page.ts": ui("结账"),
      "lib/mockData.ts": ui("样例"),
      "lib/outline.ts": ui("大纲"),
      "lib/shared.ts": ui("共享"),
      "lib/card.ts": ui("卡片"),
      "lib/latest.tsx": ui("最新"),
    });
    const r = await collectProject(root);
    assert.deepEqual(r.files, [
      "checkout/page.ts",
      "layout/page.ts",
      "lib/card.ts",
      "lib/latest.tsx",
      "lib/mockData.ts",
      "lib/outline.ts",
      "lib/shared.ts",
    ]);
    assert.equal(r.candidates.length, 7);
  });

  test("only .ts and .tsx are read", async () => {
    const root = await tree({
      "a.js": ui("脚本"),
      "b.jsx": ui("组件"),
      "c.mjs": ui("模块"),
      "d.json": '{"k": "数据"}',
      "e.ts": ui("甲"),
      "f.tsx": ui("乙"),
    });
    const r = await collectProject(root);
    assert.deepEqual(r.files, ["e.ts", "f.tsx"]);
  });

  test("opts.ignore extends the defaults instead of replacing them", async () => {
    const files = {
      "legacy/a.ts": ui("旧甲"),
      "deep/legacy/b.ts": ui("旧乙"),
      "x.gen.ts": ui("生成"),
      "y.gen.tsx": ui("生成乙"), // `*.gen.ts` is anchored: this one stays
      "mock/m.ts": ui("样例"),
      "keep.ts": ui("保留"),
    };
    const root = await tree(files);
    assert.deepEqual((await collectProject(root)).files, ["deep/legacy/b.ts", "keep.ts", "legacy/a.ts", "x.gen.ts", "y.gen.tsx"]);
    const r = await collectProject(root, { ignore: ["legacy", "*.gen.ts"] });
    assert.deepEqual(r.files, ["keep.ts", "y.gen.tsx"]); // mock is still gone
  });

  test("an ignore pattern that is a path is rejected, not silently never matched", async () => {
    const root = await tree({ "lib/mock/a.ts": ui("样例") });
    await assert.rejects(collectProject(root, { ignore: ["lib/mock"] }), /single path segment.*lib\/mock/);
  });
});

describe("collectProject: what comes out", () => {
  test("the same text in two files is two candidates with one key", async () => {
    const root = await tree({ "a.tsx": ui("保存"), "b.tsx": ui("保存") });
    const r = await collectProject(root);
    assert.deepEqual(r.candidates.map((c) => [c.file, c.key]), [["a.tsx", "保存"], ["b.tsx", "保存"]]);
  });

  test("files are relative, posix, and in code-unit order whatever order they were created or listed in", async () => {
    // Created in reverse. A locale sort would put C.ts after b.ts; sorting segment by segment would put b/inner.ts before b.ts.
    // (Names differ by more than case: macOS volumes are case-insensitive.)
    const root = await tree({
      "z.ts": ui("甲"),
      "b/inner.ts": ui("乙"),
      "b.ts": ui("丙"),
      "a.ts": ui("丁"),
      "C.ts": ui("戊"),
      "A/deep/x.ts": ui("己"),
    });
    const r = await collectProject(root);
    const expected = ["A/deep/x.ts", "C.ts", "a.ts", "b.ts", "b/inner.ts", "z.ts"];
    assert.deepEqual(r.files, expected);
    assert.deepEqual(r.candidates.map((c) => c.file), expected);
    assert.ok(r.files.every((f) => !f.includes("\\") && !f.startsWith("/") && !f.includes(root)));
  });

  test("it is collectSources over those files: one classification path", async () => {
    const files = { "a.tsx": 'export const A = () => <b title="保存">甲<i>乙</i></b>;\n', "b.ts": 'export const X = "（空）"; toast("完成");\n' };
    const root = await tree(files);
    const { files: read, ...fromProject } = await collectProject(root);
    assert.deepEqual(read, ["a.tsx", "b.ts"]);
    assert.deepEqual(fromProject, collectSources(new Map(Object.entries(files)))); // candidates, skipped and the display-only report
    assert.ok(fromProject.candidates.length > 0 && fromProject.skipped.length > 0);
  });

  test("opts.displayOnly reaches the display-only list: the default list does nothing here, a given one unblocks the prop", async () => {
    const files = { "a.tsx": 'export const T = [{ label: "服务" }];\n', "b.ts": "export const RE = /@\\[(服务)#/;\n" };
    const root = await tree(files);
    const entry = { file: "a.tsx", text: "服务", comparedIn: ["b.ts"], why: "a tab title" };
    const byDefault = await collectProject(root);
    assert.deepEqual(keysOf(byDefault), []);
    assert.equal(byDefault.overrides.applied, 0);
    const given = await collectProject(root, { displayOnly: [entry] });
    assert.deepEqual(keysOf(given), ["服务"]);
    assert.deepEqual(given.overrides, { applied: 1, voided: [] });
  });

  test("the compared-value guard sees the whole project: a prop is blocked by a comparison in another file", async () => {
    // a.tsx sorts before b.ts, so a classifier that scanned file by file would not yet know the comparison.
    const root = await tree({
      "a.tsx": 'export const X = [{ label: "保存" }, { label: "其他" }];\n',
      "b.ts": 'export const is = (s: string) => s === "保存";\n',
    });
    const r = await collectProject(root);
    assert.deepEqual(keysOf(r), ["其他"]); // the decoy is a prop candidate: the project scan is on
    const blocked = r.skipped.filter((s) => s.text === "保存" && s.file === "a.tsx");
    assert.deepEqual(blocked.map((s) => s.reason), ["compared-value"]);
  });
});

describe("collectProject: syntax errors are fatal (R28)", () => {
  const BAD = "const a = 1;\nconst b = 2;\nconst c = ;\nconst d = 4;\nconst e = ;\n";

  test("rejects with the file and the line of the first diagnostic, even in a file with no Han text", async () => {
    const root = await tree({ "z.ts": ui("甲"), "pages/bad.tsx": BAD, "ok.ts": ui("乙") });
    await assert.rejects(collectProject(root), (err) => {
      assert.ok(err instanceof Error);
      assert.match(err.message, /^pages\/bad\.tsx:3: /);
      assert.doesNotMatch(err.message, /\n/);
      return true;
    });
  });

  test("reports the first bad file in sorted order", async () => {
    const root = await tree({ "z-bad.ts": BAD, "a-bad.ts": "const x = ;\n" });
    await assert.rejects(collectProject(root), /^Error: a-bad\.ts:1: /);
  });

  test("no false positive on valid TSX generics, JSX, and a type assertion in a .ts file", async () => {
    const root = await tree({
      "g.tsx": 'const id = <T,>(x: T) => x;\nexport const A = () => <div title="保存">{id(1)}</div>;\nexport const n = () => toast("文字");\n',
      "assert.ts": "export const v = <string>(globalThis as any).x;\n",
    });
    const r = await collectProject(root); // must resolve
    assert.deepEqual(r.files, ["assert.ts", "g.tsx"]);
    assert.deepEqual(keysOf(r).sort(), ["保存", "文字"].sort());
  });
});

describe("summarize", () => {
  const c = (key, position = "jsx-text") => ({ key, file: "f.tsx", line: 1, position, start: 0, end: 1, args: [], context: "" });
  const s = (text, reason) => ({ file: "f.tsx", line: 1, text, reason });

  test("counts, and the distinct-fragment metric of the earlier censuses", () => {
    const result = summarize({
      candidates: [c("保存"), c("保存"), c("取消", "attr"), c("你好", "expr"), c("共{0}项", "template")],
      skipped: [
        s("命令", "compared-value"),
        s("命令", "compared-value"),
        s("（空）", "unsupported-shape"),
        s("（空）", "unsupported-shape"), // a second site of the same text: the share counts the text, not the sites
        s("（空）", "case-label"), // one text under two reasons: still one distinct text, and in the share once
        s("你好", "inline-elements"), // also a candidate key: counts in both terms (a sum, not a union)
        s("状态", "case-label"),
      ],
    });
    assert.deepEqual(result, {
      candidates: 5,
      byPosition: { "jsx-text": 2, attr: 1, expr: 1, template: 1 },
      distinctKeys: 4, // 保存 twice is one key
      skipped: 7,
      byReason: { "unsupported-shape": 2, "compared-value": 2, "case-label": 2, "inline-elements": 1 },
      distinctSkippedTexts: 4, // 命令, （空）, 你好, 状态
      distinctFragments: 8, // 4 + 4: 你好 is in both
      inlineOrUnsupported: 2, // （空） and 你好
      inlineOrUnsupportedShare: 2 / 8,
    });
  });

  test("a text counts once in the share however many sites skip it", () => {
    const r = summarize({ candidates: [], skipped: [s("同", "inline-elements"), s("同", "unsupported-shape"), s("同", "inline-elements")] });
    assert.equal(r.inlineOrUnsupported, 1);
    assert.equal(r.distinctFragments, 1);
  });

  test("an empty run is all zeros, not NaN", () => {
    const r = summarize({ candidates: [], skipped: [] });
    assert.equal(r.distinctFragments, 0);
    assert.equal(r.inlineOrUnsupportedShare, 0);
    assert.match(formatSummary(r), /: 0 of 0 .*\(0\.0%\)/);
  });
});

describe("formatSummary", () => {
  test("lines in a fixed order, groups by descending count, the share to one decimal (rounded, not cut)", () => {
    const r = summarize({
      candidates: [{ key: "甲", position: "attr" }, { key: "甲", position: "jsx-text" }, { key: "乙", position: "jsx-text" }],
      skipped: [{ text: "丙", reason: "unsupported-shape" }, { text: "丁", reason: "inline-elements" }],
    });
    // 2 keys + 2 skipped texts = 4 fragments, 2 of them inline/unsupported: 50.0%. A second input below pins rounding.
    assert.equal(
      formatSummary(r),
      [
        "candidates: 3",
        "  jsx-text: 2",
        "  attr: 1",
        "distinct keys: 2",
        "skipped: 2",
        "  inline-elements: 1",
        "  unsupported-shape: 1",
        "distinct skipped texts: 2",
        "distinct fragments: 4",
        "inline-elements or unsupported-shape: 2 of 4 distinct fragments (50.0%)",
      ].join("\n"),
    );
    const third = summarize({ candidates: [{ key: "甲", position: "attr" }], skipped: [{ text: "乙", reason: "unsupported-shape" }, { text: "丙", reason: "inline-elements" }] });
    assert.match(formatSummary(third), /2 of 3 distinct fragments \(66\.7%\)$/); // 66.66…: cutting would print 66.6
  });
});

describe("cli: collect", () => {
  const run = (args, cwd) => execFileP(process.execPath, [CLI, ...args], { cwd });
  const fails = async (args, cwd, code) => {
    const err = await run(args, cwd).then(
      () => assert.fail(`expected a non-zero exit from: ${args.join(" ")}`),
      (e) => e,
    );
    assert.equal(err.code, code, err.stderr);
    return err;
  };
  const oneLine = (stderr) => assert.equal(stderr.trim().split("\n").length, 1, stderr);
  const exists = (p) => access(p).then(() => true, () => false);

  const FILES = {
    "src/a.tsx": 'export const A = () => <div title="保存">保存</div>;\n',
    "src/b.tsx": 'export const E = "（空）";\nexport const is = (s: string) => s === "命令";\n',
    "src/mock/m.ts": ui("样例"),
  };

  test("writes {candidates, skipped}, creates the output directory, resolves paths against the cwd, prints the census", async () => {
    const cwd = await tree(FILES);
    const { stdout } = await run(["collect", "--root", "src", "--out", "out/nested/collect.json"], cwd);
    const text = await readFile(join(cwd, "out/nested/collect.json"), "utf8");
    const json = JSON.parse(text);
    assert.deepEqual(Object.keys(json).sort(), ["candidates", "skipped"]);
    assert.ok(text.startsWith('{\n  "candidates": [\n    {\n      "key"') && text.endsWith("}\n") && !text.endsWith("\n\n"), "2-space indent, one trailing newline");
    assert.deepEqual(json.candidates.map((x) => [x.file, x.position, x.key]), [["a.tsx", "attr", "保存"], ["a.tsx", "jsx-text", "保存"]]);
    assert.deepEqual(json.skipped.map((x) => [x.file, x.text, x.reason]), [["b.tsx", "（空）", "unsupported-shape"], ["b.tsx", "命令", "compared-value"]]);
    const lines = stdout.split("\n");
    for (const line of [
      "files scanned: 2",
      "candidates: 2",
      "distinct keys: 1",
      "skipped: 2",
      "distinct skipped texts: 2",
      "distinct fragments: 3",
      "inline-elements or unsupported-shape: 1 of 3 distinct fragments (33.3%)",
    ]) {
      assert.ok(lines.includes(line), `missing "${line}" in\n${stdout}`);
    }
  });

  test("prints the display-only override line after the census and before `wrote`, and one `void:` line per void entry (not in collect.json)", async () => {
    // The real DISPLAY_ONLY list: only the sidebar 资产 entry finds its site and its one comparing file here, so 1 applied, 17 void.
    const cwd = await tree({
      "src/navigation/sidebar/sidebar-items.ts": 'export const items = [{ id: "assets", title: "资产" }];\n',
      "src/lib/chat-mentions.ts": "export const RE = /@\\[(资产)#/;\n",
    });
    const { stdout } = await run(["collect", "--root", "src", "--out", "c.json"], cwd);
    const lines = stdout.trimEnd().split("\n");
    const at = lines.indexOf("display-only overrides: 1 applied, 17 void");
    assert.ok(at > 0, stdout);
    assert.match(lines[at - 1], /^inline-elements or unsupported-shape: /, "right after the census");
    const voids = lines.slice(at + 1, -1);
    assert.equal(voids.length, 17);
    assert.ok(voids.every((l) => /^ {2}void: \S+ \S+ \((?:compared-in-changed|site-not-found)\)$/.test(l)), voids.join("\n"));
    assert.ok(!voids.some((l) => l.includes("资产 (") && l.includes("sidebar-items")), "the applied entry is not listed");
    assert.ok(voids.includes("  void: navigation/sidebar/sidebar-items.ts 工具 (compared-in-changed)"), voids.join("\n"));
    assert.ok(voids.includes("  void: app/(main)/function/assets/page.tsx 企业 (compared-in-changed)"), voids.join("\n"));
    assert.equal(lines.at(-1), "wrote c.json");
    assert.equal(lines[0], "files scanned: 2", "the existing lines are not reordered");
    const json = JSON.parse(await readFile(join(cwd, "c.json"), "utf8"));
    assert.deepEqual(Object.keys(json).sort(), ["candidates", "skipped"], "overrides are printed, not written");
    assert.deepEqual(json.candidates.map((x) => [x.file, x.position, x.key]), [["navigation/sidebar/sidebar-items.ts", "prop", "资产"]]);
  });

  test("a tree that none of the entries is about: 0 applied, 18 void", async () => {
    const cwd = await tree(FILES);
    const { stdout } = await run(["collect", "--root", "src", "--out", "c.json"], cwd);
    assert.equal(stdout.split("\n").filter((l) => l.startsWith("  void: ")).length, 18);
    assert.ok(stdout.split("\n").includes("display-only overrides: 0 applied, 18 void"), stdout);
  });

  test("--name=value works too", async () => {
    const cwd = await tree(FILES);
    await run(["collect", "--root=src", "--out=c.json"], cwd);
    assert.equal(JSON.parse(await readFile(join(cwd, "c.json"), "utf8")).candidates.length, 2);
  });

  test("no command, an unknown command: usage on stderr, exit 2", async () => {
    const cwd = await tree({});
    const none = await fails([], cwd, 2);
    assert.match(none.stderr, /usage/i);
    assert.match(none.stderr, /collect --root <dir> --out <file>/);
    const unknown = await fails(["frobnicate"], cwd, 2);
    assert.match(unknown.stderr, /frobnicate/);
    assert.match(unknown.stderr, /collect --root <dir> --out <file>/);
  });

  test("missing, valueless and unknown flags: one-line error, exit 2, nothing written", async () => {
    const cwd = await tree(FILES);
    const bad = [
      [["collect", "--out", "c.json"], /missing required option --root/],
      [["collect", "--root", "src"], /missing required option --out/],
      [["collect", "--root", "src", "--out"], /--out needs a value/],
      [["collect", "--root", "--out", "c.json"], /--root needs a value/],
      [["collect", "--root", "src", "--out", "c.json", "--bogus", "1"], /unknown option --bogus/],
      [["collect", "src", "--out", "c.json"], /unexpected argument "src"/],
    ];
    for (const [args, pattern] of bad) {
      const err = await fails(args, cwd, 2);
      assert.match(err.stderr, pattern, args.join(" "));
      oneLine(err.stderr);
    }
    assert.equal(await exists(join(cwd, "c.json")), false);
  });

  test("a syntax error is a one-line failure naming file and line, exit 1, and no output file", async () => {
    const cwd = await tree({ "src/ok.ts": ui("甲"), "src/bad.tsx": "const a = 1;\nconst b = 2;\nconst c = ;\n" });
    const err = await fails(["collect", "--root", "src", "--out", "c.json"], cwd, 1);
    assert.match(err.stderr, /^error: bad\.tsx:3: /);
    oneLine(err.stderr);
    assert.equal(await exists(join(cwd, "c.json")), false);
  });

  test("a missing root is a one-line failure with no stack trace, exit 1", async () => {
    const cwd = await tree({});
    const err = await fails(["collect", "--root", "nowhere", "--out", "c.json"], cwd, 1);
    assert.match(err.stderr, /^error: .*nowhere/);
    oneLine(err.stderr);
  });
});

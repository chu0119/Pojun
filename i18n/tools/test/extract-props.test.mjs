import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { collectFile, collectSources } from "../src/extract/collect.mjs";
import { comparedValues, isCompared, isComparedMessage } from "../src/extract/usesites.mjs";
import { PROP_KEYS } from "../src/extract/positions.mjs";

// `files` is a plain {name: source} object; the extractor takes a Map and keeps its iteration order.
const run = (files) => collectSources(new Map(Object.entries(files)));
const compared = (files) => comparedValues(new Map(Object.entries(files)));
const keysOf = (r) => r.candidates.map((c) => c.key);
const skipsOf = (r) => r.skipped.map((s) => [s.file, s.text, s.reason]);
// What the candidate looks like in its source: the span a rewrite would replace.
const literalOf = (files, c) => files[c.file].slice(c.start, c.end);

// A prop `保存` in a.tsx next to a decoy `其他` that nothing compares. Each usage below must block the first and
// never the second: a guard that blocks everything (or nothing) fails one of the two assertions.
const PROPS = 'export const X = [{ label: "保存" }, { label: "其他" }];';
const PROP_FILE = { "a.tsx": PROPS };

describe("golden: transcript.tsx slice (spec §7.2)", () => {
  const source = readFileSync(new URL("./fixtures/transcript.tsx", import.meta.url), "utf8");
  const lines = source.split("\n");
  const r = run({ "transcript.tsx": source });

  test("fixture is the verbatim slice that holds both the `label` prop and the `===` comparison", () => {
    assert.match(lines[4], /segs\.push\(\{ label: "命令", seq: use\.seq \}\)/);
    assert.match(lines[16], /x\.label === "命令"/);
  });

  test("no 命令 candidate, and the label prop is one compared-value skip (the === operand is the other, from T4)", () => {
    assert.ok(!keysOf(r).includes("命令"));
    // The only display string in the slice is the template label on line 6 (T6); props with templates are not
    // exact-guarded (their key has placeholders), and `x.label === "命令"` compares 命令 only.
    assert.deepEqual(r.candidates.map((c) => [c.line, c.key, c.position, c.args]), [[6, "输出{0}", "template", ['result.is_error ? " ✕" : " ✓"']]]);
    const fromProp = r.skipped.filter((s) => s.reason === "compared-value" && /label: "命令"/.test(lines[s.line - 1]));
    assert.deepEqual(fromProp.map((s) => [s.line, s.text]), [[5, "命令"]]);
    const fromOperand = r.skipped.filter((s) => s.reason === "compared-value" && /=== "命令"/.test(lines[s.line - 1]));
    assert.deepEqual(fromOperand.map((s) => [s.line, s.text]), [[17, "命令"]]);
  });

  test("the complete skipped list: nothing is dropped, nothing is reported twice", () => {
    assert.deepEqual(
      r.skipped.map(({ file, line, text, reason }) => ({ file, line, text, reason })),
      [
        { file: "transcript.tsx", line: 5, text: "命令", reason: "compared-value" },
        { file: "transcript.tsx", line: 10, text: "（空）", reason: "unsupported-shape" },
        { file: "transcript.tsx", line: 11, text: "（加载失败）", reason: "unsupported-shape" },
        { file: "transcript.tsx", line: 17, text: "命令", reason: "compared-value" },
      ],
    );
  });

  test("it is the comparison that blocks: with the comparison changed, the very same prop is a candidate", () => {
    const edited = source.replace('x.label === "命令"', 'x.label === "别的"');
    assert.notEqual(edited, source);
    const r2 = run({ "transcript.tsx": edited });
    assert.deepEqual(r2.candidates.map((x) => x.key), ["命令", "输出{0}"]); // plus the line-6 template (T6)
    const [c] = r2.candidates;
    assert.deepEqual(
      { key: c.key, position: c.position, line: c.line },
      { key: "命令", position: "prop", line: 5 },
    );
    assert.equal(edited.slice(c.start, c.end), '"命令"');
  });
});

describe("object-literal props", () => {
  test("a never-compared `{label:\"保存\"}` is a prop candidate: exact fields, span includes the quotes, no callee", () => {
    const src = 'export const ITEMS = [{ label: "保存", id: 1 }];';
    const r = run({ "a.tsx": src });
    const start = src.indexOf('"保存"');
    assert.deepEqual(r.candidates, [
      { key: "保存", file: "a.tsx", line: 1, position: "prop", start, end: start + 4, args: [], context: src },
    ]);
    assert.equal(src.slice(start, start + 4), '"保存"');
    assert.deepEqual(r.skipped, []);
  });

  test("PROP_KEYS is exactly the eight display names; `name` is data and is not among them", () => {
    assert.deepEqual(
      [...PROP_KEYS].sort(),
      ["desc", "description", "emptyText", "hint", "label", "placeholder", "text", "title"],
    );
    assert.ok(!PROP_KEYS.has("name"));
  });

  test("every allowlisted key makes a prop candidate", () => {
    for (const key of PROP_KEYS) {
      const src = `export const X = { ${key}: "名称" };`;
      const r = run({ "a.tsx": src });
      assert.deepEqual(keysOf(r), ["名称"], key);
      assert.equal(r.candidates[0].position, "prop", key);
      assert.equal(literalOf({ "a.tsx": src }, r.candidates[0]), '"名称"', key);
      assert.deepEqual(r.skipped, [], key);
    }
  });

  test("`{name:\"任务\"}` is never a candidate (it is data); nor are other keys such as value / key / id", () => {
    for (const key of ["name", "value", "key", "id", "kind", "status"]) {
      const r = run({ "a.tsx": `export const X = { ${key}: "任务" };` });
      assert.deepEqual(r.candidates, [], key);
      assert.equal(r.skipped.length, 1, key);
      assert.equal(r.skipped[0].text, "任务", key);
      assert.notEqual(r.skipped[0].reason, "compared-value", key);
    }
  });

  test("a string-literal key counts: `\"label\": \"保存\"` and `'text': '保存'`; a computed key does not", () => {
    for (const [src, literal] of [
      ['export const X = { "label": "保存" };', '"保存"'],
      ["export const X = { 'text': '保存' };", "'保存'"],
    ]) {
      const r = run({ "a.tsx": src });
      assert.equal(r.candidates.length, 1, src);
      assert.equal(r.candidates[0].position, "prop", src);
      assert.equal(src.slice(r.candidates[0].start, r.candidates[0].end), literal, src);
      assert.deepEqual(r.skipped, [], src);
    }
    const computed = run({ "a.tsx": 'export const X = { ["label"]: "保存" };' });
    assert.deepEqual(computed.candidates, []);
    assert.deepEqual(skipsOf(computed), [["a.tsx", "保存", "unsupported-shape"]]);
  });

  test("a no-substitution template is a plain string (backticks in the span); a template with `${}` is a template candidate (T6)", () => {
    const plain = "export const X = { hint: `保存` };";
    const r = run({ "a.tsx": plain });
    assert.deepEqual(keysOf(r), ["保存"]);
    assert.equal(plain.slice(r.candidates[0].start, r.candidates[0].end), "`保存`");
    assert.equal(r.candidates[0].position, "prop");

    const sub = run({ "a.tsx": "export const X = { hint: `保存${n}` };" });
    assert.deepEqual(sub.candidates.map((c) => [c.key, c.position, c.args]), [["保存{0}", "template", ["n"]]]);
    assert.deepEqual(sub.skipped, []);
  });

  // Task 6b: a prop value forwards through conditionals and wrappers (`expr` candidates); a call still stops it.
  test("conditionals, `as const` and parentheses forward the prop value (expr); a call stays unsupported-shape", () => {
    for (const [value, keys] of [
      ['ok ? "保存" : "取消"', ["保存", "取消"]],
      ['"保存" as const', ["保存"]],
      ['("保存")', ["保存"]],
    ]) {
      const r = run({ "a.tsx": `export const X = { label: ${value} };` });
      assert.deepEqual(r.candidates.map((c) => [c.key, c.position]), keys.map((k) => [k, "expr"]), value);
      assert.deepEqual(r.skipped, [], value);
    }
    const call = run({ "a.tsx": 'export const X = { label: t("保存") };' });
    assert.deepEqual(call.candidates, []);
    assert.deepEqual(skipsOf(call), [["a.tsx", "保存", "unsupported-shape"]]);
  });

  test("a prop value without Han is ignored entirely", () => {
    const { candidates, skipped } = run({ "a.tsx": 'export const X = { label: "Save", text: "", title: "ok" };' });
    assert.deepEqual({ candidates, skipped }, { candidates: [], skipped: [] }); // (collectSources also reports `overrides`)
  });

  test("a prop is found in any object literal: nested, in an argument, in a JSX attribute expression", () => {
    const src = [
      'segs.push({ label: "命令", seq: 1 });',
      'foo({ outer: { hint: "提示" } });',
      "const el = <Menu items={[{ title: \"设置\" }]} />;",
    ].join("\n");
    const r = run({ "a.tsx": src });
    assert.deepEqual(keysOf(r), ["命令", "提示", "设置"]);
    assert.deepEqual(r.candidates.map((c) => [c.position, c.line]), [["prop", 1], ["prop", 2], ["prop", 3]]);
    assert.deepEqual(r.candidates.map((c) => literalOf({ "a.tsx": src }, c)), ['"命令"', '"提示"', '"设置"']);
  });

  test("confirm({title}) stays a ui-call with its callee; other keys of that object fall through to the prop rule", () => {
    const src = 'confirm({ title: "确认删除？", label: "标签", value: "取值" });';
    const r = run({ "a.tsx": src });
    assert.deepEqual(
      r.candidates.map((c) => [c.key, c.position, c.callee]),
      [["确认删除？", "ui-call", "confirm"], ["标签", "prop", undefined]],
    );
    assert.ok(!("callee" in r.candidates[1]));
    assert.deepEqual(skipsOf(r), [["a.tsx", "取值", "enum-value"]]);
  });

  test("an object that is the first argument of a non-confirm call is a prop container too (toast.error, foo)", () => {
    for (const call of ['toast.error({ title: "中文" })', 'foo({ title: "中文" })', 'confirm(opts, { title: "中文" })']) {
      const r = run({ "a.tsx": `${call};` });
      assert.deepEqual(r.candidates.map((c) => [c.key, c.position]), [["中文", "prop"]], call);
      assert.deepEqual(r.skipped, [], call);
    }
  });

  test("without a comparison scan (collectFile without opts) props keep their Task-4 shape: unsupported-shape", () => {
    const src = 'export const X = { label: "保存" };';
    const bare = collectFile("a.tsx", src);
    assert.deepEqual(bare.candidates, []);
    assert.deepEqual(skipsOf(bare), [["a.tsx", "保存", "unsupported-shape"]]);
    const scanned = collectFile("a.tsx", src, { comparedValues: comparedValues(new Map([["a.tsx", src]])) });
    assert.deepEqual(keysOf(scanned), ["保存"]);
  });
});

describe("comparedValues: project-wide, so a comparison in ANOTHER file blocks the prop", () => {
  test("compared in a different file: no candidate, one compared-value skip for the prop, and the operand's own skip", () => {
    const files = { "a.tsx": 'export const X = { label: "保存" };', "b.tsx": 'export const f = (s: string) => s === "保存";' };
    const r = run(files);
    assert.deepEqual(r.candidates, []);
    assert.deepEqual(skipsOf(r), [["a.tsx", "保存", "compared-value"], ["b.tsx", "保存", "compared-value"]]);
  });

  test("the comparison may come earlier or later in the Map: output order follows the Map, then source order", () => {
    const a = 'export const X = [{ label: "其他" }, { label: "保存" }, { label: "更多" }];';
    const b = 'export const Y = { label: "杂项" };';
    const c = 'export const f = (s: string) => s === "保存";';
    const forward = run({ "a.tsx": a, "b.tsx": b, "c.tsx": c });
    assert.deepEqual(forward.candidates.map((x) => [x.file, x.key]), [["a.tsx", "其他"], ["a.tsx", "更多"], ["b.tsx", "杂项"]]);
    const reversed = run({ "c.tsx": c, "b.tsx": b, "a.tsx": a });
    assert.deepEqual(reversed.candidates.map((x) => [x.file, x.key]), [["b.tsx", "杂项"], ["a.tsx", "其他"], ["a.tsx", "更多"]]);
    assert.deepEqual(skipsOf(reversed), [["c.tsx", "保存", "compared-value"], ["a.tsx", "保存", "compared-value"]]);
  });

  test("the same prop with a value nobody compares IS a candidate (the guard is by value, not by file or key)", () => {
    const files = { "a.tsx": PROPS, "b.ts": 's === "别的"' };
    assert.deepEqual(keysOf(run(files)), ["保存", "其他"]);
  });

  test("candidates carry the right file when several files are collected", () => {
    const files = { "a.tsx": 'export const A = { label: "甲" };', "dir/b.tsx": 'export const B = { label: "乙" };' };
    const r = run(files);
    assert.deepEqual(r.candidates.map((c) => [c.file, literalOf(files, c)]), [["a.tsx", '"甲"'], ["dir/b.tsx", '"乙"']]);
  });

  // Each form: the source of the file that compares "保存". b.ts is a .ts file so `<string>x` is an assertion.
  const FORMS = {
    "=== (literal right)": 'export const f = (s: string) => s === "保存";',
    "=== (literal left)": 'export const f = (s: string) => "保存" === s;',
    "!== (literal right)": 'export const f = (s: string) => s !== "保存";',
    "!== (literal left)": 'export const f = (s: string) => "保存" !== s;',
    "== (literal right)": 'export const f = (s: string) => s == "保存";',
    "== (literal left)": 'export const f = (s: string) => "保存" == s;',
    "!= (literal right)": 'export const f = (s: string) => s != "保存";',
    "!= (literal left)": 'export const f = (s: string) => "保存" != s;',
    "no-substitution template operand": "export const f = (s: string) => s === `保存`;",
    "case label": 'export function f(s: string) { switch (s) { case "保存": return 1; default: return 0; } }',
    "case label fallthrough": 'export function f(s: string) { switch (s) { case "其他一": case "保存": return 1; } }',
    "includes": 'export const f = (s: string) => s.includes("保存");',
    "includes with a position argument": 'export const f = (s: string) => s.includes("保存", 1);',
    "indexOf": 'export const f = (s: string) => s.indexOf("保存") >= 0;',
    "lastIndexOf": 'export const f = (s: string) => s.lastIndexOf("保存") >= 0;',
    "startsWith": 'export const f = (s: string) => s.startsWith("保存");',
    "endsWith": 'export const f = (s: string) => s.endsWith("保存");',
    "optional-call includes": 'export const f = (s?: string) => s?.includes("保存");',
    "array literal .includes": 'export const f = (s: string) => ["保存", "其他一"].includes(s);',
    "array literal .indexOf": 'export const f = (s: string) => ["其他一", "保存"].indexOf(s);',
    "Set literal .has": 'export const f = (s: string) => new Set(["保存"]).has(s);',
    "Set<string> literal .has": 'export const f = (s: string) => new Set<string>(["保存"]).has(s);',
    "Map literal .has (keys)": 'export const f = (s: string) => new Map([["保存", 1]]).has(s);',
    "array in a const, .includes": 'const DONE = ["保存"]; export const f = (s: string) => DONE.includes(s);',
    "array in a const, .indexOf": 'const DONE = ["保存"]; export const f = (s: string) => DONE.indexOf(s) >= 0;',
    "array in a let, .includes": 'let DONE = ["保存"]; export const f = (s: string) => DONE.includes(s);',
    "Set in a const, .has": 'const DONE = new Set(["保存"]); export const f = (s: string) => DONE.has(s);',
    "Set<string> in a const, .has": 'const DONE = new Set<string>(["保存"]); export const f = (s: string) => DONE.has(s);',
    "Map in a const, .has": 'const DONE = new Map([["保存", 1]]); export const f = (s: string) => DONE.has(s);',
    "`as const` array in a const": 'const DONE = ["保存"] as const; export const f = (s: string) => (DONE as readonly string[]).includes(s);',
    "`satisfies` array in a const": 'const DONE = ["保存"] satisfies string[]; export const f = (s: string) => DONE.includes(s);',
    "array used before its declaration": 'export function f(s: string) { return DONE.includes(s); } const DONE = ["保存"];',
    "queried identifier wrapped in parentheses": 'const DONE = ["保存"]; export const f = (s: string) => (DONE).includes(s);',
    // wrappers around the literal
    "parenthesized literal": 'export const f = (s: string) => s === ("保存");',
    "doubly parenthesized literal": 'export const f = (s: string) => s === (("保存"));',
    "`as` around the literal": 'export const f = (s: string) => s === ("保存" as string);',
    "`as const` around the literal": 'export const f = (s: string) => s === ("保存" as const);',
    "`satisfies` around the literal": 'export const f = (s: string) => s === ("保存" satisfies string);',
    "non-null around the literal": 'export const f = (s: string) => s === "保存"!;',
    "type assertion around the literal (.ts)": "export const f = (s: string) => s === <string>\"保存\";",
    "wrapper on the whole operand": 'export const f = (s: string) => (s as string) === ("保存" as string);',
    "wrapped case label": 'export function f(s: string) { switch (s) { case ("保存" as string): return 1; } }',
    "wrapped includes argument": 'export const f = (s: string) => s.includes(("保存" as string));',
    "array element wrapped": 'export const f = (s: string) => [("保存" as string)].includes(s);',
    // branches inside an operand
    "?? default inside a comparison": 'export const f = (s: string | undefined, t: string) => (s ?? "保存") === t;',
    "|| default inside a comparison": 'export const f = (s: string, t: string) => (s || "保存") === t;',
    "&& branch inside a comparison": 'export const f = (ok: boolean, t: string) => (ok && "保存") === t;',
    "?: then-branch inside a comparison": 'export const f = (ok: boolean, t: string) => (ok ? "保存" : "取消") === t;',
    "?: else-branch inside a comparison": 'export const f = (ok: boolean, t: string) => (ok ? "取消" : "保存") === t;',
    "nested branches": 'export const f = (a?: string, b?: string, t = "") => (a ?? (b || "保存")) === t;',
    "branches on the right-hand side": 'export const f = (s: string | undefined, t: string) => t === (s ?? "保存");',
    "branches in an includes argument": 'export const f = (s: string, a?: string) => s.includes(a ?? "保存");',
    "branches in a case label": 'export function f(s: string, ok: boolean) { switch (s) { case ok ? "保存" : "取消": return 1; } }',
    "branches wrapped in `as`": 'export const f = (s: string | undefined, t: string) => ((s ?? "保存") as string) === t;',
  };

  for (const [form, usage] of Object.entries(FORMS)) {
    test(`blocks a prop: ${form}`, () => {
      const files = { ...PROP_FILE, "b.ts": usage };
      const set = compared({ "b.ts": usage });
      assert.ok(set.has("保存"), `comparedValues lacks 保存 for: ${usage}`);
      const r = run(files);
      assert.deepEqual(keysOf(r), ["其他"], usage); // the decoy survives, 保存 does not
      assert.deepEqual(literalOf(files, r.candidates[0]), '"其他"');
      assert.deepEqual(
        r.skipped.filter((s) => s.file === "a.tsx").map((s) => [s.text, s.reason]),
        [["保存", "compared-value"]],
        usage,
      );
    });
  }

  // Not comparisons: the value is merely used, so translating the prop breaks nothing.
  const NOT_COMPARED = {
    "an array that is never queried": 'const DONE = ["保存"]; export const n = DONE.length;',
    "an array that is mapped, not queried": 'const DONE = ["保存"]; export const f = () => DONE.map((s) => s.length);',
    "a different identifier is queried": 'const DONE = ["保存"]; const OTHER = ["其他一"]; export const f = (s: string) => OTHER.includes(s);',
    "a Set that is only iterated": 'const DONE = new Set(["保存"]); export const f = () => [...DONE];',
    "a query on another value": 'export const f = (s: string) => s === "别的" || s.includes("别的") || s.startsWith("别的");',
    "assignment, concatenation, call argument": 'let s = "保存"; s = "保存"; export const g = s + "保存"; export const h = s.concat("保存");',
    "a conditional that is not inside a comparison": 'export const f = (ok: boolean) => (ok ? "保存" : "取消");',
  };

  for (const [form, usage] of Object.entries(NOT_COMPARED)) {
    test(`does not block a prop: ${form}`, () => {
      const files = { "a.tsx": PROPS, "b.ts": usage };
      assert.ok(!compared(files).has("保存"), usage);
      assert.deepEqual(keysOf(run(files)), ["保存", "其他"], usage);
    });
  }

  test("does not block a prop: the array is declared in one file and queried by name in another (same-file identifiers only)", () => {
    const files = { "a.tsx": PROPS, "b.ts": 'export const DONE = ["保存"];', "c.ts": "export const f = (s: string) => DONE.includes(s);" };
    assert.ok(!compared(files).has("保存"));
    assert.deepEqual(keysOf(run(files)), ["保存", "其他"]);
  });

  test("only Han values are recorded; the set is a real Set<string> with a `substrings` set on it", () => {
    const set = compared({ "b.ts": 's === "ok" || s === "" || s.includes("abc") || s === "混合mixed"' });
    assert.ok(set instanceof Set);
    assert.deepEqual([...set], ["混合mixed"]);
    assert.ok(set.substrings instanceof Set);
    assert.deepEqual([...set.substrings], []);
  });

  test("a file without Han contributes nothing; a file that is not valid TypeScript does not throw and still yields its comparisons", () => {
    assert.equal(compared({ "b.ts": 's === "x"; ["a"].includes(s);' }).size, 0);
    assert.ok(compared({ "c.ts": 'if ((( s === "保存"' }).has("保存"));
  });

  test("values are the cooked string, NFC-normalized: an escape and a compatibility ideograph both match", () => {
    // U+F900 is a CJK compatibility ideograph whose NFC form is U+8C48.
    const set = compared({ "b.ts": 's === "\\u4fdd\\u5b58" || s === "\\uF900"' });
    assert.ok(set.has("保存"));
    assert.ok(set.has("豈"));
    assert.ok(!set.has("豈"));
    const files = { "a.tsx": 'export const X = [{ label: "保存" }, { label: "\\uF900" }, { label: "\\u8C48x" }];', "b.ts": 's === "\\u4fdd\\u5b58" || s === "\\u8C48"' };
    const r = run(files);
    assert.deepEqual(keysOf(r), ["豈x"]); // 保存 (written as an escape elsewhere) and 豈 (compat form) are both blocked
  });

  test("every string of a Map entry is recorded, not just the key (over-blocking is the safe side)", () => {
    const set = compared({ "b.ts": 'new Map([["键", "值"], ["键二", "值二"]]).has(s); new Map([["从未查询", "也不记录"]]);' });
    assert.deepEqual([...set].sort(), ["值", "值二", "键", "键二"]);
  });

  test("substring-method arguments are recorded as substrings too; === operands and array elements are not", () => {
    const set = compared({
      "b.ts": [
        's === "等于";',
        'a.includes("包含");',
        'a.indexOf("位置");',
        'a.lastIndexOf("末位");',
        'a.startsWith("开头");',
        'a.endsWith("结尾");',
        'switch (a) { case "分支": break; }',
        '["数组"].includes(a);',
      ].join("\n"),
    });
    assert.deepEqual([...set.substrings].sort(), ["包含", "位置", "开头", "末位", "结尾"].sort());
    for (const v of ["等于", "包含", "位置", "末位", "开头", "结尾", "分支", "数组"]) assert.ok(set.has(v), v);
  });
});

describe("isCompared / isComparedMessage", () => {
  const set = compared({ "b.ts": 'e.message === "归档不存在"; e.message.includes("未初始化");' });

  test("isCompared is exact membership of the NFC-normalized value", () => {
    assert.equal(isCompared("归档不存在", set), true);
    assert.equal(isCompared("未初始化", set), true);
    assert.equal(isCompared("归档不存在，请检查", set), false);
    assert.equal(isCompared("初始化", set), false);
    assert.equal(isCompared("豈", compared({ "b.ts": 's === "\\u8C48"' })), true); // NFC applied to the probe too
  });

  test("isComparedMessage: exact for === operands, substring for method arguments", () => {
    assert.equal(isComparedMessage("归档不存在", set), true);
    assert.equal(isComparedMessage("归档不存在，请检查", set), false); // `===` is exact
    assert.equal(isComparedMessage("系统尚未初始化，请先设置", set), true); // contains an `.includes` argument
    assert.equal(isComparedMessage("初始", set), false); // shorter than the needle
    assert.equal(isComparedMessage("无关", set), false);
  });
});

describe("Error messages are guarded (R25); other display positions are not", () => {
  const ERRORS = 'export function load() { throw new Error("请求失败：归档不存在，请检查"); }';

  test("an Error message equal to a compared value is a compared-value skip, not a candidate", () => {
    const files = { "a.ts": 'throw new Error("归档不存在");', "b.ts": 'export const f = (e: Error) => e.message === "归档不存在";' };
    const r = run(files);
    assert.deepEqual(r.candidates, []);
    assert.deepEqual(skipsOf(r), [["a.ts", "归档不存在", "compared-value"], ["b.ts", "归档不存在", "compared-value"]]);
  });

  test("`Error(...)` without `new`, and a no-substitution template, are guarded the same way", () => {
    const files = { "a.ts": 'throw Error("归档不存在"); throw new Error(`归档不存在`);', "b.ts": 'e.message === "归档不存在"' };
    const r = run(files);
    assert.deepEqual(r.candidates, []);
    assert.deepEqual(skipsOf(r).filter(([f]) => f === "a.ts"), [["a.ts", "归档不存在", "compared-value"], ["a.ts", "归档不存在", "compared-value"]]);
  });

  for (const method of ["includes", "startsWith", "endsWith", "indexOf", "lastIndexOf"]) {
    test(`a message that CONTAINS a ${method} argument from another file is blocked`, () => {
      const files = { "a.ts": ERRORS, "b.ts": `export const f = (e: Error) => e.message.${method}("归档不存在");` };
      const r = run(files);
      assert.deepEqual(r.candidates, [], method);
      assert.deepEqual(skipsOf(r).filter(([f]) => f === "a.ts"), [["a.ts", "请求失败：归档不存在，请检查", "compared-value"]], method);
    });
  }

  test("a message that merely contains an `===` operand is NOT blocked (equality is exact)", () => {
    const files = { "a.ts": ERRORS, "b.ts": 'export const f = (e: Error) => e.message === "归档不存在";' };
    const r = run(files);
    assert.deepEqual(r.candidates.map((c) => [c.key, c.position, c.callee]), [["请求失败：归档不存在，请检查", "ui-call", "Error"]]);
  });

  test("a message shorter than the needle, or unrelated to it, is not blocked", () => {
    for (const message of ["归档", "完全无关"]) {
      const files = { "a.ts": `throw new Error("${message}");`, "b.ts": 'e.message.includes("归档不存在")' };
      assert.deepEqual(keysOf(run(files)), [message], message);
    }
  });

  test("a message blocked by array membership and by a case label", () => {
    const viaArray = run({ "a.ts": 'throw new Error("已过期");', "b.ts": '["已过期", "已删除"].includes(e.message)' });
    assert.deepEqual(viaArray.candidates, []);
    const viaCase = run({ "a.ts": 'throw new Error("已过期");', "b.ts": 'switch (e.message) { case "已过期": break; }' });
    assert.deepEqual(viaCase.candidates, []);
    assert.deepEqual(skipsOf(viaCase).filter(([f]) => f === "a.ts"), [["a.ts", "已过期", "compared-value"]]);
  });

  test("a message with no comparison anywhere is a candidate, so the guard is not a blanket ban on Error", () => {
    const r = run({ "a.ts": 'throw new Error("先拉取 Clash 订阅");', "b.ts": 'x === "别的"' });
    assert.deepEqual(r.candidates.map((c) => [c.key, c.position, c.callee]), [["先拉取 Clash 订阅", "ui-call", "Error"]]);
  });

  test("a toast with the very same value as a compared one is NOT blocked (it goes straight to the screen)", () => {
    const files = { "a.ts": 'toast.error("归档不存在"); toast("归档不存在");', "b.ts": 'e.message === "归档不存在"; e.message.includes("归档不存在")' };
    const r = run(files);
    assert.deepEqual(r.candidates.map((c) => [c.key, c.position, c.callee]), [
      ["归档不存在", "ui-call", "toast.error"],
      ["归档不存在", "ui-call", "toast"],
    ]);
  });

  test("a confirm() title with a compared value is NOT blocked", () => {
    const r = run({ "a.tsx": 'confirm("已过期"); confirm({ title: "已过期" });', "b.ts": 's === "已过期"' });
    assert.deepEqual(r.candidates.map((c) => [c.key, c.position, c.callee]), [
      ["已过期", "ui-call", "confirm"],
      ["已过期", "ui-call", "confirm"],
    ]);
  });

  test("a JSX text `运行中` is NOT blocked by `s === \"运行中\"` elsewhere; only the operand is reported as skipped", () => {
    const files = { "a.tsx": "export const A = () => <b>运行中</b>;", "b.ts": 'export const f = (s: string) => s === "运行中";' };
    const r = run(files);
    assert.deepEqual(r.candidates.map((c) => [c.key, c.position]), [["运行中", "jsx-text"]]);
    assert.equal(literalOf(files, r.candidates[0]), "运行中");
    assert.deepEqual(skipsOf(r), [["b.ts", "运行中", "compared-value"]]);
  });

  test("a display attribute with a compared value is NOT blocked either", () => {
    const files = { "a.tsx": 'export const A = () => <i title="运行中" />;', "b.ts": 's === "运行中"' };
    assert.deepEqual(run(files).candidates.map((c) => [c.key, c.position]), [["运行中", "attr"]]);
  });

  test("collectFile without opts never guards: Error stays a candidate (Task-4 behaviour)", () => {
    assert.deepEqual(keysOf(collectFile("a.ts", 'throw new Error("归档不存在");')), ["归档不存在"]);
  });
});

describe("one literal, one report", () => {
  // One Han literal per line, so (line, text) identifies it. Expected classification is spelled out line by line.
  const MIXED = [
    'export const a = { label: "保存" };', // 1 prop candidate
    'export const b = { label: "运行中" };', // 2 prop, compared (line 8)
    'export const c = { name: "任务" };', // 3 data
    'toast.error("上传失败");', // 4 ui-call candidate
    'throw new Error("归档不存在");', // 5 Error, compared (line 10)
    'throw new Error("先拉取订阅");', // 6 Error candidate
    "export const d = <p>你好</p>;", // 7 jsx-text candidate
    'export const e = (s: string) => s === "运行中";', // 8 operand
    "export const f = <p>共 {n} 条</p>;", // 9 one unit (T6)
    'export const g = (e: Error) => e.message.includes("归档不存在");', // 10 method argument
    'export const h = { desc: `保存${n}` };', // 11 template prop (T6: a candidate with the scan)
    "export const i = <input placeholder=\"搜索\" />;", // 12 attr candidate
  ].join("\n");

  const classify = (r) => {
    const rows = [];
    for (const c of r.candidates) rows.push([c.line, c.key, `candidate:${c.position}`]);
    for (const s of r.skipped) rows.push([s.line, s.text, `skipped:${s.reason}`]);
    return rows.sort((x, y) => x[0] - y[0] || x[1].localeCompare(y[1]));
  };

  test("each literal is exactly one of candidate or skipped, with the expected classification", () => {
    assert.deepEqual(classify(run({ "m.tsx": MIXED })), [
      [1, "保存", "candidate:prop"],
      [2, "运行中", "skipped:compared-value"],
      [3, "任务", "skipped:unsupported-shape"],
      [4, "上传失败", "candidate:ui-call"],
      [5, "归档不存在", "skipped:compared-value"],
      [6, "先拉取订阅", "candidate:ui-call"],
      [7, "你好", "candidate:jsx-text"],
      [8, "运行中", "skipped:compared-value"],
      [9, "共 {0} 条", "candidate:jsx-text"],
      [10, "归档不存在", "skipped:unsupported-shape"],
      [11, "保存{0}", "candidate:template"],
      [12, "搜索", "candidate:attr"],
    ]);
  });

  test("the scan only moves entries between candidate and skipped: the total equals the unscanned total", () => {
    const sources = {
      "m.tsx": MIXED,
      "core.tsx": readFileSync(new URL("./fixtures/core.tsx", import.meta.url), "utf8"),
      "transcript.tsx": readFileSync(new URL("./fixtures/transcript.tsx", import.meta.url), "utf8"),
    };
    const scanned = run(sources); // the whole project, so cross-file comparisons are in play
    for (const [file, source] of Object.entries(sources)) {
      const bare = collectFile(file, source);
      const mine = { candidates: scanned.candidates.filter((c) => c.file === file), skipped: scanned.skipped.filter((s) => s.file === file) };
      assert.equal(mine.candidates.length + mine.skipped.length, bare.candidates.length + bare.skipped.length, file);
      const ids = classify(mine).map(([line, text]) => `${line}|${text}`);
      assert.deepEqual(ids, [...new Set(ids)], `${file}: a (line, text) is reported twice`);
      for (const c of mine.candidates) {
        assert.ok(!mine.skipped.some((s) => s.line === c.line && s.text === c.key), `${file}:${c.line} ${c.key} is both a candidate and skipped`);
      }
    }
  });
});

// ---- fix round 1: a value matched by a regex, or used as a key, is data too ------------------------

describe("regex and key use sites also compare (fix round 1)", () => {
  // Each: the source of the file that uses "保存" this way. The prop `保存` must be blocked and the decoy `其他` survive.
  const SUBSTRING_FORMS = {
    "regex literal": "export const f = (s: string) => /保存/.test(s);",
    "regex alternation": "export const f = (s: string) => /^(其他一|保存|其他二)#\\d+/.test(s);",
    "regex with flags and Han amid ASCII": "export const f = (s: string) => [...s.matchAll(/@\\[(其他一|a保存b)#([0-9]+)\\]/g)];",
    "regex character class": "export const f = (s: string) => /[a-z保存]x/i.test(s);",
    "regex as a replace pattern": "export const f = (s: string) => s.replace(/保存/g, '');",
    "new RegExp(string)": 'export const f = (s: string) => new RegExp("(其他一|保存)#").test(s);',
    "RegExp(string) without new": 'export const f = (s: string) => RegExp("保存").test(s);',
    "new RegExp(template)": "export const f = (s: string) => new RegExp(`保存`, \"u\").test(s);",
    "new RegExp(wrapped string)": 'export const f = (s: string) => new RegExp(("保存" as string), "u").test(s);',
    "new RegExp(branches)": 'export const f = (s: string, ok: boolean) => new RegExp(ok ? "保存" : "取消").test(s);',
    ".match(string)": 'export const f = (s: string) => s.match("保存");',
    ".search(string)": 'export const f = (s: string) => s.search("保存");',
    ".split(string)": 'export const f = (s: string) => s.split("保存");',
    ".replace(string, ..)": 'export const f = (s: string) => s.replace("保存", "x");',
    ".replaceAll(string, ..)": 'export const f = (s: string) => s.replaceAll("保存", "x");',
  };
  const KEY_FORMS = {
    "element access key": 'export const f = (o: Record<string, number>) => o["保存"];',
    "optional element access key": 'export const f = (o?: Record<string, number>) => o?.["保存"];',
    "element access assignment": 'export const f = (o: Record<string, number>) => { o["保存"] = 1; };',
    "wrapped element access key": 'export const f = (o: Record<string, number>) => o[("保存" as string)];',
    "element access key with a default": 'export const f = (o: Record<string, number>, a?: string) => o[a ?? "保存"];',
    "`in` left operand": 'export const f = (o: object) => "保存" in o;',
    "wrapped `in` left operand": 'export const f = (o: object) => ("保存" as string) in o;',
    "string-literal property name": 'export const T = { "保存": 1 };',
    "single-quoted property name": "export const T = { '保存': 1 };",
    "identifier property name": "export const T = { 保存: 1 };",
    "computed property name": 'export const T = { ["保存"]: 1 };',
    "shorthand property": "const 保存 = 1; export const T = { 保存 };",
    "method property": "export const T = { 保存() { return 1; } };",
    "accessor property": "export const T = { get 保存() { return 1; } };",
    "nested object name": 'export const T = { outer: { "保存": 1 } };',
    ".has(string)": 'export const f = (m: Map<string, number>) => m.has("保存");',
    ".get(string)": 'export const f = (m: Map<string, number>) => m.get("保存");',
    ".set(string, ..) key": 'export const f = (m: Map<string, number>) => m.set("保存", 1);',
    ".delete(string)": 'export const f = (m: Map<string, number>) => m.delete("保存");',
    ".localeCompare(string)": 'export const f = (s: string) => s.localeCompare("保存");',
    ".test(string)": "export const f = (r: RegExp) => r.test('保存');",
  };

  for (const [form, usage] of Object.entries({ ...SUBSTRING_FORMS, ...KEY_FORMS })) {
    test(`blocks a prop: ${form}`, () => {
      const files = { ...PROP_FILE, "b.ts": usage };
      assert.ok(compared({ "b.ts": usage }).has("保存"), `comparedValues lacks 保存 for: ${usage}`);
      const r = run(files);
      assert.deepEqual(keysOf(r), ["其他"], usage); // the decoy survives, 保存 does not
      assert.deepEqual(
        r.skipped.filter((s) => s.file === "a.tsx").map((s) => [s.text, s.reason]),
        [["保存", "compared-value"]],
        usage,
      );
    });
  }

  test("regex and string-search forms are also substring needles (an Error that contains them is blocked)", () => {
    for (const [form, usage] of Object.entries(SUBSTRING_FORMS)) {
      assert.ok(compared({ "b.ts": usage }).substrings.has("保存"), form);
    }
  });

  test("key and lookup forms are exact only: they are not substring needles", () => {
    for (const [form, usage] of Object.entries(KEY_FORMS)) {
      const set = compared({ "b.ts": usage });
      assert.ok(set.has("保存"), form);
      assert.ok(!set.substrings.has("保存"), form);
    }
  });

  test("a regex contributes each maximal run of Han, not the whole pattern and not single characters", () => {
    const set = compared({ "b.ts": "export const r = /@\\[(漏洞|资产|IP|子域名)#([0-9]+) x中y文z/g;" });
    assert.deepEqual([...set].sort(), ["中", "子域名", "文", "漏洞", "资产"].sort());
    assert.deepEqual([...set.substrings].sort(), [...set].sort());
  });

  test("a run is exact: a regex for 子域名 does not block the prop 域名 (only 子域名)", () => {
    const files = { "a.tsx": 'export const X = [{ label: "域名" }, { label: "子域名" }];', "b.ts": "export const r = /子域名/;" };
    const r = run(files);
    assert.deepEqual(keysOf(r), ["域名"]);
    assert.deepEqual(skipsOf(r).filter(([f]) => f === "a.tsx"), [["a.tsx", "子域名", "compared-value"]]);
  });

  test("only the first argument is a needle or key: a stored value or a replacement is display text and is not blocked", () => {
    for (const usage of [
      'export const f = (m: Map<string, string>) => m.set("其他一", "保存");',
      'export const f = (s: string) => s.replace("其他一", "保存");',
      'export const f = (s: string) => s.replaceAll("其他一", "保存");',
      'export const T = { 其他一: "保存" };',
      'export const f = (o: Record<string, string>) => { o["其他一"] = "保存"; };',
    ]) {
      const files = { "a.tsx": PROPS, "b.ts": usage };
      assert.ok(compared({ "b.ts": usage }).has("其他一"), usage);
      assert.ok(!compared({ "b.ts": usage }).has("保存"), usage);
      assert.deepEqual(keysOf(run(files)), ["保存", "其他"], usage);
    }
  });

  test("a left operand of `in` is the key; a Han string on its right, and any non-Han key, are not recorded", () => {
    assert.ok(!compared({ "b.ts": 'export const f = (k: string) => k in { a: "保存" };' }).has("保存"));
    assert.equal(compared({ "b.ts": 'export const f = (o: object) => "key" in o || o["id"] || /abc/.test("x") || new RegExp("abc");' }).size, 0);
  });

  test("a regex or key use that is not the same value leaves the prop a candidate", () => {
    const usage = 'export const r = /其他一/; export const f = (o: Record<string, number>) => o["其他二"] + ("其他三" in o ? 1 : 0); export const T = { 其他四: 1 };';
    assert.deepEqual(keysOf(run({ "a.tsx": PROPS, "b.ts": usage })), ["保存", "其他"]);
  });

  test("Error messages: a regex Han run blocks a message that contains it; a key use blocks only the exact message", () => {
    const message = (m) => `throw new Error("${m}");`;
    for (const usage of ["/未初始化/.test(e.message)", 'new RegExp("(未初始化|已过期)").test(e.message)', 's.match("未初始化")']) {
      assert.deepEqual(run({ "a.ts": message("系统未初始化，请先设置"), "b.ts": usage }).candidates, [], usage);
    }
    const viaKey = { "a.ts": `${message("未初始化")} ${message("系统未初始化")}`, "b.ts": 'export const m = o["未初始化"];' };
    assert.deepEqual(keysOf(run(viaKey)), ["系统未初始化"]); // exact only: the containing message is untouched
  });

  test("isComparedMessage tolerates a plain Set (no .substrings)", () => {
    assert.equal(isComparedMessage("归档不存在", new Set(["归档不存在"])), true);
    assert.equal(isComparedMessage("归档不存在，请检查", new Set(["归档不存在"])), false);
  });
});

describe("real-tree regression: chat-mentions.ts (mention kinds are matched by regex on both sides)", () => {
  const source = readFileSync(new URL("./fixtures/chat-mentions.ts", import.meta.url), "utf8");
  const lines = source.split("\n");
  const LABELS = ["漏洞", "资产", "企业", "接口", "应用", "域名", "子域名", "服务"];

  test("fixture is lines 1-12 and 40-60 of web/src/lib/chat-mentions.ts: the kinds array, mentionToken and the regex", () => {
    assert.match(lines[0], /^export const mentionKinds = \[$/);
    assert.ok(lines.some((l) => /^export function mentionToken\(/.test(l)));
    assert.ok(lines.some((l) => /matchAll\(\/@\\\[\(漏洞\|资产\|企业\|接口\|IP\|应用\|域名\|子域名\|服务\)#/.test(l)));
    assert.deepEqual(LABELS.map((label) => lines.filter((l) => l.includes(`label: "${label}"`)).length), LABELS.map(() => 1));
  });

  test("none of the 8 labels is a prop candidate; each is exactly one compared-value skip", () => {
    const r = run({ "chat-mentions.ts": source });
    assert.deepEqual(r.candidates.filter((c) => c.position === "prop"), []);
    for (const label of LABELS) {
      // `?? "资产"` in mentionToken is a second, unrelated 资产 literal (unsupported-shape): look at the label line only.
      assert.deepEqual(
        r.skipped.filter((s) => s.text === label && lines[s.line - 1].includes(`label: "${label}"`)).map((s) => s.reason),
        ["compared-value"],
        label,
      );
    }
  });

  test("it is the regex that blocks them: without the regex line the same labels are prop candidates", () => {
    const edited = source.replace("(漏洞|资产|企业|接口|IP|应用|域名|子域名|服务)", "(IP)");
    assert.notEqual(edited, source);
    const r = run({ "chat-mentions.ts": edited });
    assert.deepEqual(r.candidates.filter((c) => c.position === "prop").map((c) => c.key), LABELS);
    for (const c of r.candidates) assert.equal(edited.slice(c.start, c.end), `"${c.key}"`);
  });
});

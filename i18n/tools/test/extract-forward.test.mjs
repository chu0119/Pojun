import { test, describe } from "node:test";
import assert from "node:assert/strict";
import ts from "typescript";
import { collectFile, collectSources } from "../src/extract/collect.mjs";
import { placeholders } from "../src/key.mjs";

// Task 6b: a display slot (JSX child `{}`, display-attribute `{}`, first argument of a UI call, PROP_KEYS value)
// forwards its value through parentheses / as / satisfies / ! / <T>, the branches of `?:`, both operands of `||` and
// `??`, the right operand of `&&`, and `+` string concatenation. A literal reached that way is a candidate; one reached
// through anything else stays skipped exactly as before. T9 rewrites [start,end) of each candidate: an `expr` gets a
// JS string literal, a concatenation chain (position `template`) a template literal built from key and args. So every
// span must be exact, and a chain's args must keep its meaning (`a + b + "项"` adds a and b before concatenating).

const collect = (source, file = "x.tsx") => collectFile(file, source);
const run = (files) => collectSources(new Map(Object.entries(files)));
const keysOf = (r) => r.candidates.map((c) => c.key);
const skipsOf = (r) => r.skipped.map((s) => [s.text, s.reason]);
/** [key, position, args, the source text the span covers, callee] for every candidate of `src`. */
const rows = (r, src) => r.candidates.map((c) => [c.key, c.position, c.args, src.slice(c.start, c.end), c.callee]);

/** The key must parse back into exactly the args the candidate carries ({0}..{n-1}, in order), and no tags. */
function assertRoundTrip(c) {
  const ph = placeholders(c.key);
  assert.deepEqual(ph, c.args.map((_, i) => `{${i}}`), `placeholders of ${c.key}`);
  assert.ok(!("tags" in c), `${c.key}: no tags expected`);
}

function assertDisjoint(r) {
  const sorted = [...r.candidates].sort((a, b) => a.start - b.start);
  for (let i = 1; i < sorted.length; i++) {
    assert.ok(sorted[i - 1].end <= sorted[i].start, `${sorted[i - 1].key} overlaps ${sorted[i].key}`);
  }
}

/** Exactly these candidates (rows) and these skips; every candidate round-trips. */
function expect(r, src, candidates, skips = []) {
  assert.deepEqual(rows(r, src), candidates);
  assert.deepEqual(skipsOf(r), skips);
  r.candidates.forEach(assertRoundTrip);
  assertDisjoint(r);
}

const jsx = (inner) => `const a = <p>${inner}</p>;`;

describe("1. JSX child: conditional branches, || ?? operands, && right operand", () => {
  test('`{ok ? "启动" : "停止"}` => two expr candidates, no skips', () => {
    const src = jsx('{ok ? "启动" : "停止"}');
    expect(collect(src), src, [
      ["启动", "expr", [], '"启动"', undefined],
      ["停止", "expr", [], '"停止"', undefined],
    ]);
  });

  test('`{err || "操作失败"}` and `{x ?? "（无备注）"}` => the literal operand is an expr', () => {
    for (const [inner, key] of [['{err || "操作失败"}', "操作失败"], ['{x ?? "（无备注）"}', "（无备注）"]]) {
      const src = jsx(inner);
      expect(collect(src), src, [[key, "expr", [], `"${key}"`, undefined]]);
    }
  });

  test('`{"操作失败" || err}` => the left operand of || is descended too', () => {
    const src = jsx('{"操作失败" || err}');
    expect(collect(src), src, [["操作失败", "expr", [], '"操作失败"', undefined]]);
  });

  test('`{cond && "已启用"}` => candidate; `{"已启用" && cond}` => the left of && is a condition: skipped', () => {
    const right = jsx('{cond && "已启用"}');
    expect(collect(right), right, [["已启用", "expr", [], '"已启用"', undefined]]);
    const left = jsx('{"已启用" && cond}');
    expect(collect(left), left, [], [["已启用", "unsupported-shape"]]);
  });
});

describe("2. wrappers are looked through", () => {
  test('`{(ok ? "是" : "否") as string}`, `{(("是"))}`, `{(ok ? "是" : "否")!}`, `{("是" satisfies string)}`', () => {
    const two = [
      ["是", "expr", [], '"是"', undefined],
      ["否", "expr", [], '"否"', undefined],
    ];
    for (const inner of ['{(ok ? "是" : "否") as string}', '{(ok ? "是" : "否")!}']) {
      const src = jsx(inner);
      expect(collect(src), src, two);
    }
    for (const inner of ['{(("是"))}', '{("是" satisfies string)}']) {
      const src = jsx(inner);
      expect(collect(src), src, [two[0]]);
    }
  });

  test("a `<T>` type assertion in a .ts file (slot 3)", () => {
    const src = 'toast(<string>(ok ? "是" : "否"));';
    expect(collect(src, "x.ts"), src, [
      ["是", "expr", [], '"是"', "toast"],
      ["否", "expr", [], '"否"', "toast"],
    ]);
  });
});

describe("3. the condition is never descended", () => {
  test('`{x === "启动" ? 1 : 2}` => nothing from the condition; the operand stays compared-value', () => {
    const src = jsx('{x === "启动" ? 1 : 2}');
    expect(collect(src), src, [], [["启动", "compared-value"]]);
  });

  test('`{"启动" ? a : b}` (a bare Han condition) => skipped, not a candidate', () => {
    const src = jsx('{"启动" ? a : "停止"}');
    expect(collect(src), src, [["停止", "expr", [], '"停止"', undefined]], [["启动", "unsupported-shape"]]);
  });
});

describe("4. nested conditionals", () => {
  test('`a ? "甲" : b ? "乙" : "丙"` => three candidates in source order', () => {
    const src = jsx('{a ? "甲" : b ? "乙" : "丙"}');
    expect(collect(src), src, [
      ["甲", "expr", [], '"甲"', undefined],
      ["乙", "expr", [], '"乙"', undefined],
      ["丙", "expr", [], '"丙"', undefined],
    ]);
  });
});

describe("5. attribute slot: DISPLAY_ATTRS only", () => {
  test('`<Button title={ok ? "保存" : "取消"} />` => two expr', () => {
    const src = 'const a = <Button title={ok ? "保存" : "取消"} />;';
    expect(collect(src), src, [
      ["保存", "expr", [], '"保存"', undefined],
      ["取消", "expr", [], '"取消"', undefined],
    ]);
  });

  test('`data-x={ok ? "文" : "字"}` (not a display attribute) => both skipped as before', () => {
    const src = 'const a = <i data-x={ok ? "文" : "字"} />;';
    expect(collect(src), src, [], [["文", "unsupported-shape"], ["字", "unsupported-shape"]]);
  });
});

describe("6. UI-call slot: callee kept, Error guarded by substring", () => {
  test('`toast.error(e.message || "保存失败")` => one expr with callee toast.error', () => {
    const src = 'toast.error(e.message || "保存失败");';
    expect(collect(src), src, [["保存失败", "expr", [], '"保存失败"', "toast.error"]]);
  });

  test('`toast.success(ok ? "已保存" : "已取消")` => two expr with callee', () => {
    const src = 'toast.success(ok ? "已保存" : "已取消");';
    expect(collect(src), src, [
      ["已保存", "expr", [], '"已保存"', "toast.success"],
      ["已取消", "expr", [], '"已取消"', "toast.success"],
    ]);
  });

  const ERR = 'export function f(ok: boolean) { throw new Error(ok ? "归档不存在，请检查" : "参数错误"); }';

  test("new Error(ok ? …) with a substring needle from another file: only the leaf containing it is blocked", () => {
    const r = run({ "a.ts": ERR, "b.ts": 'export const g = (e: Error) => e.message.includes("归档不存在");' });
    const a = r.candidates.filter((c) => c.file === "a.ts");
    assert.deepEqual(a.map((c) => [c.key, c.position, ERR.slice(c.start, c.end), c.callee]), [["参数错误", "expr", '"参数错误"', "Error"]]);
    assert.deepEqual(r.skipped.filter((s) => s.file === "a.ts").map((s) => [s.text, s.reason]), [["归档不存在，请检查", "compared-value"]]);
  });

  test("the same Error without the needle: both leaves are candidates (the guard is not a blanket ban)", () => {
    const r = run({ "a.ts": ERR, "b.ts": 'export const g = (e: Error) => e.message.includes("别的");' });
    assert.deepEqual(r.candidates.map((c) => [c.key, c.position, c.callee]), [
      ["归档不存在，请检查", "expr", "Error"],
      ["参数错误", "expr", "Error"],
    ]);
  });

  test("confirm({ title: ok ? … }) is the confirm slot: expr with callee confirm", () => {
    const src = 'confirm({ title: ok ? "删除" : "移除", description: "确定？" });';
    expect(collect(src), src, [
      ["删除", "expr", [], '"删除"', "confirm"],
      ["移除", "expr", [], '"移除"', "confirm"],
      ["确定？", "ui-call", [], '"确定？"', "confirm"],
    ]);
  });

  test("only the FIRST argument is a slot; a second argument stays skipped", () => {
    const src = 'toast.error(a || "失败", ok ? "详情" : "无");';
    expect(collect(src), src, [["失败", "expr", [], '"失败"', "toast.error"]], [["详情", "unsupported-shape"], ["无", "unsupported-shape"]]);
  });
});

describe("7. prop slot: the exact compared-value guard per leaf", () => {
  const PROP = 'export const X = { label: ok ? "开" : "关" };';

  test('`{ label: ok ? "开" : "关" }` => two expr candidates', () => {
    const r = run({ "a.tsx": PROP });
    expect(r, PROP, [
      ["开", "expr", [], '"开"', undefined],
      ["关", "expr", [], '"关"', undefined],
    ]);
  });

  test('`status === "开"` in another file blocks 开 only', () => {
    const r = run({ "a.tsx": PROP, "b.ts": 'export const f = (status: string) => status === "开";' });
    assert.deepEqual(r.candidates.map((c) => [c.file, c.key, c.position]), [["a.tsx", "关", "expr"]]);
    assert.deepEqual(r.skipped.map((s) => [s.file, s.text, s.reason]), [
      ["a.tsx", "开", "compared-value"],
      ["b.ts", "开", "compared-value"],
    ]);
  });

  test("the guard is exact: a value that merely contains a compared value is not blocked", () => {
    const r = run({ "a.tsx": 'export const X = { label: ok ? "开启" : "关" };', "b.ts": 's === "开"; s.includes("关闭");' });
    assert.deepEqual(keysOf(r), ["开启", "关"]);
  });

  test("without the project scan a prop is no slot: its leaves stay unsupported-shape", () => {
    const r = collect(PROP);
    expect(r, PROP, [], [["开", "unsupported-shape"], ["关", "unsupported-shape"]]);
  });

  test("a property outside PROP_KEYS is no slot", () => {
    const src = 'export const X = { name: ok ? "开" : "关" };';
    expect(run({ "a.tsx": src }), src, [], [["开", "unsupported-shape"], ["关", "unsupported-shape"]]);
  });
});

describe("slots 1-2 are not guarded: a literal that renders is display text", () => {
  test("a JSX child and a display attribute keep a leaf whose value is compared elsewhere", () => {
    const src = 'export const A = () => <p title={ok ? "开" : "x"}>{ok ? "开" : "关"}</p>;';
    const r = run({ "a.tsx": src, "b.ts": 'export const f = (s: string) => s === "开" || s.includes("关");' });
    assert.deepEqual(r.candidates.filter((c) => c.file === "a.tsx").map((c) => [c.key, c.position]), [
      ["开", "expr"],
      ["开", "expr"],
      ["关", "expr"],
    ]);
  });
});

describe("8. templates in branches", () => {
  test("{ok ? `共 ${n} 条` : \"无数据\"} => one template + one expr", () => {
    const src = jsx('{ok ? `共 ${n} 条` : "无数据"}');
    expect(collect(src), src, [
      ["共 {0} 条", "template", ["n"], "`共 ${n} 条`", undefined],
      ["无数据", "expr", [], '"无数据"', undefined],
    ]);
  });

  test("a template in a forwarded branch keeps its own poison rules", () => {
    const src = jsx('{ok ? `第{0}项${n}` : "无"}');
    expect(collect(src), src, [["无", "expr", [], '"无"', undefined]], [["`第{0}项${n}`", "unsupported-shape"]]);
  });

  test("Error template reached through a branch: substring guard as for a direct template", () => {
    const ERR = "export const f = (ok: boolean, id: string) => { throw new Error(ok ? `归档不存在：${id}` : `失败${id}`); };";
    const r = run({ "a.ts": ERR, "b.ts": 'export const g = (e: Error) => e.message.includes("归档不存在");' });
    assert.deepEqual(r.candidates.map((c) => [c.key, c.position, c.callee]), [["失败{0}", "template", "Error"]]);
    assert.deepEqual(r.skipped.filter((s) => s.file === "a.ts").map((s) => [s.text, s.reason]), [["`归档不存在：${id}`", "compared-value"]]);
  });
});

describe("9. concatenation chains: position template, positional args, whole-chain span", () => {
  test('`"共 " + n + " 条"` => key `共 {0} 条`, args ["n"]', () => {
    const src = jsx('{"共 " + n + " 条"}');
    expect(collect(src), src, [["共 {0} 条", "template", ["n"], '"共 " + n + " 条"', undefined]]);
  });

  test('`a + b + "项"` => key `{0}项`, args ["a + b"]: the numeric prefix is ONE arg', () => {
    const src = jsx('{a + b + "项"}');
    expect(collect(src), src, [["{0}项", "template", ["a + b"], 'a + b + "项"', undefined]]);
  });

  test('`"文" + x + "/" + y` => `文{0}/{1}`: a no-Han literal between args is static text', () => {
    const src = jsx('{"文" + x + "/" + y}');
    expect(collect(src), src, [["文{0}/{1}", "template", ["x", "y"], '"文" + x + "/" + y', undefined]]);
  });

  test('`"已选" + "择"` => adjacent literals merge: key `已选择`, no args', () => {
    const src = jsx('{"已选" + "择"}');
    expect(collect(src), src, [["已选择", "template", [], '"已选" + "择"', undefined]]);
  });

  test("`n + 1` and `a + b` (no string literal) => nothing at all", () => {
    for (const inner of ["{n + 1}", "{a + b}"]) assert.deepEqual(collect(jsx(inner)), { candidates: [], skipped: [] }, inner);
  });

  test("a chain with no Han in its static parts => no candidate (Han inside an arg reports itself)", () => {
    const src = jsx('{"a" + (ok ? "甲" : "乙")}');
    expect(collect(src), src, [], [["甲", "unsupported-shape"], ["乙", "unsupported-shape"]]);
  });

  test("a `//` comment in an arg => every Han literal of the chain is skipped, no candidate", () => {
    const src = 'const a = <p>{"共 " + n // 数量\n  + " 条"}</p>;';
    expect(collect(src), src, [], [["共 ", "unsupported-shape"], [" 条", "unsupported-shape"]]);
  });

  test("a `//` comment between operands poisons too; one outside the chain span does not", () => {
    const between = 'toast("共 " + // 数量\n  n + " 条");';
    expect(collect(between), between, [], [["共 ", "unsupported-shape"], [" 条", "unsupported-shape"]]);
    const after = 'const a = <p>{"共 " + n + " 条" // 尾注\n}</p>;';
    expect(collect(after), after, [["共 {0} 条", "template", ["n"], '"共 " + n + " 条"', undefined]]);
    const before = 'const a = <p>{// 头注\n  "共 " + n}</p>;';
    expect(collect(before), before, [["共 {0}", "template", ["n"], '"共 " + n', undefined]]);
  });

  test("a static part that already looks like a placeholder => skipped (key would be ambiguous)", () => {
    for (const lit of ['"第{0}项"', '"<1>项"']) {
      const src = jsx(`{${lit} + n}`);
      expect(collect(src), src, [], [[lit.slice(1, -1), "unsupported-shape"]]);
    }
  });

  test("a template-expression operand is an arg (its whole source), not static text", () => {
    const src = jsx('{"共" + `${n}/${m}` + "条"}');
    expect(collect(src), src, [["共{0}条", "template", ["`${n}/${m}`"], '"共" + `${n}/${m}` + "条"', undefined]]);
  });

  test("a template operand holding JSX poisons the chain; the JSX inside is still its own parent", () => {
    const src = jsx('{"共" + `${f(<b>粗</b>)}` + "条"}');
    expect(collect(src), src, [["粗", "jsx-text", [], "粗", undefined]], [["共", "unsupported-shape"], ["条", "unsupported-shape"]]);
  });

  test("operands that are calls, members or arithmetic are opaque args, trimmed", () => {
    const src = jsx('{"共" +  items.length  + "项，耗时 " + ms / 1000 + " 秒"}');
    expect(collect(src), src, [
      ["共{0}项，耗时 {1} 秒", "template", ["items.length", "ms / 1000"], '"共" +  items.length  + "项，耗时 " + ms / 1000 + " 秒"', undefined],
    ]);
  });

  test("in a UI call: callee kept; in a prop: not guarded (like templates)", () => {
    const call = 'toast.error("保存失败：" + e.message);';
    expect(collect(call), call, [["保存失败：{0}", "template", ["e.message"], '"保存失败：" + e.message', "toast.error"]]);
    const prop = 'export const X = { label: "共" + n + "项" };';
    const r = run({ "a.tsx": prop, "b.ts": 's === "共{0}项"; s === "共";' });
    assert.deepEqual(rows({ candidates: r.candidates.filter((c) => c.file === "a.tsx") }, prop), [["共{0}项", "template", ["n"], '"共" + n + "项"', undefined]]);
  });

  test("an Error chain containing a substring needle => every Han literal is a compared-value skip", () => {
    const ERR = 'export const f = (id: string) => { throw new Error("归档不存在：" + id + "，请检查"); };';
    const blocked = run({ "a.ts": ERR, "b.ts": 'e.message.includes("归档不存在");' });
    assert.deepEqual(blocked.candidates, []);
    assert.deepEqual(blocked.skipped.filter((s) => s.file === "a.ts").map((s) => [s.text, s.reason]), [
      ["归档不存在：", "compared-value"],
      ["，请检查", "compared-value"],
    ]);
    const open = run({ "a.ts": ERR, "b.ts": 'e.message.includes("别的");' });
    assert.deepEqual(open.candidates.map((c) => [c.key, c.position, c.args, c.callee]), [["归档不存在：{0}，请检查", "template", ["id"], "Error"]]);
  });

  test("a chain outside any slot is not a candidate: each Han literal is skipped once", () => {
    const src = 'const s = "共 " + n + " 条";';
    expect(collect(src), src, [], [["共 ", "unsupported-shape"], [" 条", "unsupported-shape"]]);
  });

  test("only `+` is a chain: `\"共\" + a - b` is a `-` at the root, so no descent", () => {
    const src = jsx('{"共" + a - b}');
    expect(collect(src), src, [], [["共", "unsupported-shape"]]);
  });

  test("a chain behind && is reached: `{n > 0 && \"共 \" + n + \" 条\"}`", () => {
    const src = jsx('{n > 0 && "共 " + n + " 条"}');
    expect(collect(src), src, [["共 {0} 条", "template", ["n"], '"共 " + n + " 条"', undefined]]);
  });
});

describe("9b. parentheses inside a chain keep the arithmetic meaning", () => {
  test('a parenthesized string chain is flattened: `("共" + n) + "条"` (span starts at the operand\'s paren)', () => {
    const src = jsx('{("共" + n) + "条"}');
    expect(collect(src), src, [["共{0}条", "template", ["n"], '("共" + n) + "条"', undefined]]);
  });

  test('the outermost parentheses are outside the span: `{("共" + n + "条")}`', () => {
    const src = jsx('{("共" + n + "条")}');
    expect(collect(src), src, [["共{0}条", "template", ["n"], '"共" + n + "条"', undefined]]);
  });

  test('`"共" + (a + b + "项")`: the inner chain adds a and b first, so they stay ONE arg', () => {
    const src = jsx('{"共" + (a + b + "项")}');
    expect(collect(src), src, [["共{0}项", "template", ["a + b"], '"共" + (a + b + "项")', undefined]]);
  });

  test('`a + ("项" + c)`: a is concatenated, not added to c: two args', () => {
    const src = jsx('{a + ("项" + c)}');
    expect(collect(src), src, [["{0}项{1}", "template", ["a", "c"], 'a + ("项" + c)', undefined]]);
  });

  test('`a + (b + "项")`: the outer a and the inner prefix b are two args, never `a + b`', () => {
    const src = jsx('{a + (b + "项")}');
    expect(collect(src), src, [["{0}{1}项", "template", ["a", "b"], 'a + (b + "项")', undefined]]);
  });

  test('a parenthesized arithmetic operand is one opaque arg with its parentheses: `"共" + (a + b)`', () => {
    const src = jsx('{"共" + (a + b) + "项"}');
    expect(collect(src), src, [["共{0}项", "template", ["(a + b)"], '"共" + (a + b) + "项"', undefined]]);
  });
});

describe("10. chains and conditionals inside each other", () => {
  test('`ok ? "共 " + n + " 条" : "无"` => the chain candidate and the 无 candidate', () => {
    const src = jsx('{ok ? "共 " + n + " 条" : "无"}');
    expect(collect(src), src, [
      ["共 {0} 条", "template", ["n"], '"共 " + n + " 条"', undefined],
      ["无", "expr", [], '"无"', undefined],
    ]);
  });

  test('`"共 " + (ok ? "甲" : "乙") + " 条"` => ONE chain; 甲/乙 sit in its arg and are skipped, nothing overlaps', () => {
    const src = jsx('{"共 " + (ok ? "甲" : "乙") + " 条"}');
    expect(
      collect(src),
      src,
      [["共 {0} 条", "template", ['(ok ? "甲" : "乙")'], '"共 " + (ok ? "甲" : "乙") + " 条"', undefined]],
      [["甲", "unsupported-shape"], ["乙", "unsupported-shape"]],
    );
  });

  test("a candidate from another slot inside a chain arg is demoted (R33)", () => {
    const src = 'const a = <p>{"结果：" + toast("提示")}</p>;';
    expect(collect(src), src, [["结果：{0}", "template", ['toast("提示")'], '"结果：" + toast("提示")', undefined]], [["提示", "unsupported-shape"]]);
  });
});

describe("11. positions that stay skipped (unsupported-shape)", () => {
  for (const [name, src, skips] of [
    ["array literal element in a JSX child", 'const a = <p>{["文"]}</p>;', [["文", "unsupported-shape"]]],
    ["return expression", 'function f() { return "文"; }', [["文", "unsupported-shape"]]],
    ["variable initializer", 'const s = ok ? "文" : "字";', [["文", "unsupported-shape"], ["字", "unsupported-shape"]]],
    ["call argument of a non-allowlisted call in a JSX child", 'const a = <p>{format(ok ? "文" : "字")}</p>;', [["文", "unsupported-shape"], ["字", "unsupported-shape"]]],
    ["assignment", 's = ok ? "文" : "字";', [["文", "unsupported-shape"], ["字", "unsupported-shape"]]],
    ["arrow body not itself in a slot", 'const f = () => (ok ? "文" : "字");', [["文", "unsupported-shape"], ["字", "unsupported-shape"]]],
    ["an object property inside a JSX child (not a PROP_KEYS slot without the scan)", 'const a = <p>{{ x: "文" }.x}</p>;', [["文", "unsupported-shape"]]],
  ]) {
    test(name, () => expect(collect(src), src, [], skips));
  }
});

describe("12. JSX inside a forwarded leaf is its own parent", () => {
  test('`{ok ? <Badge>已开启</Badge> : "无"}` => 已开启 jsx-text, 无 expr, nothing twice', () => {
    const src = jsx('{ok ? <Badge>已开启</Badge> : "无"}');
    expect(collect(src), src, [
      ["已开启", "jsx-text", [], "已开启", undefined],
      ["无", "expr", [], '"无"', undefined],
    ]);
  });
});

describe("zero forwarding forms in a JSX slot (was skipped before Task 6b)", () => {
  test('`{"文字"}` and {`文字`} as a JSX child, and `title={"中文"}`, are expr candidates', () => {
    for (const [src, slice] of [
      [jsx('{"文字"}'), '"文字"'],
      [jsx("{`文字`}"), "`文字`"],
      ['const a = <i title={"文字"} />;', '"文字"'],
    ]) {
      expect(collect(src), src, [["文字", "expr", [], slice, undefined]]);
    }
  });

  test("a template with ${} directly in a JSX child or display attribute is a template candidate", () => {
    const child = jsx("{`共${n}项`}");
    expect(collect(child), child, [["共{0}项", "template", ["n"], "`共${n}项`", undefined]]);
    const attr = "const a = <i title={`中文${n}`} />;";
    expect(collect(attr), attr, [["中文{0}", "template", ["n"], "`中文${n}`", undefined]]);
  });

  test("an existing position keeps its position: a direct ui-call / prop / attr string is not re-labelled expr", () => {
    const src = 'toast("保存"); const a = <i title="标题" />; export const X = { label: "名称" };';
    assert.deepEqual(run({ "a.tsx": src }).candidates.map((c) => [c.key, c.position]), [
      ["保存", "ui-call"],
      ["标题", "attr"],
      ["名称", "prop"],
    ]);
  });
});

describe("a JSX child {} that belongs to a sentence is not a slot: the run decides", () => {
  test('in a unit (`共 {ok ? "甲" : "乙"} 条`) the conditional is the unit arg; its leaves stay skipped', () => {
    const src = jsx('共 {ok ? "甲" : "乙"} 条');
    const r = collect(src);
    assert.deepEqual(r.candidates.map((c) => [c.key, c.position, c.args]), [["共 {0} 条", "jsx-text", ['ok ? "甲" : "乙"']]]);
    assert.deepEqual(skipsOf(r), [["甲", "unsupported-shape"], ["乙", "unsupported-shape"]]);
  });

  test('in a poisoned run (`共{ok ? <X /> : "文"}条`) the leaf is skipped with the run, never translated alone', () => {
    const src = jsx('共{ok ? <X /> : "文"}条');
    expect(collect(src), src, [], [["共", "unsupported-shape"], ["文", "unsupported-shape"], ["条", "unsupported-shape"]]);
  });

  test("inside an inline element of a unit (`共 <b>{ok ? \"甲\" : \"乙\"}</b> 条`) likewise", () => {
    const src = jsx('共 <b>{ok ? "甲" : "乙"}</b> 条');
    const r = collect(src);
    assert.deepEqual(keysOf(r), ["共 <0>{0}</0> 条"]);
    assert.deepEqual(skipsOf(r), [["甲", "unsupported-shape"], ["乙", "unsupported-shape"]]);
  });

  test("a run with no direct Han text leaves its {} a slot, beside an inline element", () => {
    const src = jsx('{ok ? "甲" : "乙"}<b>粗体</b>');
    expect(collect(src), src, [
      ["甲", "expr", [], '"甲"', undefined],
      ["乙", "expr", [], '"乙"', undefined],
      ["粗体", "jsx-text", [], "粗体", undefined],
    ]);
  });

  test("a spread child `{...x}` is no slot", () => {
    const src = jsx('{...(ok ? "甲" : "乙")}');
    expect(collect(src), src, [], [["甲", "unsupported-shape"], ["乙", "unsupported-shape"]]);
  });
});

describe("13. a mixed fixture: source order, disjoint, every Han literal accounted for", () => {
  const SRC = [
    "export function A({ ok, n, a, b, x, err }: P) {",
    '  toast.error(err || "保存失败");',
    '  const s = ok ? "文" : "字";',
    "  return (",
    '    <div title={ok ? "保存" : "取消"} data-x={ok ? "甲" : "乙"}>',
    '      <p>{ok ? "启动" : "停止"}</p>',
    '      <p>{"共 " + n + " 条"}</p>',
    '      <p>{a + b + "项"}</p>',
    '      <p>{"共 " + (ok ? "多" : "少") + " 条"}</p>',
    '      <p>{ok ? <Badge>已开启</Badge> : "无"}</p>',
    '      <p>{x === "运行" ? 1 : 2}</p>',
    '      <p>{format(ok ? "格" : "式")}</p>',
    "      <p>{ok ? `共 ${n} 条` : \"无数据\"}</p>",
    '      <p>说明 {ok ? "是" : "否"}</p>',
    "    </div>",
    "  );",
    "}",
  ].join("\n");
  const r = collect(SRC);

  test("exact candidates in source order", () => {
    assert.deepEqual(rows(r, SRC), [
      ["保存失败", "expr", [], '"保存失败"', "toast.error"],
      ["保存", "expr", [], '"保存"', undefined],
      ["取消", "expr", [], '"取消"', undefined],
      ["启动", "expr", [], '"启动"', undefined],
      ["停止", "expr", [], '"停止"', undefined],
      ["共 {0} 条", "template", ["n"], '"共 " + n + " 条"', undefined],
      ["{0}项", "template", ["a + b"], 'a + b + "项"', undefined],
      ["共 {0} 条", "template", ['(ok ? "多" : "少")'], '"共 " + (ok ? "多" : "少") + " 条"', undefined],
      ["已开启", "jsx-text", [], "已开启", undefined],
      ["无", "expr", [], '"无"', undefined],
      ["共 {0} 条", "template", ["n"], "`共 ${n} 条`", undefined],
      ["无数据", "expr", [], '"无数据"', undefined],
      ["说明 {0}", "jsx-text", ['ok ? "是" : "否"'], '说明 {ok ? "是" : "否"}', undefined],
    ]);
    assert.deepEqual(r.candidates.map((c) => c.start), [...r.candidates.map((c) => c.start)].sort((p, q) => p - q));
    assertDisjoint(r);
  });

  test("exact skips", () => {
    assert.deepEqual(
      r.skipped.map((s) => [s.line, s.text, s.reason]),
      [
        [3, "文", "unsupported-shape"],
        [3, "字", "unsupported-shape"],
        [5, "甲", "unsupported-shape"],
        [5, "乙", "unsupported-shape"],
        [9, "多", "unsupported-shape"],
        [9, "少", "unsupported-shape"],
        [11, "运行", "compared-value"],
        [12, "格", "unsupported-shape"],
        [12, "式", "unsupported-shape"],
        [14, "是", "unsupported-shape"],
        [14, "否", "unsupported-shape"],
      ],
    );
  });

  test("every Han literal is a candidate span or a skip, never neither; a candidate literal is never also skipped", () => {
    const sf = ts.createSourceFile("x.tsx", SRC, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    const han = /\p{Script=Han}/u;
    const literals = [];
    const walk = (node) => {
      if (ts.isStringLiteralLike(node) && han.test(node.text)) literals.push({ node, text: node.text });
      else if (ts.isTemplateExpression(node) && [node.head, ...node.templateSpans.map((s) => s.literal)].some((p) => han.test(p.text))) {
        literals.push({ node, text: SRC.slice(node.getStart(sf), node.end) });
      }
      ts.forEachChild(node, walk);
    };
    walk(sf);
    assert.equal(literals.length, 24);
    for (const { node, text } of literals) {
      const start = node.getStart(sf);
      const line = sf.getLineAndCharacterOfPosition(start).line + 1;
      const inCandidate = r.candidates.some((c) => c.start <= start && node.end <= c.end);
      const skipped = r.skipped.some((s) => s.line === line && s.text === text);
      assert.ok(inCandidate || skipped, `neither: ${text} (line ${line})`);
      // A literal is skipped only when it is not itself translated: inside a candidate it must sit in an arg.
      if (inCandidate && skipped) {
        const holder = r.candidates.find((c) => c.start <= start && node.end <= c.end);
        assert.ok(holder.args.some((arg) => arg.includes(SRC.slice(start, node.end))), `both: ${text} (line ${line})`);
      }
    }
  });
});

describe("14. offsets: astral characters and CRLF before a chain", () => {
  test("the chain span and line are exact after astral characters and CRLF line breaks", () => {
    const src = 'const e = "😀𠮷";\r\nconst a = (\r\n  <p>\r\n    {"𠮷共 " + n + " 条😀"}\r\n  </p>\r\n);';
    const r = collect(src);
    assert.deepEqual(rows(r, src), [["𠮷共 {0} 条😀", "template", ["n"], '"𠮷共 " + n + " 条😀"', undefined]]);
    assert.equal(r.candidates[0].line, 4);
    assert.equal(r.candidates[0].context, '{"𠮷共 " + n + " 条😀"}');
    assert.deepEqual(skipsOf(r), [["😀𠮷", "unsupported-shape"]]);
  });

  test("an expr leaf after astral characters and CRLF", () => {
    const src = 'const e = "😀";\r\nconst a = <p>{ok ? "𠮷启动" : "停止"}</p>;';
    const r = collect(src);
    assert.deepEqual(rows(r, src), [
      ["𠮷启动", "expr", [], '"𠮷启动"', undefined],
      ["停止", "expr", [], '"停止"', undefined],
    ]);
    assert.deepEqual(r.candidates.map((c) => c.line), [2, 2]);
  });
});

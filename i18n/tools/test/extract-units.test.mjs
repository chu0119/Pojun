import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { collectFile, collectSources } from "../src/extract/collect.mjs";
import { placeholders } from "../src/key.mjs";

// Task 6: interpolation ({0}) and single-level inline elements (<0>…</0>). T9 rewrites the source by replacing
// [start,end) of each candidate with the translated key, putting back args[i] for {i} and the element opened by
// tags[n] for <n>…</n>. So every candidate must be self-sufficient: key, args, tags and span must agree exactly.

const collect = (source, file = "x.tsx") => collectFile(file, source);
const run = (files) => collectSources(new Map(Object.entries(files)));
const keysOf = (r) => r.candidates.map((c) => c.key);
const skipsOf = (r) => r.skipped.map((s) => [s.text, s.reason]);

/**
 * The key must parse back into exactly the args and tags the candidate carries: {0}..{n-1} in order (one per arg,
 * repeats allowed in source order) and <n>..</n> pairs numbered 0.. in order. A stray or missing placeholder fails.
 */
function assertRoundTrip(c) {
  const ph = placeholders(c.key);
  assert.deepEqual(ph.filter((p) => p.startsWith("{")), c.args.map((_, i) => `{${i}}`), `args of ${c.key}`);
  const tags = c.tags ?? [];
  assert.deepEqual(ph.filter((p) => /^<\d/.test(p)), tags.map((_, n) => `<${n}>`), `open tags of ${c.key}`);
  assert.deepEqual(ph.filter((p) => p.startsWith("</")), tags.map((_, n) => `</${n}>`), `close tags of ${c.key}`);
}

/** One candidate expected: exact key / position / args / tags and the source text its span covers. */
function only(r, src, { key, position, args, tags, slice, callee }) {
  assert.equal(r.candidates.length, 1, JSON.stringify(keysOf(r)));
  const [c] = r.candidates;
  assert.equal(c.key, key);
  assert.equal(c.position, position);
  assert.deepEqual(c.args, args);
  if (tags === undefined) assert.ok(!("tags" in c), `${key}: no tags expected`);
  else assert.deepEqual(c.tags, tags);
  if (callee === undefined) assert.ok(!("callee" in c), `${key}: no callee expected`);
  else assert.equal(c.callee, callee);
  assert.equal(src.slice(c.start, c.end), slice);
  assertRoundTrip(c);
  return c;
}

/** No two candidates may overlap: T9 replaces each span independently. */
function assertDisjoint(r) {
  const sorted = [...r.candidates].sort((a, b) => a.start - b.start);
  for (let i = 1; i < sorted.length; i++) {
    assert.ok(sorted[i - 1].end <= sorted[i].start, `${sorted[i - 1].key} overlaps ${sorted[i].key}`);
  }
}

describe("brief: the five mandatory cases", () => {
  test("`已更新到 ${last.to}` => key `已更新到 {0}`, args [\"last.to\"]", () => {
    const src = "toast.success(`已更新到 ${last.to}`);";
    only(collect(src), src, {
      key: "已更新到 {0}",
      position: "template",
      args: ["last.to"],
      slice: "`已更新到 ${last.to}`",
      callee: "toast.success",
    });
  });

  test("`上次更新 ${a} → ${b}：${c}` => three placeholders in source order", () => {
    const src = "toast(`上次更新 ${a} → ${b}：${c}`);";
    only(collect(src), src, {
      key: "上次更新 {0} → {1}：{2}",
      position: "template",
      args: ["a", "b", "c"],
      slice: "`上次更新 ${a} → ${b}：${c}`",
      callee: "toast",
    });
  });

  test("JSX `共 <b>{n}</b> 条` => key `共 <0>{0}</0> 条`, args [\"n\"], tags [\"<b>\"]", () => {
    const src = "const a = <p>共 <b>{n}</b> 条</p>;";
    const r = collect(src);
    const c = only(r, src, { key: "共 <0>{0}</0> 条", position: "jsx-text", args: ["n"], tags: ["<b>"], slice: "共 <b>{n}</b> 条" });
    assert.deepEqual({ line: c.line, context: c.context, file: c.file }, { line: 1, context: src, file: "x.tsx" });
    assert.deepEqual(r.skipped, []);
  });

  test("two-level `<p>点击<a><b>这</b>里</a></p>` => inline-elements, and no candidate for any of its texts", () => {
    const r = collect("const a = <p>点击<a><b>这</b>里</a></p>;");
    assert.deepEqual(r.candidates, []);
    assert.deepEqual(skipsOf(r), [["点击", "inline-elements"], ["这", "inline-elements"], ["里", "inline-elements"]]);
  });

  test("`${x}` (no Han) => nothing at all, not even a skip", () => {
    assert.deepEqual(collect("toast(`${x}`);"), { candidates: [], skipped: [] });
    assert.deepEqual(collect("toast(`abc ${x} def`);"), { candidates: [], skipped: [] });
  });
});

describe("JSX units: which runs become one candidate", () => {
  test("`<p>已更新到 {v}</p>` is one unit with an arg and no tags", () => {
    const src = "const a = <p>已更新到 {v}</p>;";
    only(collect(src), src, { key: "已更新到 {0}", position: "jsx-text", args: ["v"], tags: [], slice: "已更新到 {v}" });
  });

  test("a lone text stays a plain jsx-text candidate: no tags, no args, the trimmed core", () => {
    const src = "const a = <p> 你好 </p>;";
    only(collect(src), src, { key: "你好", position: "jsx-text", args: [], slice: "你好" });
  });

  test("a self-closing element is a boundary: `点击<Icon/>保存` is two independent candidates", () => {
    const src = "const a = <p>点击<Icon />保存</p>;";
    const r = collect(src);
    assert.deepEqual(r.candidates.map((c) => [c.key, c.position, src.slice(c.start, c.end), "tags" in c]), [
      ["点击", "jsx-text", "点击", false],
      ["保存", "jsx-text", "保存", false],
    ]);
    assert.deepEqual(r.skipped, []);
  });

  test("a boundary splits units too: each side is encoded on its own", () => {
    const src = "const a = <p>共 {n} 条<br />第 {p} 页</p>;";
    const r = collect(src);
    assert.deepEqual(r.candidates.map((c) => [c.key, c.args, src.slice(c.start, c.end)]), [
      ["共 {0} 条", ["n"], "共 {n} 条"],
      ["第 {0} 页", ["p"], "第 {p} 页"],
    ]);
    r.candidates.forEach(assertRoundTrip);
  });

  test("a run without direct Han text is not a unit: `<p><b>标题：</b>{desc}</p>` yields only the inner text", () => {
    const src = "const a = <p><b>标题：</b>{desc}</p>;";
    const r = collect(src);
    only(r, src, { key: "标题：", position: "jsx-text", args: [], slice: "标题：" });
    assert.deepEqual(r.skipped, []);
  });

  test("its inline element is then an ordinary parent: `<p><b>{n}项</b></p>` yields the unit `{0}项`", () => {
    const src = "const a = <p><b>{n}项</b></p>;";
    only(collect(src), src, { key: "{0}项", position: "jsx-text", args: ["n"], tags: [], slice: "{n}项" });
  });

  test("the old R2 boundary `<p>前缀<b>粗体</b>后缀</p>` is now one unit (the inner text is not separate)", () => {
    const src = "const a = <p>前缀<b>粗体</b>后缀</p>;";
    const r = collect(src);
    only(r, src, { key: "前缀<0>粗体</0>后缀", position: "jsx-text", args: [], tags: ["<b>"], slice: "前缀<b>粗体</b>后缀" });
    assert.deepEqual(r.skipped, []);
  });

  test("tags are the full opening tag source; expressions are counted across inline elements in document order", () => {
    const src = 'const a = <p>{a}见<A.B x={1}>{b}文档</A.B>和<b className="x">{c}</b>{d}</p>;';
    only(collect(src), src, {
      key: "{0}见<0>{1}文档</0>和<1>{2}</1>{3}",
      position: "jsx-text",
      args: ["a", "b", "c", "d"],
      tags: ["<A.B x={1}>", '<b className="x">'],
      slice: '{a}见<A.B x={1}>{b}文档</A.B>和<b className="x">{c}</b>{d}',
    });
  });

  test("args are the expression source inside the braces, trimmed; a repeated expression is repeated", () => {
    const src = "const a = <p>{ n }个，共{n}个，{items.length > 0 ? fmt(n) : \"-\"}</p>;";
    only(collect(src), src, {
      key: "{0}个，共{1}个，{2}",
      position: "jsx-text",
      args: ["n", "n", 'items.length > 0 ? fmt(n) : "-"'],
      tags: [],
      slice: src.slice(src.indexOf("{ n }"), src.lastIndexOf("}</p>") + 1),
    });
  });

  test("a fragment parent counts like an element", () => {
    const src = "const a = <>共 {n} 条</>;";
    only(collect(src), src, { key: "共 {0} 条", position: "jsx-text", args: ["n"], tags: [], slice: "共 {n} 条" });
  });

  test("empty `{}` and comment-only `{/* */}` are not members: a text with only a comment beside it is a lone text", () => {
    const src = "const a = <p>你好{/* 备注 */}</p>;";
    only(collect(src), src, { key: "你好", position: "jsx-text", args: [], slice: "你好" });
    // Inside a unit they contribute nothing to the key and take no placeholder number.
    const src2 = "const a = <p>共{/* x */}{n}{}条</p>;";
    only(collect(src2), src2, { key: "共{0}条", position: "jsx-text", args: ["n"], tags: [], slice: "共{/* x */}{n}{}条" });
  });

  test("two texts separated only by an ignored comment stay two lone candidates (no unit without a non-text member)", () => {
    const src = "const a = <p>你好{/* x */}世界</p>;";
    const r = collect(src);
    assert.deepEqual(r.candidates.map((c) => [c.key, src.slice(c.start, c.end), "tags" in c]), [
      ["你好", "你好", false],
      ["世界", "世界", false],
    ]);
  });

  test("units inside JSX nested in an expression are found once", () => {
    const src = "const a = <Foo render={() => <b>共 {n} 条</b>} />;";
    const r = collect(src);
    assert.deepEqual(keysOf(r), ["共 {0} 条"]);
    assert.deepEqual(r.skipped, []);
  });
});

describe("JSX units: whitespace follows React", () => {
  test("multi-line text between {expr}s: newline-only whitespace is dropped, same-line spaces kept", () => {
    const src = ["const a = (", "  <p>", "    共有 {total} 项，", "    已选 {n} 项", "    {suffix}", "  </p>", ");"].join("\n");
    const c = only(collect(src), src, {
      key: "共有 {0} 项， 已选 {1} 项{2}",
      position: "jsx-text",
      args: ["total", "n", "suffix"],
      tags: [],
      slice: "共有 {total} 项，\n    已选 {n} 项\n    {suffix}",
    });
    assert.equal(c.line, 3);
    assert.equal(c.context, "共有 {total} 项，");
  });

  test("whitespace with a newline between two expressions contributes nothing; on one line it is a space", () => {
    const multi = "const a = (\n  <p>\n    {a}\n    {b}名\n  </p>\n);";
    only(collect(multi), multi, { key: "{0}{1}名", position: "jsx-text", args: ["a", "b"], tags: [], slice: "{a}\n    {b}名" });
    const same = "const a = <p>{a} {b}名</p>;";
    only(collect(same), same, { key: "{0} {1}名", position: "jsx-text", args: ["a", "b"], tags: [], slice: "{a} {b}名" });
  });

  test('`{" "}` is a space in the key, not an arg', () => {
    const src = 'const a = <p>共{" "}<b>{n}</b>{" "}条</p>;';
    only(collect(src), src, { key: "共 <0>{0}</0> 条", position: "jsx-text", args: ["n"], tags: ["<b>"], slice: '共{" "}<b>{n}</b>{" "}条' });
  });

  test('the multi-line `{" "}` idiom before a link', () => {
    const src = ["const a = (", "  <p>", "    请先", '    {" "}', '    <a href="/login">登录</a>', "  </p>", ");"].join("\n");
    only(collect(src), src, {
      key: "请先 <0>登录</0>",
      position: "jsx-text",
      args: [],
      tags: ['<a href="/login">'],
      slice: '请先\n    {" "}\n    <a href="/login">登录</a>',
    });
  });

  // Controller correction: a `{" "}` at the edge of a run is surrounding whitespace, not part of the unit, so the key
  // never starts or ends with a space T9 would have to write back as `{" "}` (and a translator might trim).
  test('a leading `{" "}` stays outside the span and the key', () => {
    const src = 'const a = <p>{" "}已更新到 {v}</p>;';
    const c = only(collect(src), src, { key: "已更新到 {0}", position: "jsx-text", args: ["v"], tags: [], slice: "已更新到 {v}" });
    assert.equal(c.start, src.indexOf("已更新到"));
    assert.ok(src.slice(0, c.start).endsWith('{" "}'), "the leading {\" \"} is before the span");
  });

  test('a trailing `{" "}` stays outside the span and the key', () => {
    const src = 'const a = <p>共 <b>{n}</b> 条{" "}</p>;';
    const c = only(collect(src), src, { key: "共 <0>{0}</0> 条", position: "jsx-text", args: ["n"], tags: ["<b>"], slice: "共 <b>{n}</b> 条" });
    assert.equal(c.end, src.indexOf('{" "}</p>'));
  });

  test('leading and trailing `{" "}` (and `{\' \'}`, multi-line) are both trimmed; interior ones stay spaces', () => {
    const src = ["const a = (", "  <p>", '    {" "}', '    共{" "}{n}{" "}条', "    {' '}", "  </p>", ");"].join("\n");
    const c = only(collect(src), src, { key: "共 {0} 条", position: "jsx-text", args: ["n"], tags: [], slice: '共{" "}{n}{" "}条' });
    assert.equal(c.start, src.indexOf("共"));
    assert.equal(c.end, src.indexOf("条") + 1);
    assert.equal(c.line, 4);
  });

  test('a run that is only an edge `{" "}` plus text is no unit: the text is a plain lone candidate', () => {
    for (const src of ['const a = <p>{" "}已更新到</p>;', 'const a = <p>已更新到{" "}</p>;', 'const a = (\n  <span>\n    {" "}\n    容器镜像里的工具是构建时固化的。\n  </span>\n);']) {
      const r = collect(src);
      assert.equal(r.candidates.length, 1, src);
      const [c] = r.candidates;
      assert.equal(c.position, "jsx-text", src);
      assert.ok(!("tags" in c), `${src}: a lone text, not a unit`);
      assert.deepEqual(c.args, [], src);
      assert.equal(src.slice(c.start, c.end), c.key, src);
      assert.ok(!/^\s|\s$/.test(c.key), src);
    }
  });

  test("whitespace at the run's edges stays outside the span, and outside the key", () => {
    const src = "const a = <p>  共 {n} 条  </p>;";
    only(collect(src), src, { key: "共 {0} 条", position: "jsx-text", args: ["n"], tags: [], slice: "共 {n} 条" });
  });

  test("text inside an inline element keeps its same-line spaces", () => {
    const src = "const a = <p>共<b> {n} </b>条</p>;";
    only(collect(src), src, { key: "共<0> {0} </0>条", position: "jsx-text", args: ["n"], tags: ["<b>"], slice: "共<b> {n} </b>条" });
  });
});

describe("JSX units: poison skips the whole run, never part of it", () => {
  test("depth 2: an inline element holding another element (even self-closing) => inline-elements", () => {
    const r = collect("const a = <p>保存<b><Icon />文件</b>成功</p>;");
    assert.deepEqual(r.candidates, []);
    assert.deepEqual(skipsOf(r), [["保存", "inline-elements"], ["文件", "inline-elements"], ["成功", "inline-elements"]]);
  });

  test("Han in an inline element's attribute => inline-elements (a non-display attribute: nothing emitted at all)", () => {
    const r = collect('const a = <p>共<b data-x="数量">{n}</b>条</p>;');
    assert.deepEqual(r.candidates, []);
    assert.deepEqual(skipsOf(r), [["共", "inline-elements"], ["数量", "unsupported-shape"], ["条", "inline-elements"]]);
  });

  test("a display attribute on a poisoned inline element is still its own attr candidate (only the run's text is held back)", () => {
    const src = 'const a = <p>共<b title="数量">{n}</b>条</p>;';
    const r = collect(src);
    assert.deepEqual(r.candidates.map((c) => [c.key, c.position, src.slice(c.start, c.end)]), [["数量", "attr", '"数量"']]);
    assert.deepEqual(skipsOf(r), [["共", "inline-elements"], ["条", "inline-elements"]]);
  });

  test("an expression holding JSX (`{cond && <B/>}`, a .map, a ternary) => unsupported-shape for the run's own text", () => {
    // Controller ruling (fix round 1): JSX INSIDE the expression is its own parent, analyzed independently; only the
    // run's direct text (and text beneath its inline elements) is poisoned.
    for (const [expr, inner, keys] of [
      ["{ok && <B />}", [], []],
      ["{ok && <B>是</B>}", [], ["是"]],
      ["{list.map((x) => <li key={x}>第{x}项</li>)}", [], ["第{0}项"]],
      ['{ok ? <X /> : "文"}', [["文", "unsupported-shape"]], []],
    ]) {
      const r = collect(`const a = <p>共${expr}条</p>;`);
      assert.deepEqual(keysOf(r), keys, expr);
      assert.deepEqual(skipsOf(r), [["共", "unsupported-shape"], ...inner, ["条", "unsupported-shape"]], expr);
    }
  });

  test("JSX inside a poisoned run's expression is an ordinary parent: `说明 {cond && <Badge>已开启</Badge>}`", () => {
    const src = "const a = <div>说明 {cond && <Badge>已开启</Badge>}</div>;";
    const r = collect(src);
    assert.deepEqual(r.candidates.map((c) => [c.key, c.position, src.slice(c.start, c.end), "tags" in c]), [["已开启", "jsx-text", "已开启", false]]);
    assert.deepEqual(skipsOf(r), [["说明", "unsupported-shape"]]);
  });

  test("a .map callback's unit inside a poisoned run is found once, not also skipped", () => {
    const src = "const a = <ul>列表：{list.map((i) => <li key={i}>未命名 {i}</li>)}</ul>;";
    const r = collect(src);
    assert.deepEqual(r.candidates.map((c) => [c.key, c.args, src.slice(c.start, c.end)]), [["未命名 {0}", ["i"], "未命名 {i}"]]);
    assert.deepEqual(skipsOf(r), [["列表：", "unsupported-shape"]]);
  });

  test("text beneath a poisoned run's inline ELEMENTS is still skipped, including JSX inside the element's expressions", () => {
    const r = collect("const a = <p>共<b>{ok && <i>文</i>}</b>{x && <B />}条</p>;");
    assert.deepEqual(r.candidates, []);
    assert.deepEqual(skipsOf(r), [["共", "inline-elements"], ["文", "inline-elements"], ["条", "inline-elements"]]);
  });

  test("a spread child `{...x}` => unsupported-shape", () => {
    const r = collect("const a = <p>共{...items}条</p>;");
    assert.deepEqual(r.candidates, []);
    assert.deepEqual(skipsOf(r), [["共", "unsupported-shape"], ["条", "unsupported-shape"]]);
  });

  test("a fragment inside a Han run => unsupported-shape (not an inline element we can tag)", () => {
    const r = collect("const a = <p>共<>{n}</>条</p>;");
    assert.deepEqual(r.candidates, []);
    assert.deepEqual(skipsOf(r), [["共", "unsupported-shape"], ["条", "unsupported-shape"]]);
  });

  test("an entity anywhere in the run (direct or inside an inline element) => unsupported-shape", () => {
    const direct = collect("const a = <p>共&nbsp;{n}条</p>;");
    assert.deepEqual(direct.candidates, []);
    assert.deepEqual(skipsOf(direct), [["共&nbsp;", "unsupported-shape"], ["条", "unsupported-shape"]]);
    const inner = collect("const a = <p>共<b>&amp;{n}</b>条</p>;");
    assert.deepEqual(inner.candidates, []);
    assert.deepEqual(skipsOf(inner), [["共", "unsupported-shape"], ["条", "unsupported-shape"]]);
  });

  test("poison is per run: the other side of a boundary is unaffected", () => {
    const src = "const a = <p>共{ok && <B />}条<Icon />保存</p>;";
    const r = collect(src);
    assert.deepEqual(keysOf(r), ["保存"]);
    assert.deepEqual(skipsOf(r), [["共", "unsupported-shape"], ["条", "unsupported-shape"]]);
  });

  test("a run without direct Han text is never poisoned: its elements are ordinary parents", () => {
    const src = "const a = <p>{ok && <B />}<b>标题</b></p>;";
    assert.deepEqual(keysOf(collect(src)), ["标题"]);
  });
});

describe("line comments in an expression (review fix round 1)", () => {
  // `{n // 数量\n}`: rewritten as `{n // 数量}` the comment would swallow the closing brace. Default-deny.
  test("a JSX unit whose {expr} holds a // line comment is skipped as unsupported-shape, nothing emitted", () => {
    for (const src of [
      "const a = <p>共 {n // 数量\n} 条</p>;",
      "const a = <p>共 {fmt(\n  n, // 数量\n)} 条</p>;",
      "const a = <p>共 {n\n  // 数量\n} 条</p>;",
      "const a = <p>共 <b>{n // 数量\n}</b> 条</p>;",
    ]) {
      const r = collect(src);
      assert.deepEqual(r.candidates, [], src);
      assert.deepEqual(skipsOf(r), [["共", "unsupported-shape"], ["条", "unsupported-shape"]], src);
    }
  });

  test("a template whose ${expr} holds a // line comment is one unsupported-shape skip", () => {
    const src = "toast(`共 ${n // 数量\n} 条`);";
    const r = collect(src);
    assert.deepEqual(r.candidates, []);
    assert.deepEqual(skipsOf(r), [[src.slice(6, -2), "unsupported-shape"]]);
  });

  test("`//` inside a string, a regex or a block comment is not a line comment: still candidates", () => {
    const jsx = 'const a = <p>链接 {fmt("http://x")} 与 {s.replace(/\\/\\//g, "")}{/* a // b */}{n /* c // d */}</p>;';
    const r = collect(jsx);
    assert.deepEqual(r.candidates.map((c) => [c.key, c.args]), [["链接 {0} 与 {1}{2}", ['fmt("http://x")', 's.replace(/\\/\\//g, "")', "n /* c // d */"]]]);
    const tpl = "toast(`链接 ${fmt(\"http://x\")} 与 ${n /* c // d */}`);";
    assert.deepEqual(collect(tpl).candidates.map((c) => [c.key, c.args]), [["链接 {0} 与 {1}", ['fmt("http://x")', "n /* c // d */"]]]);
  });
});

describe("templates with ${} (position template)", () => {
  test("Error and new Error: callee Error, span is the whole template", () => {
    for (const src of ["throw new Error(`上传失败：${e.message}`);", "throw Error(`上传失败：${e.message}`);"]) {
      only(collect(src), src, { key: "上传失败：{0}", position: "template", args: ["e.message"], slice: "`上传失败：${e.message}`", callee: "Error" });
    }
  });

  test("confirm string form, and the confirm({ title }) property", () => {
    const a = "confirm(`删除 ${n} 项？`);";
    only(collect(a), a, { key: "删除 {0} 项？", position: "template", args: ["n"], slice: "`删除 ${n} 项？`", callee: "confirm" });
    const b = "confirm({ title: `删除${n}项？` });";
    only(collect(b), b, { key: "删除{0}项？", position: "template", args: ["n"], slice: "`删除${n}项？`", callee: "confirm" });
  });

  test("prop value (with the project scan): template, no callee; without the scan it stays unsupported-shape", () => {
    const src = "export const X = { hint: `保存${n}个` };";
    const r = run({ "a.tsx": src });
    only(r, src, { key: "保存{0}个", position: "template", args: ["n"], slice: "`保存${n}个`" });
    assert.deepEqual(skipsOf(collect(src)), [["`保存${n}个`", "unsupported-shape"]]);
  });

  test("a repeated expression is repeated: one arg per placeholder, no deduplication", () => {
    const src = "toast(`${n} 个，共 ${n} 个`);";
    only(collect(src), src, { key: "{0} 个，共 {1} 个", position: "template", args: ["n", "n"], slice: "`${n} 个，共 ${n} 个`", callee: "toast" });
  });

  test("args are the source inside ${ }, trimmed (comments kept); static whitespace is significant (no collapsing)", () => {
    const src = "toast(`共 ${ /* 数 */ items.length }项\n  第二行  ${x}`);";
    only(collect(src), src, {
      key: "共 {0}项\n  第二行  {1}",
      position: "template",
      args: ["/* 数 */ items.length", "x"],
      slice: src.slice(src.indexOf("`"), src.lastIndexOf("`") + 1),
      callee: "toast",
    });
  });

  test("the key is cooked: escapes in static parts are decoded", () => {
    const src = "toast(`第一行\\n共${n}项`);";
    only(collect(src), src, { key: "第一行\n共{0}项", position: "template", args: ["n"], slice: "`第一行\\n共${n}项`", callee: "toast" });
  });

  test("static text that already looks like a placeholder or tag => unsupported-shape (the key would be ambiguous)", () => {
    for (const literal of ["`第{0}项${x}`", "`<0>中${x}`", "`中${x}</1>`"]) {
      const r = collect(`toast(${literal});`);
      assert.deepEqual(r.candidates, [], literal);
      assert.deepEqual(skipsOf(r), [[literal, "unsupported-shape"]], literal);
    }
    // Braces or angle brackets that are not placeholder-shaped are fine.
    assert.deepEqual(keysOf(collect("toast(`{a} <b> 中${x}`);")), ["{a} <b> 中{0}"]);
  });

  // Task 6b: a display attribute's `{}` and a JSX child `{}` are display slots, so a template there is a candidate.
  test("in a display attribute or a JSX child {} a template is a candidate; outside any position it stays unsupported-shape", () => {
    for (const [src, key] of [["const a = <i title={`中文${n}`} />;", "中文{0}"], ["const a = <p>{`共${n}项`}</p>;", "共{0}项"]]) {
      const r = collect(src);
      assert.deepEqual(r.candidates.map((c) => [c.key, c.position, c.args]), [[key, "template", ["n"]]], src);
      assert.deepEqual(r.skipped, [], src);
    }
    for (const src of ["const a = <i data-x={`中文${n}`} />;", "console.log(`调试${x}`);"]) {
      const r = collect(src);
      assert.deepEqual(r.candidates, [], src);
      assert.deepEqual(r.skipped.map((s) => s.reason), ["unsupported-shape"], src);
    }
  });

  test("a template is never both a candidate and a skip; Han nested in a substitution reports itself", () => {
    const src = 'toast.error(`${ok ? "成功" : "失败"}了`);';
    const r = collect(src);
    only(r, src, { key: "{0}了", position: "template", args: ['ok ? "成功" : "失败"'], slice: src.slice(12, -2), callee: "toast.error" });
    assert.deepEqual(skipsOf(r), [["成功", "unsupported-shape"], ["失败", "unsupported-shape"]]);
  });
});

describe("templates: the compared-value guard (Error only, substring)", () => {
  const ERR = "export function f(id: string) { throw new Error(`请求失败：归档不存在，${id}`); }";

  test("an Error template that contains a substring needle from another file is a compared-value skip", () => {
    const r = run({ "a.ts": ERR, "b.ts": 'export const g = (e: Error) => e.message.includes("归档不存在");' });
    assert.deepEqual(r.candidates, []);
    assert.deepEqual(
      r.skipped.filter((s) => s.file === "a.ts").map((s) => [s.text, s.reason]),
      [["`请求失败：归档不存在，${id}`", "compared-value"]],
    );
  });

  test("the same template without the needle is a candidate (the guard is not a blanket ban)", () => {
    const r = run({ "a.ts": ERR, "b.ts": 'export const g = (e: Error) => e.message.includes("别的");' });
    assert.deepEqual(r.candidates.map((c) => [c.key, c.position, c.callee]), [["请求失败：归档不存在，{0}", "template", "Error"]]);
  });

  test("toast templates and prop templates are not guarded", () => {
    const files = {
      "a.tsx": "toast.error(`归档不存在：${id}`); export const X = { label: `归档不存在${n}` };",
      "b.ts": 'e.message.includes("归档不存在"); s === "归档不存在{0}";',
    };
    assert.deepEqual(run(files).candidates.map((c) => [c.key, c.position]), [
      ["归档不存在：{0}", "template"],
      ["归档不存在{0}", "template"],
    ]);
  });
});

describe("no overlapping candidates (R33)", () => {
  test("a ui-call candidate inside a unit's {expr} is demoted to an inline-elements skip", () => {
    const src = 'const a = <p>已复制{toast("提示")}</p>;';
    const r = collect(src);
    only(r, src, { key: "已复制{0}", position: "jsx-text", args: ['toast("提示")'], tags: [], slice: '已复制{toast("提示")}' });
    assert.deepEqual(skipsOf(r), [["提示", "inline-elements"]]);
  });

  test("a candidate inside a template's ${} is demoted to an unsupported-shape skip, nested templates too", () => {
    const src = 'toast(`失败：${confirm("确定？")}`);';
    const r = collect(src);
    only(r, src, { key: "失败：{0}", position: "template", args: ['confirm("确定？")'], slice: src.slice(6, -2), callee: "toast" });
    assert.deepEqual(skipsOf(r), [["确定？", "unsupported-shape"]]);

    const nested = "toast(`外层${new Error(`内层${x}`).message}`);";
    const r2 = collect(nested);
    assert.deepEqual(keysOf(r2), ["外层{0}"]);
    assert.deepEqual(skipsOf(r2), [["`内层${x}`", "unsupported-shape"]]);
  });

  test("the reason is that of the INNERMOST container: a confirm in a template in a unit, a template in a unit", () => {
    const src = 'const a = <p>共{toast(`第${confirm("确定？")}页`)}</p>;';
    const r = collect(src);
    assert.deepEqual(keysOf(r), ["共{0}"]);
    assert.deepEqual(skipsOf(r), [
      ['`第${confirm("确定？")}页`', "inline-elements"], // the template sits directly in the unit
      ["确定？", "unsupported-shape"], // the confirm sits in the template, itself in the unit
    ]);
  });

  test("a prop candidate inside a unit is demoted too (with the project scan)", () => {
    const src = 'export const A = () => <p>标签：{fmt({ label: "名称" })}</p>;';
    const r = run({ "a.tsx": src });
    assert.deepEqual(keysOf(r), ["标签：{0}"]);
    assert.deepEqual(skipsOf(r), [["名称", "inline-elements"]]);
  });

  test("candidates of a busy file are pairwise disjoint and in source order", () => {
    const src = [
      "export function A({ n, v }: { n: number; v: string }) {",
      '  toast.error(`失败：${confirm("确定？")}`);',
      "  return (",
      '    <div title="标题">',
      "      共 <b>{n}</b> 条{toast(`第${n}页`)}",
      "      <Icon />",
      "      <p>已更新到 {v}</p>",
      "      <span>点击<a><b>这</b>里</a></span>",
      "    </div>",
      "  );",
      "}",
    ].join("\n");
    const r = collect(src);
    assertDisjoint(r);
    assert.deepEqual(r.candidates.map((c) => c.start), [...r.candidates.map((c) => c.start)].sort((a, b) => a - b));
    assert.deepEqual(keysOf(r), ["失败：{0}", "标题", "共 <0>{0}</0> 条{1}", "已更新到 {0}"]);
    assert.deepEqual(skipsOf(r), [
      ["确定？", "unsupported-shape"],
      ["`第${n}页`", "inline-elements"],
      ["点击", "inline-elements"],
      ["这", "inline-elements"],
      ["里", "inline-elements"],
    ]);
    assert.deepEqual(r.skipped.map((s) => s.line), [2, 5, 8, 8, 8]);
    r.candidates.forEach(assertRoundTrip);
  });
});

describe("offsets: UTF-16, CRLF", () => {
  test("astral characters (emoji, CJK Ext. B) before and inside a unit do not shift the span", () => {
    const src = 'const e = "😀𠮷";\nconst a = <p>😀 共 <b>{n}</b> 𠮷条</p>;';
    const r = collect(src);
    const [c] = r.candidates;
    assert.equal(r.candidates.length, 1);
    assert.equal(src.slice(c.start, c.end), "😀 共 <b>{n}</b> 𠮷条");
    assert.equal(c.key, "😀 共 <0>{0}</0> 𠮷条");
    assert.equal(c.line, 2);
    assert.deepEqual(skipsOf(r), [["😀𠮷", "unsupported-shape"]]);
  });

  test("CRLF: line breaks inside a unit collapse like LF, no \\r leaks into key or context", () => {
    const src = "const e = `😀`;\r\nconst a = (\r\n  <p>\r\n    共\r\n    {n}\r\n    条 <b>{m}</b>\r\n  </p>\r\n);";
    const r = collect(src);
    const c = only(r, src, { key: "共{0}条 <0>{1}</0>", position: "jsx-text", args: ["n", "m"], tags: ["<b>"], slice: "共\r\n    {n}\r\n    条 <b>{m}</b>" });
    assert.equal(c.line, 4);
    assert.equal(c.context, "共");
    assert.ok(!c.key.includes("\r"));
  });

  test("CRLF inside a template is kept as written in the cooked key (template text is not collapsed)", () => {
    const src = "toast(`第一行\r\n第二行${x}`);";
    // ECMAScript normalizes CR LF in template literals to LF in the cooked value.
    only(collect(src), src, { key: "第一行\n第二行{0}", position: "template", args: ["x"], slice: src.slice(6, -2), callee: "toast" });
  });
});

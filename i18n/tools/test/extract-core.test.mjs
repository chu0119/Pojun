import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { collectFile } from "../src/extract/collect.mjs";
import { DISPLAY_ATTRS, UI_CALLS, GUARDED_CALLEES } from "../src/extract/positions.mjs";

const collect = (source, file = "x.tsx") => collectFile(file, source);
const keysOf = (r) => r.candidates.map((c) => c.key);
const skipsOf = (r) => r.skipped.map((s) => [s.text, s.reason]);
// What the literal looks like in the source, for `source.slice(start, end)` equality checks.
const spans = (source, r) => r.candidates.map((c) => source.slice(c.start, c.end));

describe("fixture core.tsx (the T4 acceptance fixture)", () => {
  const source = readFileSync(new URL("./fixtures/core.tsx", import.meta.url), "utf8");
  const r = collectFile("core.tsx", source);
  const at = (literal) => source.indexOf(literal);

  test("candidates are exactly the three display strings and the T6 unit, in source order, with exact positions", () => {
    const expected = [
      ["搜索任务", '"搜索任务"', "attr", 4, '  return <input placeholder="搜索任务" />;', undefined],
      ["上传失败", '"上传失败"', "ui-call", 8, '  toast.error("上传失败");', "toast.error"],
      ["确认删除？", '"确认删除？"', "ui-call", 12, '  return confirm({ title: "确认删除？" });', "confirm"],
    ].map(([key, literal, position, line, context, callee]) => ({
      key,
      file: "core.tsx",
      line,
      position,
      start: at(literal),
      end: at(literal) + literal.length, // spans the quotes
      args: [],
      context: context.trim(),
      ...(callee && { callee }), // only ui-call candidates carry a callee
    }));
    // T6: the mixed run is one unit. Its span is the run without surrounding whitespace; args/tags rebuild it.
    const unit = "已更新到 {v}";
    expected.push({
      key: "已更新到 {0}",
      file: "core.tsx",
      line: 16,
      position: "jsx-text",
      start: at(unit),
      end: at(unit) + unit.length,
      args: ["v"],
      tags: [],
      context: "return <p>已更新到 {v}</p>;",
    });
    assert.deepEqual(r.candidates, expected);
    assert.deepEqual(spans(source, r), ['"搜索任务"', '"上传失败"', '"确认删除？"', unit]);
  });

  test("skipped lists the compared value and the object key; comments yield nothing", () => {
    assert.deepEqual(
      r.skipped.map(({ file, line, text, reason }) => ({ file, line, text, reason })),
      [
        { file: "core.tsx", line: 20, text: "运行中", reason: "compared-value" },
        { file: "core.tsx", line: 24, text: "已完成", reason: "object-key" },
      ],
    );
    const everything = JSON.stringify(r);
    assert.ok(!everything.includes("注释中文") && !everything.includes("块注释中文"));
  });

  test("`<p>已更新到 {v}</p>` is never cut into a bare `已更新到` candidate (T6: the whole run is one unit)", () => {
    assert.deepEqual(keysOf(r).filter((k) => k.includes("已更新到")), ["已更新到 {0}"]);
  });
});

describe("JSX text", () => {
  test("a pure-text element is a candidate; span is the text, position jsx-text, args empty", () => {
    const src = "const a = <p>你好</p>;";
    const r = collect(src);
    assert.deepEqual(r.candidates, [
      { key: "你好", file: "x.tsx", line: 1, position: "jsx-text", start: 13, end: 15, args: [], context: src }, // no callee
    ]);
    assert.equal(src.slice(13, 15), "你好");
    assert.deepEqual(r.skipped, []);
  });

  test("surrounding whitespace stays outside the span; line and context are those of the first text char", () => {
    const src = "const a = (\n  <p>\n    你好，世界\n  </p>\n);";
    const r = collect(src);
    assert.equal(r.candidates.length, 1);
    const [c] = r.candidates;
    assert.equal(src.slice(c.start, c.end), "你好，世界");
    assert.equal(c.key, "你好，世界");
    assert.equal(c.line, 3);
    assert.equal(c.context, "你好，世界");
  });

  test("multi-line text collapses like React: lines trimmed, empty lines dropped, joined by one space", () => {
    const src = "const a = (\n  <p>\n    第一行\n\n      第二行  \n\t第三行\n  </p>\n);";
    const r = collect(src);
    assert.deepEqual(keysOf(r), ["第一行 第二行 第三行"]);
    const [c] = r.candidates;
    // The span covers the raw core (inner newlines and indentation included) so a rewrite replaces it whole.
    assert.equal(src.slice(c.start, c.end), "第一行\n\n      第二行  \n\t第三行");
    assert.equal(c.line, 3);
  });

  test("CRLF line endings collapse the same way and never leak \\r into key or context", () => {
    const src = "const a = (\r\n  <p>\r\n    第一行\r\n    第二行\r\n  </p>\r\n);";
    const r = collect(src);
    assert.deepEqual(keysOf(r), ["第一行 第二行"]);
    assert.equal(r.candidates[0].context, "第一行");
    assert.equal(src.slice(r.candidates[0].start, r.candidates[0].end), "第一行\r\n    第二行");
  });

  test("only JSX whitespace (space, tab, line breaks) is trimmed: U+3000 and NBSP at the edges are text", () => {
    const src = "const a = <p>\u3000你好\u00a0</p>;";
    const r = collect(src);
    assert.deepEqual(keysOf(r), ["\u3000你好\u00a0"]);
    assert.equal(src.slice(r.candidates[0].start, r.candidates[0].end), "\u3000你好\u00a0");
  });

  test("a fragment parent counts like an element", () => {
    const src = "const a = <>你好</>;";
    assert.deepEqual(spans(src, collect(src)), ["你好"]);
  });

  test("text inside nested JSX in an expression is still found, once", () => {
    const src = "const a = <Foo render={() => <b>粗体</b>} />;";
    const r = collect(src);
    assert.deepEqual(keysOf(r), ["粗体"]);
    assert.deepEqual(r.skipped, []);
  });

  // T6 superseded "a JsxText is a candidate only if all its siblings are JsxText": a text with a sibling
  // {expression} or element is now part of a unit (extract-units.test.mjs). What these tests still pin: such a text
  // is never translated on its own, separately from the rest of its sentence.
  test("text with a sibling {expression} is one unit with the expression, never a bare candidate", () => {
    const r = collect("const a = <p>已更新到 {v}</p>;");
    assert.deepEqual(r.candidates.map((c) => [c.key, c.args, c.tags]), [["已更新到 {0}", ["v"], []]]);
    assert.deepEqual(r.skipped, []);
  });

  test("text on both sides of a sibling element: one unit, the inner text is not a separate candidate", () => {
    const r = collect("const a = <p>共 <i>3</i> 条</p>;");
    assert.deepEqual(r.candidates.map((c) => [c.key, c.args, c.tags]), [["共 <0>3</0> 条", [], ["<i>"]]]);
    assert.deepEqual(r.skipped, []);
  });

  test("a self-closing sibling is a run boundary: the text beside it is a lone candidate, whitespace outside its span", () => {
    const src = "const a = (\n  <div>\n    <Icon />\n    保存\n  </div>\n);";
    const r = collect(src);
    assert.deepEqual(spans(src, r), ["保存"]);
    assert.ok(!("tags" in r.candidates[0]));
    assert.deepEqual(r.skipped, []);
  });

  test("a JSX comment sibling is not a member: the text is a lone candidate", () => {
    const src = "const a = <p>你好{/* 备注 */}</p>;";
    const r = collect(src);
    assert.deepEqual(spans(src, r), ["你好"]);
    assert.deepEqual(r.skipped, []);
  });

  test("R2 boundary, now a unit: <b>'s text is encoded inside the run, never a candidate of its own", () => {
    const r = collect("const a = <p>前缀<b>粗体</b>后缀</p>;");
    assert.deepEqual(r.candidates.map((c) => [c.key, c.tags]), [["前缀<0>粗体</0>后缀", ["<b>"]]]);
    assert.deepEqual(r.skipped, []);
  });

  test("an HTML entity makes the text unsupported-shape (not decoded, not guessed)", () => {
    for (const text of ["中文&amp;English", "中文&nbsp;文本", "&#x4e2d;文", "中&#20013;文", "中文&copy;"]) {
      const r = collect(`const a = <p>${text}</p>;`);
      assert.deepEqual(r.candidates, [], text);
      assert.deepEqual(skipsOf(r), [[text, "unsupported-shape"]], text);
    }
  });

  test("a bare & that is not an entity is ordinary text", () => {
    for (const text of ["读取 & 写入", "A&B中文", "中文 &", "中文 &; 与 &#; 与 & amp;"]) {
      const r = collect(`const a = <p>${text}</p>;`);
      assert.deepEqual(keysOf(r), [text], text);
      assert.deepEqual(r.skipped, [], text);
    }
  });

  test("text without Han is ignored everywhere, even next to Han text", () => {
    const r = collect("const a = <div><p>Hello</p><p>   </p><p>你好</p></div>;");
    assert.deepEqual(keysOf(r), ["你好"]);
    assert.deepEqual(r.skipped, []);
  });
});

describe("display attributes", () => {
  test("the allowlist is exactly the six names from the design (widening needs a deliberate edit here)", () => {
    assert.deepEqual([...DISPLAY_ATTRS].sort(), ["alt", "aria-label", "description", "label", "placeholder", "title"]);
  });

  test("each allowlisted attribute with a string value is an attr candidate whose span includes the quotes", () => {
    for (const name of ["placeholder", "title", "aria-label", "alt", "label", "description"]) {
      const src = `const a = <Thing ${name}="名称" />;`;
      const r = collect(src);
      assert.deepEqual(keysOf(r), ["名称"], name);
      assert.equal(r.candidates[0].position, "attr", name);
      assert.deepEqual(spans(src, r), ['"名称"'], name);
      assert.ok(!("callee" in r.candidates[0]), `${name}: attr candidates carry no callee`);
      assert.deepEqual(r.skipped, [], name);
    }
  });

  test("single-quoted values span their quotes too, and any element type is accepted", () => {
    const src = "const a = <Field label='名称' />;";
    const r = collect(src);
    assert.deepEqual(spans(src, r), ["'名称'"]);
  });

  test("an attribute outside the allowlist is unsupported-shape", () => {
    for (const attr of ['className="中文"', 'data-x="中文"', 'value="中文"', 'name="中文"']) {
      const r = collect(`const a = <i ${attr} />;`);
      assert.deepEqual(r.candidates, [], attr);
      assert.deepEqual(skipsOf(r), [["中文", "unsupported-shape"]], attr);
    }
  });

  // Task 6b: an allowlisted attribute's `{}` is a display slot that forwards its value through literals, templates and
  // conditionals (expr / template candidates); any other expression (a call, an array) still stops it.
  test("an allowlisted attribute whose value is a forwarding expression is a candidate; any other expression is unsupported-shape", () => {
    for (const [value, key, position] of [
      ['{"中文"}', "中文", "expr"],
      ["{`中文`}", "中文", "expr"],
      ["{`中文${n}`}", "中文{0}", "template"],
      ['{ok ? "中文" : "x"}', "中文", "expr"],
    ]) {
      const r = collect(`const a = <i title=${value} />;`);
      assert.deepEqual(r.candidates.map((c) => [c.key, c.position]), [[key, position]], value);
      assert.deepEqual(r.skipped, [], value);
    }
    for (const value of ['{t("中文")}', '{["中文"]}', '{"中文".trim()}']) {
      const r = collect(`const a = <i title=${value} />;`);
      assert.deepEqual(r.candidates, [], value);
      assert.deepEqual(skipsOf(r), [["中文", "unsupported-shape"]], value);
    }
  });

  test("an entity in an attribute value is unsupported-shape (JSX decodes it)", () => {
    const r = collect('const a = <i title="中文&amp;文" />;');
    assert.deepEqual(r.candidates, []);
    assert.deepEqual(skipsOf(r), [["中文&amp;文", "unsupported-shape"]]);
  });

  test("attribute strings are raw in JSX: a backslash is a backslash, not an escape", () => {
    const r = collect('const a = <i title="中\\n文" />;');
    assert.deepEqual(keysOf(r), ["中\\n文"]);
  });

  test("attribute values without Han never appear", () => {
    const r = collect('const a = <input placeholder="Search" title="" alt="x" className="a" />;');
    assert.deepEqual(r, { candidates: [], skipped: [] });
  });
});

describe("UI calls", () => {
  test("the call allowlist is exactly toast, toast.<6 variants>, confirm, Error (one line each to widen)", () => {
    assert.deepEqual(
      [...UI_CALLS.keys()].sort(),
      ["Error", "confirm", "toast", "toast.error", "toast.info", "toast.loading", "toast.message", "toast.success", "toast.warning"],
    );
    assert.deepEqual([...UI_CALLS.get("confirm")].sort(), ["cancelText", "confirmText", "description", "title"]);
    assert.deepEqual([...UI_CALLS.get("toast.error")], []);
    assert.deepEqual([...UI_CALLS.get("Error")], []); // string form only
  });

  test("GUARDED_CALLEES is exactly Error: its strings flow into an exception and may be compared later; toast and confirm go straight to the screen", () => {
    assert.deepEqual([...GUARDED_CALLEES], ["Error"]);
    for (const name of ["toast", "toast.error", "toast.success", "confirm"]) assert.ok(!GUARDED_CALLEES.has(name), name);
    for (const name of GUARDED_CALLEES) assert.ok(UI_CALLS.has(name), `${name} is guarded but not an allowlisted call`);
  });

  test("toast and each toast.<variant> read the first argument; the span includes the quotes", () => {
    for (const callee of ["toast", "toast.error", "toast.success", "toast.info", "toast.warning", "toast.message", "toast.loading"]) {
      const src = `${callee}("上传失败");`;
      const r = collect(src);
      assert.deepEqual(keysOf(r), ["上传失败"], callee);
      assert.equal(r.candidates[0].position, "ui-call", callee);
      assert.deepEqual(spans(src, r), ['"上传失败"'], callee);
      assert.deepEqual(r.candidates[0].args, [], callee);
      assert.equal(r.candidates[0].callee, callee);
    }
  });

  test("a no-substitution template is a plain string; the span includes the backticks", () => {
    const src = "toast.error(`上传失败`);";
    const r = collect(src);
    assert.deepEqual(keysOf(r), ["上传失败"]);
    assert.deepEqual(spans(src, r), ["`上传失败`"]);
  });

  test("a template with substitutions is a template candidate (T6), reported once, never also a skip", () => {
    const src = "toast.error(`上传失败：${e.message}`);";
    const r = collect(src);
    assert.deepEqual(r.candidates.map((c) => [c.key, c.position, c.args, c.callee]), [["上传失败：{0}", "template", ["e.message"], "toast.error"]]);
    assert.deepEqual(spans(src, r), ["`上传失败：${e.message}`"]);
    assert.deepEqual(r.skipped, []);
  });

  test("a template is reported once even with Han strings nested in its substitutions", () => {
    const withTail = collect('toast.error(`${ok ? "成功" : "失败"}了`);');
    assert.deepEqual(keysOf(withTail), ["{0}了"]);
    assert.deepEqual(skipsOf(withTail), [
      ["成功", "unsupported-shape"],
      ["失败", "unsupported-shape"],
    ]);
    // No Han in the template's own text: only the nested strings are reported.
    const noTail = collect('toast.error(`${ok ? "成功" : "失败"}`);');
    assert.deepEqual(skipsOf(noTail), [["成功", "unsupported-shape"], ["失败", "unsupported-shape"]]);
  });

  test("only the FIRST argument is read", () => {
    const r = collect('toast.error("上传失败", { description: "详情" });');
    assert.deepEqual(keysOf(r), ["上传失败"]);
    assert.deepEqual(skipsOf(r), [["详情", "unsupported-shape"]]);
    const second = collect('toast.error(msg, "详情");');
    assert.deepEqual(second.candidates, []);
    assert.deepEqual(skipsOf(second), [["详情", "unsupported-shape"]]);
  });

  test("a non-literal first argument yields nothing", () => {
    assert.deepEqual(collect("toast.error(e.message);"), { candidates: [], skipped: [] });
  });

  test("calls outside the allowlist are unsupported-shape (console.log, toast.promise, window.confirm, alert)", () => {
    for (const call of ['console.log("调试")', 'toast.promise("加载")', 'window.confirm("确认？")', 'alert("提示")', 'notify("提示")']) {
      const r = collect(`${call};`);
      assert.deepEqual(r.candidates, [], call);
      assert.equal(r.skipped.length, 1, call);
      assert.equal(r.skipped[0].reason, "unsupported-shape", call);
    }
  });

  test("confirm('…') in the browser form reads a plain first argument", () => {
    const src = 'if (!confirm("确认删除？")) return;';
    const r = collect(src);
    assert.deepEqual(keysOf(r), ["确认删除？"]);
    assert.equal(r.candidates[0].position, "ui-call");
    assert.deepEqual(spans(src, r), ['"确认删除？"']);
    assert.equal(r.candidates[0].callee, "confirm");
  });

  test("confirm({...}) reads title, description, confirmText and cancelText string properties, in order", () => {
    const src = [
      "const ok = await confirm({",
      '  title: "删除跳板？",',
      "  description: `删除后需要重新配置。`,",
      '  confirmText: "删除",',
      '  cancelText: "保留",',
      "  destructive: true,",
      "});",
    ].join("\n");
    const r = collect(src);
    assert.deepEqual(keysOf(r), ["删除跳板？", "删除后需要重新配置。", "删除", "保留"]);
    assert.deepEqual(spans(src, r), ['"删除跳板？"', "`删除后需要重新配置。`", '"删除"', '"保留"']);
    assert.deepEqual(r.candidates.map((c) => [c.position, c.line]), [["ui-call", 2], ["ui-call", 3], ["ui-call", 4], ["ui-call", 5]]);
    assert.deepEqual(r.candidates.map((c) => c.callee), ["confirm", "confirm", "confirm", "confirm"]);
    assert.deepEqual(r.skipped, []);
  });

  test("a quoted property name works the same", () => {
    assert.deepEqual(keysOf(collect('confirm({ "title": "删除？" });')), ["删除？"]);
  });

  test("other confirm properties are not display positions: label and description-like keys stay put", () => {
    const r = collect('confirm({ title: "删除？", label: "标签", value: "取值" });');
    assert.deepEqual(keysOf(r), ["删除？"]);
    assert.deepEqual(skipsOf(r), [["标签", "unsupported-shape"], ["取值", "enum-value"]]);
  });

  test("a confirm-shaped object is only read when it is the first argument of confirm", () => {
    for (const call of ['foo({ title: "中文" })', 'confirm(opts, { title: "中文" })', 'toast.error({ title: "中文" })']) {
      const r = collect(`${call};`);
      assert.deepEqual(r.candidates, [], call);
      assert.deepEqual(skipsOf(r), [["中文", "unsupported-shape"]], call);
    }
  });

  test("a confirm property with substitutions is a template candidate (T6: same positions as plain strings)", () => {
    const r = collect("confirm({ title: `删除${n}项？` });");
    assert.deepEqual(r.candidates.map((c) => [c.key, c.position, c.args, c.callee]), [["删除{0}项？", "template", ["n"], "confirm"]]);
    assert.deepEqual(r.skipped, []);
  });
});

describe("Error messages as UI calls (spec §7.2)", () => {
  test("`new Error(\"…\")` and `Error(\"…\")` read the first argument; callee is Error, without `new`", () => {
    for (const [src, literal] of [
      ['throw new Error("先拉取 Clash 订阅");', '"先拉取 Clash 订阅"'],
      ['throw Error("上传失败");', '"上传失败"'],
      ["throw new Error(`上传失败`);", "`上传失败`"],
    ]) {
      const r = collect(src);
      assert.equal(r.candidates.length, 1, src);
      const [c] = r.candidates;
      assert.equal(c.position, "ui-call", src);
      assert.equal(c.callee, "Error", src);
      assert.equal(src.slice(c.start, c.end), literal, src);
      assert.equal(c.key, literal.slice(1, -1), src);
      assert.deepEqual(c.args, [], src);
      assert.deepEqual(r.skipped, [], src);
    }
  });

  test("offsets and line are those of the message literal, not of `new`", () => {
    const src = 'function f() {\n  throw new Error("先拉取 Clash 订阅");\n}';
    const [c] = collect(src).candidates;
    assert.equal(c.line, 2);
    assert.equal(c.context, 'throw new Error("先拉取 Clash 订阅");');
    assert.equal(src.slice(c.start, c.end), '"先拉取 Clash 订阅"');
  });

  test("a template with substitutions is a template candidate (T6); a non-literal message yields nothing", () => {
    const r = collect("throw new Error(`上传失败：${x}`);");
    assert.deepEqual(r.candidates.map((c) => [c.key, c.position, c.args, c.callee]), [["上传失败：{0}", "template", ["x"], "Error"]]);
    assert.deepEqual(r.skipped, []);
    assert.deepEqual(collect("throw new Error(msg);"), { candidates: [], skipped: [] });
    assert.deepEqual(collect("throw new Error();"), { candidates: [], skipped: [] }); // no argument list at all
    assert.deepEqual(collect("throw new Error;"), { candidates: [], skipped: [] });
    // A Han string as the constructor expression of an argument-less `new` must not crash the walk.
    assert.deepEqual(skipsOf(collect('new "中文";')), [["中文", "unsupported-shape"]]);
  });

  test("only the FIRST argument is read: the `cause` option and a second string stay unsupported-shape", () => {
    const r = collect('throw new Error("上传失败", { cause: "原因" });');
    assert.deepEqual(keysOf(r), ["上传失败"]);
    assert.deepEqual(skipsOf(r), [["原因", "unsupported-shape"]]);
  });

  test("a non-Han message appears nowhere", () => {
    assert.deepEqual(collect('throw new Error("failed"); throw Error("also failed");'), { candidates: [], skipped: [] });
  });

  test("other error constructors and member callees are not allowlisted", () => {
    for (const src of ['throw new TypeError("中文");', 'throw new CustomError("中文");', 'throw new errors.Error("中文");', 'throw new window.Error("中文");']) {
      const r = collect(src);
      assert.deepEqual(r.candidates, [], src);
      assert.deepEqual(skipsOf(r), [["中文", "unsupported-shape"]], src);
    }
  });

  test("the confirm-style object form is not read for Error", () => {
    const r = collect('throw new Error({ title: "中文" });');
    assert.deepEqual(r.candidates, []);
    assert.deepEqual(skipsOf(r), [["中文", "unsupported-shape"]]);
  });
});

describe("skipped reasons (parent decides, first match wins)", () => {
  test("operands of === !== == != are compared-value on either side, template or quoted", () => {
    for (const expr of ['s === "运行中"', 's !== "运行中"', 's == "运行中"', 's != "运行中"', '"运行中" === s', "s === `运行中`", '"运行中" !== s']) {
      const r = collect(`if (${expr}) go();`);
      assert.deepEqual(r.candidates, [], expr);
      assert.deepEqual(skipsOf(r), [["运行中", "compared-value"]], expr);
    }
  });

  test("other binary operators are not comparisons: unsupported-shape", () => {
    const r = collect('const x = s || "默认";');
    assert.deepEqual(skipsOf(r), [["默认", "unsupported-shape"]]);
  });

  test("case labels (quoted or template) are case-label", () => {
    const r = collect('switch (s) { case "运行中": return 1; case `已完成`: return 2; default: return 3; }');
    assert.deepEqual(skipsOf(r), [["运行中", "case-label"], ["已完成", "case-label"]]);
  });

  test("property-name keys are object-key: quoted, computed, and element access", () => {
    const r = collect('const m = { "已完成": 1, ["排队中"]: 2 }; const n = m["运行中"];');
    assert.deepEqual(skipsOf(r), [["已完成", "object-key"], ["排队中", "object-key"], ["运行中", "object-key"]]);
  });

  test("a string under `value:` in an object literal is enum-value; a sibling `label:` is unsupported-shape for now", () => {
    const r = collect('const opts = [{ value: "运行中", label: "运行中" }];');
    assert.deepEqual(skipsOf(r), [["运行中", "enum-value"], ["运行中", "unsupported-shape"]]);
  });

  test("a quoted `value` key is the same", () => {
    assert.deepEqual(skipsOf(collect('const o = { "value": "运行中" };')), [["运行中", "enum-value"]]);
  });

  test("string literal types are enum-value", () => {
    const r = collect('type S = "运行中" | "已完成"; function f(x: `排队`) {}');
    assert.deepEqual(skipsOf(r), [["运行中", "enum-value"], ["已完成", "enum-value"], ["排队", "enum-value"]]);
  });

  test("regex literals are regex, reported with their source text", () => {
    const r = collect("const ok = /运行中|已完成/u.test(s);");
    assert.deepEqual(r.candidates, []);
    assert.deepEqual(skipsOf(r), [["/运行中|已完成/u", "regex"]]);
  });

  test("a regex without Han is ignored", () => {
    assert.deepEqual(collect("const ok = /abc/.test(s);"), { candidates: [], skipped: [] });
  });

  test("object-property strings that match no rule are unsupported-shape (T5 adds props)", () => {
    const r = collect('const x = { label: "运行中", title: "标题" };');
    assert.deepEqual(r.candidates, []);
    assert.deepEqual(skipsOf(r), [["运行中", "unsupported-shape"], ["标题", "unsupported-shape"]]);
  });

  test("a Han string handed to an un-allowlisted function is unsupported-shape", () => {
    assert.deepEqual(skipsOf(collect('console.log("调试");')), [["调试", "unsupported-shape"]]);
  });

  test("skipped entries carry file and the 1-based line of the literal", () => {
    const r = collect('const a = 1;\nif (s === "运行中") go();', "lib/status.ts");
    assert.deepEqual(r.skipped, [{ file: "lib/status.ts", line: 2, text: "运行中", reason: "compared-value" }]);
  });

  test("strings without Han never appear, whatever their position", () => {
    const src = [
      'toast.error("Upload failed");',
      'confirm({ title: "Delete?" });',
      'if (s === "running") go();',
      'switch (s) { case "a": break; }',
      'const o = { "k": 1, value: "v", label: "L" };',
      'type T = "a" | "b";',
      "const r = /x/;",
      "const j = <p title=\"T\" placeholder='P'>Hello</p>;",
      "const t = `plain ${x}`;",
      'const h = "ひらがなカタカナ한국어";', // kana / hangul are not Han
    ].join("\n");
    assert.deepEqual(collect(src), { candidates: [], skipped: [] });
  });
});

describe("comments", () => {
  test("line, block, JSDoc and JSX comments yield nothing (the AST is walked, not the text)", () => {
    const src = [
      "// 行注释",
      "/* 块注释 */",
      "/** 文档注释 @default \"中文\" */",
      "const a = (",
      "  <div>",
      "    {/* JSX 注释 */}",
      "    {/* 另一个 */}",
      "  </div>",
      ");",
      "const b = 1; // 尾注释 toast.error(\"假\")",
    ].join("\n");
    assert.deepEqual(collect(src), { candidates: [], skipped: [] });
  });
});

describe("offsets, keys and parsing", () => {
  test("start/end are UTF-16 code-unit offsets: an astral Han character earlier in the file does not shift them", () => {
    const src = 'const a = "𠮷"; toast.error("上传失败");';
    const r = collect(src);
    assert.deepEqual(skipsOf(r), [["𠮷", "unsupported-shape"]]);
    assert.deepEqual(keysOf(r), ["上传失败"]);
    assert.equal(src.slice(r.candidates[0].start, r.candidates[0].end), '"上传失败"');
  });

  test("an astral Han character is Han (CJK Extension B)", () => {
    assert.deepEqual(keysOf(collect('toast.error("𠮷野家");')), ["𠮷野家"]);
  });

  test("the key is NFC while the span still covers the original bytes", () => {
    const src = 'toast.error("上传e\u0301失败");'; // decomposed: e + U+0301
    const r = collect(src);
    assert.deepEqual(keysOf(r), ["上传\u00e9失败"]); // composed U+00E9
    assert.equal(src.slice(r.candidates[0].start, r.candidates[0].end), '"上传e\u0301失败"');
  });

  test("a string with an escape is keyed by its cooked value; the span covers the raw literal", () => {
    const src = 'toast.error("上传\\n失败");';
    const r = collect(src);
    assert.deepEqual(keysOf(r), ["上传\n失败"]);
    assert.equal(src.slice(r.candidates[0].start, r.candidates[0].end), '"上传\\n失败"');
  });

  test("context is the trimmed source line of the start; line is 1-based; CRLF leaves no \\r", () => {
    const src = "function f() {\r\n    toast.error(\"上传失败\"); // x\r\n}\r\n";
    const r = collect(src);
    assert.equal(r.candidates[0].line, 2);
    assert.equal(r.candidates[0].context, 'toast.error("上传失败"); // x');
  });

  test("the file name is carried through unchanged", () => {
    const r = collect('toast.error("上传失败");', "app/(main)/chat/page.tsx");
    assert.equal(r.candidates[0].file, "app/(main)/chat/page.tsx");
  });

  test(".ts files are parsed as TS, so <T>x assertions do not become fake JSX text", () => {
    const src = 'const n = <number>x;\ntoast.error("上传失败");';
    const r = collect(src, "lib/a.ts");
    assert.deepEqual(keysOf(r), ["上传失败"]);
    assert.deepEqual(r.skipped, []);
    assert.equal(src.slice(r.candidates[0].start, r.candidates[0].end), '"上传失败"');
  });

  test("an empty file yields nothing", () => {
    assert.deepEqual(collect(""), { candidates: [], skipped: [] });
  });
});

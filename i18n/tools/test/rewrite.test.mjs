import { test, describe, before } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { rewriteFile, inlineEmitter } from "../src/rewrite.mjs";
import { Catalog } from "../src/catalog.mjs";
import { validateTranslation } from "../src/validate.mjs";
import { collectProject, collectSources } from "../src/extract/collect.mjs";
import { parseSource } from "../src/extract/usesites.mjs";

// ---- helpers ----------------------------------------------------------------------------------

/** A catalog from {key: {en?, ja?, ko?, locked?, stale?}}. */
function catalog(rows) {
  const lines = Object.entries(rows).map(([k, langs]) => JSON.stringify({ k, locked: false, refs: [], since: "v0.1.0", ...langs }));
  return Catalog.fromJsonl(lines.join("\n"));
}

/** Extract `source` as `file` (with the project scan), then rewrite it for `locale`. */
function rewrite(file, source, locale, rows, opts) {
  const { candidates } = collectSources(new Map([[file, source]]));
  const emit = inlineEmitter(locale, catalog(rows), opts);
  return { out: rewriteFile(source, candidates, emit), tally: emit.tally, candidates };
}

/** A hand-made candidate, for emitter cases the extractor cannot produce on demand. */
const cand = (position, key, extra = {}) => ({ key, file: "a.tsx", line: 1, position, start: 0, end: 0, args: [], context: "", ...extra });

/** What the emitter returns for one candidate given one translation. */
function emitOne(c, translation, lang = "en", opts) {
  const emit = inlineEmitter(lang, catalog({ [c.key]: { [lang]: translation } }), opts);
  return { text: emit(c), tally: emit.tally };
}

const tally = (rewritten, unrewritten = {}, glossaryDeviations = 0) => ({
  rewritten,
  glossaryDeviations,
  unrewritten: { missing: 0, invalid: 0, "crossed-tags": 0, "reorder-impure": 0, ...unrewritten },
});

/** `text` with `from` (which must occur exactly once) replaced by `to`. */
function swap(text, from, to) {
  assert.equal(text.split(from).length, 2, `expected exactly one ${JSON.stringify(from)}`);
  return text.replace(from, () => to);
}

const syntaxErrors = (file, text) => parseSource(file, text).parseDiagnostics.length;

const IMPORT = 'import { Tagged } from "@/components/i18n-tagged";';
const fixture = (name) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8");

// ---- brief cases ------------------------------------------------------------------------------

const CORE_JA = {
  "搜索任务": { ja: "タスクを検索", en: "Search tasks", ko: "작업 검색" },
  "上传失败": { ja: "アップロードに失敗しました", en: "Upload failed", ko: "업로드 실패" },
  "确认删除？": { ja: "削除しますか？", en: "Delete?", ko: "삭제할까요?" },
  "已更新到 {0}": { ja: "{0} に更新しました", en: "Updated to {0}", ko: "{0}(으)로 업데이트됨" },
};

describe("brief: fixtures", () => {
  test("zh is the identity: core.tsx and transcript.tsx come back byte for byte, with a full catalog", () => {
    for (const name of ["core.tsx", "transcript.tsx"]) {
      const source = fixture(name);
      const { out, tally: t, candidates } = rewrite(name, source, "zh", { ...CORE_JA, "输出{0}": { en: "Output{0}" } });
      assert.ok(candidates.length > 0, `${name} has candidates, so identity is not vacuous`);
      assert.equal(out, source);
      assert.deepEqual(t, tally(0));
    }
  });

  test("ja rewrite of core.tsx: each position in its shape, the Tagged import on top, output parses", () => {
    const source = fixture("core.tsx");
    const { out, tally: t } = rewrite("core.tsx", source, "ja", CORE_JA);
    let expected = swap(source, 'placeholder="搜索任务"', 'placeholder={"タスクを検索"}');
    expected = swap(expected, 'toast.error("上传失败")', 'toast.error("アップロードに失敗しました")');
    expected = swap(expected, 'title: "确认删除？"', 'title: "削除しますか？"');
    expected = swap(expected, "<p>已更新到 {v}</p>", '<p><Tagged text={"{0} に更新しました"} args={[v]} tags={[]} /></p>');
    assert.equal(out, `${IMPORT}\n${expected}`);
    assert.deepEqual(t, tally(4));
    assert.equal(syntaxErrors("core.tsx", out), 0);
    const { diagnostics } = ts.transpileModule(out, {
      fileName: "core.tsx",
      reportDiagnostics: true,
      compilerOptions: { jsx: ts.JsxEmit.Preserve },
    });
    assert.deepEqual(diagnostics, []);
  });

  test("transcript.tsx is unchanged for every locale when only its guarded / skipped strings have rows", () => {
    const source = fixture("transcript.tsx");
    const rows = {
      "命令": { en: "Command", ja: "コマンド", ko: "명령" },
      "（空）": { en: "(empty)", ja: "（なし）", ko: "（비어 있음）" },
      "（加载失败）": { en: "(failed to load)", ja: "（読み込み失敗）", ko: "（로드 실패）" },
    };
    for (const locale of ["zh", "en", "ja", "ko"]) assert.equal(rewrite("transcript.tsx", source, locale, rows).out, source, locale);
  });

  test("transcript.tsx with a row for its one candidate (the line-6 template): only that template changes, 命令 stays", () => {
    const source = fixture("transcript.tsx");
    const { out, tally: t } = rewrite("transcript.tsx", source, "en", { "命令": { en: "Command" }, "输出{0}": { en: "Output{0}" } });
    assert.equal(out, swap(source, '`输出${result.is_error ? " ✕" : " ✓"}`', '`Output${result.is_error ? " ✕" : " ✓"}`'));
    assert.equal(out.split('"命令"').length - 1, 2);
    assert.deepEqual(t, tally(1));
    // The fixture is a slice with one unbalanced bracket of its own: the rewrite adds no diagnostic.
    assert.equal(syntaxErrors("transcript.tsx", out), syntaxErrors("transcript.tsx", source));
  });

  test("reordered args: ja `{1} に {0}` for `把 {0} 移到 {1}` puts each expression in its translated slot", () => {
    const source = "toast.error(`把 ${task.name} 移到 ${group.title}`);\n";
    const { out, tally: t } = rewrite("a.ts", source, "ja", { "把 {0} 移到 {1}": { ja: "{1} に {0}" } });
    assert.equal(out, "toast.error(`${group.title} に ${task.name}`);\n");
    assert.deepEqual(t, tally(1));
  });

  test("no translation: the original text is kept and counted as missing (absent row, empty value, other language only)", () => {
    const source = 'toast("保存成功");\ntoast("删除成功");\ntoast("复制成功");\n';
    const { out, tally: t } = rewrite("a.ts", source, "ja", { "删除成功": { ja: "" }, "复制成功": { en: "Copied" } });
    assert.equal(out, source);
    assert.deepEqual(t, tally(0, { missing: 3 }));
  });
});

// ---- emission by position --------------------------------------------------------------------

describe("emission by position (exact output)", () => {
  test("ui-call: a double-quoted string literal", () => {
    const { out } = rewrite("a.ts", 'toast("保存成功");', "en", { "保存成功": { en: "Saved" } });
    assert.equal(out, 'toast("Saved");');
  });

  test("ui-call written as a no-substitution template: becomes a string literal", () => {
    const { out } = rewrite("a.ts", "toast(`保存成功`);", "en", { "保存成功": { en: "Saved" } });
    assert.equal(out, 'toast("Saved");');
  });

  test("prop: the literal only, the property stays", () => {
    const { out } = rewrite("a.ts", 'export const X = [{ label: "保存" }];', "en", { "保存": { en: "Save" } });
    assert.equal(out, 'export const X = [{ label: "Save" }];');
  });

  test("expr: each forwarded leaf is a string literal in place", () => {
    const { out } = rewrite("a.tsx", 'const x = <p>{ok ? "成功" : "失败"}</p>;', "en", { "成功": { en: "Done" }, "失败": { en: "Failed" } });
    assert.equal(out, 'const x = <p>{ok ? "Done" : "Failed"}</p>;');
  });

  test("attr: the quoted value, quotes included, becomes {\"…\"} (single quotes too)", () => {
    const { out } = rewrite("a.tsx", "const x = <><input placeholder=\"搜索任务\" /><img alt='图标' /></>;", "ja", {
      "搜索任务": { ja: "タスクを検索" },
      "图标": { ja: "アイコン" },
    });
    assert.equal(out, 'const x = <><input placeholder={"タスクを検索"} /><img alt={"アイコン"} /></>;');
  });

  test("plain jsx-text: only the trimmed core becomes {\"…\"}; the surrounding JSX whitespace stays", () => {
    const { out } = rewrite("a.tsx", "const x = (\n  <p>\n    你好世界\n  </p>\n);\n", "en", { "你好世界": { en: "Hello world" } });
    assert.equal(out, 'const x = (\n  <p>\n    {"Hello world"}\n  </p>\n);\n');
  });

  test("a unit with neither args nor tags (interior {\" \"} only) is emitted plain over its whole span", () => {
    const { out } = rewrite("a.tsx", 'const x = <p>你好{" "}世界</p>;', "en", { "你好 世界": { en: "Hello world" } });
    assert.equal(out, 'const x = <p>{"Hello world"}</p>;');
  });

  test("unit with args only: <Tagged> with the arg sources in index order and tags={[]}", () => {
    const { out } = rewrite("a.tsx", "export const X = <p>共 {items.length} 条</p>;\n", "en", { "共 {0} 条": { en: "{0} items" } });
    assert.equal(out, `${IMPORT}\nexport const X = <p><Tagged text={"{0} items"} args={[items.length]} tags={[]} /></p>;\n`);
  });

  test("template literal: a template literal in translated text", () => {
    const { out } = rewrite("a.ts", "toast.error(`删除失败：${(e as Error).message}`);", "en", { "删除失败：{0}": { en: "Delete failed: {0}" } });
    assert.equal(out, "toast.error(`Delete failed: ${(e as Error).message}`);");
  });

  test("`+` chain: the whole chain becomes one template literal; a numeric prefix stays one arg", () => {
    const { out } = rewrite("a.ts", 'toast.error("保存失败: " + e);\ntoast(a + b + "个任务已完成");\n', "en", {
      "保存失败: {0}": { en: "Save failed: {0}" },
      "{0}个任务已完成": { en: "{0} tasks done" },
    });
    assert.equal(out, "toast.error(`Save failed: ${e}`);\ntoast(`${a + b} tasks done`);\n");
  });
});

// ---- units with tags -------------------------------------------------------------------------

describe("units with tags: <Tagged> with one arrow per opening tag", () => {
  const unit = (jsx, key, en) => rewrite("a.tsx", `export const X = <p>${jsx}</p>;\n`, "en", { [key]: { en } });

  test("single tag", () => {
    const { out, candidates } = unit("前缀<b>粗体</b>后缀", "前缀<0>粗体</0>后缀", "Prefix <0>bold</0> suffix");
    assert.equal(candidates.length, 1);
    assert.equal(out, `${IMPORT}\nexport const X = <p><Tagged text={"Prefix <0>bold</0> suffix"} args={[]} tags={[(__c) => <b>{__c}</b>]} /></p>;\n`);
  });

  test("two tags with an arg inside one: <b className> and <A.B x={1}> (closing tag from the tag name)", () => {
    const { out } = unit('共 <b className="x">{n}</b> 条，<A.B x={1}>查看</A.B>', "共 <0>{0}</0> 条，<1>查看</1>", "<0>{0}</0> items, <1>view</1>");
    assert.equal(
      out,
      `${IMPORT}\nexport const X = <p><Tagged text={"<0>{0}</0> items, <1>view</1>"} args={[n]} tags={[(__c) => <b className="x">{__c}</b>, (__c) => <A.B x={1}>{__c}</A.B>]} /></p>;\n`,
    );
    assert.equal(syntaxErrors("a.tsx", out), 0);
  });

  test("a multi-line opening tag with `>` inside data-x={a > b} is copied verbatim; the closing tag is </button>", () => {
    const open = '<button\n  type="button"\n  data-x={a > b}\n  onClick={() => go()}\n>';
    const { out } = unit(`请点${open}这里</button>继续`, "请点<0>这里</0>继续", "Click <0>here</0> to continue");
    assert.equal(
      out,
      `${IMPORT}\nexport const X = <p><Tagged text={"Click <0>here</0> to continue"} args={[]} tags={[(__c) => ${open}{__c}</button>]} /></p>;\n`,
    );
    assert.equal(syntaxErrors("a.tsx", out), 0);
  });

  test("a namespaced tag <svg:text> closes as </svg:text>", () => {
    const { text } = emitOne(cand("jsx-text", "前缀<0>粗体</0>后缀", { tags: ["<svg:text>"] }), "Prefix <0>bold</0> suffix");
    assert.equal(text, '<Tagged text={"Prefix <0>bold</0> suffix"} args={[]} tags={[(__c) => <svg:text>{__c}</svg:text>]} />');
  });

  test("a generic component tag <List<Row> items={rows}> closes as </List>", () => {
    const { text } = emitOne(cand("jsx-text", "前缀<0>粗体</0>后缀", { tags: ["<List<Row> items={rows}>"] }), "Prefix <0>bold</0> suffix");
    assert.equal(text, '<Tagged text={"Prefix <0>bold</0> suffix"} args={[]} tags={[(__c) => <List<Row> items={rows}>{__c}</List>]} />');
  });

  test("a comma-expression arg is parenthesized; an already parenthesized one or a call with commas is not", () => {
    const c = cand("jsx-text", "甲{0}乙{1}丙{2}", { args: ["a, b", "(c, d)", "f(x, y)"], tags: [] });
    const { text } = emitOne(c, "A{0}B{1}C{2}");
    assert.equal(text, '<Tagged text={"A{0}B{1}C{2}"} args={[(a, b), (c, d), f(x, y)]} tags={[]} />');
  });

  test("crossed tags <0><1></0></1> stay Chinese (crossed-tags); properly nested ones are rewritten", () => {
    const c = cand("jsx-text", "点<0>这里</0>或<1>那里</1>", { tags: ["<a>", "<b>"] });
    const crossed = emitOne(c, "<0>here <1>or</0> there</1>");
    assert.equal(crossed.text, null);
    assert.deepEqual(crossed.tally, tally(0, { "crossed-tags": 1 }));
    const nested = emitOne(c, "<1>there <0>or</0></1> here");
    assert.equal(nested.text, '<Tagged text={"<1>there <0>or</0></1> here"} args={[]} tags={[(__c) => <a>{__c}</a>, (__c) => <b>{__c}</b>]} />');
    assert.deepEqual(nested.tally, tally(1));
  });

  test("a close before its own open (`</0>…<0>`) is rejected by the validator first: invalid, not crossed-tags", () => {
    const { text, tally: t } = emitOne(cand("jsx-text", "点<0>这里</0>", { tags: ["<a>"] }), "</0>here<0>");
    assert.equal(text, null);
    assert.deepEqual(t, tally(0, { invalid: 1 }));
  });

  test("units never apply the reorder check: reversed calls are fine, the array keeps source order", () => {
    const { out, tally: t } = rewrite("a.tsx", "export const X = <p>共 {f()} 条，{g()} 项</p>;\n", "en", { "共 {0} 条，{1} 项": { en: "{1} entries, {0} items" } });
    assert.equal(out, `${IMPORT}\nexport const X = <p><Tagged text={"{1} entries, {0} items"} args={[f(), g()]} tags={[]} /></p>;\n`);
    assert.deepEqual(t, tally(1));
  });

  test("a placeholder index past the args / tags is invalid (key and args disagree)", () => {
    const cases = [
      [cand("jsx-text", "共 {0}{1} 条", { args: ["n"], tags: [] }), "{0}{1} items"],
      [cand("jsx-text", "共 <0>甲</0><1>乙</1>", { args: [], tags: ["<b>"] }), "<0>A</0><1>B</1> total"],
      [cand("template", "共{0}{1}", { args: ["n"], file: "a.ts" }), "{0}{1} total"],
    ];
    for (const [c, translation] of cases) {
      const { text, tally: t } = emitOne(c, translation);
      assert.equal(text, null, c.key);
      assert.deepEqual(t, tally(0, { invalid: 1 }), c.key);
    }
    // Boundary: the same shapes with enough args / tags are rewritten.
    assert.equal(emitOne(cand("jsx-text", "共 {0}{1} 条", { args: ["n", "m"], tags: [] }), "{0}{1} items").text, '<Tagged text={"{0}{1} items"} args={[n, m]} tags={[]} />');
    assert.equal(emitOne(cand("template", "共{0}{1}", { args: ["n", "m"], file: "a.ts" }), "{0}{1} total").text, "`${n}${m} total`");
  });
});

// ---- escaping --------------------------------------------------------------------------------

describe("escaping translations", () => {
  const KEY = "请输入一段较长的提示文字";
  const NASTY = 'Say "hi" \\ C:\\dir\nline\u2028end\u2029\u0001\t`${x}`';

  test("string literal: quotes, backslash, newline, U+2028/2029 and control characters are escaped; never a raw newline", () => {
    const { text } = emitOne(cand("ui-call", KEY), NASTY);
    assert.equal(text, '"Say \\"hi\\" \\\\ C:\\\\dir\\nline\\u2028end\\u2029\\u0001\\t`${x}`"');
    assert.doesNotMatch(text, /[\n\r\u2028\u2029]/);
    assert.equal(new Function(`return ${text}`)(), NASTY);
  });

  test("attr and plain jsx-text wrap the same literal in braces", () => {
    assert.equal(emitOne(cand("attr", KEY), "a\"b").text, '{"a\\"b"}');
    assert.equal(emitOne(cand("jsx-text", KEY), "a\\b").text, '{"a\\\\b"}');
  });

  test("template literal: backslash, backtick, `${`, newline, U+2028 escaped; a lone `$` and `$` before a placeholder kept", () => {
    const c = cand("template", "删除失败：{0}", { args: ["e.message"], file: "a.ts" });
    const translation = "Fail `x` ${y} \\ \n\u2028 cost $5 a${0}!";
    const { text } = emitOne(c, translation);
    assert.equal(text, "`Fail \\`x\\` \\${y} \\\\ \\n\\u2028 cost $5 a$${e.message}!`");
    assert.doesNotMatch(text, /[\n\r\u2028\u2029]/);
    assert.equal(new Function("e", `return ${text}`)({ message: "M" }), "Fail `x` ${y} \\ \n\u2028 cost $5 a$M!");
  });

  test("Tagged text is the same escaped literal, markers verbatim", () => {
    const { text } = emitOne(cand("jsx-text", "点<0>这里</0>", { tags: ["<a>"] }), 'Click "<0>here</0>"\n');
    assert.equal(text, '<Tagged text={"Click \\"<0>here</0>\\"\\n"} args={[]} tags={[(__c) => <a>{__c}</a>]} />');
  });
});

// ---- R44: reordering a template --------------------------------------------------------------

describe("R44: a reordered template is rewritten only when reordering cannot change behaviour", () => {
  const KEY = "把 {0} 移到 {1}";
  // Inside an async generator, so await and yield args parse.
  const wrap = (statement) => `async function* g() {\n  ${statement}\n}\n`;
  const call = (a, b) => wrap(`toast.error(\`把 \${${a}} 移到 \${${b}}\`);`);
  const reorder = (a, b, translation = "{1} に {0}") => rewrite("a.ts", call(a, b), "ja", { [KEY]: { ja: translation } });

  test("pure args (property access, arithmetic, a conditional): rewritten in translated order", () => {
    const { out, tally: t } = reorder("task.name", "ok ? a + 1 : b[i]");
    assert.equal(out, wrap("toast.error(`${ok ? a + 1 : b[i]} に ${task.name}`);"));
    assert.deepEqual(t, tally(1));
  });

  test("exactly one arg with a call: still rewritten (boundary of the two-calls rule)", () => {
    const { out } = reorder("fmt(task)", "group.title");
    assert.equal(out, wrap("toast.error(`${group.title} に ${fmt(task)}`);"));
  });

  test("two args with calls (call, new, tagged template): stays Chinese, counted reorder-impure", () => {
    for (const [a, b] of [["f()", "g()"], ["new Date().getTime()", "fmt(x)"], ["String.raw`x`", "a.b()"]]) {
      const { out, tally: t } = reorder(a, b);
      assert.equal(out, call(a, b), `${a} / ${b}`);
      assert.deepEqual(t, tally(0, { "reorder-impure": 1 }), `${a} / ${b}`);
    }
  });

  test("an assignment, ++/--, await or yield in any one arg: stays Chinese", () => {
    for (const a of ["x = 1", "n += 2", "m ??= 3", "i++", "--j", "await load()", "(yield v)"]) {
      const { out, tally: t } = reorder(a, "y");
      assert.equal(out, call(a, "y"), a);
      assert.deepEqual(t, tally(0, { "reorder-impure": 1 }), a);
    }
  });

  test("the same impure args in SOURCE order are rewritten (evaluation order unchanged)", () => {
    const { out, tally: t } = reorder("f()", "i++", "{0} を {1} に");
    assert.equal(out, wrap("toast.error(`${f()} を ${i++} に`);"));
    assert.deepEqual(t, tally(1));
  });
});

// ---- validation -------------------------------------------------------------------------------

describe("translations the validator rejects stay Chinese", () => {
  test("a placeholder-mismatched translation is invalid", () => {
    const { out, tally: t } = rewrite("a.ts", "toast(`共 ${n} 条`);", "en", { "共 {0} 条": { en: "items" } });
    assert.equal(out, "toast(`共 ${n} 条`);");
    assert.deepEqual(t, tally(0, { invalid: 1 }));
  });

  test("Han in an en translation is invalid; the same row's valid ja is used for ja", () => {
    const rows = { "保存成功": { en: "保存 OK", ja: "保存しました" } };
    assert.deepEqual(rewrite("a.ts", 'toast("保存成功");', "en", rows).tally, tally(0, { invalid: 1 }));
    assert.equal(rewrite("a.ts", 'toast("保存成功");', "ja", rows).out, 'toast("保存しました");');
  });

  test("glossary: a kanji-only ja glossary term is accepted only with the glossary (the no-kana-in-ja exemption)", () => {
    const c = cand("ui-call", "漏洞扫描任务");
    assert.deepEqual(emitOne(c, "脆弱性走査任務", "ja").tally, tally(0, { invalid: 1 }));
    const glossary = { terms: [{ zh: "漏洞扫描任务", en: "", ja: "脆弱性走査任務", ko: "" }] };
    const { text, tally: t } = emitOne(c, "脆弱性走査任務", "ja", { glossary });
    assert.equal(text, '"脆弱性走査任務"');
    assert.deepEqual(t, tally(1));
  });

  describe("R48: a glossary-term-only failure ships but is counted in glossaryDeviations", () => {
    const GLOSSARY = { terms: [{ zh: "漏洞", en: "vulnerability", ja: "", ko: "" }] };
    const SOURCE = 'toast("漏洞扫描任务");\ntoast("漏洞扫描任务");\n';

    test("(a) emitted, and counted once per site: two sites of the same key give 2", () => {
      const { out, tally: t } = rewrite("a.ts", SOURCE, "en", { "漏洞扫描任务": { en: "Scan task" } }, { glossary: GLOSSARY });
      assert.equal(out, 'toast("Scan task");\ntoast("Scan task");\n');
      assert.deepEqual(t, tally(2, {}, 2));
    });

    test("(a) boundary: a value that has the glossary term is no deviation", () => {
      const { tally: t } = rewrite("a.ts", SOURCE, "en", { "漏洞扫描任务": { en: "Vulnerability scan task" } }, { glossary: GLOSSARY });
      assert.deepEqual(t, tally(2));
    });

    test("(b) glossary-term together with another code stays Chinese: invalid, no deviation counted", () => {
      const translation = "漏洞 scan task"; // han-in-en, and lacks "vulnerabilit"
      const { errors } = validateTranslation({ source: "漏洞扫描任务", translation, lang: "en", glossary: GLOSSARY });
      assert.deepEqual(errors, ["han-in-en", "glossary-term"]);
      const { out, tally: t } = rewrite("a.ts", SOURCE, "en", { "漏洞扫描任务": { en: translation } }, { glossary: GLOSSARY });
      assert.equal(out, SOURCE);
      assert.deepEqual(t, tally(0, { invalid: 2 }));
    });

    test("(c) with no glossary supplied, nothing is a deviation and the output is the same", () => {
      const { out, tally: t } = rewrite("a.ts", SOURCE, "en", { "漏洞扫描任务": { en: "Scan task" } });
      assert.equal(out, 'toast("Scan task");\ntoast("Scan task");\n');
      assert.deepEqual(t, tally(2));
    });
  });

  // length-ratio exists to catch bad MODEL output (a refusal, a runaway reply). A locked row was written by a person,
  // who decided its length; every other check protects the build and the shape of the rewrite, so it still applies.
  describe("R92: a locked row is exempt from length-ratio (and only that) when its site is rewritten", () => {
    const GLOSSARY = { terms: [{ zh: "漏洞", en: "vulnerability", ja: "", ko: "" }] };
    const SOURCE = 'toast("漏洞");\n';
    const EN = "Vulnerability"; // 13 letters for a 2-character source: over the 6x limit, and nothing else wrong
    const codes = (source, translation, lang) => validateTranslation({ source, translation, lang, glossary: GLOSSARY }).errors;
    const row = (lang, translation, locked) => ({ "漏洞": { [lang]: translation, locked } });

    test("(a) the real case: the glossary term itself, hand-fixed and locked, ships although it is over 6x its source", () => {
      assert.deepEqual(codes("漏洞", EN, "en"), ["length-ratio"]); // the premise: length-ratio is the only error
      const { out, tally: t } = rewrite("a.ts", SOURCE, "en", row("en", EN, true), { glossary: GLOSSARY });
      assert.equal(out, 'toast("Vulnerability");\n');
      assert.deepEqual(t, tally(1)); // no glossary deviation either: the ignored length-ratio is not a deviation
    });

    test("(b) the SAME translation on an UNLOCKED row stays Chinese: the exemption is tied to locked", () => {
      const { out, tally: t } = rewrite("a.ts", SOURCE, "en", row("en", EN, false), { glossary: GLOSSARY });
      assert.equal(out, SOURCE);
      assert.deepEqual(t, tally(0, { invalid: 1 }));
    });

    describe("(c) every other error on a locked row still makes the site invalid", () => {
      const toastN = "toast(`共 ${n} 条`);\n";
      const toastSave = 'toast("保存成功");\n';
      const toastScan = 'toast("漏洞扫描任务");\n';
      const cases = [
        { code: "placeholder-mismatch", key: "共 {0} 条", site: toastN, lang: "en", translation: "items", errors: ["placeholder-mismatch"] },
        { code: "han-in-en", key: "保存成功", site: toastSave, lang: "en", translation: "保存 OK", errors: ["han-in-en"] },
        { code: "han-in-ko", key: "保存成功", site: toastSave, lang: "ko", translation: "保存 OK", errors: ["han-in-ko"] },
        { code: "no-kana-in-ja", key: "漏洞扫描任务", site: toastScan, lang: "ja", translation: "脆弱性走査任務", errors: ["no-kana-in-ja"] },
        { code: "identical-to-source", key: "保存成功", site: toastSave, lang: "ja", translation: "保存成功", errors: ["identical-to-source"] },
        // over-long as well as wrong: the exemption takes length-ratio away, not the other error with it
        { code: "length-ratio + han-in-en", key: "漏洞", site: SOURCE, lang: "en", translation: "漏 Vulnerability", errors: ["han-in-en", "length-ratio"] },
      ];
      for (const { code, key, site, lang, translation, errors } of cases) {
        test(code, () => {
          assert.deepEqual(codes(key, translation, lang), errors); // the premise: the validator reports exactly these
          const { out, tally: t } = rewrite("a.ts", site, lang, { [key]: { [lang]: translation, locked: true } }, { glossary: GLOSSARY });
          assert.equal(out, site);
          assert.deepEqual(t, tally(0, { invalid: 1 }));
        });
      }
    });

    test("(d) a locked row that fails length-ratio AND glossary-term only: ships, counted in glossaryDeviations", () => {
      const translation = "Weakness list manager"; // over-long, and lacks "vulnerabilit"
      assert.deepEqual(codes("漏洞", translation, "en"), ["length-ratio", "glossary-term"]);
      const { out, tally: t } = rewrite("a.ts", SOURCE, "en", row("en", translation, true), { glossary: GLOSSARY });
      assert.equal(out, 'toast("Weakness list manager");\n');
      assert.deepEqual(t, tally(1, {}, 1));
    });

    describe("(e) the exemption is per language: each language is judged on its own value", () => {
      const EN_LONG = "Vulnerability";
      const JA_LONG = "セキュリティ上の脆弱性の一覧を表示します"; // 20 characters for a 2-character source
      const KO_LONG = "보안 취약점 목록을 표시하는 화면입니다"; // 21
      const KO_HAN = "보안 취약점 漏洞 목록을 표시하는 화면입니다"; // over-long AND Han

      test("all three over-long values of one locked row ship, each language its own value", () => {
        const rows = { "漏洞": { en: EN_LONG, ja: JA_LONG, ko: KO_LONG, locked: true } };
        for (const [lang, value] of [["en", EN_LONG], ["ja", JA_LONG], ["ko", KO_LONG]]) {
          assert.deepEqual(codes("漏洞", value, lang), ["length-ratio"], lang);
          const { out, tally: t } = rewrite("a.ts", SOURCE, lang, rows, { glossary: GLOSSARY });
          assert.equal(out, `toast("${value}");\n`, lang);
          assert.deepEqual(t, tally(1), lang);
        }
      });

      test("ko with Han (and over-long) stays Chinese while en and ja of the same locked row ship", () => {
        assert.deepEqual(codes("漏洞", KO_HAN, "ko"), ["han-in-ko", "length-ratio"]);
        const rows = { "漏洞": { en: EN_LONG, ja: JA_LONG, ko: KO_HAN, locked: true } };
        assert.equal(rewrite("a.ts", SOURCE, "en", rows, { glossary: GLOSSARY }).out, `toast("${EN_LONG}");\n`);
        assert.equal(rewrite("a.ts", SOURCE, "ja", rows, { glossary: GLOSSARY }).out, `toast("${JA_LONG}");\n`);
        const ko = rewrite("a.ts", SOURCE, "ko", rows, { glossary: GLOSSARY });
        assert.equal(ko.out, SOURCE);
        assert.deepEqual(ko.tally, tally(0, { invalid: 1 }));
      });
    });
  });

  test("locked and stale rows are used like any other", () => {
    const { out } = rewrite("a.ts", 'toast("保存成功");\ntoast("删除成功");', "en", {
      "保存成功": { en: "Saved", locked: true },
      "删除成功": { en: "Deleted", stale: "v0.1.0" },
    });
    assert.equal(out, 'toast("Saved");\ntoast("Deleted");');
  });

  test("an unknown locale and an unknown position throw", () => {
    assert.throws(() => inlineEmitter("fr", catalog({})), /locale/);
    assert.throws(() => emitOne(cand("weird", "保存成功"), "Saved"), /position/);
    assert.throws(() => inlineEmitter("en", catalog({}))(cand("weird", "保存成功")), /position/); // even with no row
  });
});

// ---- R46: rewriteFile -------------------------------------------------------------------------

describe("R46: rewriteFile applies non-overlapping edits and validates every span", () => {
  const span = (start, end, text) => ({ ...cand("ui-call", "k"), start, end, text });
  const byText = (c) => c.text ?? null;

  test("edits are applied by start whatever the input order; adjacent spans are fine", () => {
    assert.equal(rewriteFile("abcdef", [span(3, 5, "Y"), span(0, 3, "X")], byText), "XYf");
  });

  test("overlapping emitting spans throw", () => {
    assert.throws(() => rewriteFile("abcdef", [span(0, 3, "X"), span(2, 5, "Y")], byText), /overlap/);
    assert.throws(() => rewriteFile("abcdef", [span(1, 3, "X"), span(1, 3, "Y")], byText), /overlap/);
  });

  test("a null emitter may overlap an emitting one: it is untouched", () => {
    assert.equal(rewriteFile("abcdef", [span(0, 3, "X"), span(1, 4)], byText), "Xdef");
  });

  test("spans outside the source, start > end and non-integers throw, even when emit returns null", () => {
    for (const bad of [span(4, 7), span(-1, 2), span(3, 2), span(0.5, 2)]) {
      assert.throws(() => rewriteFile("abcdef", [bad], () => null), /span/, JSON.stringify([bad.start, bad.end]));
    }
  });

  test("emit is called exactly once per candidate; nothing emitted returns the source unchanged", () => {
    let calls = 0;
    const out = rewriteFile("abcdef", [span(0, 1), span(2, 3), span(2, 4)], () => (calls++, null));
    assert.equal(calls, 3);
    assert.equal(out, "abcdef");
  });
});

// ---- the Tagged import ----------------------------------------------------------------------

describe("R4: the Tagged import is added iff a rewrite emitted <Tagged", () => {
  const UNIT = "<p>共 {n} 条</p>";
  const TAGGED = '<p><Tagged text={"{0} items"} args={[n]} tags={[]} /></p>';
  const rows = { "共 {0} 条": { en: "{0} items" }, "搜索任务": { en: "Search tasks" } };
  const run = (source) => rewrite("a.tsx", source, "en", rows).out;

  test("after the last top-level import (after its trailing comment)", () => {
    const out = run(`import a from "a";\nimport { b } from "b"; // note\n\nexport const X = ${UNIT};\n`);
    assert.equal(out, `import a from "a";\nimport { b } from "b"; // note\n${IMPORT}\n\nexport const X = ${TAGGED};\n`);
  });

  test("after a leading \"use client\" directive when there is no import", () => {
    assert.equal(run(`"use client";\n\nexport const X = ${UNIT};\n`), `"use client";\n${IMPORT}\n\nexport const X = ${TAGGED};\n`);
    assert.equal(run(`'use client'\nexport const X = ${UNIT};\n`), `'use client'\n${IMPORT}\nexport const X = ${TAGGED};\n`);
  });

  test("a directive and imports: after the last import", () => {
    const out = run(`"use client";\nimport a from "a";\nexport const X = ${UNIT};\n`);
    assert.equal(out, `"use client";\nimport a from "a";\n${IMPORT}\nexport const X = ${TAGGED};\n`);
  });

  test("neither import nor directive: at the top of the file", () => {
    assert.equal(run(`export const X = ${UNIT};\n`), `${IMPORT}\nexport const X = ${TAGGED};\n`);
  });

  test("idempotent: a file that already imports Tagged gets no second import", () => {
    const source = `${IMPORT}\nexport const X = ${UNIT};\n`;
    assert.equal(run(source), `${IMPORT}\nexport const X = ${TAGGED};\n`);
  });

  test("no <Tagged emitted: no import", () => {
    const source = 'import a from "a";\nexport const X = <input placeholder="搜索任务" />;\n';
    assert.equal(run(source), 'import a from "a";\nexport const X = <input placeholder={"Search tasks"} />;\n');
  });

  test("the trigger is an emitted <Tagged, not any <Tagged text: a file mentioning it in a comment gets no import", () => {
    const source = '// see <Tagged />\nexport const X = <input placeholder="搜索任务" />;\n';
    assert.equal(run(source), '// see <Tagged />\nexport const X = <input placeholder={"Search tasks"} />;\n');
  });

  test("a CRLF file keeps CRLF, and candidates after CRLF lines land at the right offsets", () => {
    const source = `"use client";\r\nimport a from "a";\r\n\r\nexport const X = (\r\n  <div>\r\n    ${UNIT}\r\n    <input placeholder="搜索任务" />\r\n  </div>\r\n);\r\n`;
    const out = run(source);
    assert.equal(
      out,
      `"use client";\r\nimport a from "a";\r\n${IMPORT}\r\n\r\nexport const X = (\r\n  <div>\r\n    ${TAGGED}\r\n    <input placeholder={"Search tasks"} />\r\n  </div>\r\n);\r\n`,
    );
    assert.doesNotMatch(out, /(?<!\r)\n/);
  });
});

describe("offsets are UTF-16", () => {
  test("astral characters (an emoji and a Han extension-B character) before the spans", () => {
    const source = 'const s = "😀𠀀😀";\ntoast("保存成功");\nconst x = <input title="𠀀" placeholder="搜索任务" />;\n';
    const { out } = rewrite("a.tsx", source, "en", { "保存成功": { en: "Saved" }, "搜索任务": { en: "Search tasks" } });
    assert.equal(out, 'const s = "😀𠀀😀";\ntoast("Saved");\nconst x = <input title="𠀀" placeholder={"Search tasks"} />;\n');
  });
});

// ---- R47: the real tree ---------------------------------------------------------------------

describe("R47 real-tree gate: every web/src file rewritten with a synthetic catalog still parses", () => {
  const root = fileURLToPath(new URL("../../../web/src/", import.meta.url));
  /** @type {Map<string, string>} */
  const sources = new Map();
  const byFile = new Map();
  let keys = [];

  // 〔key〕の: placeholders and protected tokens preserved; the trailing kana satisfies no-kana-in-ja, which rejects
  // a kana-less ja value for a key of 5+ Han characters (〔key〕 alone fails that rule).
  const synth = (key) => `〔${key}〕の`;
  const reversed = (key) => {
    const found = key.match(/\{\d+\}/g) ?? [];
    if (found.length < 2) return key;
    const order = [...found].reverse();
    let i = 0;
    return key.replace(/\{\d+\}/g, () => order[i++]);
  };

  before(async () => {
    const r = await collectProject(root);
    for (const file of r.files) sources.set(file, await readFile(join(root, file), "utf8"));
    for (const c of r.candidates) byFile.set(c.file, [...(byFile.get(c.file) ?? []), c]);
    keys = [...new Set(r.candidates.map((c) => c.key))];
  });

  /** Rewrite every file; collect files whose output has syntax errors or a wrong import count. */
  function gate(locale, rows) {
    const emit = inlineEmitter(locale, catalog(rows));
    const problems = [];
    let changed = 0;
    for (const [file, source] of sources) {
      const out = rewriteFile(source, byFile.get(file) ?? [], emit);
      if (out !== source) changed++;
      const [first] = parseSource(file, out).parseDiagnostics;
      if (first) problems.push(`${file}: ${ts.flattenDiagnosticMessageText(first.messageText, " ")}`);
      const imports = out.split(IMPORT).length - 1;
      if (out.includes("<Tagged") !== (imports === 1)) problems.push(`${file}: ${imports} Tagged imports`);
    }
    return { problems, changed, tally: emit.tally };
  }

  test("the synthetic values pass the validator (so pass a can show invalid = 0)", () => {
    assert.ok(keys.length > 1000);
    const failing = keys.filter((k) => !validateTranslation({ source: k, translation: synth(k), lang: "ja", glossary: { terms: [] } }).ok);
    assert.deepEqual(failing, []);
  });

  test("zh: every file comes back byte for byte", () => {
    const rows = Object.fromEntries(keys.map((k) => [k, { ja: synth(k) }]));
    const { problems, changed, tally: t } = gate("zh", rows);
    assert.deepEqual(problems, []);
    assert.equal(changed, 0);
    assert.deepEqual(t, tally(0));
  });

  test("pass a (ja = 〔key〕の): every site rewritten, zero syntax diagnostics", (t) => {
    const rows = Object.fromEntries(keys.map((k) => [k, { ja: synth(k) }]));
    const r = gate("ja", rows);
    t.diagnostic(`pass a: ${r.changed} files changed, glossaryDeviations ${r.tally.glossaryDeviations}, tally ${JSON.stringify(r.tally)}`);
    assert.deepEqual(r.problems, []);
    assert.ok(Number.isFinite(r.tally.glossaryDeviations));
    assert.ok(r.tally.rewritten > 3000, String(r.tally.rewritten));
    assert.deepEqual(r.tally.unrewritten, tally(0).unrewritten);
    assert.equal(r.tally.rewritten, [...byFile.values()].flat().length);
  });

  test("pass b (placeholders reversed in keys with 2+ {i}): zero syntax diagnostics; only reorder-impure stays", (t) => {
    const rows = Object.fromEntries(keys.map((k) => [k, { ja: synth(reversed(k)) }]));
    const r = gate("ja", rows);
    t.diagnostic(`pass b: ${r.changed} files changed, glossaryDeviations ${r.tally.glossaryDeviations}, tally ${JSON.stringify(r.tally)}`);
    assert.deepEqual(r.problems, []);
    assert.ok(Number.isFinite(r.tally.glossaryDeviations));
    assert.ok(r.tally.rewritten > 3000, String(r.tally.rewritten));
    const { "reorder-impure": impure, ...rest } = r.tally.unrewritten;
    assert.deepEqual(rest, { missing: 0, invalid: 0, "crossed-tags": 0 });
    assert.equal(r.tally.rewritten + impure, [...byFile.values()].flat().length);
  });
});

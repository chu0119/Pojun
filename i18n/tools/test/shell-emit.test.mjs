import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { shellEmitter } from "../src/shell-emit.mjs";
import { Catalog } from "../src/catalog.mjs";

// ---- helpers ----------------------------------------------------------------------------------

/** A catalog from {key: {en?, ja?, ko?, locked?}}. */
function catalog(rows) {
  const lines = Object.entries(rows).map(([k, langs]) => JSON.stringify({ k, locked: false, refs: [], since: "v0.1.0", ...langs }));
  return Catalog.fromJsonl(lines.join("\n"));
}

/** A hand-made shell candidate: the span is the text between the quotes (or the heredoc body line). */
const cand = (key, extra = {}) => ({ key, file: "install.sh", line: 1, position: "shell-call", quote: "double", printfFormat: false, start: 0, end: 0, args: [], context: "", ...extra });

/** What the emitter returns for one candidate given one translation. */
function emitOne(c, translation, lang = "en", rowExtra = {}) {
  const emit = shellEmitter(lang, catalog({ [c.key]: { [lang]: translation, ...rowExtra } }));
  return { text: emit(c), tally: emit.tally };
}

// The emitted text replaces only the span inside the candidate's existing quotes, so it carries no quotes itself.
// Each case encodes what the shell does to the translated text, so that it reaches the output exactly as written.

describe("argument insertion", () => {
  test("an arg is inserted verbatim: it is shell syntax from the source, so escaping it would break `$IMAGE`", () => {
    const c = cand("镜像名（默认 {0}）", { quote: "heredoc", position: "shell-heredoc", args: ["$IMAGE"] });
    assert.equal(emitOne(c, "image name (default {0})").text, "image name (default $IMAGE)");
  });
});

describe("escaping by quote kind", () => {
  test("double quotes: a literal \", $ and ` in the translation are escaped so they do not end, expand or run", () => {
    const c = cand("文件 {0} 已存在", { args: ["$f"] });
    assert.equal(emitOne(c, 'file {0} says "exists" for $5 `now`').text, 'file $f says \\"exists\\" for \\$5 \\`now\\`');
  });

  test("heredoc: $ and backtick in the translation are escaped so they do not expand", () => {
    const c = cand("主目录下的配置", { quote: "heredoc", position: "shell-heredoc" });
    assert.equal(emitOne(c, "config under $HOME and `cwd`").text, "config under \\$HOME and \\`cwd\\`");
  });

  test("single quotes: an apostrophe closes the literal, writes a quote, and reopens it", () => {
    const c = cand("请输入 {0} 的名称", { quote: "single", args: ["$x"] });
    assert.equal(emitOne(c, "enter the name of {0}'s file").text, "enter the name of $x'\\''s file");
  });

  test("a backslash in the translation is doubled so it is not read as an escape", () => {
    const c = cand("路径 {0}", { args: ["$p"] });
    assert.equal(emitOne(c, "path {0}\\bin").text, "path $p\\\\bin");
  });
});

describe("printf format", () => {
  test("a literal % in the translation is doubled so printf does not read it as a conversion", () => {
    const c = cand("进度：{0}", { quote: "single", printfFormat: true, args: ["$p"] });
    assert.equal(emitOne(c, "progress: {0} (50% done)").text, "progress: $p (50%% done)");
  });

  test("a translation that keeps the key's own %% is not doubled again: the output is still %% (install.sh:819 shape)", () => {
    // The extractor leaves a literal %% in the key, so a translator may copy it verbatim or write a single %.
    // Both forms must come out as one printf-level %%, never %%%%.
    const c = cand("进度 50%% 完成", { quote: "single", printfFormat: true });
    assert.equal(emitOne(c, "50%% done").text, "50%% done");
    assert.equal(emitOne(c, "50% done").text, "50%% done");
  });
});

describe("unusable translations stay Chinese and are tallied", () => {
  test("a missing translation returns null and is tallied as missing", () => {
    const emit = shellEmitter("en", catalog({}));
    assert.equal(emit(cand("未知参数")), null);
    assert.deepEqual(emit.tally, { rewritten: 0, glossaryDeviations: 0, unrewritten: { missing: 1, invalid: 0, "crossed-tags": 0, "reorder-impure": 0 } });
  });

  test("a translation that drops a placeholder returns null and is tallied as invalid", () => {
    const { text, tally } = emitOne(cand("文件 {0} 已存在", { args: ["$f"] }), "file already exists");
    assert.equal(text, null);
    assert.deepEqual(tally.unrewritten, { missing: 0, invalid: 1, "crossed-tags": 0, "reorder-impure": 0 });
  });

  test("a locked row is exempt from length-ratio: a person chose that length, so the site is still rewritten", () => {
    const { text, tally } = emitOne(cand("是的"), "yes, indeed, certainly, absolutely", "en", { locked: true });
    assert.equal(text, "yes, indeed, certainly, absolutely");
    assert.equal(tally.rewritten, 1);
  });

  // A heredoc unit is one body line. A newline in its translation would end that line early, and the next injected
  // line could be the heredoc's own delimiter: everything after it, up to the real delimiter, would then run as shell
  // code in a script run under sudo. No escaping can make a newline safe there, so the translation is refused.
  test("heredoc: a translation containing a newline is refused (invalid), never spliced into the body", () => {
    const c = cand("用法说明文字", { quote: "heredoc", position: "shell-heredoc" });
    const { text, tally } = emitOne(c, "usage\nEOF\ntouch /tmp/pwned\ncat <<EOF", "en", { locked: true });
    assert.equal(text, null);
    assert.deepEqual(tally.unrewritten, { missing: 0, invalid: 1, "crossed-tags": 0, "reorder-impure": 0 });
  });

  test("inside double or single quotes a newline is literal text and is allowed (install.sh:388 is a two-line message)", () => {
    const dq = cand("第一行\n  第二行");
    assert.equal(emitOne(dq, "first line\n  second line").text, "first line\n  second line");
    const sq = cand("第一行\n第二行", { quote: "single" });
    assert.equal(emitOne(sq, "first line\nsecond line").text, "first line\nsecond line");
  });

  test("any other control character (CR, ESC, NUL) is refused in every quote kind: none belongs in installer text", () => {
    for (const quote of ["double", "single", "heredoc"]) {
      for (const ctl of ["\r", "\x1b[2J", "\0"]) {
        const { text, tally } = emitOne(cand("清屏测试", { quote }), `clear${ctl}test`);
        assert.equal(text, null, `${quote} ${JSON.stringify(ctl)}`);
        assert.equal(tally.unrewritten.invalid, 1);
      }
    }
  });

  test("a tab is ordinary text and is allowed", () => {
    assert.equal(emitOne(cand("列\t列", { quote: "heredoc", position: "shell-heredoc" }), "col\tcol").text, "col\tcol");
  });

  test("zh is the identity: it always returns null and tallies nothing", () => {
    const emit = shellEmitter("zh", catalog({ 是: { en: "yes" } }));
    assert.equal(emit(cand("是")), null);
    assert.equal(emit.tally.rewritten, 0);
  });
});

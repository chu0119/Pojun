// <Tagged> and its parser, run from the real web sources (transpiled by the helper) and compared as exact markup.
//
// The contract under test is what the emitter writes (src/emit.mjs): `text` holds literal markers {n} (an index into
// `args`) and <n>…</n> (an index into `tags`), each tag one arrow `(__c) => <b>{__c}</b>`. A translation may reorder
// markers, nest tags, or - if it slipped past the validator - break them; the page must still render.

import { test, describe, before } from "node:test";
import assert from "node:assert/strict";
import { loadWebModule, loadWebSource, webRequire } from "./helpers/load-web-ts.mjs";
import { Catalog } from "../src/catalog.mjs";
import { collectSources } from "../src/extract/collect.mjs";
import { rewriteFile, inlineEmitter } from "../src/rewrite.mjs";

const { createElement: h, Fragment } = webRequire("react");
const { renderToStaticMarkup } = webRequire("react-dom/server");

let parseTagged;
let Tagged;
before(() => {
  ({ parseTagged } = loadWebModule("lib/i18n/parse-tagged.ts"));
  ({ Tagged } = loadWebModule("components/i18n-tagged.tsx"));
});

/** Markup of <Tagged>; fails if React logged anything (a missing key, an invalid child). */
function render(text, args = [], tags = []) {
  const logged = [];
  const original = console.error;
  console.error = (...a) => logged.push(a.map(String).join(" "));
  try {
    const markup = renderToStaticMarkup(h(Tagged, { text, args, tags }));
    assert.deepEqual(logged, [], "React reported a problem while rendering");
    return markup;
  } finally {
    console.error = original;
  }
}

const bold = (c) => h("b", null, c);
const italic = (c) => h("i", null, c);
const arg = (index) => ({ type: "arg", index });
const tag = (index, ...children) => ({ type: "tag", index, children });

describe("parseTagged: exact node trees", () => {
  const cases = [
    ["empty text has no nodes", "", []],
    ["text without markers is one text node", "已更新", ["已更新"]],
    ["an arg marker", "已更新到 {0}", ["已更新到 ", arg(0)]],
    ["adjacent args and a repeated index", "{1}{0}{1}", [arg(1), arg(0), arg(1)]],
    ["a tag around an arg", "共 <0>{0}</0> 条", ["共 ", tag(0, arg(0)), " 条"]],
    ["tags in swapped order", "<1>B</1><0>A</0>", [tag(1, "B"), tag(0, "A")]],
    ["nested tags", "<0>a<1>x</1>b</0>", [tag(0, "a", tag(1, "x"), "b")]],
    ["an empty tag", "<0></0>", [tag(0)]],
    ["a multi-digit index", "{12} <10>x</10>", [arg(12), " ", tag(10, "x")]],
    ["markers that are not numbers stay text", "{x} <b> </b> {} <> {0 } < 0>", ["{x} <b> </b> {} <> {0 } < 0>"]],
    ["a leading zero is not a marker (the extractor never writes one)", "{01} <00>x</00>", ["{01} <00>x</00>"]],
    ["an index beyond a safe integer is text", "{99999999999999999999}", ["{99999999999999999999}"]],
    ["HTML-looking text is plain text", "a<b", ["a<b"]],
  ];
  for (const [name, text, expected] of cases) {
    test(name, () => assert.deepEqual(parseTagged(text), expected));
  }

  // The policy for broken tags is all or nothing: if the tag markers do not nest, none of them is a tag. Args still are.
  const broken = [
    ["crossed", "<0><1>x</0></1>", ["<0><1>x</0></1>"]],
    ["unclosed", "<0>x", ["<0>x"]],
    ["stray close", "x</0>", ["x</0>"]],
    ["a close that matches nothing next to a good pair", "<0>a</0> </1>", ["<0>a</0> </1>"]],
    ["close before open", "</0>x<0>", ["</0>x<0>"]],
    ["args inside broken tags are still args", "<0>{0}<1></0></1>", ["<0>", arg(0), "<1></0></1>"]],
  ];
  for (const [name, text, expected] of broken) {
    test(`broken tags, ${name}: tag markers become one merged text`, () => assert.deepEqual(parseTagged(text), expected));
  }

  test("never throws, whatever the text", () => {
    for (const text of ["<", ">", "{", "}", "</", "<0", "0>", "{0", "<0><", "<//0>", "{{0}}", "<<0>>", "</0></0>", "<0>{0</0>", "\u0000", "😀<0>😀</0>"]) {
      assert.doesNotThrow(() => parseTagged(text), text);
    }
    assert.deepEqual(parseTagged("{{0}}"), ["{", arg(0), "}"]);
    assert.deepEqual(parseTagged("<<0>>"), ["<<0>>"]);
  });
});

describe("Tagged: exact markup", () => {
  test("text without markers renders as itself", () => {
    assert.equal(render("保存成功"), "保存成功");
    assert.equal(render("Saved"), "Saved");
    assert.equal(render(""), "");
  });

  test("an arg is substituted", () => {
    assert.equal(render("已更新到 {0}", ["v1.2"]), "已更新到 v1.2");
  });

  test("a tag wraps what is between its markers", () => {
    assert.equal(render("共 <0>{0}</0> 条", [3], [bold]), "共 <b>3</b> 条");
  });

  test("a reordered, ja-style translation puts the args where it says", () => {
    assert.equal(render("{1} に {0}", ["A", "B"]), "B に A");
  });

  test("an element arg renders as an element", () => {
    assert.equal(render("see {0} now", [h("i", null, "x")]), "see <i>x</i> now");
  });

  test("the number 0 renders as 0, not as nothing", () => {
    assert.equal(render("n={0}", [0]), "n=0");
  });

  test("null, undefined and false args render nothing", () => {
    assert.equal(render("a{0}b{1}c{2}d", [null, undefined, false]), "abcd");
  });

  test("tags in swapped order", () => {
    assert.equal(render("<1>B</1><0>A</0>", [], [bold, italic]), "<i>B</i><b>A</b>");
  });

  test("nested tags", () => {
    assert.equal(render("<0><1>x</1></0>", [], [bold, italic]), "<b><i>x</i></b>");
  });

  test("an arg may appear twice: it renders twice", () => {
    assert.equal(render("{0}-{0}", ["z"]), "z-z");
  });

  test("text is never HTML: React escapes it, and an arg that looks like a marker is not read again", () => {
    assert.equal(render("a<b"), "a&lt;b");
    assert.equal(render("<script>alert(1)</script>"), "&lt;script&gt;alert(1)&lt;/script&gt;");
    assert.equal(render("{0}", ["<i>{1}</i>", "no"]), "&lt;i&gt;{1}&lt;/i&gt;");
  });

  test("markers that are not numbers stay text", () => {
    assert.equal(render("{x} <b>y</b>"), "{x} &lt;b&gt;y&lt;/b&gt;");
  });

  describe("a bad translation must not crash the page", () => {
    test("crossed tags: literal text, and neither tag function runs", () => {
      const calls = [];
      const spy = (c) => (calls.push(c), bold(c));
      assert.equal(render("<0><1>x</0></1>", [], [spy, spy]), "&lt;0&gt;&lt;1&gt;x&lt;/0&gt;&lt;/1&gt;");
      assert.equal(calls.length, 0);
    });

    test("an unclosed or a stray tag marker: literal text", () => {
      assert.equal(render("<0>x", [], [bold]), "&lt;0&gt;x");
      assert.equal(render("x</0>", [], [bold]), "x&lt;/0&gt;");
    });

    test("an arg index that is out of range renders its marker", () => {
      assert.equal(render("a {5} b", ["only"]), "a {5} b");
      assert.equal(render("{0} {1}", []), "{0} {1}");
    });

    test("a tag index that is out of range renders its markers around the (still rendered) content", () => {
      assert.equal(render("<7>x</7>", [], [bold]), "&lt;7&gt;x&lt;/7&gt;");
      assert.equal(render("<2>{0}</2>", ["v"], [bold]), "&lt;2&gt;v&lt;/2&gt;");
      assert.equal(render("<0>in</0> <3>out</3>", [], [bold]), "<b>in</b> &lt;3&gt;out&lt;/3&gt;");
    });

    // The boundary: with N args or tags, index N is the first one that does not exist (an off-by-one here is a crash
    // for tags, calling undefined, and a silently dropped marker for args).
    test("the first index past the tags is out of range: markers shown, nothing called", () => {
      assert.equal(render("<1>x</1>", [], [bold]), "&lt;1&gt;x&lt;/1&gt;");
      assert.equal(render("<0>x</0>", [], []), "&lt;0&gt;x&lt;/0&gt;");
      assert.equal(render("<0>a</0><1>b</1>", [], [bold]), "<b>a</b>&lt;1&gt;b&lt;/1&gt;");
    });

    test("the first index past the args is out of range: its marker is shown", () => {
      assert.equal(render("{1}", ["only"]), "{1}");
      assert.equal(render("{0}", []), "{0}");
      assert.equal(render("{0}|{1}", ["a"]), "a|{1}");
    });

    test("the same tag index twice is rendered twice", () => {
      assert.equal(render("<0>a</0><0>b</0>", [], [bold]), "<b>a</b><b>b</b>");
    });
  });

  test("each tag function runs once per occurrence, with its content", () => {
    const calls = [];
    const spy = (c) => (calls.push(renderToStaticMarkup(h(Fragment, null, c))), bold(c));
    assert.equal(render("<0>a<1>b</1></0><2>c</2>", [], [spy, spy, spy]), "<b>a<b>b</b></b><b>c</b>");
    assert.deepEqual(calls, ["b", "a<b>b</b>", "c"]); // the inner tag is rendered first
  });
});

describe("Tagged: what the rewriter really emits renders", () => {
  /** Rewrite `source` for `locale` with one catalog row, run the result against the real <Tagged>, return what `X` renders. */
  function renderRewritten(source, key, locale, value, ...xArgs) {
    const catalog = Catalog.fromJsonl(JSON.stringify({ k: key, locked: false, refs: [], since: "v0.1.0", [locale]: value }));
    const { candidates } = collectSources(new Map([["a.tsx", source]]));
    const out = rewriteFile(source, candidates, inlineEmitter(locale, catalog));
    assert.match(out, /<Tagged /);
    const { X } = loadWebSource(out, "a.tsx");
    return renderToStaticMarkup(X(...xArgs));
  }

  test("a unit with a tag and an arg (en)", () => {
    const source = `export const X = (n) => <p>共 <b className="x">{n}</b> 条</p>;\n`;
    assert.equal(renderRewritten(source, "共 <0>{0}</0> 条", "en", "Total <0>{0}</0> items", 5), '<p>Total <b class="x">5</b> items</p>');
  });

  test("a translation that reorders args and tags (ja)", () => {
    const source = `export const X = (a, n) => <p>{a} 查看 <b>{n}</b></p>;\n`;
    assert.equal(renderRewritten(source, "{0} 查看 <0>{1}</0>", "ja", "<0>{1}</0> を {0} で見る", "Alice", 7), "<p><b>7</b> を Alice で見る</p>");
  });

  test("an element arg stays an element", () => {
    const source = `export const X = (u) => <p>已更新到 {u}</p>;\n`;
    assert.equal(renderRewritten(source, "已更新到 {0}", "en", "Updated to {0}", h("code", null, "v1")), "<p>Updated to <code>v1</code></p>");
  });
});

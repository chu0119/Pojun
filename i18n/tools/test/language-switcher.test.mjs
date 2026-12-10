// The language switcher, run from the real web source (transpiled by the helper).
//
// Two things matter beyond looks: the first render must not depend on the locale (the static HTML and the first client
// render have to be identical, or React reports hydration error #418), and the cookie it writes is what the server
// reads to pick the locale build, so its exact text is a contract.

import { test, describe, before } from "node:test";
import assert from "node:assert/strict";
import { loadWebModule, webRequire } from "./helpers/load-web-ts.mjs";

const { createElement: h } = webRequire("react");
const { renderToStaticMarkup } = webRequire("react-dom/server");

let LanguageSwitcher;
let languageCookie;
let toLanguage;
before(() => {
  ({ LanguageSwitcher, languageCookie, toLanguage } = loadWebModule("components/language-switcher.tsx"));
});

describe("LanguageSwitcher", () => {
  test("renders a native select of the four native names, with zh selected, without touching the document", () => {
    assert.equal(typeof document, "undefined", "this test must run where reading the document would throw");
    const markup = renderToStaticMarkup(h(LanguageSwitcher));
    assert.equal(
      markup.replace(/ class="[^"]*"/, ""),
      '<select aria-label="Language">' +
        '<option value="zh" selected="">中文</option>' +
        '<option value="en">English</option>' +
        '<option value="ja">日本語</option>' +
        '<option value="ko">한국어</option>' +
        "</select>",
    );
  });

  // The left edge belongs to the sidebar (fixed, z-10, its footer is the account menu), dialogs are z-50 and the build
  // guard banner sits bottom-centre, so the corner that is free is bottom-right, under modals but above the page.
  test("is fixed to the bottom-right corner, under modals, and dimmed until pointed at or focused", () => {
    const [, classes] = /class="([^"]*)"/.exec(renderToStaticMarkup(h(LanguageSwitcher)));
    const list = classes.split(" ");
    for (const c of ["fixed", "bottom-3", "right-3", "z-40", "opacity-70", "hover:opacity-100", "focus-within:opacity-100"]) {
      assert.ok(list.includes(c), `class ${c} in "${classes}"`);
    }
    for (const c of ["left-3", "left-0", "z-50"]) assert.ok(!list.includes(c), `class ${c} must not be in "${classes}"`);
  });
});

describe("toLanguage", () => {
  test("a supported code is itself", () => {
    for (const code of ["zh", "en", "ja", "ko"]) assert.equal(toLanguage(code), code);
  });

  test("anything else falls back to zh", () => {
    for (const code of ["", "fr", "zh-CN", "EN", " en", "en-US", "undefined"]) assert.equal(toLanguage(code), "zh", JSON.stringify(code));
  });
});

describe("languageCookie", () => {
  test("is the cookie the server reads: path /, one year, SameSite=Lax", () => {
    assert.equal(languageCookie("ja"), "pojun_lang=ja; path=/; max-age=31536000; SameSite=Lax");
    assert.equal(languageCookie("zh"), "pojun_lang=zh; path=/; max-age=31536000; SameSite=Lax");
  });
});

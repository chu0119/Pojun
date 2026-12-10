// What the language switcher DOES, not how it renders: the effect that reads <html lang> after mount, and the change
// handler that writes the cookie and reloads. Static markup (language-switcher.test.mjs) runs neither, so here the
// real component is loaded against a hand-driven hook runtime (helpers/fake-react.mjs) and fake `document` and
// `location` passed in as its free variables.

import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { loadWebModuleWith, webRequire } from "./helpers/load-web-ts.mjs";
import { fakeReact } from "./helpers/fake-react.mjs";

const COOKIE_KO = "pojun_lang=ko; path=/; max-age=31536000; SameSite=Lax";

/**
 * A switcher mounted on a page whose <html lang> is `lang`.
 * `events` is everything the page was asked to do, in order: ["cookie", text] and ["reload"]. `langReads` counts reads
 * of document.documentElement.lang.
 */
function mount(lang) {
  const events = [];
  const state = { langReads: 0 };
  const document = {
    documentElement: {
      get lang() {
        state.langReads++;
        return lang;
      },
    },
    set cookie(text) {
      events.push(["cookie", text]);
    },
  };
  const location = { reload: () => events.push(["reload"]) };
  const rt = fakeReact(webRequire("react"));
  const { LanguageSwitcher } = loadWebModuleWith("components/language-switcher.tsx", { modules: { react: rt.react }, globals: { document, location } });
  return {
    events,
    state,
    render: () => rt.render(LanguageSwitcher),
    runEffects: () => rt.runEffects(),
  };
}

const options = (select) => select.props.children.map((o) => [o.props.value, o.props.children]);

describe("the first render does not depend on the page", () => {
  test("it shows zh and does not read <html lang>, whatever that is (so the static HTML and the first client render agree)", () => {
    for (const lang of ["ja", "en", "ko", "fr", ""]) {
      const page = mount(lang);
      assert.equal(page.render().props.value, "zh", `lang=${JSON.stringify(lang)}`);
      assert.equal(page.state.langReads, 0, `lang=${JSON.stringify(lang)}`);
    }
  });
});

describe("after mount the effect reads <html lang>", () => {
  for (const [lang, shown] of [["ja", "ja"], ["en", "en"], ["ko", "ko"], ["zh", "zh"], ["", "zh"], ["fr", "zh"], ["zh-CN", "zh"], ["EN", "zh"]]) {
    test(`lang=${JSON.stringify(lang)} -> the select shows ${shown}`, () => {
      const page = mount(lang);
      page.render();
      page.runEffects();
      assert.equal(page.state.langReads, 1);
      assert.equal(page.render().props.value, shown);
    });
  }

  test("the effect runs once: a later render does not queue it again", () => {
    const page = mount("ja");
    page.render();
    page.runEffects();
    page.render();
    page.runEffects();
    assert.equal(page.state.langReads, 1);
  });

  test("nothing is written and the page is not reloaded just by mounting", () => {
    const page = mount("ja");
    page.render();
    page.runEffects();
    page.render();
    assert.deepEqual(page.events, []);
  });
});

describe("choosing a language", () => {
  /** Mount on a ja page, then choose `value` in the select. */
  function choose(value) {
    const page = mount("ja");
    page.render();
    page.runEffects();
    page.render().props.onChange({ target: { value } });
    return page;
  }

  test("writes the cookie once and THEN reloads once", () => {
    assert.deepEqual(choose("ko").events, [["cookie", COOKIE_KO], ["reload"]]);
  });

  test("the select shows the choice while the reload is on its way", () => {
    assert.equal(choose("ko").render().props.value, "ko");
  });

  test("only a supported language is ever written into the cookie", () => {
    assert.deepEqual(choose("ko; path=/x").events, [["cookie", "pojun_lang=zh; path=/; max-age=31536000; SameSite=Lax"], ["reload"]]);
  });
});

describe("the select", () => {
  test("is labelled Language and offers the four native names in order, valued by code", () => {
    const select = mount("ja").render();
    assert.equal(select.type, "select");
    assert.equal(select.props["aria-label"], "Language");
    assert.deepEqual(options(select), [["zh", "中文"], ["en", "English"], ["ja", "日本語"], ["ko", "한국어"]]);
  });
});

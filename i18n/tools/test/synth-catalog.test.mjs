// The synthetic-catalog helper the real build test uses (test/real/build-locales.real.mjs). It must produce values
// the validator accepts, or the real test would measure "invalid" sites instead of compiling rewritten ones.

import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { fill, synthCatalog } from "./helpers/synth-catalog.mjs";
import { inlineEmitter } from "../src/emit.mjs";

describe("synth-catalog: fill", () => {
  test("each Han character becomes the filler; markers and other text stay", () => {
    assert.equal(fill("共 <0>{0}</0> 条记录", "x"), "x <0>{0}</0> xxx");
    assert.equal(fill("删除 {0} 吗？", "あ"), "ああ {0} あ？");
    assert.equal(fill("任务", "가"), "가가");
  });

  test("a non-BMP Han character is one character", () => {
    assert.equal(fill("𠀀字", "x"), "xx");
  });

  test("protected tokens are kept whole", () => {
    assert.equal(fill("运行 `扫描 --全部` 命令", "x"), "xx `扫描 --全部` xx");
  });

  test("a key whose Han is all inside tokens gets the filler in front, so it is not identical", () => {
    assert.equal(fill("`扫描`", "x"), "x`扫描`");
  });
});

describe("synth-catalog: synthCatalog", () => {
  test("one row per distinct key with en, ja and ko, each emitted by the real emitter", () => {
    const keys = ["保存", "保存", "共 <0>{0}</0> 条记录", "检测到一个严重的安全问题"];
    const catalog = synthCatalog(keys);
    assert.equal(catalog.rows().length, 3);
    assert.deepEqual(
      { en: catalog.get("保存").en, ja: catalog.get("保存").ja, ko: catalog.get("保存").ko },
      { en: "xx", ja: "ああ", ko: "가가" },
    );
    for (const lang of ["en", "ja", "ko"]) {
      const emit = inlineEmitter(lang, catalog);
      emit({ key: "检测到一个严重的安全问题", file: "a.tsx", line: 1, position: "attr", start: 0, end: 1, args: [], context: "" });
      assert.equal(emit.tally.rewritten, 1, lang);
    }
  });

  test("is deterministic", () => {
    const keys = ["乙", "甲 {0}", "丙丁"];
    assert.equal(synthCatalog(keys).toJsonl(), synthCatalog([...keys].reverse()).toJsonl());
  });

  test("fails loud when a value would not validate (here: a glossary term the filler cannot contain)", () => {
    const glossary = { terms: [{ zh: "漏洞", en: "vulnerability", ja: "脆弱性", ko: "취약점" }] };
    assert.throws(() => synthCatalog(["发现漏洞"], { glossary }), /glossary-term/);
  });
});

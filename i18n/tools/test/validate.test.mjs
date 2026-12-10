import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { validateTranslation } from "../src/validate.mjs";
import { loadGlossary } from "../src/glossary.mjs";

// The validator is the quality gate for LLM translations of a security tool's UI: a translation that
// fails is retried once and then left in Chinese, so a false pass ships a wrong string and a false
// failure costs an LLM call. Each rule below is pinned on both sides of its boundary.

const GLOSSARY_PATH = fileURLToPath(new URL("../../glossary.yml", import.meta.url));
const NONE = { terms: [] };
const check = (source, translation, lang = "en", glossary = NONE) =>
  validateTranslation({ source, translation, lang, glossary });
const errorsOf = (...args) => check(...args).errors;

const GLOSSARY = {
  terms: [
    { zh: "SQL 注入", en: "SQL injection", ja: "SQLインジェクション", ko: "SQL 인젝션" },
    { zh: "漏洞", en: "vulnerability", ja: "脆弱性", ko: "취약점" },
    { zh: "漏洞扫描", en: "security scan", ja: "セキュリティスキャン", ko: "보안 스캔" },
  ],
};

describe("validateTranslation: result shape", () => {
  test("a clean translation is ok with no errors", () => {
    assert.deepEqual(check("已更新到 {0}", "Updated to {0}"), { ok: true, errors: [] });
  });

  test("ok is false exactly when errors is non-empty", () => {
    const bad = check("已更新到 {0}", "Updated to");
    assert.deepEqual(bad, { ok: false, errors: ["placeholder-mismatch"] });
  });

  test("an unsupported lang throws (a typo must not validate as nothing)", () => {
    for (const lang of ["fr", "EN", "zh", "", undefined, null]) {
      // Direct call: check() would turn undefined into its default "en".
      assert.throws(() => validateTranslation({ source: "任务", translation: "Task", lang, glossary: NONE }), /lang/, String(lang));
    }
  });

  test("returns every applicable code once each, in the fixed order (en)", () => {
    const source = "查看 https://x.io/a 的 SQL 注入 {0}";
    const glossary = { terms: [GLOSSARY.terms[0]] };
    assert.deepEqual(errorsOf(source, "任务", "en", glossary), [
      "placeholder-mismatch",
      "protected-token-missing",
      "han-in-en",
      "length-ratio",
      "glossary-term",
    ]);
  });

  test("order for ja: no-kana-in-ja comes before identical-to-source", () => {
    const source = "已更新到最新版本了，请重启服务以生效";
    assert.deepEqual(errorsOf(source, source, "ja"), ["no-kana-in-ja", "identical-to-source"]);
  });

  test("order for en and ko: han check comes before identical-to-source", () => {
    const source = "已更新到最新版本了，请重启服务以生效";
    assert.deepEqual(errorsOf(source, source, "en"), ["han-in-en", "identical-to-source"]);
    assert.deepEqual(errorsOf(source, source, "ko"), ["han-in-ko", "identical-to-source"]);
  });

  test("a rule that fails in several places is reported once", () => {
    const source = "访问 https://a.io/x 和 https://b.io/y 了解 XSS 与 SQL 注入";
    const glossary = { terms: [{ zh: "XSS", en: "XSS", ja: "XSS", ko: "XSS" }, GLOSSARY.terms[0]] };
    assert.deepEqual(errorsOf(source, "Learn more about it please", "en", glossary), [
      "protected-token-missing",
      "glossary-term",
    ]);
  });

  test("does not mutate its inputs", () => {
    const deepFreeze = (o) => {
      Object.values(o).forEach((v) => typeof v === "object" && v !== null && deepFreeze(v));
      return Object.freeze(o);
    };
    const input = deepFreeze({
      source: "启动漏洞扫描 {0}",
      translation: "Start the scan",
      lang: "en",
      glossary: structuredClone(GLOSSARY),
    });
    const before = structuredClone(input);
    // Frozen inputs make any in-place sort/splice throw in strict-mode ESM.
    assert.deepEqual(validateTranslation(input).errors, ["placeholder-mismatch", "glossary-term"]);
    assert.deepEqual(input, before);
  });
});

describe("validateTranslation: placeholder-mismatch", () => {
  test("a dropped placeholder fails", () => {
    assert.deepEqual(errorsOf("已更新到 {0}", "Updated to"), ["placeholder-mismatch"]);
  });

  test("an added placeholder fails", () => {
    assert.deepEqual(errorsOf("已删除", "Deleted {0}"), ["placeholder-mismatch"]);
  });

  test("a reordered multiset passes (JA/KO word order differs)", () => {
    assert.deepEqual(errorsOf("把 {0} 移到 {1}", "Move {1} from {0}"), []);
    assert.deepEqual(errorsOf("把 {0} 移到 {1}", "{1}(으)로 {0} 이동", "ko"), []);
    assert.deepEqual(errorsOf("把 {0} 移到 {1}", "{1} に {0} を移動", "ja"), []);
  });

  test("counts matter: {0}{0} against {0} fails in both directions", () => {
    assert.deepEqual(errorsOf("{0} 与 {0} 相同", "{0} is the same"), ["placeholder-mismatch"]);
    assert.deepEqual(errorsOf("已删除 {0}", "Deleted {0} {0}"), ["placeholder-mismatch"]);
  });

  test("same number of placeholders but different members fails", () => {
    assert.deepEqual(errorsOf("{0} 对 {1}", "{0} to {0}"), ["placeholder-mismatch"]);
  });

  test("numbered JSX tags are placeholders too", () => {
    assert.deepEqual(errorsOf("共 <0>{0}</0> 条", "<0>{0}</0> in total"), []);
    assert.deepEqual(errorsOf("共 <0>{0}</0> 条", "{0} in total"), ["placeholder-mismatch"]);
    assert.deepEqual(errorsOf("共 <0>{0}</0> 条", "<0>{0}</0> in <1>total</1>"), ["placeholder-mismatch"]);
  });
});

describe("validateTranslation: placeholder-mismatch (tag order)", () => {
  // A closing tag ahead of its opening tag is unparsable JSX at rewrite time and breaks the build, so tag
  // order is validated even though the multiset (and so the earlier checks) is the same.
  const SOURCE = "共 <0>{0}</0> 条";

  test("a closing tag before its opening tag fails", () => {
    assert.deepEqual(errorsOf(SOURCE, "</0>共 <0>{0}", "ja"), ["placeholder-mismatch"]);
    assert.deepEqual(errorsOf(SOURCE, "</0>total <0>{0}"), ["placeholder-mismatch"]);
  });

  test("an opening tag before its closing tag passes, including after JA/KO reordering", () => {
    assert.deepEqual(errorsOf(SOURCE, "<0>{0}</0> in total"), []);
    assert.deepEqual(errorsOf(SOURCE, "<0>{0}</0>件", "ja"), []);
    assert.deepEqual(errorsOf(SOURCE, "<0>{0}</0>건", "ko"), []);
  });

  test("{n} placeholders stay order-insensitive inside and around tags", () => {
    assert.deepEqual(errorsOf("<0>{0}</0> 和 {1}", "{1} and <0>{0}</0>"), []);
    assert.deepEqual(errorsOf("<0>{0}</0> 和 {1}", "<0>{1}</0> and {0}"), []);
  });

  test("each tag number is judged on its own, and sibling tags may swap places", () => {
    const source = "<0>甲</0>和<1>乙</1>";
    assert.deepEqual(errorsOf(source, "<1>B</1> and <0>A</0>"), []);
    assert.deepEqual(errorsOf(source, "<0>A</0> and </1>B<1>"), ["placeholder-mismatch"]);
    assert.deepEqual(errorsOf(source, "</0>A<0> and <1>B</1>"), ["placeholder-mismatch"]);
    // `<0>` being open does not license a `</1>` that has no `<1>` before it.
    assert.deepEqual(errorsOf("<0>甲<1>乙</1>丙</0>", "<0>A </1>B<1> C</0>"), ["placeholder-mismatch"]);
    assert.deepEqual(errorsOf("<0>甲<1>乙</1>丙</0>", "<0>A <1>B</1> C</0>"), []);
  });

  test("a repeated tag number pairs up in order: an extra close before an open fails", () => {
    const source = "<0>甲</0>和<0>乙</0>";
    assert.deepEqual(errorsOf(source, "<0>A</0> and <0>B</0>"), []);
    assert.deepEqual(errorsOf(source, "<0>A <0>B</0> C</0>"), []); // two opens, then two closes
    assert.deepEqual(errorsOf(source, "<0>A</0></0> and B<0>"), ["placeholder-mismatch"]);
  });

  test("tag order is only the extra check: a missing tag is still a mismatch", () => {
    assert.deepEqual(errorsOf(SOURCE, "<0>{0} in total"), ["placeholder-mismatch"]);
  });
});

describe("validateTranslation: protected-token-missing", () => {
  test("a URL kept verbatim passes, a dropped URL fails", () => {
    assert.deepEqual(errorsOf("访问 https://x.io/a", "Visit https://x.io/a"), []);
    assert.deepEqual(errorsOf("访问 https://x.io/a", "Visit the site"), ["protected-token-missing"]);
  });

  test("an altered token fails (verbatim means verbatim)", () => {
    assert.deepEqual(errorsOf("访问 https://x.io/a", "Visit https://x.io/b"), ["protected-token-missing"]);
    assert.deepEqual(errorsOf("运行 `nmap -sV {0}`", "Run `nmap -sS {0}`"), ["protected-token-missing"]);
    assert.deepEqual(errorsOf("欢迎使用 Pojun", "Welcome to pojun"), ["protected-token-missing"]);
    assert.deepEqual(errorsOf("见 CWE-79", "See CWE 79"), ["protected-token-missing"]);
  });

  test("every token is required: one of two missing fails, both present passes", () => {
    const source = "用 `nmap -sV {0}` 读取 /etc/passwd";
    assert.deepEqual(errorsOf(source, "Use `nmap -sV {0}` to read /etc/passwd"), []);
    assert.deepEqual(errorsOf(source, "Use `nmap -sV {0}` to read the file"), ["protected-token-missing"]);
    assert.deepEqual(errorsOf(source, "Use nmap to read /etc/passwd {0}"), ["protected-token-missing"]);
  });

  test("tokens may move within the sentence", () => {
    assert.deepEqual(errorsOf("请访问 https://x.io/a 查看", "https://x.io/a: see it there"), []);
  });
});

describe("validateTranslation: han-in-en / han-in-ko", () => {
  test("Han in an en translation fails; clean en passes", () => {
    assert.deepEqual(errorsOf("新建任务", "New 任务"), ["han-in-en"]);
    assert.deepEqual(errorsOf("新建任务", "New task"), []);
  });

  test("Han in a ko translation fails as han-in-ko only", () => {
    assert.deepEqual(errorsOf("新建任务", "새 任务", "ko"), ["han-in-ko"]);
    assert.deepEqual(errorsOf("新建任务", "새 작업", "ko"), []);
  });

  test("the check is Unicode Han, not just the common CJK block (Extension A)", () => {
    assert.deepEqual(errorsOf("新建任务", "New 㐀"), ["han-in-en"]);
  });

  test("Han inside a protected token the source carries is allowed", () => {
    assert.deepEqual(errorsOf("运行 `任务` 命令", "Run the `任务` command"), []);
    assert.deepEqual(errorsOf("运行 `任务` 命令", "`任务` 명령 실행", "ko"), []);
  });

  test("Han next to that token is still caught", () => {
    assert.deepEqual(errorsOf("运行 `任务` 命令", "`任务` 命令"), ["han-in-en"]);
  });

  test("a backtick span the source did not have is not a free pass for Chinese", () => {
    assert.deepEqual(errorsOf("运行命令", "Run `命令`"), ["han-in-en"]);
  });

  test("ja has no Han check: kanji is normal Japanese", () => {
    assert.deepEqual(errorsOf("任务", "任務", "ja"), []);
    assert.deepEqual(errorsOf("新建任务", "新規タスク", "ja"), []);
  });
});

describe("validateTranslation: no-kana-in-ja", () => {
  const SOURCE = "已更新到最新版本了，请重启服务以生效";

  test("a long sentence with no kana fails; the same meaning with kana passes", () => {
    assert.deepEqual(errorsOf(SOURCE, "更新済", "ja"), ["no-kana-in-ja"]);
    assert.deepEqual(errorsOf(SOURCE, "更新しました", "ja"), []);
  });

  test("Japanese punctuation is not kana", () => {
    assert.deepEqual(errorsOf(SOURCE, "更新済。", "ja"), ["no-kana-in-ja"]);
    assert.deepEqual(errorsOf(SOURCE, "「更新済」、完了", "ja"), ["no-kana-in-ja"]);
  });

  test("boundary: the rule fires from 5 Han characters in the source, not at 4", () => {
    assert.deepEqual(errorsOf("任务已完成", "任務完了", "ja"), ["no-kana-in-ja"]); // 5 Han
    assert.deepEqual(errorsOf("任务完成", "任務完了", "ja"), []); // 4 Han
  });

  test("short labels may be kanji only", () => {
    assert.deepEqual(errorsOf("资产", "資産", "ja"), []);
  });

  test("Han inside protected tokens does not count towards the 5", () => {
    // Outside the code span: 失败 = 2 Han, so kanji-only is fine even though the span adds 4 more.
    assert.deepEqual(errorsOf("`任务列表` 失败", "`任务列表` 失敗", "ja"), []);
    // Outside the code span: 加载失败了 = 5 Han, so the rule fires.
    assert.deepEqual(errorsOf("`任务列表` 加载失败了", "`任务列表` 読込失敗", "ja"), ["no-kana-in-ja"]);
  });

  test("kana inside a preserved token is not evidence the prose was translated", () => {
    assert.deepEqual(errorsOf("`タスク` 任务已完成", "`タスク` 任務完了", "ja"), ["no-kana-in-ja"]);
  });

  test("a translation equal to a glossary ja term is exempt (kanji-only technical term)", () => {
    const glossary = { terms: [{ zh: "未授权访问漏洞", en: "unauthenticated access", ja: "認証不備", ko: "인증 누락" }] };
    assert.deepEqual(errorsOf("未授权访问漏洞", "認証不備", "ja", glossary), []);
    assert.deepEqual(errorsOf("未授权访问漏洞", "認証不備", "ja", NONE), ["no-kana-in-ja"]);
    // Only the whole translation counts, not a mention inside a longer kanji-only one.
    assert.deepEqual(errorsOf("未授权访问漏洞", "認証不備有", "ja", glossary), ["no-kana-in-ja"]);
  });

  test("the rule applies to ja only", () => {
    assert.deepEqual(errorsOf(SOURCE, "The latest version is installed, restart to apply", "en"), []);
  });

  test("a source with no Han (a proper noun or code) needs no kana", () => {
    assert.deepEqual(errorsOf("OK", "OK", "ja"), []);
    assert.deepEqual(errorsOf("Pojun", "Pojun", "ja"), []);
  });
});

describe("validateTranslation: identical-to-source", () => {
  test("the allowlist is exactly → POJUN Pojun OK, for every language", () => {
    for (const lang of ["en", "ja", "ko"]) {
      for (const s of ["→", "POJUN", "Pojun", "OK"]) {
        assert.deepEqual(errorsOf(s, s, lang), [], `${lang} ${s}`);
      }
    }
  });

  test("anything else identical fails, including near-misses of the allowlist", () => {
    for (const s of ["Done", "ok", "OK!", "→→", "pojun", "Pojun AI"]) {
      assert.deepEqual(errorsOf(s, s, "en"), ["identical-to-source"], s);
    }
  });

  test("an allowlisted source may still be translated", () => {
    assert.deepEqual(errorsOf("OK", "Okay"), []);
  });

  test("a translation that merely contains the source is not identical", () => {
    assert.deepEqual(errorsOf("Done", "Done."), []);
  });
});

describe("validateTranslation: length-ratio", () => {
  const SOURCE20 = "一二三四五六七八九十".repeat(2); // 20 characters, no glossary or token hits
  const en = (n) => errorsOf(SOURCE20, "x".repeat(n));

  test("upper bound: exactly 6x passes, one character over fails", () => {
    assert.deepEqual(en(120), []);
    assert.deepEqual(en(121), ["length-ratio"]);
  });

  test("lower bound: exactly 0.15x passes, one character under fails", () => {
    assert.deepEqual(en(3), []);
    assert.deepEqual(en(2), ["length-ratio"]);
  });

  test("an empty translation of a real sentence fails", () => {
    assert.deepEqual(en(0), ["length-ratio"]);
  });

  test("bounds are exact, not rounded, for a source where 0.15x and 6x are not whole", () => {
    const seven = "一二三四五六七";
    assert.deepEqual(errorsOf(seven, "x".repeat(1)), ["length-ratio"]); // 1 < 1.05
    assert.deepEqual(errorsOf(seven, "x".repeat(2)), []);
    assert.deepEqual(errorsOf(seven, "x".repeat(42)), []);
    assert.deepEqual(errorsOf(seven, "x".repeat(43)), ["length-ratio"]);
  });

  test("a single-character source is exempt; two characters are not", () => {
    assert.deepEqual(errorsOf("→", "an arrow pointing to the right"), []);
    assert.deepEqual(errorsOf("资", "a long way of saying one character"), []);
    assert.deepEqual(errorsOf("资产", "x".repeat(12)), []);
    assert.deepEqual(errorsOf("资产", "x".repeat(13)), ["length-ratio"]);
  });

  test("length counts code points, not UTF-16 units (an emoji is one character)", () => {
    // Two emoji are 2 code points (4 UTF-16 units): 12 characters is 6x, 13 is over.
    assert.deepEqual(errorsOf("😀😀", "x".repeat(12)), []);
    assert.deepEqual(errorsOf("😀😀", "x".repeat(13)), ["length-ratio"]);
  });
});

describe("validateTranslation: glossary-term", () => {
  test("a term the translation lacks fails; using it passes, ignoring case", () => {
    assert.deepEqual(errorsOf("发现 SQL 注入", "Found SQL injection", "en", GLOSSARY), []);
    assert.deepEqual(errorsOf("发现 SQL 注入", "Found sql INJECTION", "en", GLOSSARY), []);
    assert.deepEqual(errorsOf("发现 SQL 注入", "Found an injection flaw", "en", GLOSSARY), ["glossary-term"]);
  });

  test("the term for the translation's own language is the one required", () => {
    assert.deepEqual(errorsOf("发现 SQL 注入", "SQLインジェクションを検出", "ja", GLOSSARY), []);
    assert.deepEqual(errorsOf("发现 SQL 注入", "SQL 인젝션 발견", "ko", GLOSSARY), []);
    // The en term is not accepted in a ja or ko translation.
    assert.deepEqual(errorsOf("发现 SQL 注入", "SQL injection", "ja", GLOSSARY), ["glossary-term"]);
    assert.deepEqual(errorsOf("发现 SQL 注入", "SQL injection", "ko", GLOSSARY), ["glossary-term"]);
  });

  test("a term whose zh is not in the source is not demanded", () => {
    assert.deepEqual(errorsOf("发现问题", "Found a problem", "en", GLOSSARY), []);
  });

  test("a longer matching term wins: its shorter part is not demanded on its own", () => {
    // 漏洞 lies entirely inside 漏洞扫描, so "vulnerability" is not required here.
    assert.deepEqual(errorsOf("启动漏洞扫描", "Start security scan", "en", GLOSSARY), []);
    // But the longer term itself is.
    assert.deepEqual(errorsOf("启动漏洞扫描", "Start the scan", "en", GLOSSARY), ["glossary-term"]);
    assert.deepEqual(errorsOf("启动漏洞扫描", "Start vulnerability scan", "en", GLOSSARY), ["glossary-term"]);
  });

  test("an occurrence outside the longer term still demands the shorter one", () => {
    assert.deepEqual(errorsOf("漏洞扫描发现漏洞", "security scan found a vulnerability", "en", GLOSSARY), []);
    assert.deepEqual(errorsOf("漏洞扫描发现漏洞", "security scan found a flaw", "en", GLOSSARY), ["glossary-term"]);
  });

  test("partly overlapping terms (neither inside the other) are both demanded", () => {
    const glossary = {
      terms: [
        { zh: "远程代码", en: "remote code", ja: "リモートコード", ko: "원격 코드" },
        { zh: "代码执行", en: "code execution", ja: "コード実行", ko: "코드 실행" },
      ],
    };
    assert.deepEqual(errorsOf("远程代码执行", "Remote code execution", "en", glossary), []);
    assert.deepEqual(errorsOf("远程代码执行", "Remote code run", "en", glossary), ["glossary-term"]);
    assert.deepEqual(errorsOf("远程代码执行", "Run code execution", "en", glossary), ["glossary-term"]);
  });

  test("an entry with an empty value for the language is ignored for that language only", () => {
    const glossary = { terms: [{ zh: "漏洞", en: "", ja: "脆弱性", ko: "취약점" }] };
    assert.deepEqual(errorsOf("发现漏洞", "Found a flaw", "en", glossary), []);
    assert.deepEqual(errorsOf("发现漏洞", "欠陥を検出", "ja", glossary), ["glossary-term"]);
  });

  test("an ignored longer entry does not shield the shorter term inside it", () => {
    const glossary = {
      terms: [
        { zh: "漏洞扫描", en: "", ja: "セキュリティスキャン", ko: "보안 스캔" },
        { zh: "漏洞", en: "vulnerability", ja: "脆弱性", ko: "취약점" },
      ],
    };
    assert.deepEqual(errorsOf("启动漏洞扫描", "Start the scan", "en", glossary), ["glossary-term"]);
    assert.deepEqual(errorsOf("启动漏洞扫描", "Start the vulnerability scan", "en", glossary), []);
  });
});

describe("validateTranslation: glossary-term, en inflection", () => {
  // en terms are matched by stem (one trailing ies|y|es|e|s removed from the whole term, kept if that would leave
  // fewer than 3 characters), so "vulnerability" accepts "vulnerabilities". ja/ko stay exact substrings.
  const stemCheck = (en, translation) =>
    errorsOf("发现这个术语了吗", translation, "en", { terms: [{ zh: "术语", en, ja: "x", ko: "x" }] });

  test("a y-ending term accepts the plural and the singular, in any case", () => {
    assert.deepEqual(stemCheck("vulnerability", "Found vulnerabilities"), []);
    assert.deepEqual(stemCheck("vulnerability", "Found a vulnerability"), []);
    assert.deepEqual(stemCheck("vulnerability", "FOUND VULNERABILITIES"), []);
  });

  test("a plural term accepts the singular", () => {
    assert.deepEqual(stemCheck("vulnerabilities", "Found a vulnerability"), []);
  });

  test("a translation lacking the term entirely still fails", () => {
    assert.deepEqual(stemCheck("vulnerability", "Found a flaw"), ["glossary-term"]);
    assert.deepEqual(stemCheck("explore", "Examine it now"), ["glossary-term"]);
  });

  test("an e-ending term accepts its derived forms", () => {
    assert.deepEqual(stemCheck("explore", "Exploring now"), []);
    assert.deepEqual(stemCheck("explore", "Exploration done"), []);
  });

  test("only one suffix is removed, not repeatedly", () => {
    // "employees" -> "employe": "Employee" passes, "Employ" (a second strip) fails.
    assert.deepEqual(stemCheck("employees", "Employee list"), []);
    assert.deepEqual(stemCheck("employees", "Employ them"), ["glossary-term"]);
  });

  test("only the end of the whole term is reduced (its last word)", () => {
    assert.deepEqual(stemCheck("authorized scope", "Authorized scopes"), []);
    assert.deepEqual(stemCheck("authorized scope", "Authorize scope"), ["glossary-term"]);
  });

  test("a term with no such suffix is unchanged", () => {
    assert.deepEqual(stemCheck("SQL injection", "sql injections"), []);
    assert.deepEqual(stemCheck("SQL injection", "SQL injecting"), ["glossary-term"]);
  });

  test("a stem of 3 characters is used, a stem under 3 falls back to the full term", () => {
    assert.deepEqual(stemCheck("bugs", "Found a bug"), []); // stem "bug"
    assert.deepEqual(stemCheck("bus", "A bu error"), ["glossary-term"]); // "bu" is too short: need "bus"
    assert.deepEqual(stemCheck("bus", "A bus error"), []);
    assert.deepEqual(stemCheck("XSS", "Found xs"), ["glossary-term"]);
    assert.deepEqual(stemCheck("XSS", "Found XSS"), []);
  });

  test("ja and ko still require the exact term (no stemming)", () => {
    const glossary = { terms: [{ zh: "术语", en: "x", ja: "vulnerability", ko: "vulnerability" }] };
    const source = "发现这个术语了吗";
    assert.deepEqual(errorsOf(source, "見つかった vulnerability", "ja", glossary), []);
    assert.deepEqual(errorsOf(source, "見つかった vulnerabilit", "ja", glossary), ["glossary-term"]);
    assert.deepEqual(errorsOf(source, "발견 vulnerability", "ko", glossary), []);
    assert.deepEqual(errorsOf(source, "발견 vulnerabilit", "ko", glossary), ["glossary-term"]);
  });
});

describe("validateTranslation: the real glossary", () => {
  test("SQL 注入 and 漏洞 together are honored in all three languages", async () => {
    const glossary = await loadGlossary(GLOSSARY_PATH);
    const source = "发现 SQL 注入漏洞";
    assert.deepEqual(errorsOf(source, "Found a SQL injection vulnerability", "en", glossary), []);
    assert.deepEqual(errorsOf(source, "Found a SQL injection flaw", "en", glossary), ["glossary-term"]);
    assert.deepEqual(errorsOf(source, "SQLインジェクションの脆弱性を発見", "ja", glossary), []);
    assert.deepEqual(errorsOf(source, "SQL 인젝션 취약점 발견", "ko", glossary), []);
  });

  test("a plural 'vulnerabilities' satisfies 漏洞 in en, but ja and ko need the exact term", async () => {
    const glossary = await loadGlossary(GLOSSARY_PATH);
    const source = "发现 3 个漏洞";
    assert.deepEqual(errorsOf(source, "Found 3 vulnerabilities", "en", glossary), []);
    assert.deepEqual(errorsOf(source, "Found 3 flaws", "en", glossary), ["glossary-term"]);
    assert.deepEqual(errorsOf(source, "脆弱性を3件検出", "ja", glossary), []);
    assert.deepEqual(errorsOf(source, "脆弱を3件検出", "ja", glossary), ["glossary-term"]);
    assert.deepEqual(errorsOf(source, "취약점 3개 발견", "ko", glossary), []);
    assert.deepEqual(errorsOf(source, "취약 3개 발견", "ko", glossary), ["glossary-term"]);
  });
});

describe("glossary: loadGlossary", () => {
  let dir;
  const tmp = async () => (dir ??= await mkdtemp(join(tmpdir(), "i18n-glossary-test-")));
  after(async () => {
    if (dir) await rm(dir, { recursive: true, force: true });
  });
  const fixture = async (name, yaml) => {
    const p = join(await tmp(), name);
    await writeFile(p, yaml);
    return p;
  };
  const entry = (zh = "漏洞", en = "vulnerability", ja = "脆弱性", ko = "취약점") =>
    `  - zh: ${zh}\n    en: ${en}\n    ja: ${ja}\n    ko: ${ko}\n`;
  const rejectsWith = (promise, path, ...patterns) =>
    assert.rejects(promise, (err) => {
      assert.ok(err instanceof Error);
      assert.ok(err.message.includes(path), `message names the path: ${err.message}`);
      for (const p of patterns) assert.match(err.message, p);
      return true;
    });

  test("loads terms as {zh,en,ja,ko} objects in file order", async () => {
    const p = await fixture("ok.yml", `# comment\nterms:\n${entry()}${entry("资产", "asset", "資産", "자산")}`);
    assert.deepEqual(await loadGlossary(p), {
      terms: [
        { zh: "漏洞", en: "vulnerability", ja: "脆弱性", ko: "취약점" },
        { zh: "资产", en: "asset", ja: "資産", ko: "자산" },
      ],
    });
  });

  test("a missing file rejects and names the path", async () => {
    const p = join(await tmp(), "absent.yml");
    await rejectsWith(loadGlossary(p), p);
  });

  test("invalid YAML rejects and names the path", async () => {
    const p = await fixture("broken.yml", "terms: [unclosed\n");
    await rejectsWith(loadGlossary(p), p, /yaml/i);
  });

  test("a missing or non-list terms rejects", async () => {
    const cases = {
      "empty.yml": "",
      "no-terms.yml": "other: 1\n",
      "null-terms.yml": "terms:\n",
      "string-terms.yml": "terms: oops\n",
      "map-terms.yml": "terms:\n  a: 1\n",
      "top-level-list.yml": `- zh: 漏洞\n`,
    };
    for (const [name, yaml] of Object.entries(cases)) {
      const p = await fixture(name, yaml);
      await rejectsWith(loadGlossary(p), p, /terms/);
    }
  });

  test("each of zh, en, ja, ko is required (message names the field and the entry)", async () => {
    for (const field of ["zh", "en", "ja", "ko"]) {
      const cells = { zh: "漏洞", en: "vulnerability", ja: "脆弱性", ko: "취약점" };
      delete cells[field];
      const body = Object.entries(cells).map(([k, v], i) => `${i === 0 ? "  - " : "    "}${k}: ${v}\n`).join("");
      const p = await fixture(`missing-${field}.yml`, `terms:\n${entry("资产", "asset", "資産", "자산")}${body}`);
      await rejectsWith(loadGlossary(p), p, new RegExp(`"${field}"`), /terms\[1\]/);
    }
  });

  test("empty, blank, null and non-string cells are rejected", async () => {
    const bad = ['""', '"   "', "~", "5", "[a, b]"];
    for (const [i, cell] of bad.entries()) {
      const p = await fixture(`bad-cell-${i}.yml`, `terms:\n  - zh: 漏洞\n    en: ${cell}\n    ja: 脆弱性\n    ko: 취약점\n`);
      await rejectsWith(loadGlossary(p), p, /"en"/, /non-empty string/);
    }
  });

  test("an entry that is not a mapping is rejected", async () => {
    const p = await fixture("scalar-entry.yml", "terms:\n  - 漏洞\n");
    await rejectsWith(loadGlossary(p), p, /terms\[0\]/);
  });

  test("duplicate zh values are rejected, naming the term", async () => {
    const p = await fixture("dup.yml", `terms:\n${entry()}${entry("资产", "asset", "資産", "자산")}${entry("漏洞", "flaw", "欠陥", "결함")}`);
    await rejectsWith(loadGlossary(p), p, /duplicate/i, /漏洞/);
  });

  test("the real i18n/glossary.yml has at least 15 terms and no empty cell", async () => {
    const { terms } = await loadGlossary(GLOSSARY_PATH);
    assert.ok(terms.length >= 15, `only ${terms.length} terms`);
    for (const t of terms) {
      for (const f of ["zh", "en", "ja", "ko"]) {
        assert.ok(typeof t[f] === "string" && t[f].trim() !== "", `${t.zh}.${f}`);
      }
    }
    const zh = new Set(terms.map((t) => t.zh));
    for (const required of ["SQL 注入", "XSS", "漏洞", "越权", "提权", "资产", "任务", "靶标", "授权范围", "拦截", "审批", "证据", "报告", "探索", "反弹 shell"]) {
      assert.ok(zh.has(required), `seed term missing: ${required}`);
    }
  });
});

// applyTouchpoints: the few edits to upstream-owned files that every locale build needs (Task 10).
//
// It only ever runs on the disposable copy of web/, and it must be safe to run twice, so it works out from the file
// what state it is in instead of trusting a flag. The last test runs it on the REAL layout.tsx: if upstream changes
// that file so an anchor is gone or doubled, this test (not a release build) is what notices.
//
// applyBrandName (Task 23, ruling R94) is the third touchpoint: the sidebar brand is `Pojun` in en, ja and ko and
// stays 破军 in zh. Its tests follow the same rules (state read from the file, loud on a missing or doubled anchor).

import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, readFile, rm, stat, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { applyBrandName, applyBuildIdPin, applyTouchpoints, TouchpointAnchorError } from "../src/touchpoints.mjs";

const IMPORT = 'import { LanguageSwitcher } from "@/components/language-switcher";';
const SWITCHER = "<LanguageSwitcher />";

const made = [];
after(() => Promise.all(made.map((dir) => rm(dir, { recursive: true, force: true }))));

const FIXTURE = [
  'import type { ReactNode } from "react";',
  "",
  'import { Toaster } from "@/components/ui/sonner";',
  "",
  'import "./globals.css";',
  "",
  "export default function RootLayout({ children }: { children: ReactNode }) {",
  "  return (",
  '    <html lang="en" suppressHydrationWarning>',
  "      <body>",
  "        <Provider>",
  "          {children}",
  "          <Toaster />",
  "        </Provider>",
  "      </body>",
  "    </html>",
  "  );",
  "}",
  "",
].join("\n");

/** A temp web copy whose src/app/layout.tsx is `text`; returns [dir, path of the layout]. */
async function webCopy(text = FIXTURE) {
  const dir = await mkdtemp(join(tmpdir(), "pojun-touch-"));
  made.push(dir);
  const file = join(dir, "src", "app", "layout.tsx");
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, text);
  return [dir, file];
}

const count = (text, needle) => text.split(needle).length - 1;
const syntaxErrors = (text) => ts.transpileModule(text, { reportDiagnostics: true, fileName: "layout.tsx", compilerOptions: { jsx: ts.JsxEmit.Preserve } }).diagnostics.length;

describe("applyTouchpoints: a fresh layout", () => {
  test("ja: lang becomes ja and one switcher follows <Toaster /> with the same indent; the import follows the last import", async () => {
    const [dir, file] = await webCopy();
    await applyTouchpoints(dir, "ja");
    const out = await readFile(file, "utf8");
    assert.equal(
      out,
      FIXTURE.replace('lang="en"', 'lang="ja"').replace("          <Toaster />\n", `          <Toaster />\n          ${SWITCHER}\n`).replace('import "./globals.css";', `import "./globals.css";\n${IMPORT}`),
    );
    assert.equal(count(out, SWITCHER), 1);
    assert.equal(count(out, IMPORT), 1);
    assert.equal(syntaxErrors(out), 0);
  });

  test("zh is the original language but still gets lang=zh and the switcher", async () => {
    const [dir, file] = await webCopy();
    await applyTouchpoints(dir, "zh");
    const out = await readFile(file, "utf8");
    assert.match(out, /<html lang="zh" /);
    assert.equal(count(out, 'lang="en"'), 0);
    assert.equal(count(out, SWITCHER), 1);
    assert.equal(count(out, IMPORT), 1);
  });

  test("en keeps lang=en and still gets the switcher", async () => {
    const [dir, file] = await webCopy();
    await applyTouchpoints(dir, "en");
    const out = await readFile(file, "utf8");
    assert.match(out, /<html lang="en" /);
    assert.equal(count(out, SWITCHER), 1);
    assert.equal(count(out, IMPORT), 1);
  });

  test("ko", async () => {
    const [dir, file] = await webCopy();
    await applyTouchpoints(dir, "ko");
    assert.match(await readFile(file, "utf8"), /<html lang="ko" /);
  });

  test("the import goes after a comment trailing the last import, not into it", async () => {
    const [dir, file] = await webCopy(FIXTURE.replace('import "./globals.css";', 'import "./globals.css"; // styles'));
    await applyTouchpoints(dir, "ja");
    assert.match(await readFile(file, "utf8"), /import "\.\/globals\.css"; \/\/ styles\nimport \{ LanguageSwitcher \}/);
  });

  test("a CRLF file stays CRLF: no bare LF is introduced", async () => {
    const [dir, file] = await webCopy(FIXTURE.replaceAll("\n", "\r\n"));
    await applyTouchpoints(dir, "ja");
    const out = await readFile(file, "utf8");
    assert.equal(count(out, SWITCHER), 1);
    assert.equal(out.replaceAll("\r\n", "").includes("\n"), false, "a bare LF");
    assert.ok(out.includes(`<Toaster />\r\n          ${SWITCHER}\r\n`));
  });

  test("a tab-indented <Toaster /> gives the switcher the same tabs", async () => {
    const [dir, file] = await webCopy(FIXTURE.replace("          <Toaster />", "\t\t<Toaster />"));
    await applyTouchpoints(dir, "ja");
    assert.ok((await readFile(file, "utf8")).includes(`\t\t<Toaster />\n\t\t${SWITCHER}\n`));
  });
});

describe("applyTouchpoints: idempotent by state", () => {
  for (const locale of ["zh", "en", "ja", "ko"]) {
    test(`${locale}: a second run changes nothing, not even the file's mtime`, async () => {
      const [dir, file] = await webCopy();
      await applyTouchpoints(dir, locale);
      const once = await readFile(file, "utf8");
      const past = new Date("2020-01-01T00:00:00Z");
      await utimes(file, past, past); // if the second run writes, the mtime moves off this
      await applyTouchpoints(dir, locale);
      assert.equal(await readFile(file, "utf8"), once);
      assert.equal((await stat(file)).mtimeMs, past.getTime());
    });
  }
});

describe("applyTouchpoints: loud when the file is not what we expect", () => {
  /** The error applyTouchpoints throws for this layout, or fail. */
  async function anchorError(text, locale = "ja") {
    const [dir, file] = await webCopy(text);
    const err = await applyTouchpoints(dir, locale).then(
      () => assert.fail("expected TouchpointAnchorError"),
      (e) => e,
    );
    assert.ok(err instanceof TouchpointAnchorError, `got ${err}`);
    assert.equal(await readFile(file, "utf8"), text, "a failed run must leave the file as it was");
    return err;
  }

  test("no <Toaster /> anchor", async () => {
    const err = await anchorError(FIXTURE.replace("<Toaster />", "<Sonner />"));
    assert.equal(err.anchor, "<Toaster />");
    assert.equal(err.count, 0);
    assert.match(err.message, /layout\.tsx/);
    assert.match(err.message, /<Toaster \/>/);
    assert.match(err.message, /\b0\b/);
  });

  test("two <Toaster /> anchors", async () => {
    const err = await anchorError(FIXTURE.replace("<Toaster />", "<Toaster />\n          <Toaster />"));
    assert.equal(err.anchor, "<Toaster />");
    assert.equal(err.count, 2);
  });

  test('a duplicated lang="en"', async () => {
    const err = await anchorError(FIXTURE.replace("<body>", '<body lang="en">'));
    assert.equal(err.anchor, 'lang="en"');
    assert.equal(err.count, 2);
  });

  test('no lang="en" (upstream changed it)', async () => {
    const err = await anchorError(FIXTURE.replace('lang="en"', 'lang="zh-CN"'));
    assert.equal(err.anchor, 'lang="en"');
    assert.equal(err.count, 0);
  });

  test("no import to put ours after", async () => {
    const err = await anchorError("export default function L() {\n  return <html lang=\"en\"><Toaster /></html>;\n}\n");
    assert.match(err.anchor, /import/);
    assert.equal(err.count, 0);
  });

  test("two switchers", async () => {
    const [dir, file] = await webCopy();
    await applyTouchpoints(dir, "ja");
    const once = await readFile(file, "utf8");
    const err = await anchorError(once.replace(`          ${SWITCHER}\n`, `          ${SWITCHER}\n          ${SWITCHER}\n`));
    assert.equal(err.anchor, SWITCHER);
    assert.equal(err.count, 2);
  });

  test("a switcher is there but the language is another one", async () => {
    const [dir, file] = await webCopy();
    await applyTouchpoints(dir, "ja");
    const err = await anchorError(await readFile(file, "utf8"), "ko");
    assert.equal(err.anchor, 'lang="ko"');
    assert.equal(err.count, 0);
  });

  test("a switcher without its import", async () => {
    const [dir, file] = await webCopy();
    await applyTouchpoints(dir, "ja");
    const err = await anchorError((await readFile(file, "utf8")).replace(`\n${IMPORT}`, ""));
    assert.equal(err.anchor, IMPORT);
    assert.equal(err.count, 0);
  });

  test("the import without a switcher", async () => {
    const err = await anchorError(FIXTURE.replace('import "./globals.css";', `import "./globals.css";\n${IMPORT}`));
    assert.equal(err.anchor, SWITCHER);
    assert.equal(err.count, 0);
  });

  test("an unsupported locale is refused before any file is read", async () => {
    for (const locale of ["fr", "", "EN", "zh-CN", undefined]) {
      await assert.rejects(applyTouchpoints("/no/such/dir", locale), (e) => !(e instanceof TouchpointAnchorError) && /unsupported locale.*zh, en, ja or ko/.test(e.message), String(locale));
    }
  });

  test("a web copy without src/app/layout.tsx fails naming the file", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pojun-touch-"));
    made.push(dir);
    await assert.rejects(applyTouchpoints(dir, "ja"), /layout\.tsx/);
  });
});

describe("applyTouchpoints: the real web/src/app/layout.tsx", () => {
  const real = fileURLToPath(new URL("../../../web/src/app/layout.tsx", import.meta.url));

  for (const locale of ["zh", "en", "ja", "ko"]) {
    test(`${locale}: exactly lang, one import line and one switcher line change, and it still parses`, async () => {
      const original = await readFile(real, "utf8");
      const [dir, file] = await webCopy(original);
      await applyTouchpoints(dir, locale);
      const out = await readFile(file, "utf8");

      const expected = original.split("\n").map((line) => line.replace('lang="en"', `lang="${locale}"`));
      const at = expected.findIndex((line) => line.trim() === "<Toaster />");
      expected.splice(at + 1, 0, `${expected[at].match(/^\s*/)[0]}${SWITCHER}`);
      const lastImport = expected.findLastIndex((line) => /^import .* from ".*";$|^import ".*";$/.test(line));
      expected.splice(lastImport + 1, 0, IMPORT);
      assert.equal(out, expected.join("\n"));

      const sf = ts.createSourceFile("layout.tsx", out, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
      assert.deepEqual(sf.parseDiagnostics.map((d) => ts.flattenDiagnosticMessageText(d.messageText, " ")), []);
    });
  }
});

// applyBuildIdPin (Task 12): Next picks a random build id per build, so two builds of the same input differ. The
// locale build pins a content-derived id in the copy's next.config.mjs, right after `reactCompiler: true,`.
describe("applyBuildIdPin", () => {
  const ANCHOR = "reactCompiler: true,";
  const CONFIG = ["const nextConfig = {", "  turbopack: { root: \"x\" },", `  ${ANCHOR}`, "  allowedDevOrigins: [],", "};", "", "export default nextConfig;", ""].join("\n");
  const ID = "i18n-ja-0123456789abcdef";
  const PIN = `generateBuildId: async () => "${ID}",`;

  /** A temp web copy whose next.config.mjs is `text`; returns [dir, path of the config]. */
  async function configCopy(text = CONFIG) {
    const dir = await mkdtemp(join(tmpdir(), "pojun-pin-"));
    made.push(dir);
    const file = join(dir, "next.config.mjs");
    await writeFile(file, text);
    return [dir, file];
  }

  test("inserts the pin on its own line right after the anchor, with the anchor's indentation", async () => {
    const [dir, file] = await configCopy();
    await applyBuildIdPin(dir, ID);
    assert.equal(await readFile(file, "utf8"), CONFIG.replace(`  ${ANCHOR}\n`, `  ${ANCHOR}\n  ${PIN}\n`));
  });

  test("keeps CRLF line breaks", async () => {
    const [dir, file] = await configCopy(CONFIG.replaceAll("\n", "\r\n"));
    await applyBuildIdPin(dir, ID);
    assert.equal(await readFile(file, "utf8"), CONFIG.replace(`  ${ANCHOR}\n`, `  ${ANCHOR}\n  ${PIN}\n`).replaceAll("\n", "\r\n"));
  });

  test("running it twice with the same id changes nothing and does not write", async () => {
    const [dir, file] = await configCopy();
    await applyBuildIdPin(dir, ID);
    const once = await readFile(file, "utf8");
    const old = new Date("2001-01-01T00:00:00Z");
    await utimes(file, old, old);
    await applyBuildIdPin(dir, ID);
    assert.equal(await readFile(file, "utf8"), once);
    assert.equal((await stat(file)).mtime.getTime(), old.getTime());
  });

  test("a pin with another id is refused, naming the expected pin", async () => {
    const [dir, file] = await configCopy();
    await applyBuildIdPin(dir, ID);
    const before = await readFile(file, "utf8");
    const err = await applyBuildIdPin(dir, "i18n-ko-fedcba9876543210").catch((e) => e);
    assert.ok(err instanceof TouchpointAnchorError, String(err));
    assert.equal(err.anchor, 'generateBuildId: async () => "i18n-ko-fedcba9876543210",');
    assert.equal(err.count, 0);
    assert.equal(await readFile(file, "utf8"), before);
  });

  for (const [name, text, count] of [
    ["missing", CONFIG.replace(`  ${ANCHOR}\n`, ""), 0],
    ["doubled", CONFIG.replace(`  ${ANCHOR}\n`, `  ${ANCHOR}\n  ${ANCHOR}\n`), 2],
  ]) {
    test(`an anchor that is ${name} throws TouchpointAnchorError naming file, anchor and count; the file is untouched`, async () => {
      const [dir, file] = await configCopy(text);
      const err = await applyBuildIdPin(dir, ID).catch((e) => e);
      assert.ok(err instanceof TouchpointAnchorError, String(err));
      assert.equal(err.file, file);
      assert.equal(err.anchor, ANCHOR);
      assert.equal(err.count, count);
      assert.equal(await readFile(file, "utf8"), text);
    });
  }

  test("an id that is not a plain token is refused before the file is read", async () => {
    for (const id of ["", 'a"b', "a b", "a\nb", "${x}", undefined]) {
      await assert.rejects(applyBuildIdPin("/no/such/dir", id), (e) => !(e instanceof TouchpointAnchorError) && /build id/.test(e.message), String(id));
    }
  });

  test("the real web/next.config.mjs: exactly one line is added and the result still parses", async () => {
    const real = fileURLToPath(new URL("../../../web/next.config.mjs", import.meta.url));
    const original = await readFile(real, "utf8");
    const [dir, file] = await configCopy(original);
    await applyBuildIdPin(dir, ID);
    const out = await readFile(file, "utf8");
    const lines = original.split("\n");
    const at = lines.findIndex((line) => line.trim() === ANCHOR);
    assert.notEqual(at, -1, "the real config has no `reactCompiler: true,` line");
    lines.splice(at + 1, 0, `${lines[at].match(/^\s*/)[0]}${PIN}`);
    assert.equal(out, lines.join("\n"));
    const sf = ts.createSourceFile("next.config.mjs", out, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
    assert.deepEqual(sf.parseDiagnostics.map((d) => ts.flattenDiagnosticMessageText(d.messageText, " ")), []);
  });
});

// applyBrandName (Task 23, ruling R94): `name: "破军",` in src/config/app-config.ts is the sidebar brand. It is a
// config-object prop the catalog cannot reach (the key is not an allowlisted display prop), so the en, ja and ko
// builds get it from this touchpoint and zh keeps it. The anchor is exact text that must be there exactly once.
describe("applyBrandName", () => {
  const ANCHOR = 'name: "破军",';
  const BRANDED = 'name: "Pojun",';
  const APP_CONFIG = [
    "const currentYear = new Date().getFullYear();",
    "",
    "export const APP_CONFIG = {",
    `  ${ANCHOR}`,
    "  copyright: `© ${currentYear}, Pojun (破军).`,",
    "  meta: {",
    '    title: "Console",',
    "  },",
    "};",
    "",
  ].join("\n");

  /** A temp web copy whose src/config/app-config.ts is `text`; returns [dir, path of the file]. */
  async function configCopy(text = APP_CONFIG) {
    const dir = await mkdtemp(join(tmpdir(), "pojun-brand-"));
    made.push(dir);
    const file = join(dir, "src", "config", "app-config.ts");
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, text);
    return [dir, file];
  }

  /** The error applyBrandName throws for this file, or fail; the file must be as it was afterwards. */
  async function anchorError(text, locale = "en") {
    const [dir, file] = await configCopy(text);
    const err = await applyBrandName(dir, locale).then(
      () => assert.fail("expected TouchpointAnchorError"),
      (e) => e,
    );
    assert.ok(err instanceof TouchpointAnchorError, `got ${err}`);
    assert.equal(err.file, file);
    assert.equal(await readFile(file, "utf8"), text, "a failed run must leave the file as it was");
    return err;
  }

  describe("a fresh file", () => {
    for (const locale of ["en", "ja", "ko"]) {
      test(`${locale}: the brand becomes Pojun and every other line is byte-identical`, async () => {
        const [dir, file] = await configCopy();
        await applyBrandName(dir, locale);
        const out = (await readFile(file, "utf8")).split("\n");
        const before = APP_CONFIG.split("\n");
        const at = before.indexOf(`  ${ANCHOR}`);
        assert.notEqual(at, -1);
        assert.equal(out[at], `  ${BRANDED}`);
        assert.equal(out[at].includes("破军"), false);
        assert.deepEqual(out.toSpliced(at, 1), before.toSpliced(at, 1));
        assert.ok(out.includes("  copyright: `© ${currentYear}, Pojun (破军).`,"), "the copyright line is not the brand and stays as it is");
      });
    }

    test("zh keeps 破军: the file is not rewritten (bytes and mtime), and it is not even read", async () => {
      const [dir, file] = await configCopy();
      const past = new Date("2020-01-01T00:00:00Z");
      await utimes(file, past, past);
      await applyBrandName(dir, "zh");
      assert.equal(await readFile(file, "utf8"), APP_CONFIG);
      assert.equal((await stat(file)).mtimeMs, past.getTime());

      // not read: a web copy with no app-config.ts, and one whose anchor is doubled, are both fine for zh
      const empty = await mkdtemp(join(tmpdir(), "pojun-brand-"));
      made.push(empty);
      await applyBrandName(empty, "zh");
      const [dir2] = await configCopy(APP_CONFIG.replace(ANCHOR, `${ANCHOR}\n  ${ANCHOR}`));
      await applyBrandName(dir2, "zh");
    });

    test("a CRLF file stays CRLF: only the anchor text changes", async () => {
      const crlf = APP_CONFIG.replaceAll("\n", "\r\n");
      const [dir, file] = await configCopy(crlf);
      await applyBrandName(dir, "ja");
      const out = await readFile(file, "utf8");
      assert.equal(out, crlf.replace(ANCHOR, BRANDED));
      assert.equal(out.replaceAll("\r\n", "").includes("\n"), false, "a bare LF");
    });

    test("the anchor's indentation is kept (tabs)", async () => {
      const [dir, file] = await configCopy(APP_CONFIG.replace(`  ${ANCHOR}`, `\t${ANCHOR}`));
      await applyBrandName(dir, "ko");
      assert.ok((await readFile(file, "utf8")).includes(`\n\t${BRANDED}\n`));
    });
  });

  describe("idempotent by state", () => {
    for (const locale of ["en", "ja", "ko"]) {
      test(`${locale}: a second run changes nothing, not even the file's mtime`, async () => {
        const [dir, file] = await configCopy();
        await applyBrandName(dir, locale);
        const once = await readFile(file, "utf8");
        assert.equal(once, APP_CONFIG.replace(ANCHOR, BRANDED));
        const past = new Date("2020-01-01T00:00:00Z");
        await utimes(file, past, past); // if the second run writes, the mtime moves off this
        await applyBrandName(dir, locale);
        assert.equal(await readFile(file, "utf8"), once);
        assert.equal((await stat(file)).mtimeMs, past.getTime());
      });
    }

    test("a copy already patched for en and then asked for ja or ko is the applied state: left alone", async () => {
      const [dir, file] = await configCopy();
      await applyBrandName(dir, "en");
      const once = await readFile(file, "utf8");
      const past = new Date("2020-01-01T00:00:00Z");
      await utimes(file, past, past);
      for (const locale of ["ja", "ko"]) {
        await applyBrandName(dir, locale);
        assert.equal(await readFile(file, "utf8"), once, locale);
        assert.equal((await stat(file)).mtimeMs, past.getTime(), locale);
      }
    });
  });

  describe("loud when the file is not what we expect", () => {
    test("no anchor, another brand: TouchpointAnchorError naming file, anchor and 0", async () => {
      const err = await anchorError(APP_CONFIG.replace(ANCHOR, 'name: "Other",'));
      assert.equal(err.anchor, ANCHOR);
      assert.equal(err.count, 0);
      assert.match(err.message, /app-config\.ts/);
      assert.match(err.message, /name: "破军",/);
      assert.match(err.message, /\b0\b/);
    });

    test("two anchors: count 2, the file untouched", async () => {
      const err = await anchorError(APP_CONFIG.replace(ANCHOR, `${ANCHOR}\n  ${ANCHOR}`), "ja");
      assert.equal(err.anchor, ANCHOR);
      assert.equal(err.count, 2);
    });

    test("the brand twice and no anchor is not the applied state", async () => {
      const err = await anchorError(APP_CONFIG.replace(ANCHOR, `${BRANDED}\n  ${BRANDED}`), "ko");
      assert.equal(err.anchor, ANCHOR);
      assert.equal(err.count, 0);
    });

    test("a half state, the anchor next to a brand line: refused, because the result could not be told from a doubled brand next run", async () => {
      const err = await anchorError(APP_CONFIG.replace(ANCHOR, `${ANCHOR}\n  ${BRANDED}`), "en");
      assert.equal(err.anchor, BRANDED);
      assert.equal(err.count, 2);
    });

    test("an empty file", async () => {
      const err = await anchorError("", "en");
      assert.equal(err.anchor, ANCHOR);
      assert.equal(err.count, 0);
    });

    test("a web copy without src/config/app-config.ts fails naming the file (ENOENT is not swallowed)", async () => {
      const dir = await mkdtemp(join(tmpdir(), "pojun-brand-"));
      made.push(dir);
      const file = join(dir, "src", "config", "app-config.ts");
      await assert.rejects(applyBrandName(dir, "en"), (e) => !(e instanceof TouchpointAnchorError) && e.code === "ENOENT" && e.message.includes(file));
    });

    test("an unsupported locale is refused before any file is read, with the very error applyTouchpoints gives", async () => {
      for (const locale of ["fr", "", "EN", "zh-CN", undefined]) {
        const expected = await applyTouchpoints("/no/such/dir", locale).then(() => assert.fail("applyTouchpoints must refuse"), (e) => e);
        const err = await applyBrandName("/no/such/dir", locale).then(() => assert.fail("expected an error"), (e) => e);
        assert.ok(!(err instanceof TouchpointAnchorError), String(locale));
        assert.equal(err.constructor, expected.constructor, String(locale));
        assert.equal(err.message, expected.message, String(locale));
      }
    });
  });

  describe("the real web/src/config/app-config.ts", () => {
    const real = fileURLToPath(new URL("../../../web/src/config/app-config.ts", import.meta.url));

    test(`has the anchor exactly once (an upstream change to that line fails here, on the sync PR, not at release time)`, async () => {
      assert.equal(count(await readFile(real, "utf8"), ANCHOR), 1);
    });

    for (const locale of ["zh", "en", "ja", "ko"]) {
      test(`${locale}: ${locale === "zh" ? "the file is as it is" : "exactly the anchor changes"}, and it still parses`, async () => {
        const original = await readFile(real, "utf8");
        const [dir, file] = await configCopy(original);
        await applyBrandName(dir, locale);
        const out = await readFile(file, "utf8");
        assert.equal(out, locale === "zh" ? original : original.replace(ANCHOR, BRANDED));
        const sf = ts.createSourceFile("app-config.ts", out, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
        assert.deepEqual(sf.parseDiagnostics.map((d) => ts.flattenDiagnosticMessageText(d.messageText, " ")), []);
      });
    }
  });
});

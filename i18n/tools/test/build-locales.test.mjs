// buildLocales (Task 12): one disposable copy of web/, rebuilt per locale from a pristine snapshot, rewritten, given
// the touchpoints and a content-derived build id, built by `next build`, checked and copied out. `next build` is the
// injected `run` here: the fake looks at the copy WHILE it runs (that is the state Next would compile) and writes an
// `out/` so the copy-out step and the checks after it are exercised. No real Next build happens in this suite.
//
// assertBrandNeutral ports the CI step "Assert exported assets are brand-neutral" to one dist dir; assertStaticConsistency
// guards what the Go server assumes when it serves _next/static/** for every locale without Vary.

import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, mkdir, writeFile, readFile, readdir, readlink, realpath, rename, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { assertBrandNeutral, assertStaticConsistency, buildLocales } from "../src/build-locales.mjs";

const made = [];
after(() => Promise.all(made.map((dir) => rm(dir, { recursive: true, force: true }))));

async function tempDir(prefix = "pojun-bl-") {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  made.push(dir);
  return dir;
}

/** Write `files` (relative path -> string or Buffer) under `root`. */
async function writeTree(root, files) {
  for (const [rel, body] of Object.entries(files)) {
    await mkdir(dirname(join(root, rel)), { recursive: true });
    await writeFile(join(root, rel), body);
  }
}

/** Every file under `root` (relative path -> sha256), to prove a tree was not touched. */
async function treeHash(root) {
  const out = {};
  const walk = async (prefix) => {
    for (const e of await readdir(join(root, prefix), { withFileTypes: true })) {
      if (e.isSymbolicLink()) out[prefix + e.name] = `symlink -> ${await readlink(join(root, prefix + e.name))}`;
      else if (e.isDirectory()) await walk(`${prefix}${e.name}/`);
      else out[prefix + e.name] = createHash("sha256").update(await readFile(join(root, prefix + e.name))).digest("hex");
    }
  };
  await walk("");
  return out;
}

// ---- assertBrandNeutral -------------------------------------------------------------------------

const ICO = Buffer.concat([Buffer.from([0, 0, 1, 0, 1, 0]), Buffer.alloc(100, 7)]);
const CLEAN_DIST = {
  "index.html": '<!DOCTYPE html><html lang="en"><body>console</body></html>',
  "login/index.html": "<html><body>login</body></html>",
  "icon.svg": '<svg xmlns="http://www.w3.org/2000/svg"/>',
  "favicon.ico": ICO,
  "_next/static/media/logo.0a1b2c.png": Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 0]),
  "_next/static/chunks/app.js": 'console.log("POJUN login contract")', // the known residue in JS chunks is allowed
  "_next/server-only.html": "<p>POJUN</p>", // html under _next/ is not checked for the product name
};

async function dist(overrides = {}, remove = []) {
  const dir = await tempDir("pojun-dist-");
  const files = { ...CLEAN_DIST, ...overrides };
  for (const r of remove) delete files[r];
  await writeTree(dir, files);
  return dir;
}

/** The error assertBrandNeutral throws for `dir` (fails the test if it does not throw). */
async function brandError(dir) {
  const err = await assertBrandNeutral(dir).then(
    () => null,
    (e) => e,
  );
  assert.ok(err instanceof Error, "expected assertBrandNeutral to throw");
  return err.message;
}

describe("assertBrandNeutral", () => {
  test("a clean dist passes (POJUN inside _next/ html and in JS chunks is allowed)", async () => {
    await assertBrandNeutral(await dist());
  });

  for (const name of ["logo.png", "logo.svg", "logo-mono.svg", "icon.png"]) {
    test(`${name} at the root is an offender`, async () => {
      assert.match(await brandError(await dist({ [name]: "x" })), new RegExp(`${name.replace(".", "\\.")} must not exist`));
    });
  }

  for (const name of ["icon.svg", "favicon.ico"]) {
    test(`${name} missing is an offender`, async () => {
      assert.match(await brandError(await dist({}, [name])), new RegExp(`${name.replace(".", "\\.")} is missing`));
    });
  }

  for (const brand of ["POJUN", "破军", "破軍"]) {
    test(`${brand} in an html file outside _next/ is an offender, at any depth`, async () => {
      const message = await brandError(await dist({ "tasks/detail/index.html": `<title>${brand}</title>` }));
      assert.match(message, new RegExp(`tasks/detail/index\\.html contains ${brand}`));
    });
  }

  test("the product-name check is case-sensitive, like grep without -i", async () => {
    await assertBrandNeutral(await dist({ "index.html": "<p>Pojun pojun</p>" }));
  });

  test("/logo.png in any text file is an offender; in a binary file (grep -I) it is not", async () => {
    const message = await brandError(await dist({ "_next/static/chunks/app.js": 'img.src="/logo.png"' }));
    assert.match(message, /_next\/static\/chunks\/app\.js references \/logo\.png/);
    await assertBrandNeutral(await dist({ "_next/static/media/blob.bin": Buffer.concat([Buffer.from([0]), Buffer.from("/logo.png")]) }));
  });

  test("icon.svg of 4096 bytes or more is an offender; 4095 is fine", async () => {
    await assertBrandNeutral(await dist({ "icon.svg": "x".repeat(4095) }));
    assert.match(await brandError(await dist({ "icon.svg": "x".repeat(4096) })), /icon\.svg is 4096 bytes/);
  });

  test("favicon.ico of 20000 bytes or more is an offender; 19999 is fine", async () => {
    await assertBrandNeutral(await dist({ "favicon.ico": Buffer.concat([ICO, Buffer.alloc(19999 - ICO.length)]) }));
    assert.match(await brandError(await dist({ "favicon.ico": Buffer.concat([ICO, Buffer.alloc(20000 - ICO.length)]) })), /favicon\.ico is 20000 bytes/);
  });

  test("favicon.ico without the ICO magic 00 00 01 00 is an offender", async () => {
    assert.match(await brandError(await dist({ "favicon.ico": Buffer.from("\x89PNG....") })), /favicon\.ico is not an ICO file/);
    assert.match(await brandError(await dist({ "favicon.ico": Buffer.from([0, 0, 2, 0, 1, 0]) })), /favicon\.ico is not an ICO file/); // a .cur
  });

  test("no logo file in _next/static/media is an offender (the hashed logo is expected there)", async () => {
    assert.match(await brandError(await dist({}, ["_next/static/media/logo.0a1b2c.png"])), /_next\/static\/media has no file named like logo/);
    await assertBrandNeutral(await dist({ "_next/static/media/LOGO.ff.svg": "<svg/>" }, ["_next/static/media/logo.0a1b2c.png"]));
  });

  test("several violations are all listed in one error", async () => {
    const message = await brandError(
      await dist({ "logo.png": "x", "index.html": "<p>破军</p>", "a/index.html": "<p>POJUN</p>", "b.css": "url(/logo.png)", "icon.svg": "x".repeat(5000) }, ["favicon.ico"]),
    );
    for (const re of [/logo\.png must not exist/, /index\.html contains 破军/, /a\/index\.html contains POJUN/, /b\.css references \/logo\.png/, /icon\.svg is 5000 bytes/, /favicon\.ico is missing/]) {
      assert.match(message, re);
    }
  });
});

// ---- assertStaticConsistency --------------------------------------------------------------------

describe("assertStaticConsistency", () => {
  async function outDir(perLocale) {
    const dir = await tempDir("pojun-sc-");
    for (const [loc, files] of Object.entries(perLocale)) {
      await writeTree(join(dir, loc), Object.fromEntries(Object.entries(files).map(([rel, body]) => [`_next/static/${rel}`, body])));
    }
    return dir;
  }

  test("identical same-path files pass; a path present in one locale only is fine; files outside _next/static are not compared", async () => {
    const dir = await outDir({ zh: { "chunks/a.js": "A", "chunks/zh-only.js": "Z" }, ja: { "chunks/a.js": "A", "chunks/ja-only.js": "J" } });
    await writeFile(join(dir, "zh", "index.html"), "zh");
    await writeFile(join(dir, "ja", "index.html"), "ja");
    await assertStaticConsistency(dir, ["zh", "ja"]);
  });

  test("a same-path file whose bytes differ fails, naming the path and the locales", async () => {
    const dir = await outDir({ zh: { "chunks/a.js": "A", "chunks/b.js": "B" }, en: { "chunks/b.js": "B" }, ja: { "chunks/a.js": "a" } });
    await assert.rejects(assertStaticConsistency(dir, ["zh", "en", "ja"]), (e) => {
      assert.match(e.message, /_next\/static\/chunks\/a\.js \(zh, ja\)/);
      assert.doesNotMatch(e.message, /b\.js/);
      return true;
    });
  });

  test("same size, different bytes is still a difference", async () => {
    const dir = await outDir({ zh: { "x.js": "abc" }, ko: { "x.js": "abd" } });
    await assert.rejects(assertStaticConsistency(dir, ["zh", "ko"]), /x\.js/);
  });

  test("more than 20 offenders: 20 are shown plus how many more", async () => {
    const zh = {};
    const en = {};
    for (let i = 0; i < 25; i++) {
      zh[`c/f${String(i).padStart(2, "0")}.js`] = "zh";
      en[`c/f${String(i).padStart(2, "0")}.js`] = "en";
    }
    const dir = await outDir({ zh, en });
    await assert.rejects(assertStaticConsistency(dir, ["zh", "en"]), (e) => {
      assert.match(e.message, /25 path/);
      assert.match(e.message, /f19\.js/);
      assert.doesNotMatch(e.message, /f20\.js/);
      assert.match(e.message, /and 5 more/);
      return true;
    });
  });

  test("a locale without _next/static contributes nothing", async () => {
    const dir = await outDir({ zh: { "a.js": "A" } });
    await mkdir(join(dir, "en"));
    await assertStaticConsistency(dir, ["zh", "en"]);
  });
});

// ---- buildLocales -------------------------------------------------------------------------------

const LAYOUT = [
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
  "        {children}",
  "        <Toaster />",
  "      </body>",
  "    </html>",
  "  );",
  "}",
  "",
].join("\n");
const HELLO = "export function Hello() {\n  return <p>你好世界</p>;\n}\n";
const CONFIG = "const nextConfig = {\n  reactCompiler: true,\n};\n\nexport default nextConfig;\n";
// The sidebar brand (Task 23): `name: "破军",` is the anchor applyBrandName replaces in the en, ja and ko builds.
const APP_CONFIG = "export const APP_CONFIG = {\n  name: \"破军\",\n  copyright: `© 2026, Pojun (破军).`,\n};\n";
const ROW = { k: "你好世界", en: "Hello world", ja: "こんにちは世界", ko: "안녕 세계", locked: false, refs: [], since: "v0.4.130" };

/** A fixture web/ (no node_modules) plus a catalog file; build artefacts at the top level must never be copied. */
async function fixture() {
  const root = await tempDir();
  const web = join(root, "web");
  await writeTree(web, {
    "next.config.mjs": CONFIG,
    "package-lock.json": '{"lockfileVersion":3}\n',
    "tsconfig.json": "{}\n",
    "tsconfig.tsbuildinfo": "stale",
    ".next/cache/x": "stale",
    "out/old.html": "stale",
    "src/app/layout.tsx": LAYOUT,
    "src/config/app-config.ts": APP_CONFIG,
    "src/components/hello.tsx": HELLO,
    "src/mock/data.tsx": HELLO, // ignored by collectProject: must stay Chinese in every locale
    "src/lib/out/keep.ts": "export const k = 1;\n", // a nested `out` is source, not a build artefact
  });
  const catalogPath = join(root, "catalog.jsonl");
  await writeFile(catalogPath, `${JSON.stringify(ROW)}\n`);
  return { root, web, catalogPath, out: join(root, "dist"), work: await tempDir("pojun-bl-work-") };
}

/**
 * A fake `next build`: records what the copy looks like now, then writes a clean `out/` (and a `.next/`). `chunk`
 * gives the bytes of a shared chunk per locale (default: the same everywhere).
 */
function fakeRun({ chunk = () => "shared", extra = {} } = {}) {
  const calls = [];
  const run = async (cmd, args, { cwd, env }) => {
    const read = (rel) => readFile(join(cwd, rel), "utf8").catch(() => null);
    const layout = await read("src/app/layout.tsx");
    const locale = /<html lang="(\w+)"/.exec(layout)?.[1];
    calls.push({
      cmd,
      args,
      cwd,
      env,
      locale,
      layout,
      appConfig: await read("src/config/app-config.ts"),
      hello: await read("src/components/hello.tsx"),
      mock: await read("src/mock/data.tsx"),
      config: await read("next.config.mjs"),
      nestedOut: await read("src/lib/out/keep.ts"),
      leftovers: [".next", "out", "tsconfig.tsbuildinfo"].filter((rel) => existsSync(join(cwd, rel))),
    });
    await writeTree(cwd, {
      ".next/cache/build": "x",
      "tsconfig.tsbuildinfo": "x",
      ...Object.fromEntries(Object.entries({ ...CLEAN_DIST, "_next/static/chunks/shared.js": chunk(locale), [`${locale}.txt`]: locale, ...extra }).map(([k, v]) => [`out/${k}`, v])),
    });
  };
  return { calls, run };
}

const PIN = /\n {2}generateBuildId: async \(\) => "(i18n-(zh|en|ja|ko)-[0-9a-f]{16})",\n/;

describe("buildLocales", () => {
  test("one `next build` per locale, in order, with cwd = the copy's web/ and NEXT_EXPORT=1", async () => {
    const f = await fixture();
    const { calls, run } = fakeRun();
    await buildLocales({ webDir: f.web, outDir: f.out, locales: ["zh", "ja"], catalogPath: f.catalogPath, run, workDir: f.work });
    assert.deepEqual(
      calls.map((c) => c.locale),
      ["zh", "ja"],
    );
    for (const c of calls) {
      assert.equal(c.cmd, "npx");
      assert.deepEqual(c.args, ["--no-install", "next", "build"]);
      assert.match(c.cwd, /[\\/]web$/);
      assert.ok(!c.cwd.startsWith(f.web), "must build in the copy, not the real web/");
      assert.equal(c.env.NEXT_EXPORT, "1");
      assert.equal(c.env.NEXT_TELEMETRY_DISABLED, "1");
      assert.equal(c.env.PATH, process.env.PATH);
      assert.deepEqual(c.leftovers, [], "no .next, out or tsbuildinfo when the build starts");
      assert.equal(c.nestedOut, "export const k = 1;\n", "a nested out/ under src is copied");
    }
  });

  test("ja is built from rewritten sources, zh from pristine ones; ignored files (mock) stay Chinese", async () => {
    const f = await fixture();
    const { calls, run } = fakeRun();
    await buildLocales({ webDir: f.web, outDir: f.out, locales: ["ja", "zh"], catalogPath: f.catalogPath, run, workDir: f.work });
    const [ja, zh] = calls;
    assert.equal(ja.hello, HELLO.replace("<p>你好世界</p>", '<p>{"こんにちは世界"}</p>'));
    assert.equal(ja.mock, HELLO);
    assert.equal(zh.hello, HELLO, "the ja rewrite must not leak into the next locale");
    assert.equal(zh.mock, HELLO);
  });

  test("restoration between translated locales: en sees English, not the ja text", async () => {
    const f = await fixture();
    const { calls, run } = fakeRun();
    await buildLocales({ webDir: f.web, outDir: f.out, locales: ["ja", "en"], catalogPath: f.catalogPath, run, workDir: f.work });
    assert.equal(calls[1].hello, HELLO.replace("<p>你好世界</p>", '<p>{"Hello world"}</p>'));
  });

  test("the layout gets lang=<locale> and the switcher in every locale", async () => {
    const f = await fixture();
    const { calls, run } = fakeRun();
    await buildLocales({ webDir: f.web, outDir: f.out, locales: ["zh", "en", "ja", "ko"], catalogPath: f.catalogPath, run, workDir: f.work });
    for (const c of calls) {
      assert.match(c.layout, new RegExp(`<html lang="${c.locale}" `));
      assert.equal(c.layout.split("<LanguageSwitcher />").length - 1, 1);
    }
    assert.deepEqual(
      calls.map((c) => c.locale),
      ["zh", "en", "ja", "ko"],
    );
  });

  test("the sidebar brand is Pojun in the en, ja and ko builds and stays 破军 in zh; nothing else in app-config.ts changes", async () => {
    const f = await fixture();
    const { calls, run } = fakeRun();
    await buildLocales({ webDir: f.web, outDir: f.out, locales: ["zh", "en", "ja", "ko"], catalogPath: f.catalogPath, run, workDir: f.work });
    assert.deepEqual(
      calls.map((c) => c.locale),
      ["zh", "en", "ja", "ko"],
    );
    for (const c of calls) {
      if (c.locale === "zh") assert.equal(c.appConfig, APP_CONFIG, "zh keeps the source's own brand");
      else {
        assert.equal(c.appConfig, APP_CONFIG.replace('name: "破军",', 'name: "Pojun",'), c.locale);
        assert.ok(!c.appConfig.includes('name: "破军"'), c.locale);
      }
    }
    assert.equal(await readFile(join(f.web, "src/config/app-config.ts"), "utf8"), APP_CONFIG, "the real web/ keeps 破军");
  });

  test("a locale built after en starts from the pristine app-config.ts, not from en's copy (zh is still 破军)", async () => {
    const f = await fixture();
    const { calls, run } = fakeRun();
    await buildLocales({ webDir: f.web, outDir: f.out, locales: ["en", "zh"], catalogPath: f.catalogPath, run, workDir: f.work });
    assert.equal(calls[1].appConfig, APP_CONFIG);
  });

  test("an upstream change to the brand anchor stops the build of that locale, naming the file; zh is not affected", async () => {
    const f = await fixture();
    await writeFile(join(f.web, "src/config/app-config.ts"), APP_CONFIG.replace('name: "破军",', 'name: "破军 Console",'));
    const zh = fakeRun();
    await buildLocales({ webDir: f.web, outDir: f.out, locales: ["zh"], catalogPath: f.catalogPath, run: zh.run, workDir: f.work });
    assert.equal(zh.calls.length, 1);
    const en = fakeRun();
    await assert.rejects(buildLocales({ webDir: f.web, outDir: f.out, locales: ["en"], catalogPath: f.catalogPath, run: en.run, workDir: f.work }), (e) => e.name === "TouchpointAnchorError" && /app-config\.ts/.test(e.message));
    assert.equal(en.calls.length, 0, "next build must not run");
  });

  test("next.config.mjs gets exactly the build-id pin; the id is per locale, stable across runs, and changes with the sources", async () => {
    const f = await fixture();
    const first = fakeRun();
    await buildLocales({ webDir: f.web, outDir: f.out, locales: ["zh", "ja"], catalogPath: f.catalogPath, run: first.run, workDir: f.work });
    const ids = first.calls.map((c) => {
      const m = PIN.exec(c.config);
      assert.ok(m, `no pin in:\n${c.config}`);
      assert.equal(m[2], c.locale);
      assert.equal(c.config, CONFIG.replace("  reactCompiler: true,\n", `  reactCompiler: true,\n  generateBuildId: async () => "${m[1]}",\n`));
      return m[1];
    });

    const again = fakeRun();
    await buildLocales({ webDir: f.web, outDir: f.out, locales: ["zh", "ja"], catalogPath: f.catalogPath, run: again.run, workDir: f.work });
    assert.deepEqual(
      again.calls.map((c) => PIN.exec(c.config)[1]),
      ids,
    );

    await writeFile(join(f.web, "src/components/hello.tsx"), HELLO.replace("Hello()", "Hello2()"));
    const changed = fakeRun();
    await buildLocales({ webDir: f.web, outDir: f.out, locales: ["zh", "ja"], catalogPath: f.catalogPath, run: changed.run, workDir: f.work });
    const changedIds = changed.calls.map((c) => PIN.exec(c.config)[1]);
    assert.notEqual(changedIds[0], ids[0]);
    assert.notEqual(changedIds[1], ids[1]);

    await writeFile(join(f.web, "package-lock.json"), '{"lockfileVersion":3,"x":1}\n');
    const lock = fakeRun();
    await buildLocales({ webDir: f.web, outDir: f.out, locales: ["zh"], catalogPath: f.catalogPath, run: lock.run, workDir: f.work });
    assert.notEqual(PIN.exec(lock.calls[0].config)[1], changedIds[0], "package-lock.json is part of the id");
  });

  test("copies out/ to <outDir>/<locale>, replacing what was there; returns tally, rewritten-file count and outDir", async () => {
    const f = await fixture();
    await writeTree(f.out, { "ja/stale.html": "old", "ja/_next/static/chunks/old.js": "old", "en/keep.txt": "not built this run" });
    const { run } = fakeRun();
    const result = await buildLocales({ webDir: f.web, outDir: f.out, locales: ["zh", "ja"], catalogPath: f.catalogPath, run, workDir: f.work });

    assert.equal(existsSync(join(f.out, "ja/stale.html")), false);
    assert.equal(existsSync(join(f.out, "ja/_next/static/chunks/old.js")), false);
    assert.equal(await readFile(join(f.out, "ja/ja.txt"), "utf8"), "ja");
    assert.equal(await readFile(join(f.out, "zh/zh.txt"), "utf8"), "zh");
    assert.equal(existsSync(join(f.out, "ja/zh.txt")), false);
    assert.equal(await readFile(join(f.out, "en/keep.txt"), "utf8"), "not built this run", "a locale not built is left alone");

    assert.deepEqual(result.locales.zh, { tally: null, files: 0, outDir: join(f.out, "zh") });
    assert.deepEqual(result.locales.ja, {
      tally: { rewritten: 1, glossaryDeviations: 0, unrewritten: { missing: 0, invalid: 0, "crossed-tags": 0, "reorder-impure": 0 } },
      files: 1,
      outDir: join(f.out, "ja"),
    });
    assert.deepEqual(Object.keys(result.locales), ["zh", "ja"]);
  });

  test("a key missing from the catalog is counted as missing and left in Chinese", async () => {
    const f = await fixture();
    await writeFile(f.catalogPath, "");
    const { calls, run } = fakeRun();
    const result = await buildLocales({ webDir: f.web, outDir: f.out, locales: ["ko"], catalogPath: f.catalogPath, run, workDir: f.work });
    assert.equal(calls[0].hello, HELLO);
    assert.equal(result.locales.ko.tally.unrewritten.missing, 1);
    assert.equal(result.locales.ko.files, 0);
  });

  test("the glossary is passed to the emitter: a value missing a glossary term ships and is counted as a deviation", async () => {
    const f = await fixture();
    const glossaryPath = join(f.root, "glossary.yml");
    await writeFile(glossaryPath, "terms:\n  - zh: 世界\n    en: planet\n    ja: 惑星\n    ko: 행성\n");
    const { run } = fakeRun();
    const result = await buildLocales({ webDir: f.web, outDir: f.out, locales: ["en"], catalogPath: f.catalogPath, glossaryPath, run, workDir: f.work });
    assert.equal(result.locales.en.tally.rewritten, 1);
    assert.equal(result.locales.en.tally.glossaryDeviations, 1);
  });

  test("the real web/ is byte-identical afterwards and the work dir is removed", async () => {
    const f = await fixture();
    const before = await treeHash(f.web);
    const { run } = fakeRun();
    await buildLocales({ webDir: f.web, outDir: f.out, locales: ["zh", "ja"], catalogPath: f.catalogPath, run, workDir: f.work });
    assert.deepEqual(await treeHash(f.web), before);
    assert.deepEqual(await readdir(f.work), []);
  });

  test("keepWork keeps the work dir and reports where it is", async () => {
    const f = await fixture();
    const { run } = fakeRun();
    const result = await buildLocales({ webDir: f.web, outDir: f.out, locales: ["ja"], catalogPath: f.catalogPath, run, workDir: f.work, keepWork: true });
    assert.equal(dirname(result.workDir), await realpath(f.work));
    assert.equal(await readFile(join(result.workDir, "web/src/components/hello.tsx"), "utf8"), HELLO.replace("<p>你好世界</p>", '<p>{"こんにちは世界"}</p>'));
  });

  test("unknown, duplicate or no locales reject before anything is built", async () => {
    const f = await fixture();
    for (const locales of [["fr"], ["zh", "zh-CN"], ["ja", "ja"], [], "zh"]) {
      const { calls, run } = fakeRun();
      await assert.rejects(buildLocales({ webDir: f.web, outDir: f.out, locales, catalogPath: f.catalogPath, run, workDir: f.work }), /locale/, JSON.stringify(locales));
      assert.equal(calls.length, 0);
    }
    assert.deepEqual(await readdir(f.work), []);
  });

  test("a missing catalog file rejects naming it", async () => {
    const f = await fixture();
    const { run } = fakeRun();
    const missing = join(f.root, "nope.jsonl");
    await assert.rejects(buildLocales({ webDir: f.web, outDir: f.out, locales: ["ja"], catalogPath: missing, run, workDir: f.work }), (e) => e.message.includes(missing));
  });

  test("a failing build rejects with its error; the work dir is removed, or kept with keepWork", async () => {
    const f = await fixture();
    const boom = async () => {
      throw new Error("next build failed: exit code 1");
    };
    await assert.rejects(buildLocales({ webDir: f.web, outDir: f.out, locales: ["zh", "ja"], catalogPath: f.catalogPath, run: boom, workDir: f.work }), /exit code 1/);
    assert.deepEqual(await readdir(f.work), []);
    assert.equal(existsSync(join(f.out, "zh")), false);

    await assert.rejects(buildLocales({ webDir: f.web, outDir: f.out, locales: ["ja"], catalogPath: f.catalogPath, run: boom, workDir: f.work, keepWork: true }), /work dir kept/);
    assert.equal((await readdir(f.work)).length, 1);
  });

  test("an export that is not brand-neutral fails the build of that locale and is not copied out", async () => {
    const f = await fixture();
    const { run } = fakeRun({ extra: { "logo.png": "x" } });
    await assert.rejects(buildLocales({ webDir: f.web, outDir: f.out, locales: ["ja"], catalogPath: f.catalogPath, run, workDir: f.work }), /logo\.png must not exist/);
    assert.equal(existsSync(join(f.out, "ja")), false);
  });

  test("with two or more locales, a shared chunk path whose bytes differ fails the run", async () => {
    const f = await fixture();
    const { run } = fakeRun({ chunk: (locale) => `chunk for ${locale}` });
    await assert.rejects(buildLocales({ webDir: f.web, outDir: f.out, locales: ["zh", "ja"], catalogPath: f.catalogPath, run, workDir: f.work }), /_next\/static\/chunks\/shared\.js \(zh, ja\)/);
    const single = fakeRun({ chunk: (locale) => `chunk for ${locale}` });
    await buildLocales({ webDir: f.web, outDir: join(f.root, "dist2"), locales: ["ja"], catalogPath: f.catalogPath, run: single.run, workDir: f.work });
  });
});

// ---- fix round 1: path guards, child env, build-id inputs -------------------------------------

describe("buildLocales: refuses paths that would write outside the work dir and outDir", () => {
  /** Run buildLocales expecting a refusal; prove nothing ran, the real web/ is unchanged and no work dir was made. */
  async function refused(f, args, re) {
    const before = await treeHash(f.web);
    const { calls, run } = fakeRun();
    await assert.rejects(buildLocales({ catalogPath: f.catalogPath, run, workDir: f.work, ...args }), re);
    assert.equal(calls.length, 0, "next build must not run");
    assert.deepEqual(await treeHash(f.web), before, "the real web/ must be byte-identical");
    assert.deepEqual(await readdir(f.work), [], "no work dir is made before the checks");
  }

  test("(a) webDir inside <outDir>/<locale> of a requested locale is refused, naming both paths", async () => {
    const f = await fixture();
    const out = join(f.root, "dist");
    const web = join(out, "ja");
    await mkdir(out, { recursive: true });
    await rename(f.web, web);
    f.web = web;
    await refused(f, { webDir: web, outDir: out, locales: ["ja"] }, (e) => e.message.includes(web) && e.message.includes(out));
    const deeper = join(out, "ko", "nested", "web");
    await mkdir(dirname(deeper), { recursive: true });
    await rename(web, deeper);
    f.web = deeper;
    await refused(f, { webDir: deeper, outDir: out, locales: ["zh", "ko"] }, /inside/);
  });

  test("(a) webDir inside <outDir>/<locale> of a locale NOT requested is allowed", async () => {
    const f = await fixture();
    const out = join(f.root, "dist");
    const web = join(out, "zh", "web");
    await mkdir(dirname(web), { recursive: true });
    await rename(f.web, web);
    const { calls, run } = fakeRun();
    await buildLocales({ webDir: web, outDir: out, locales: ["ja"], catalogPath: f.catalogPath, run, workDir: f.work });
    assert.equal(calls.length, 1);
    assert.equal(existsSync(join(web, "src/components/hello.tsx")), true);
  });

  test("(c) outDir equal to webDir, or inside it (web/out included), is refused, also when spelled through a symlink", async () => {
    const f = await fixture();
    await refused(f, { webDir: f.web, outDir: f.web, locales: ["zh", "ja"] }, (e) => e.message.includes(f.web));
    await refused(f, { webDir: f.web, outDir: join(f.web, "dist"), locales: ["ja"] }, /inside/);
    await refused(f, { webDir: f.web, outDir: join(f.web, "out"), locales: ["ja"] }, /inside/);
    await refused(f, { webDir: f.web, outDir: join(f.web, "src", "new", "deeper"), locales: ["ja"] }, /inside/);
    const alias = join(f.root, "alias");
    await symlink(f.web, alias);
    await refused(f, { webDir: f.web, outDir: join(alias, "dist"), locales: ["ja"] }, /inside/);
  });

  test("an outDir next to webDir (sharing a parent) is fine, and webDir may be given through a symlink", async () => {
    const f = await fixture();
    const alias = join(f.root, "web-link");
    await symlink(f.web, alias);
    const { calls, run } = fakeRun();
    await buildLocales({ webDir: alias, outDir: join(f.root, "web-dist"), locales: ["ja"], catalogPath: f.catalogPath, run, workDir: f.work });
    assert.equal(calls.length, 1);
  });

  for (const [name, link] of [
    ["an absolute symlink to a file outside", (outside) => outside],
    ["a relative symlink", () => "../app/layout.tsx"],
  ]) {
    test(`(b) ${name} anywhere in the copied part of web/ is refused, naming it; its target is not written`, async () => {
      const f = await fixture();
      const outside = join(f.root, "outside.tsx");
      await writeFile(outside, HELLO);
      const at = join(f.web, "src/components/c.tsx");
      await symlink(link(outside), at);
      await refused(f, { webDir: f.web, outDir: f.out, locales: ["ja"] }, (e) => e.message.includes(at) && /symlink/.test(e.message));
      assert.equal(await readFile(outside, "utf8"), HELLO);
      assert.equal(existsSync(f.out), false);
    });
  }

  test("(b) a symlinked directory (src) or top-level file (next.config.mjs) is refused", async () => {
    for (const rel of ["src", "next.config.mjs"]) {
      const f = await fixture();
      const outside = join(f.root, `outside-${rel}`);
      await rename(join(f.web, rel), outside);
      await symlink(outside, join(f.web, rel));
      await refused(f, { webDir: f.web, outDir: f.out, locales: ["ja"] }, (e) => e.message.includes(join(f.web, rel)));
    }
  });

  test("symlinks inside node_modules (or .next / out, which are not copied) are not refused", async () => {
    const f = await fixture();
    await writeTree(f.web, { "node_modules/pkg/bin.js": "x" });
    await symlink("../pkg/bin.js", join(f.web, "node_modules/.bin-link"));
    await symlink("/nonexistent", join(f.web, ".next/dangling"));
    await symlink("/nonexistent", join(f.web, "out/dangling"));
    const { calls, run } = fakeRun();
    await buildLocales({ webDir: f.web, outDir: f.out, locales: ["ja"], catalogPath: f.catalogPath, run, workDir: f.work });
    assert.equal(calls.length, 1);
  });
});

describe("buildLocales: child env and build-id inputs", () => {
  test("the env of next build drops the LLM key (new and old names, ANTHROPIC_AUTH_TOKEN, ANTHROPIC_BASE_URL), GITHUB_TOKEN and GH_TOKEN, and keeps the rest", async () => {
    const secrets = {
      I18N_LLM_API_KEY: "abcdef0123456789abcdef0123456789.AbCdEfGhIjKlMnOp", // fabricated, shaped like a third-party key
      ANTHROPIC_API_KEY: "sk-test",
      ANTHROPIC_AUTH_TOKEN: "auth-test",
      ANTHROPIC_BASE_URL: "https://ambient.example",
      GITHUB_TOKEN: "ghp-test",
      GH_TOKEN: "gho-test",
    };
    const saved = Object.fromEntries(Object.keys(secrets).map((k) => [k, process.env[k]]));
    Object.assign(process.env, secrets, { POJUN_KEEP_ME: "1" });
    try {
      const f = await fixture();
      const { calls, run } = fakeRun();
      await buildLocales({ webDir: f.web, outDir: f.out, locales: ["zh"], catalogPath: f.catalogPath, run, workDir: f.work });
      for (const k of Object.keys(secrets)) assert.equal(Object.hasOwn(calls[0].env, k), false, k);
      assert.equal(JSON.stringify(calls[0].env).includes(secrets.I18N_LLM_API_KEY), false, "the key's value is nowhere in the child env");
      assert.equal(calls[0].env.POJUN_KEEP_ME, "1");
      assert.equal(calls[0].env.PATH, process.env.PATH);
      for (const k of Object.keys(secrets)) assert.equal(process.env[k], secrets[k], "process.env itself is not changed");
    } finally {
      for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k];
      else process.env[k] = v;
      delete process.env.POJUN_KEEP_ME;
    }
  });

  /** The pinned id of each locale, building `locales` from fixture `f`. */
  async function ids(f, locales = ["zh", "ja"]) {
    const { calls, run } = fakeRun();
    await buildLocales({ webDir: f.web, outDir: f.out, locales, catalogPath: f.catalogPath, run, workDir: f.work });
    return calls.map((c) => PIN.exec(c.config)[1]);
  }

  test("a change to next.config.mjs alone changes the id (the original config is hashed)", async () => {
    const f = await fixture();
    const before = await ids(f);
    await writeFile(join(f.web, "next.config.mjs"), `// a comment\n${CONFIG}`);
    const after = await ids(f);
    assert.notEqual(after[0], before[0]);
    assert.notEqual(after[1], before[1]);
  });

  test("moving bytes between two files changes the id even when every name+bytes concatenation is the same", async () => {
    // Without the length in the framing, "src/zz/a.txt NUL" + A + "src/zz/b.txt NUL" + B is the same stream for both
    // pairs (zz/ sorts last, so the two files are adjacent in the hash).
    const f = await fixture();
    const sep = "src/zz/b.txt\0";
    await writeTree(f.web, { "src/zz/a.txt": "x", "src/zz/b.txt": `${sep}y` });
    const first = await ids(f);
    await writeTree(f.web, { "src/zz/a.txt": `x${sep}`, "src/zz/b.txt": "y" });
    const second = await ids(f);
    assert.notEqual(second[0], first[0]);
    assert.notEqual(second[1], first[1]);
  });

  test("the id is sha256 over locale, src AS BUILT (after rewrite and touchpoints), package-lock.json and the original config", async () => {
    const f = await fixture();
    const seen = [];
    const { run: inner } = fakeRun();
    const run = async (cmd, args, opts) => {
      const h = createHash("sha256");
      const frame = (name, bytes) => {
        h.update(`${name}\0${bytes.length}\0`);
        h.update(bytes);
      };
      frame("locale", Buffer.from(/<html lang="(\w+)"/.exec(await readFile(join(opts.cwd, "src/app/layout.tsx"), "utf8"))[1]));
      const files = Object.keys(await treeHash(join(opts.cwd, "src"))).sort();
      for (const rel of files) frame(`src/${rel}`, await readFile(join(opts.cwd, "src", rel)));
      frame("package-lock.json", await readFile(join(opts.cwd, "package-lock.json")));
      frame("next.config.mjs", Buffer.from(CONFIG));
      const pinned = PIN.exec(await readFile(join(opts.cwd, "next.config.mjs"), "utf8"))[1];
      seen.push({ pinned, expected: `${pinned.split("-").slice(0, 2).join("-")}-${h.digest("hex").slice(0, 16)}` });
      await inner(cmd, args, opts);
    };
    await buildLocales({ webDir: f.web, outDir: f.out, locales: ["zh", "ja"], catalogPath: f.catalogPath, run, workDir: f.work });
    assert.equal(seen.length, 2);
    for (const { pinned, expected } of seen) assert.equal(pinned, expected);
  });
});

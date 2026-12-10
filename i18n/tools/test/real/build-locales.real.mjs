// REAL locale builds (Task 12), outside the `npm test` glob: run with `npm run test:real`. Needs web/node_modules
// (`cd web && npm ci`) and takes minutes: it runs `next build` six times on copies of the real web/.
//
// Outputs go to $I18N_REAL_OUT (default: <os tmpdir>/pojun-i18n-real), never into the repository.
//
// (a) zh,en with an EMPTY catalog (a file made in $I18N_REAL_OUT, not i18n/catalog.jsonl, which Task 16 fills): en is
//     a no-op translation and must equal zh except for the html lang, the build id and the brand chunk: the one JS
//     chunk that holds APP_CONFIG (`name:"破军"` in zh, `name:"Pojun"` in en since Task 23), whose content-hashed
//     filename, and so its file-list entry and its html references, differ. That chunk must itself differ in the
//     brand literal only.
// (b) zh,en,ja,ko with a SYNTHETIC catalog (every Han character replaced by a filler, test/helpers/synth-catalog.mjs):
//     every candidate site is rewritten, so the whole rewritten tree has to compile, type-check and export, and the
//     four exports must agree on every shared _next/static path (what the Go server assumes).

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { assertBrandNeutral, buildLocales } from "../../src/build-locales.mjs";
import { collectProject } from "../../src/extract/collect.mjs";
import { synthCatalog } from "../helpers/synth-catalog.mjs";

const WEB = fileURLToPath(new URL("../../../../web", import.meta.url));
const GLOSSARY = fileURLToPath(new URL("../../../glossary.yml", import.meta.url));
const OUT = process.env.I18N_REAL_OUT || join(tmpdir(), "pojun-i18n-real");

const BUILD_ID = /i18n-(?:zh|en|ja|ko)-[0-9a-f]{16}/g;
const BRAND_CHUNK = "<brand-chunk>";
const BRAND = { zh: 'name:"破军"', en: 'name:"Pojun"' }; // APP_CONFIG.name as the minifier writes it
const HAN = /\p{Script=Han}/gu;

async function listFiles(root, prefix = "") {
  const found = [];
  for (const e of await readdir(join(root, prefix), { withFileTypes: true })) {
    if (e.isDirectory()) found.push(...(await listFiles(root, `${prefix}${e.name}/`)));
    else found.push(prefix + e.name);
  }
  return found.sort();
}

/** The html with the locale-specific bits made equal: `lang="xx"` (also as escaped RSC JSON), the build id and the brand chunk's filename. */
const normalize = (html, brandFile) =>
  html
    .replaceAll(brandFile, BRAND_CHUNK)
    .replace(BUILD_ID, "<build-id>")
    .replace(/(?<![\w-])lang="(?:zh|en|ja|ko)"/g, 'lang="<l>"')
    .replace(/\\"lang\\":\\"(?:zh|en|ja|ko)\\"/g, '\\"lang\\":\\"<l>\\"')
    .replace(/"lang":"(?:zh|en|ja|ko)"/g, '"lang":"<l>"');

function firstDifference(a, b) {
  let i = 0;
  while (i < a.length && a[i] === b[i]) i++;
  return `at ${i}:\n  zh: ${JSON.stringify(a.slice(Math.max(0, i - 120), i + 120))}\n  en: ${JSON.stringify(b.slice(Math.max(0, i - 120), i + 120))}`;
}

async function hanCount(dir) {
  let n = 0;
  for (const rel of (await listFiles(dir)).filter((f) => f.endsWith(".html"))) n += ((await readFile(join(dir, rel), "utf8")).match(HAN) ?? []).length;
  return n;
}

/** The chunk of the export in `dir` that holds `brand` (APP_CONFIG.name): there must be exactly one. Returns its path under the export and its text. */
async function brandChunk(dir, brand) {
  const root = join(dir, "_next/static/chunks");
  const found = [];
  for (const rel of (await listFiles(root)).filter((f) => f.endsWith(".js"))) {
    const text = await readFile(join(root, rel), "utf8");
    if (text.includes(brand)) found.push({ file: `_next/static/chunks/${rel}`, text });
  }
  assert.equal(found.length, 1, `${brand} is in ${found.length} chunks of ${dir}: ${found.map((c) => c.file).join(", ")}`);
  return found[0];
}

/** Every .js file under <dir>/_next/static/chunks, concatenated. */
async function chunkText(dir) {
  const root = join(dir, "_next/static/chunks");
  let text = "";
  for (const rel of (await listFiles(root)).filter((f) => f.endsWith(".js"))) text += await readFile(join(root, rel), "utf8");
  return text;
}

const timed = async (fn) => {
  const t0 = Date.now();
  const value = await fn();
  return { value, seconds: Math.round((Date.now() - t0) / 100) / 10 };
};

test("(a) zh,en with an empty catalog: both build, are brand-neutral, and en equals zh up to lang, build id and the brand chunk", async (t) => {
  const out = join(OUT, "a");
  await rm(out, { recursive: true, force: true });
  await mkdir(OUT, { recursive: true });
  const catalogPath = join(OUT, "empty-catalog.jsonl");
  await writeFile(catalogPath, "");
  const { value: result, seconds } = await timed(() => buildLocales({ webDir: WEB, outDir: out, locales: ["zh", "en"], catalogPath, glossaryPath: GLOSSARY }));
  t.diagnostic(`(a) built zh,en in ${seconds}s into ${out}`);
  t.diagnostic(`(a) en tally ${JSON.stringify(result.locales.en.tally)}, files ${result.locales.en.files}`);
  assert.equal(result.locales.zh.tally, null);

  for (const loc of ["zh", "en"]) await assertBrandNeutral(join(out, loc));

  // The allowed difference, made explicit: the one chunk with the sidebar brand has a hashed name of its own per locale
  // and differs from the other locale's in the brand literal only.
  const zhBrand = await brandChunk(join(out, "zh"), BRAND.zh);
  const enBrand = await brandChunk(join(out, "en"), BRAND.en);
  assert.notEqual(zhBrand.file, enBrand.file, "the brand chunk has the same name in both: the brand did not change the chunk");
  assert.equal(zhBrand.text.replace(BRAND.zh, BRAND.en), enBrand.text, "the brand chunks differ beyond the brand name");
  const zhBrandFile = zhBrand.file.split("/").at(-1);
  const enBrandFile = enBrand.file.split("/").at(-1);
  const masked = (files, brand) => files.map((f) => (f === brand.file ? `_next/static/chunks/${BRAND_CHUNK}` : f.replace(BUILD_ID, "<build-id>"))).sort();
  const zhFiles = masked(await listFiles(join(out, "zh")), zhBrand);
  const enFiles = masked(await listFiles(join(out, "en")), enBrand);
  assert.deepEqual(enFiles, zhFiles, "the two exports have different file lists");
  const html = zhFiles.filter((f) => f.endsWith(".html"));
  assert.ok(html.length > 10, `only ${html.length} html files`);
  for (const rel of (await listFiles(join(out, "zh"))).filter((f) => f.endsWith(".html"))) {
    const zh = normalize(await readFile(join(out, "zh", rel), "utf8"), zhBrandFile);
    const en = normalize(await readFile(join(out, "en", rel), "utf8"), enBrandFile);
    if (zh !== en) assert.fail(`${rel} differs beyond lang, build id and the brand chunk's name ${firstDifference(zh, en)}`);
  }
  t.diagnostic(`(a) ${html.length} html files equal after normalizing lang, build id and the brand chunk's name (zh ${zhBrandFile}, en ${enBrandFile})`);
});

test("(b) zh,en,ja,ko with a synthetic catalog: every site rewritten, the whole tree builds, static assets agree", async (t) => {
  const out = join(OUT, "b");
  await rm(out, { recursive: true, force: true });
  await mkdir(OUT, { recursive: true });
  const { candidates } = await collectProject(join(WEB, "src"));
  const catalogPath = join(OUT, "synthetic-catalog.jsonl");
  await writeFile(catalogPath, synthCatalog(candidates.map((c) => c.key)).toJsonl());

  const { value: result, seconds } = await timed(() =>
    buildLocales({ webDir: WEB, outDir: out, locales: ["zh", "en", "ja", "ko"], catalogPath, glossaryPath: GLOSSARY }),
  );
  t.diagnostic(`(b) built zh,en,ja,ko in ${seconds}s into ${out} (assertStaticConsistency passed inside buildLocales)`);
  for (const loc of ["en", "ja", "ko"]) {
    const { tally, files } = result.locales[loc];
    t.diagnostic(`(b) ${loc}: ${JSON.stringify(tally)}, files ${files}`);
    const left = Object.values(tally.unrewritten).reduce((a, b) => a + b, 0);
    assert.equal(tally.rewritten + left, candidates.length, `${loc}: every candidate is counted once`);
    assert.deepEqual(tally.unrewritten, { missing: 0, invalid: 0, "crossed-tags": 0, "reorder-impure": 0 }, loc);
  }
  // The fillers reached the shipped JS, each only in its own locale. Checked as RUNS (ああ, 가가): a vendored chunk
  // shared by every locale holds the hiragana table "あいうえお…" (2 single あ), but no run of either filler.
  const chunks = {};
  for (const loc of ["zh", "en", "ja", "ko"]) chunks[loc] = await chunkText(join(out, loc));
  const count = (loc, s) => chunks[loc].split(s).length - 1;
  t.diagnostic(`(b) filler runs in chunks: ああ zh ${count("zh", "ああ")} en ${count("en", "ああ")} ja ${count("ja", "ああ")} ko ${count("ko", "ああ")}; 가가 ja ${count("ja", "가가")} ko ${count("ko", "가가")}`);
  assert.ok(count("ja", "ああ") > 0, "no ああ in ja chunks");
  assert.equal(count("zh", "ああ") + count("en", "ああ"), 0, "ああ in zh or en chunks");
  assert.ok(count("ko", "가가") > 0, "no 가가 in ko chunks");
  assert.equal(count("ja", "가가"), 0, "가가 in ja chunks");

  const zhHan = await hanCount(join(out, "zh"));
  const jaHan = await hanCount(join(out, "ja"));
  t.diagnostic(`(b) Han characters in html: zh ${zhHan}, ja ${jaHan}`);
  assert.ok(jaHan < zhHan, `ja html has ${jaHan} Han characters, zh ${zhHan}`);
  await writeFile(join(OUT, "b-summary.json"), `${JSON.stringify({ seconds, candidates: candidates.length, zhHan, jaHan, locales: result.locales }, null, 2)}\n`);
});

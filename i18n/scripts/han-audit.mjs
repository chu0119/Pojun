#!/usr/bin/env node
// Acceptance audit (spec 7.9 #4): the text of a locale export that still looks Chinese.
//
// usage: node i18n/scripts/han-audit.mjs <dist-dir> [--list | --json] [locale ...]
//        (default locales: every directory of <dist-dir> except zh; a locale named explicitly is audited, zh too)
//
// An entry is a distinct (kind, text) per locale:
//   html-text  a text node of an .html file, outside <script>, <style> and comments, whitespace collapsed
//   attr       an attribute value of an .html file
//   js         a string literal or template of a .js file, read with the TypeScript parser (so comments and regex
//              literals are not strings, and escapes are decoded); a template's substitutions become {0}, {1}, ...
//              as in catalog keys
// "Looks Chinese": a Han character; for ja, a Han character and no kana (Japanese writes kanji too, so a kanji-only
// Japanese label such as 設定 is reported there). The language switcher's native names 中文 and 日本語 are never
// counted (web/src/components/language-switcher.tsx).
//
// Not audited: RSC payloads (.txt), HTML character references (not decoded; React does not encode Han), and anything
// rendered from data at run time. A js entry is not necessarily displayed (the extractor's skipped strings are there too).
//
// Output: the default is a count per locale with up to 10 entries; --list prints every entry, one per line
// ("  <kind>\t<text as JSON>"); --json prints {"<locale>": [{"kind", "text"}, ...]}. Entries are ordered by kind
// (html-text, attr, js), then by text (code units). For acceptance #4, compare the list with collect.json and the
// catalog (i18n/README.md, acceptance #4, says how). Needs `npm ci` in i18n/tools (the TypeScript parser). Exit 0
// after a report, 2 for a usage mistake, 1 for anything else (a missing directory, or no TypeScript, for example).
// Read-only.

import { readdir, readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";

// The parser of the i18n tools (i18n/tools/node_modules; `npm ci` there first). Loaded once the arguments are read, so
// that its absence is a one-line error, not a stack trace.
let ts;
function loadTypescript() {
  try {
    ts = createRequire(new URL("../tools/package.json", import.meta.url))("typescript");
  } catch {
    throw new Error("cannot load typescript from i18n/tools/node_modules: run `npm ci` in i18n/tools first");
  }
}

const USAGE = "usage: node i18n/scripts/han-audit.mjs <dist-dir> [--list | --json] [locale ...]";
const HAN = /\p{Script=Han}/u;
const KANA = /[\p{Script=Hiragana}\p{Script=Katakana}]/u;
const NATIVE_NAMES = new Set(["中文", "日本語"]);
const KINDS = ["html-text", "attr", "js"];
const SAMPLE = 10;

const looksChinese = (locale) => (t) => HAN.test(t) && !NATIVE_NAMES.has(t) && !(locale === "ja" && KANA.test(t));

async function* walk(dir) {
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, e.name);
    if (e.isDirectory()) yield* walk(path);
    else if (e.isFile()) yield path;
  }
}

/** @returns {{kind: string, text: string}[]} */
function htmlEntries(html) {
  const body = html.replace(/<script\b[\s\S]*?<\/script>/gi, "").replace(/<style\b[\s\S]*?<\/style>/gi, "").replace(/<!--[\s\S]*?-->/g, "");
  const out = [];
  const clean = (t) => t.replace(/\s+/g, " ").trim();
  for (const m of body.matchAll(/>([^<]+)</g)) out.push({ kind: "html-text", text: clean(m[1]) });
  for (const m of body.matchAll(/\s[\w:.-]+=(?:"([^"]*)"|'([^']*)')/g)) out.push({ kind: "attr", text: clean(m[1] ?? m[2]) });
  return out;
}

/** @returns {{kind: string, text: string}[]} */
function jsEntries(js) {
  const out = [];
  const visit = (node) => {
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) out.push({ kind: "js", text: node.text });
    else if (ts.isTemplateExpression(node)) {
      out.push({ kind: "js", text: node.head.text + node.templateSpans.map((s, i) => `{${i}}${s.literal.text}`).join("") });
    }
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile("chunk.js", js, ts.ScriptTarget.Latest, false, ts.ScriptKind.JS));
  return out;
}

async function audit(dir, locale) {
  const keep = looksChinese(locale);
  const seen = new Map();
  let htmlFiles = 0;
  let jsFiles = 0;
  for await (const path of walk(dir)) {
    let found;
    if (path.endsWith(".html")) {
      htmlFiles++;
      found = htmlEntries(await readFile(path, "utf8"));
    } else if (path.endsWith(".js")) {
      jsFiles++;
      found = jsEntries(await readFile(path, "utf8"));
    } else continue;
    for (const e of found) if (keep(e.text)) seen.set(`${e.kind}\0${e.text}`, e);
  }
  const entries = [...seen.values()].sort((a, b) => KINDS.indexOf(a.kind) - KINDS.indexOf(b.kind) || (a.text < b.text ? -1 : a.text > b.text ? 1 : 0));
  return { htmlFiles, jsFiles, entries };
}

function parseArgs(argv) {
  const flags = new Set();
  const positional = [];
  for (const a of argv) {
    if (a === "--list" || a === "--json") flags.add(a);
    else if (a.startsWith("-")) return null;
    else positional.push(a);
  }
  if (positional.length === 0 || flags.size > 1) return null;
  const [dist, ...locales] = positional;
  return { dist, locales, mode: flags.has("--json") ? "json" : flags.has("--list") ? "list" : "summary" };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args) {
    console.error(USAGE);
    process.exitCode = 2;
    return;
  }
  loadTypescript();
  const locales =
    args.locales.length > 0
      ? args.locales
      : (await readdir(args.dist, { withFileTypes: true })).filter((e) => e.isDirectory() && e.name !== "zh").map((e) => e.name).sort();
  const results = {};
  for (const locale of locales) results[locale] = await audit(join(args.dist, locale), locale);

  if (args.mode === "json") {
    console.log(JSON.stringify(Object.fromEntries(Object.entries(results).map(([l, r]) => [l, r.entries])), null, 2));
    return;
  }
  for (const [locale, { htmlFiles, jsFiles, entries }] of Object.entries(results)) {
    if (args.mode === "list") {
      console.log(`${locale}: ${entries.length} entries`);
    } else {
      const byKind = KINDS.map((k) => `${k} ${entries.filter((e) => e.kind === k).length}`).join(", ");
      console.log(`${locale}: ${htmlFiles} html files, ${jsFiles} js files; ${entries.length} entries: ${byKind}`);
    }
    for (const e of args.mode === "list" ? entries : entries.slice(0, SAMPLE)) console.log(`  ${e.kind}\t${JSON.stringify(e.text)}`);
  }
}

main().catch((err) => {
  console.error(`error: ${err?.message ?? err}`);
  process.exitCode = 1;
});

// Build-time touchpoints (Task 10): the few edits a locale build makes to upstream-owned web files.
//
// src/app/layout.tsx gets three edits (applyTouchpoints): `lang="en"` becomes the build's language, an import of
// <LanguageSwitcher /> is added, and the element is placed right after <Toaster />. next.config.mjs gets a pinned build
// id (applyBuildIdPin), and src/config/app-config.ts gets the sidebar brand (applyBrandName). They are applied to the
// disposable copy of web/ that a locale is built from, never to the real tree.
//
// Anchors are exact text that must occur exactly once. If upstream changes the layout so one is missing or doubled,
// the build stops with a TouchpointAnchorError naming it, rather than shipping a build with no switcher or a wrong
// <html lang>. Re-running is safe: the state is read from the file (is the switcher there already?), not remembered.

import ts from "typescript";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

const LOCALES = ["zh", "en", "ja", "ko"];
const LAYOUT = "src/app/layout.tsx";
const TOASTER = "<Toaster />";
const SWITCHER = "<LanguageSwitcher />";
const SWITCHER_IMPORT = 'import { LanguageSwitcher } from "@/components/language-switcher";';
const LANG_EN = /(?<![\w-])lang="en"/g; // not data-lang="en" or xlang="en"
const SWITCHER_USE = /<LanguageSwitcher\b/g;

/** A part of the layout that is not there exactly once: an anchor of a fresh file, or a piece of an applied one. */
export class TouchpointAnchorError extends Error {
  /**
   * @param {string} file
   * @param {string} anchor
   * @param {number} count how many times it was found
   */
  constructor(file, anchor, count) {
    super(`${file}: ${anchor} found ${count} time(s), expected 1`);
    this.name = "TouchpointAnchorError";
    this.file = file;
    this.anchor = anchor;
    this.count = count;
  }
}

/**
 * Apply the touchpoints for `locale` to the web copy at `webCopyDir`. Writes only when something changes, and
 * leaves the file untouched when it throws.
 * @param {string} webCopyDir the disposable copy of web/ (the directory that holds src/)
 * @param {"zh"|"en"|"ja"|"ko"} locale
 * @returns {Promise<void>}
 * @throws {Error} for a locale that is not one of zh, en, ja, ko
 * @throws {TouchpointAnchorError} when the layout is not a fresh upstream file nor exactly what this function writes
 */
export async function applyTouchpoints(webCopyDir, locale) {
  checkLocale(locale);
  const file = join(webCopyDir, LAYOUT);
  const text = await readFile(file, "utf8");

  const lang = `lang="${locale}"`;
  const switchers = count(text, SWITCHER_USE);
  const imports = count(text, SWITCHER_IMPORT);

  if (switchers === 0 && imports === 0) {
    must(file, 'lang="en"', count(text, LANG_EN));
    must(file, TOASTER, count(text, TOASTER));
    await writeFile(file, withImport(withSwitcher(text.replace(LANG_EN, lang)), file));
    return;
  }
  // Something of ours is there: it has to be the complete result for this locale, which is then left alone.
  must(file, SWITCHER, switchers);
  must(file, SWITCHER_IMPORT, imports);
  must(file, lang, count(text, new RegExp(`(?<![\\w-])${lang}`, "g")));
}

const CONFIG = "next.config.mjs";
const COMPILER_ANCHOR = "reactCompiler: true,";
const BUILD_ID_USE = /generateBuildId\b/g;

/**
 * Pin Next's build id in the copy's next.config.mjs: `generateBuildId: async () => "<id>",` on its own line right
 * after `reactCompiler: true,`, indented like it. Next otherwise picks a random id per build, so two builds of the
 * same input would differ. Like applyTouchpoints: writes only when something changes, untouched when it throws, and
 * safe to run twice with the same id.
 * @param {string} webCopyDir the disposable copy of web/ (the directory that holds next.config.mjs)
 * @param {string} id letters, digits, `-` and `_` only (it is written inside a string literal)
 * @returns {Promise<void>}
 * @throws {Error} for an id that is not such a token
 * @throws {TouchpointAnchorError} when the anchor is not there exactly once, or a different pin is already there
 */
export async function applyBuildIdPin(webCopyDir, id) {
  if (typeof id !== "string" || !/^[A-Za-z0-9_-]+$/.test(id)) throw new Error(`invalid build id ${JSON.stringify(id)}: expected letters, digits, - or _`);
  const file = join(webCopyDir, CONFIG);
  const text = await readFile(file, "utf8");
  const pin = `generateBuildId: async () => "${id}",`;

  if (count(text, BUILD_ID_USE) > 0) {
    must(file, pin, count(text, pin)); // ours, for this id: leave it alone
    must(file, "generateBuildId", count(text, BUILD_ID_USE));
    return;
  }
  must(file, COMPILER_ANCHOR, count(text, COMPILER_ANCHOR));
  const at = text.indexOf(COMPILER_ANCHOR);
  const lineStart = text.lastIndexOf("\n", at) + 1;
  const indent = /^[ \t]*/.exec(text.slice(lineStart))[0];
  const end = at + COMPILER_ANCHOR.length;
  await writeFile(file, text.slice(0, end) + lineBreak(text) + indent + pin + text.slice(end));
}

const BRAND_FILE = "src/config/app-config.ts";
const BRAND_ANCHOR = 'name: "破军",';
// The sidebar brand per locale (ruling R94); zh keeps the source's own 破军. Change the brand here.
const BRAND = { en: "Pojun", ja: "Pojun", ko: "Pojun" };

/**
 * Put the locale's brand in the copy's src/config/app-config.ts: `name: "破军",` becomes `name: "<brand>",`, which the
 * sidebar shows (APP_CONFIG.name). The catalog cannot reach it (`name` is not a display prop), hence a touchpoint. zh
 * keeps 破军: nothing is read or written. Like applyTouchpoints: only the anchor text changes, writes only when
 * something changes, untouched when it throws, and safe to run twice (the state is read from the file).
 * @param {string} webCopyDir the disposable copy of web/ (the directory that holds src/)
 * @param {"zh"|"en"|"ja"|"ko"} locale
 * @returns {Promise<void>}
 * @throws {Error} for a locale that is not one of zh, en, ja, ko, or when the file cannot be read (the message names it)
 * @throws {TouchpointAnchorError} when the file is neither a fresh upstream one (the anchor exactly once) nor exactly
 *   what this function writes (the locale's brand once and no anchor)
 */
export async function applyBrandName(webCopyDir, locale) {
  checkLocale(locale);
  if (locale === "zh") return;
  const file = join(webCopyDir, BRAND_FILE);
  const text = await readFile(file, "utf8");
  const branded = `name: "${BRAND[locale]}",`;
  const anchors = count(text, BRAND_ANCHOR);

  if (anchors === 0 && count(text, branded) === 1) return; // ours, for this locale: leave it alone
  must(file, BRAND_ANCHOR, anchors);
  const out = text.replace(BRAND_ANCHOR, () => branded);
  must(file, branded, count(out, branded)); // else the next run would not know its own result
  await writeFile(file, out);
}

function checkLocale(locale) {
  if (!LOCALES.includes(locale)) throw new Error(`unsupported locale ${JSON.stringify(locale)}: expected zh, en, ja or ko`);
}

const count = (text, anchor) => (typeof anchor === "string" ? text.split(anchor).length - 1 : (text.match(anchor) ?? []).length);

function must(file, anchor, found) {
  if (found !== 1) throw new TouchpointAnchorError(file, anchor, found);
}

/** The switcher on its own line right after <Toaster />, indented like it (the file's own line break). */
function withSwitcher(text) {
  const at = text.indexOf(TOASTER);
  const lineStart = text.lastIndexOf("\n", at) + 1;
  const indent = /^[ \t]*/.exec(text.slice(lineStart))[0];
  return text.slice(0, at + TOASTER.length) + lineBreak(text) + indent + SWITCHER + text.slice(at + TOASTER.length);
}

/** The import after the last top-level import (and any comment trailing it on its line). */
function withImport(text, file) {
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const last = sf.statements.filter(ts.isImportDeclaration).at(-1);
  if (!last) throw new TouchpointAnchorError(file, "import declaration", 0);
  const trailing = ts.getTrailingCommentRanges(text, last.end) ?? [];
  const at = trailing.at(-1)?.end ?? last.end;
  return text.slice(0, at) + lineBreak(text) + SWITCHER_IMPORT + text.slice(at);
}

const lineBreak = (text) => /\r\n|\n/.exec(text)?.[0] ?? "\n";

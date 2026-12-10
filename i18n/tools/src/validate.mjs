// Code-level quality gate for LLM translations (design spec section 7.7): the model only translates, this
// decides whether the result is usable. A failing entry is retried once, then left in Chinese.

import { placeholders, protectedTokens } from "./key.mjs";

/** @typedef {"en"|"ja"|"ko"} Lang */
/** @typedef {{terms: {zh: string, en: string, ja: string, ko: string}[]}} Glossary */

const LANGS = new Set(["en", "ja", "ko"]);
const IDENTICAL_ALLOWED = new Set(["→", "POJUN", "Pojun", "OK"]);

const HAN = /\p{Script=Han}/u;
const HAN_ALL = /\p{Script=Han}/gu;
// Script, not Script_Extensions: the latter also claims 、。「」 and would make any Japanese punctuation "kana".
const KANA = /[\p{Script=Hiragana}\p{Script=Katakana}]/u;

/** Fewer Han characters than this in the source and a kanji-only ja translation is normal ("资产" -> "資産"). */
const KANA_MIN_SOURCE_HAN = 5;
const MAX_RATIO = 6;
const MIN_RATIO_NUM = 3; // 0.15 = 3/20, kept in integers so the boundary is exact
const MIN_RATIO_DEN = 20;

/**
 * Text with every listed string removed, longest first so a placeholder inside a code span goes with the span.
 * @param {string} text
 * @param {string[]} parts
 */
function without(text, parts) {
  let out = text;
  for (const part of [...parts].sort((a, b) => b.length - a.length)) out = out.split(part).join("");
  return out;
}

/** @param {string[]} a @param {string[]} b */
function sameMultiset(a, b) {
  if (a.length !== b.length) return false;
  const x = [...a].sort();
  const y = [...b].sort();
  return x.every((v, i) => v === y[i]);
}

/**
 * True if numbered JSX tags in a translation cannot pair up: scanning left to right, a `</n>` needs an unclosed
 * `<n>` before it. A closing tag ahead of its opening one is unparsable JSX at rewrite time and breaks the build.
 * {n} placeholders and tags of different numbers may be reordered freely; only each number's own open/close
 * order is checked (a swap such as `</0>...<0>` is the same multiset, so the multiset check cannot see it).
 * @param {string[]} found output of placeholders() for the translation
 */
function tagsOutOfOrder(found) {
  const open = new Map();
  for (const item of found) {
    const m = /^<(\/?)(\d+)>$/.exec(item);
    if (!m) continue; // {n}
    const n = m[2];
    if (m[1] === "") open.set(n, (open.get(n) ?? 0) + 1);
    else if (open.get(n)) open.set(n, open.get(n) - 1);
    else return true;
  }
  return false;
}

/**
 * ja is allowed kanji, so a real sentence with no hiragana/katakana is Chinese passed off as Japanese.
 * The rule fires only when the source has at least KANA_MIN_SOURCE_HAN Han characters (placeholders and
 * protected tokens excluded) and the translation has no kana outside the preserved tokens. Short labels
 * and a translation that is exactly a glossary ja term (e.g. a kanji-only technical term) are exempt.
 */
function lacksKana(source, translation, tokens, glossary) {
  const sourceHan = without(source, [...tokens, ...placeholders(source)]).match(HAN_ALL)?.length ?? 0;
  if (sourceHan < KANA_MIN_SOURCE_HAN) return false;
  if (KANA.test(without(translation, tokens))) return false;
  return !glossary.terms.some((t) => t.ja !== "" && t.ja === translation);
}

const EN_SUFFIX = /(ies|y|es|e|s)$/i;
const MIN_STEM = 3;

/**
 * The text a translation must contain for a glossary term. en is matched by stem so inflection passes
 * ("vulnerability" -> "vulnerabilit" accepts "vulnerabilities"; "explore" -> "explor" accepts "exploring"):
 * the lowercased term with one trailing suffix removed from the end of the whole string (its last word),
 * unless that leaves fewer than MIN_STEM characters. ja and ko are plain case-insensitive substrings.
 * @param {string} term
 * @param {Lang} lang
 */
function needle(term, lang) {
  const lower = term.toLowerCase();
  if (lang !== "en") return lower;
  const stem = lower.replace(EN_SUFFIX, "");
  return stem.length >= MIN_STEM ? stem : lower;
}

/**
 * True if some glossary term occurs in the source but its text for `lang` (see needle) is absent from the
 * translation. Longer zh terms are matched first; an occurrence lying entirely inside an already-matched
 * longer one is not demanded on its own (漏洞 inside 漏洞扫描). Entries with an empty value for `lang` are ignored.
 */
function missesGlossaryTerm(source, translation, lang, glossary) {
  const terms = glossary.terms.filter((t) => t.zh && t[lang]).sort((a, b) => b.zh.length - a.zh.length);
  const haystack = translation.toLowerCase();
  const matched = []; // [start, end) spans of occurrences already demanded
  for (const term of terms) {
    for (let at = source.indexOf(term.zh); at !== -1; at = source.indexOf(term.zh, at + 1)) {
      const end = at + term.zh.length;
      if (matched.some(([s, e]) => s <= at && end <= e)) continue;
      matched.push([at, end]);
      if (!haystack.includes(needle(term[lang], lang))) return true;
    }
  }
  return false;
}

/**
 * Check one translation. Returns each applicable error code once, in a fixed order:
 * placeholder-mismatch, protected-token-missing, han-in-en, han-in-ko, no-kana-in-ja,
 * identical-to-source, length-ratio, glossary-term. `ok` is true iff there are none. placeholder-mismatch means
 * the placeholder multisets differ or the translation's numbered tags are out of order.
 * @param {{source: string, translation: string, lang: Lang, glossary: Glossary}} a
 * @returns {{ok: boolean, errors: string[]}}
 */
export function validateTranslation({ source, translation, lang, glossary }) {
  if (!LANGS.has(lang)) throw new Error(`unsupported lang ${JSON.stringify(lang)}: expected en, ja, or ko`);

  const tokens = protectedTokens(source);
  // Han and kana are judged on the translated text only: a token the source carried may contain either.
  const prose = without(translation, tokens);
  const errors = [];

  const found = placeholders(translation);
  if (!sameMultiset(placeholders(source), found) || tagsOutOfOrder(found)) errors.push("placeholder-mismatch");
  if (tokens.some((t) => !translation.includes(t))) errors.push("protected-token-missing");
  if (lang === "en" && HAN.test(prose)) errors.push("han-in-en");
  if (lang === "ko" && HAN.test(prose)) errors.push("han-in-ko");
  if (lang === "ja" && lacksKana(source, translation, tokens, glossary)) errors.push("no-kana-in-ja");
  if (translation === source && !IDENTICAL_ALLOWED.has(source)) errors.push("identical-to-source");

  const s = [...source].length; // code points, not UTF-16 units
  const t = [...translation].length;
  if (s > 1 && (t > MAX_RATIO * s || t * MIN_RATIO_DEN < s * MIN_RATIO_NUM)) errors.push("length-ratio");

  if (missesGlossaryTerm(source, translation, lang, glossary)) errors.push("glossary-term");

  return { ok: errors.length === 0, errors };
}

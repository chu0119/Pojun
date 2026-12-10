// A synthetic catalog for the real build test (Task 12): every key gets an en / ja / ko "translation" made by
// replacing each Han character with a filler of that script, so the WHOLE rewritten tree can be compiled without a
// single real translation. Placeholders ({i}, <n>, </n>) have no Han and stay as they are; protected tokens (code
// spans, paths, URLs, ...) are kept whole, as the validator demands. Deterministic: same keys, same catalog.

import { Catalog } from "../../src/catalog.mjs";
import { protectedTokens } from "../../src/key.mjs";
import { validateTranslation } from "../../src/validate.mjs";

export const FILLERS = { en: "x", ja: "あ", ko: "가" };
const HAN = /\p{Script=Han}/u;

/**
 * `key` with every Han character outside its protected tokens replaced by `filler` (a non-BMP Han character counts
 * as one). If that changes nothing (all Han inside tokens), `filler` is put in front so the value is not identical
 * to the key.
 * @param {string} key
 * @param {string} filler
 */
export function fill(key, filler) {
  const kept = new Array(key.length).fill(false);
  for (const token of protectedTokens(key)) {
    for (let at = key.indexOf(token); at !== -1; at = key.indexOf(token, at + 1)) kept.fill(true, at, at + token.length);
  }
  let out = "";
  for (let i = 0; i < key.length; ) {
    const ch = String.fromCodePoint(key.codePointAt(i));
    out += !kept[i] && HAN.test(ch) ? filler : ch;
    i += ch.length;
  }
  return out === key ? filler + key : out;
}

/**
 * One row per distinct key, with en / ja / ko from `fill`. Throws, listing the offenders, if any value fails
 * validateTranslation (with `glossary`): the build test must not quietly measure "invalid" instead of "rewritten".
 * @param {string[]} keys
 * @param {{glossary?: import("../../src/validate.mjs").Glossary}} [opts] default: no terms
 * @returns {Catalog}
 */
export function synthCatalog(keys, { glossary = { terms: [] } } = {}) {
  const rows = [];
  const failures = [];
  for (const k of [...new Set(keys)].sort()) {
    const row = { k, locked: false, refs: [], since: "v0.0.0" };
    for (const [lang, filler] of Object.entries(FILLERS)) {
      row[lang] = fill(k, filler);
      const { errors } = validateTranslation({ source: k, translation: row[lang], lang, glossary });
      if (errors.length > 0) failures.push(`${lang} ${JSON.stringify(k)} -> ${JSON.stringify(row[lang])}: ${errors.join(", ")}`);
    }
    rows.push(JSON.stringify(row));
  }
  if (failures.length > 0) throw new Error(`synthetic catalog: ${failures.length} value(s) fail validation:\n${failures.slice(0, 20).join("\n")}`);
  return Catalog.fromJsonl(rows.join("\n"));
}

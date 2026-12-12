// Shell emitter: the source text that replaces one shell candidate's span in a locale's build copy of install.sh.
//
// The span is the text inside the candidate's quotes (or the heredoc body line), so the replacement carries no quotes.
// Only missing and invalid translations can leave a site in Chinese here: the shell has no JSX or template shapes that
// could reorder args or cross tags. zh is the identity (always null).

import { validateTranslation } from "./validate.mjs";

/** @typedef {import("./extract/shell.mjs").ShellCandidate} ShellCandidate */
/** @typedef {import("./validate.mjs").Glossary} Glossary */
/** @typedef {import("./emit.mjs").Tally} Tally */

const LANGS = new Set(["en", "ja", "ko"]);

// Control characters a translation may not carry into install.sh, by quote kind. A heredoc unit is one body line: a
// newline would end it early, and the next line could be that heredoc's own delimiter, making everything after it
// shell code (no escaping makes a newline safe there). Inside double or single quotes a newline is literal text
// (install.sh:388 is a two-line message). Every other C0 control character and DEL (CR, ESC sequences, NUL) is
// refused everywhere; tab is ordinary text. A refused translation is "invalid": the site stays Chinese.
const UNSAFE_CONTROL = { heredoc: /[\x00-\x08\x0A-\x1F\x7F]/, quoted: /[\x00-\x08\x0B-\x1F\x7F]/ };

/**
 * @param {"zh"|"en"|"ja"|"ko"} locale
 * @param {import("./catalog.mjs").Catalog} catalog
 * @param {{glossary?: Glossary}} [opts] the same glossary-term and locked-row rules as inlineEmitter (emit.mjs).
 * @returns {((c: ShellCandidate) => string | null) & {tally: Tally}} emit; `emit.tally` counts every call that was not zh
 */
export function shellEmitter(locale, catalog, { glossary = { terms: [] } } = {}) {
  if (locale !== "zh" && !LANGS.has(locale)) throw new Error(`unsupported locale ${JSON.stringify(locale)}: expected zh, en, ja or ko`);
  /** @type {Tally} */
  const tally = { rewritten: 0, glossaryDeviations: 0, unrewritten: { missing: 0, invalid: 0, "crossed-tags": 0, "reorder-impure": 0 } };
  const emit = (/** @type {ShellCandidate} */ c) => {
    if (locale === "zh") return null;
    const row = catalog.get(c.key);
    const translation = row?.[locale];
    const errors = translation
      ? validateTranslation({ source: c.key, translation, lang: locale, glossary }).errors.filter((e) => !(row.locked && e === "length-ratio"))
      : [];
    const unsafe = translation && UNSAFE_CONTROL[c.quote === "heredoc" ? "heredoc" : "quoted"].test(translation);
    const reason = !translation ? "missing" : unsafe || errors.some((e) => e !== "glossary-term") ? "invalid" : null;
    if (reason) {
      tally.unrewritten[reason]++;
      return null;
    }
    tally.rewritten++;
    if (errors.length > 0) tally.glossaryDeviations++; // glossary-term is the only error left
    return splice(c, translation);
  };
  return Object.assign(emit, { tally });
}

/** The translation with each `{i}` replaced by args[i] verbatim and the static parts escaped for the candidate. */
function splice(c, t) {
  return t
    .split(/\{(\d+)\}/) // odd entries are arg indices
    .map((p, i) => (i % 2 === 1 ? c.args[Number(p)] : escapeStatic(p, c.quote, c.printfFormat)))
    .join("");
}

/**
 * A static part of the translation, escaped for the literal it sits in: `\`, `` ` ``, `"` and `$` in double quotes;
 * `\`, `` ` `` and `$` in a heredoc; `'` in single quotes. A printf format also collapses each run of `%` to `%%`,
 * so a translation that keeps the key's own `%%` is not doubled again.
 */
function escapeStatic(text, quote, printfFormat) {
  let out;
  if (quote === "single") out = text.replace(/'/g, `'\\''`);
  else if (quote === "double") out = text.replace(/[\\`"$]/g, "\\$&");
  else out = text.replace(/[\\`$]/g, "\\$&");
  return printfFormat ? out.replace(/%+/g, "%%") : out;
}

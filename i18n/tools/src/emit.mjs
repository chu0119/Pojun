// Per-locale emitter: the source text that replaces one candidate's span in a locale's build copy (Task 9).
//
// Every locale is a separate build of a copy of web/src, so a translation is written straight into the code, in the
// shape the candidate's position needs. A candidate whose translation is missing or unusable gets null: the Chinese
// stays, and the emitter's tally says why. zh is the identity (always null).
//
//   ui-call / prop / expr   "…"                       a JS string literal (the span is a string literal)
//   attr / plain jsx-text   {"…"}                     (the attribute value's quotes are part of the span)
//   jsx-text unit           <Tagged text={"…"} args={[a0, a1]} tags={[(__c) => <b>{__c}</b>]} />
//                           never a template literal in JSX: an arg may be a ReactNode, which a template would turn
//                           into "[object Object]" (R43). The markers {i} / <n>…</n> stay in the text for Tagged.
//   template                `…${arg}…` in TRANSLATED order; null when that reorder could change what the args do (R44)

import ts from "typescript";
import { placeholders } from "./key.mjs";
import { validateTranslation } from "./validate.mjs";
import { scriptKindOf } from "./extract/usesites.mjs";

/** @typedef {import("./extract/collect.mjs").Candidate} Candidate */
/** @typedef {import("./validate.mjs").Glossary} Glossary */
/** @typedef {"missing"|"invalid"|"crossed-tags"|"reorder-impure"} Reason */
/**
 * `rewritten` counts emitted sites; `glossaryDeviations` counts those of them whose value fails only the glossary-term
 * check (R48: shipped, but visible); `unrewritten` counts the sites left in Chinese, by reason.
 * @typedef {{rewritten: number, glossaryDeviations: number, unrewritten: Record<Reason, number>}} Tally
 */

const LANGS = new Set(["en", "ja", "ko"]);
const STRING_POSITIONS = new Set(["ui-call", "prop", "expr"]);
const POSITIONS = new Set([...STRING_POSITIONS, "attr", "jsx-text", "template"]);

/**
 * @param {"zh"|"en"|"ja"|"ko"} locale
 * @param {import("./catalog.mjs").Catalog} catalog
 * @param {{glossary?: Glossary}} [opts] exempts a kanji-only ja value that IS a glossary term from no-kana-in-ja (as at
 *   translate time). A value whose only error is glossary-term still ships (translate time already enforced the
 *   glossary; a locked or older row may deviate on purpose) and is counted in `tally.glossaryDeviations` (R48). A locked
 *   row is also exempt from length-ratio, a check for model output: a person wrote it and decided its length (R92).
 *   Every other error on a locked row still leaves the site in Chinese.
 * @returns {((c: Candidate) => string | null) & {tally: Tally}} emit; `emit.tally` counts every call that was not zh
 */
export function inlineEmitter(locale, catalog, { glossary = { terms: [] } } = {}) {
  if (locale !== "zh" && !LANGS.has(locale)) throw new Error(`unsupported locale ${JSON.stringify(locale)}: expected zh, en, ja or ko`);
  /** @type {Tally} */
  const tally = { rewritten: 0, glossaryDeviations: 0, unrewritten: { missing: 0, invalid: 0, "crossed-tags": 0, "reorder-impure": 0 } };
  const emit = (/** @type {Candidate} */ c) => {
    if (locale === "zh") return null;
    if (!POSITIONS.has(c.position)) throw new Error(`${c.file}:${c.line}: unknown candidate position ${JSON.stringify(c.position)}`);
    const row = catalog.get(c.key);
    const translation = row?.[locale];
    const errors = translation
      ? validateTranslation({ source: c.key, translation, lang: locale, glossary }).errors.filter((e) => !(row.locked && e === "length-ratio"))
      : [];
    const result = !translation
      ? { reason: "missing" }
      : errors.some((e) => e !== "glossary-term")
        ? { reason: "invalid" }
        : shape(c, translation);
    if (typeof result === "string") {
      tally.rewritten++;
      if (errors.length > 0) tally.glossaryDeviations++; // glossary-term is the only error left
      return result;
    }
    tally.unrewritten[result.reason]++;
    return null;
  };
  return Object.assign(emit, { tally });
}

/** The replacement for a validated translation, or why there is none. @returns {string | {reason: Reason}} */
function shape(c, t) {
  const unit = c.position === "jsx-text" && (c.args.length > 0 || (c.tags?.length ?? 0) > 0);
  if ((unit || c.position === "template") && !indicesInRange(t, c)) return { reason: "invalid" };

  if (STRING_POSITIONS.has(c.position)) return stringLiteral(t);
  if (c.position === "attr" || (c.position === "jsx-text" && !unit)) return `{${stringLiteral(t)}}`;
  if (c.position === "jsx-text") return crossed(t) ? { reason: "crossed-tags" } : tagged(c, t);
  return templateLiteral(c, t);
}

/** Every {i} names an arg and every <n> / </n> a tag (the validator only compares against the key). */
function indicesInRange(t, c) {
  return placeholders(t).every((p) => {
    const n = Number(/\d+/.exec(p)[0]);
    return p.startsWith("{") ? n < c.args.length : n < (c.tags?.length ?? 0);
  });
}

/** R23: numbered tags must nest. The validator checks each number on its own, so `<0><1></0></1>` passes it. */
function crossed(t) {
  const open = [];
  for (const p of placeholders(t)) {
    const m = /^<(\/?)(\d+)>$/.exec(p);
    if (!m) continue;
    if (!m[1]) open.push(m[2]);
    else if (open.pop() !== m[2]) return true;
  }
  return open.length > 0;
}

// ---- shapes -----------------------------------------------------------------------------------

function tagged(c, t) {
  const args = c.args.map((a) => (analyzeArg(a, c.file).comma ? `(${a})` : a));
  const tags = c.tags.map((open) => `(__c) => ${open}{__c}</${tagName(open)}>`);
  return `<Tagged text={${stringLiteral(t)}} args={[${args.join(", ")}]} tags={[${tags.join(", ")}]} />`;
}

/** `{i}` markers become `${args[i]}` in the order the translation has them. */
function templateLiteral(c, t) {
  const pieces = t.split(/\{(\d+)\}/); // odd entries are arg indices
  const order = pieces.filter((_, i) => i % 2 === 1).map(Number);
  if (order.some((n, i) => n !== i) && reorderChangesBehaviour(c)) return { reason: "reorder-impure" };
  return `\`${pieces.map((p, i) => (i % 2 === 1 ? `\${${c.args[Number(p)]}}` : escapeTemplate(p))).join("")}\``;
}

/**
 * The closing tag for an opening tag's source text: its tag name, read by parsing the tag as a self-closing element
 * (`<b className="x">` -> `b`, `<A.B x={1}>` -> `A.B`, `<svg:text>` -> `svg:text`, `<List<Row> x>` -> `List`).
 */
function tagName(open) {
  const sf = ts.createSourceFile("tag.tsx", `${open.slice(0, -1)}/>`, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const statement = sf.statements[0];
  const element = statement && ts.isExpressionStatement(statement) ? statement.expression : undefined;
  if (sf.parseDiagnostics.length > 0 || !element || !ts.isJsxSelfClosingElement(element)) {
    throw new Error(`cannot read the tag name of ${JSON.stringify(open)}`);
  }
  return element.tagName.getText(sf);
}

// ---- args ------------------------------------------------------------------------------------

/** R44: reordering is unsafe when any arg has a side effect, or two args call something (calls may observe each other). */
function reorderChangesBehaviour(c) {
  const args = c.args.map((a) => analyzeArg(a, c.file));
  return args.some((a) => a.effect) || args.filter((a) => a.call).length >= 2;
}

/**
 * What an arg expression does, read by parsing it (inside an async generator, so `await` and `yield` parse as
 * operators). An arg that does not parse there is treated as impure.
 * @returns {{comma: boolean, effect: boolean, call: boolean}}
 */
function analyzeArg(text, file = "arg.tsx") {
  const sf = ts.createSourceFile(file, `async function* __f() {\n(${text}\n);\n}`, ts.ScriptTarget.Latest, true, scriptKindOf(file));
  const body = /** @type {ts.FunctionDeclaration} */ (sf.statements[0]).body;
  const statement = body?.statements.length === 1 ? body.statements[0] : undefined;
  const wrapper = statement && ts.isExpressionStatement(statement) ? statement.expression : undefined;
  if (sf.parseDiagnostics.length > 0 || sf.statements.length !== 1 || !wrapper || !ts.isParenthesizedExpression(wrapper)) {
    return { comma: true, effect: true, call: true };
  }
  const expr = wrapper.expression;
  const found = { comma: ts.isBinaryExpression(expr) && expr.operatorToken.kind === ts.SyntaxKind.CommaToken, effect: false, call: false };
  const walk = (node) => {
    if (isEffect(node)) found.effect = true;
    if (ts.isCallExpression(node) || ts.isNewExpression(node) || ts.isTaggedTemplateExpression(node)) found.call = true;
    ts.forEachChild(node, walk);
  };
  walk(expr);
  return found;
}

const { SyntaxKind } = ts;
const INCREMENTS = new Set([SyntaxKind.PlusPlusToken, SyntaxKind.MinusMinusToken]);

/** An assignment (`=`, `+=`, … `??=`), `++` / `--`, `await` or `yield`. */
function isEffect(node) {
  if (ts.isBinaryExpression(node)) {
    const op = node.operatorToken.kind;
    return op >= SyntaxKind.FirstAssignment && op <= SyntaxKind.LastAssignment;
  }
  if (ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) return INCREMENTS.has(node.operator);
  return ts.isAwaitExpression(node) || ts.isYieldExpression(node);
}

// ---- escaping ---------------------------------------------------------------------------------

// Backslash, both quote characters, `${`, line terminators and other control characters, and lone surrogates (which
// would not survive being written out as UTF-8). Only what is special in the literal being written is escaped.
const SPECIAL = /[\\"`\x00-\x1f\x7f\u2028\u2029]|\$\{|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g;
const SHORT = { "\\": "\\\\", "\n": "\\n", "\r": "\\r", "\t": "\\t" };

function escape(text, quote) {
  return text.replace(SPECIAL, (m) => {
    if (m === quote || (m === "${" && quote === "`")) return `\\${m}`;
    if (m === '"' || m === "`" || m === "${") return m; // special only in the other kind of literal
    return SHORT[m] ?? `\\u${m.charCodeAt(0).toString(16).padStart(4, "0")}`;
  });
}

/** A double-quoted JS string literal whose value is `text`; never holds a raw line terminator. */
const stringLiteral = (text) => `"${escape(text, '"')}"`;

/** `text` as the static part of a template literal (without the backticks). */
const escapeTemplate = (text) => escape(text, "`");

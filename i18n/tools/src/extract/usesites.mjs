// Use-site scan (design §7.2): which Han string values does the project COMPARE against?
//
// A string that code compares (`x.label === "命令"`, `case "已完成":`, `msg.includes("未初始化")`) is data, not
// display text: translating it silently breaks the comparison. So a Han value compared ANYWHERE in the project is
// never translated, wherever else the same text appears as a display string (collect.mjs applies the guard to
// object-literal props and to Error messages). The scan is its own pass over every file: it does not rely on the
// `compared-value` skips of collect.mjs, which only see direct operands. Default-deny: when in doubt, record it.
// Over-blocking (a display string left untranslated and listed as skipped) is the safe direction; under-blocking
// breaks behavior.

import ts from "typescript";
import { normalizeKey } from "../key.mjs";

const HAN = /\p{Script=Han}/u;
const HAN_RUN = /\p{Script=Han}+/gu;

const { SyntaxKind } = ts;

/** `===  !==  ==  !=`. Shared with collect.mjs, whose per-literal `compared-value` skip uses the same set. */
export const COMPARISON_OPERATORS = new Set([
  SyntaxKind.EqualsEqualsEqualsToken,
  SyntaxKind.ExclamationEqualsEqualsToken,
  SyntaxKind.EqualsEqualsToken,
  SyntaxKind.ExclamationEqualsToken,
]);

// `a ?? "x"`, `a || "x"`, `a && "x"`: either side may be the value that ends up compared.
const VALUE_OPERATORS = new Set([SyntaxKind.QuestionQuestionToken, SyntaxKind.BarBarToken, SyntaxKind.AmpersandAmpersandToken]);

// Methods whose first argument is searched for INSIDE a string, or is turned into a pattern. The argument is
// recorded both as a compared value and as a SUBSTRING (isComparedMessage): `msg.includes("归档不存在")` also
// compares `new Error("归档不存在，请检查")`. Only the first argument counts: `s.replace("旧", "新")` compares 旧;
// 新 is the display text that replaces it.
const SUBSTRING_METHODS = new Set([
  "includes", "indexOf", "lastIndexOf", "startsWith", "endsWith", "split", "replace", "replaceAll", "match", "search",
]);

// Methods whose first argument is a whole key or value the receiver is tested against: `m.has("x")`,
// `params.get("x")`, `m.set("x", v)` (the value `v` is not), `a.localeCompare("x")`, `re.test("x")`. Exact only.
const KEY_METHODS = new Set(["has", "get", "set", "delete", "localeCompare", "test"]);

// Methods that look a value up in a collection: `[..].includes(x)`, `new Set([..]).has(x)`, `[..].indexOf(x)`.
const MEMBERSHIP_METHODS = new Set(["includes", "has", "indexOf"]);

/** `.ts` must not be parsed as TSX: `<T>x` assertions would turn into JSX and shift every later node. */
export function scriptKindOf(file) {
  if (/\.tsx$/i.test(file)) return ts.ScriptKind.TSX;
  if (/\.(?:ts|mts|cts)$/i.test(file)) return ts.ScriptKind.TS;
  if (/\.jsx$/i.test(file)) return ts.ScriptKind.JSX;
  if (/\.(?:js|mjs|cjs)$/i.test(file)) return ts.ScriptKind.JS;
  return ts.ScriptKind.TSX;
}

/** The one place a source file is parsed, so the scan and the extractor always see the same tree. */
export function parseSource(file, source) {
  return ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, scriptKindOf(file));
}

/**
 * The compared Han values: a `Set<string>` of NFC-normalized, cooked values, plus `substrings`: the subset that
 * was the argument of includes / indexOf / lastIndexOf / startsWith / endsWith (every one of them is also in the set).
 * `filesOf(value)` says in which files the value is compared (display-only.mjs needs the exact set, not just "somewhere").
 */
export class ComparedValues extends Set {
  /** @type {Set<string>} */
  substrings = new Set();
  /** @type {Map<string, Set<string>>} value -> the files that compare it */
  #files = new Map();

  /** Fold in what one file compares: the values, the substrings, and the file as a place each value is compared. */
  addFile(file, scanned) {
    for (const value of scanned) {
      this.add(value);
      let files = this.#files.get(value);
      if (!files) this.#files.set(value, (files = new Set()));
      files.add(file);
    }
    for (const value of scanned.substrings) this.substrings.add(value);
  }

  /** The files (as given to comparedValues) in which `value` is compared, sorted by code unit; [] when it is not compared. */
  filesOf(value) {
    return [...(this.#files.get(normalizeKey(value)) ?? [])].sort();
  }
}

/**
 * Every Han string literal (or no-substitution template) that the project compares:
 *  - an operand of `===`, `!==`, `==`, `!=`, or a `case` label;
 *  - the first argument of a method named includes / indexOf / lastIndexOf / startsWith / endsWith / split / replace
 *    / replaceAll / match / search (also recorded as a substring), or has / get / set / delete / localeCompare / test;
 *  - every maximal run of Han characters inside a regular-expression literal, or inside the string argument of
 *    `new RegExp("…")` / `RegExp("…")` (a plain string or no-substitution template): `/@\[(漏洞|资产)#/` records 漏洞
 *    and 资产. Runs are also recorded as substrings: a regex that matches 未初始化 compares an Error message containing it;
 *  - a key: `o["运行中"]`, `"运行中" in o`, and the name of an object-literal property (`{ "运行中": 1 }`, `{ 运行中: 1 }`);
 *  - an element of an array literal or `new Set([..])` / `new Map([..])` (every string of each entry) on which
 *    `.includes` / `.has` / `.indexOf` is called, directly or through the identifier it was declared with in the
 *    same file (`const DONE = ["已完成"]; DONE.includes(s)`).
 * Parentheses, `as`, `satisfies`, `!` and `<T>` assertions around a literal are looked through, and so are the
 * branches of `??`, `||`, `&&` and `?:` (`(s ?? "运行中") === t` compares 运行中).
 *
 * Known limitations (a value compared in one of these ways is NOT seen, so a same-valued prop is still a candidate):
 *  - a value held in a named constant: `const R = "已完成"; s === R`, `new RegExp(R)`;
 *  - an identifier passed to a method: `names.some((p) => w.startsWith(p))`;
 *  - a regex built from a template with `${}` (only a plain string / no-substitution template is read);
 *  - an array/Set held by an identifier used from another file, or reached as `this.X` / `obj.X`;
 *  - a string-literal receiver: `"甲,乙".includes(s)`; a Han key written as an escape inside a regex (`\u6f0f`).
 * @param {ReadonlyMap<string, string>} sources file name -> source text
 * @returns {ComparedValues}
 */
export function comparedValues(sources) {
  const out = new ComparedValues();
  // Every file is parsed, even one with no Han character in its text: "\u4fdd\u5b58" is Han once cooked.
  // Each file is scanned into a ComparedValues of its own (one parse), then folded in, so the result knows which files compare a value.
  for (const [file, source] of sources) {
    const scanned = new ComparedValues();
    scanFile(parseSource(file, source), scanned);
    out.addFile(file, scanned);
  }
  return out;
}

/** Whether `value` is a compared value: exact membership (props: the whole string is what code compares). */
export function isCompared(value, compared) {
  return compared.has(normalizeKey(value));
}

/**
 * Like isCompared, but also true when `value` CONTAINS a substring-method argument from anywhere in the project.
 * For Error messages: they flow into `e.message`, which code tests with `.includes("…")`. Operands of `===` and
 * case labels stay exact, so a message that merely contains one is not blocked.
 */
export function isComparedMessage(value, compared) {
  const text = normalizeKey(value);
  if (compared.has(text)) return true;
  for (const needle of compared.substrings ?? []) if (text.includes(needle)) return true;
  return false;
}

// ---- the scan ---------------------------------------------------------------------------------

function scanFile(sf, out) {
  /** identifier -> strings of the collection literal it was declared with (merged over same-named declarations) */
  const declared = new Map();
  /** identifiers on which a membership method is called; resolved after the walk, so use-before-declaration works */
  const queried = new Set();

  const visitMethodCall = (call) => {
    const method = call.expression.name.text;
    const first = call.arguments.length ? literalsOf(call.arguments[0]) : [];
    if (SUBSTRING_METHODS.has(method)) {
      record(out, first);
      record(out.substrings, first);
    } else if (KEY_METHODS.has(method)) {
      record(out, first);
    }
    if (MEMBERSHIP_METHODS.has(method)) {
      const receiver = unwrap(call.expression.expression);
      if (ts.isIdentifier(receiver)) queried.add(receiver.text);
      else record(out, collectionStrings(receiver));
    }
  };

  const visit = (node) => {
    if (ts.isBinaryExpression(node)) {
      const op = node.operatorToken.kind;
      if (COMPARISON_OPERATORS.has(op)) {
        record(out, literalsOf(node.left));
        record(out, literalsOf(node.right));
      } else if (op === SyntaxKind.InKeyword) {
        record(out, literalsOf(node.left)); // `"运行中" in o`: the key is on the left
      }
    } else if (ts.isCaseClause(node)) {
      record(out, literalsOf(node.expression));
    } else if (ts.isRegularExpressionLiteral(node)) {
      recordHanRuns(out, [node.text]);
    } else if (ts.isElementAccessExpression(node)) {
      record(out, literalsOf(node.argumentExpression));
    } else if (ts.isObjectLiteralExpression(node)) {
      for (const property of node.properties) if (property.name) record(out, propertyNameStrings(property.name));
    } else if (ts.isNewExpression(node)) {
      if (isRegExp(node.expression) && node.arguments?.length) recordHanRuns(out, literalsOf(node.arguments[0]));
    } else if (ts.isCallExpression(node)) {
      if (isRegExp(node.expression) && node.arguments.length) recordHanRuns(out, literalsOf(node.arguments[0]));
      else if (ts.isPropertyAccessExpression(node.expression)) visitMethodCall(node);
    } else if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      const strings = collectionStrings(node.initializer);
      if (strings.length) declared.set(node.name.text, [...(declared.get(node.name.text) ?? []), ...strings]);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);

  for (const name of queried) record(out, declared.get(name) ?? []);
}

/** Every maximal run of Han in `texts` (regex source, or the string given to RegExp), as a value and as a substring. */
function recordHanRuns(out, texts) {
  for (const text of texts) {
    const runs = normalizeKey(text).match(HAN_RUN) ?? [];
    record(out, runs);
    record(out.substrings, runs);
  }
}

const isRegExp = (expr) => ts.isIdentifier(expr) && expr.text === "RegExp";

/** The strings a property name spells: `{ 运行中: 1 }`, `{ "运行中": 1 }`, `{ ["运行中"]: 1 }`. */
function propertyNameStrings(name) {
  if (ts.isIdentifier(name) || ts.isStringLiteralLike(name)) return [name.text];
  return ts.isComputedPropertyName(name) ? literalsOf(name.expression) : [];
}

/** Add the Han values among `texts`, NFC-normalized. */
function record(set, texts) {
  for (const text of texts) {
    const value = normalizeKey(text);
    if (HAN.test(value)) set.add(value);
  }
}

/** Look through the wrappers that do not change which value an expression has. */
function unwrap(expr) {
  while (
    ts.isParenthesizedExpression(expr) ||
    ts.isAsExpression(expr) ||
    ts.isSatisfiesExpression(expr) ||
    ts.isNonNullExpression(expr) ||
    ts.isTypeAssertionExpression(expr)
  ) {
    expr = expr.expression;
  }
  return expr;
}

/** Every string an expression may evaluate to, as far as it is written out: a literal, or the branches of ?? || && ?:. */
function literalsOf(expr) {
  const e = unwrap(expr);
  if (ts.isStringLiteralLike(e)) return [e.text];
  if (ts.isBinaryExpression(e) && VALUE_OPERATORS.has(e.operatorToken.kind)) return [...literalsOf(e.left), ...literalsOf(e.right)];
  if (ts.isConditionalExpression(e)) return [...literalsOf(e.whenTrue), ...literalsOf(e.whenFalse)]; // never the condition
  return [];
}

/**
 * The strings of an array literal, or of the array passed to `new Set(..)` / `new Map(..)`. For a Map, every string
 * of each `[key, value]` entry: only the keys are looked up, but a value is as likely to be compared downstream,
 * and over-blocking is the safe side. `[]` for anything that is not such a literal.
 */
function collectionStrings(expr) {
  const e = unwrap(expr);
  if (ts.isArrayLiteralExpression(e)) return e.elements.flatMap(literalsOf);
  if (ts.isNewExpression(e) && ts.isIdentifier(e.expression) && e.arguments?.length) {
    const init = unwrap(e.arguments[0]);
    if (!ts.isArrayLiteralExpression(init)) return [];
    if (e.expression.text === "Set") return init.elements.flatMap(literalsOf);
    if (e.expression.text === "Map") {
      return init.elements.flatMap((entry) => {
        const pair = unwrap(entry);
        return ts.isArrayLiteralExpression(pair) ? pair.elements.flatMap(literalsOf) : [];
      });
    }
  }
  return [];
}

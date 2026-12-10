// Value forwarding (Task 6b): a display slot passes its value on through a short list of expression forms that do not
// change which string ends up on screen. Everything here is pure: it reads nodes and returns what collect.mjs reports.
//
// Forwarding forms (anything else stops, and a Han literal reached only through something else stays skipped):
//  - ( ) / as / satisfies / ! / <T>;
//  - the whenTrue / whenFalse branches of `?:` (never the condition);
//  - both operands of `||` and `??`; only the right operand of `&&` (the left is a condition);
//  - a `+` string concatenation, analyzed as a whole by analyzeChain.
//
// collect.mjs decides every literal once, where the walk meets it, so "descending from a slot" is computed upward:
// a literal is reached from a slot exactly when ascend() from it ends at a node that sits in the slot.

import ts from "typescript";
import { HAN, PLACEHOLDER_LIKE, containsJsx, hasLineComment } from "./units.mjs";

const { SyntaxKind } = ts;

const isWrapper = (node) =>
  ts.isParenthesizedExpression(node) ||
  ts.isAsExpression(node) ||
  ts.isSatisfiesExpression(node) ||
  ts.isNonNullExpression(node) ||
  ts.isTypeAssertionExpression(node);

/** Whether `parent` forwards the value of its child `node` (one step of the descent, seen from below). */
function forwards(parent, node) {
  if (isWrapper(parent)) return parent.expression === node;
  if (ts.isConditionalExpression(parent)) return parent.whenTrue === node || parent.whenFalse === node;
  if (ts.isBinaryExpression(parent)) {
    const op = parent.operatorToken.kind;
    if (op === SyntaxKind.BarBarToken || op === SyntaxKind.QuestionQuestionToken) return true;
    if (op === SyntaxKind.AmpersandAmpersandToken) return parent.right === node;
  }
  return false;
}

/**
 * The highest node whose value `node`'s value is forwarded to (`node` itself when its parent forwards nothing).
 * A `+` is not climbed: a literal inside a concatenation belongs to the chain, which ascends from its root.
 * @param {ts.Node} node
 * @returns {ts.Node}
 */
export function ascend(node) {
  let top = node;
  while (top.parent && forwards(top.parent, top)) top = top.parent;
  return top;
}

// ---- concatenation chains ---------------------------------------------------------------------

const isPlus = (node) => ts.isBinaryExpression(node) && node.operatorToken.kind === SyntaxKind.PlusToken;

/** The operands of a left-associative `+` spine, left to right (`a + b + c` -> [a, b, c]). */
function spine(node) {
  return isPlus(node) ? [...spine(node.left), node.right] : [node];
}

/** The `+` inside any number of parentheses, or null. */
function parenthesizedPlus(node) {
  if (!ts.isParenthesizedExpression(node)) return null;
  let inner = node;
  while (ts.isParenthesizedExpression(inner)) inner = inner.expression;
  return isPlus(inner) ? inner : null;
}

/**
 * The pieces of a string concatenation, in order: `{lit}` for a string-literal operand, `{arg}` for anything else.
 * null when no operand is a string (arithmetic or unknown: not a concatenation).
 *
 * JS evaluates `+` left to right, adding numbers until the first string. So the operands before the first string
 * form ONE arg (its source text: `a + b + "项"` keeps `a + b`). A parenthesized operand that is itself a string chain is
 * flattened, but as its own chain: its own leading operands stay one arg (`"共" + (a + b + "项")` -> `a + b`), and
 * they never merge into the outer prefix (`a + (b + "项")` concatenates a and b). Any other parenthesized operand is
 * one opaque arg, parentheses included.
 */
function pieces(node, sf) {
  const operands = spine(node).map((operand) => {
    if (ts.isStringLiteralLike(operand)) return { lit: operand };
    const inner = parenthesizedPlus(operand);
    const sub = inner && pieces(inner, sf);
    return sub ? { sub } : { arg: operand };
  });
  const first = operands.findIndex((o) => !o.arg);
  if (first === -1) return null;
  const out = [];
  const arg = (nodes) => ({ arg: { start: nodes[0].getStart(sf), end: nodes.at(-1).end, nodes } });
  if (first > 0) out.push(arg(operands.slice(0, first).map((o) => o.arg)));
  for (const o of operands.slice(first)) {
    if (o.sub) out.push(...o.sub);
    else if (o.lit) out.push({ lit: o.lit });
    else out.push(arg([o.arg]));
  }
  return out;
}

/**
 * Analyze a `+` chain at its root (a `+` found in a slot: an inner `+` never ascends to one, since `+` is not climbed).
 *  - null: not a concatenation, or no Han in its static parts. Nothing to report: its literals report themselves.
 *  - `{reason: "unsupported-shape"}`: a `//` line comment inside the chain span, a static part that already looks like
 *    a placeholder, or a template-literal operand holding JSX.
 *  - `{key, args, start, end, literals}`: key = cooked static parts (adjacent literals merged) and `{i}` joined, no
 *    whitespace collapsing; args = each other operand's source, trimmed, in order; the span is the whole chain (the
 *    chain's own enclosing parentheses excluded); `literals` = every string-literal operand (Han or not).
 * @param {ts.BinaryExpression} node
 * @param {ts.SourceFile} sf
 */
export function analyzeChain(node, sf) {
  const parts = pieces(node, sf);
  if (!parts) return null;
  const literals = parts.filter((p) => p.lit).map((p) => p.lit);
  const statics = [];
  const args = [];
  let key = "";
  let text = "";
  for (const p of parts) {
    if (p.lit) {
      text += p.lit.text;
      continue;
    }
    statics.push(text);
    key += `${text}{${args.length}}`;
    text = "";
    args.push(sf.text.slice(p.arg.start, p.arg.end).trim());
  }
  statics.push(text);
  key += text;
  if (!statics.some((s) => HAN.test(s))) return null;

  const start = node.getStart(sf);
  const end = node.end;
  const templateWithJsx = parts.some((p) => p.arg?.nodes.some((n) => ts.isTemplateExpression(n) && containsJsx(n)));
  if (statics.some((s) => PLACEHOLDER_LIKE.test(s)) || templateWithJsx || hasLineComment(node, sf, start, end)) {
    return { reason: "unsupported-shape" };
  }
  return { key, args, start, end, literals };
}

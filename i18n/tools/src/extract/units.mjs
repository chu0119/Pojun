// JSX runs / units and template literals with substitutions (design §7.1 key encoding, §7.2 default-deny).
//
// A JSX parent's children are split into RUNS at self-closing elements (`<Icon />`). A run whose own text has Han
// and that also holds an `{expression}` or an inline element is one UNIT: one candidate whose key encodes the
// expressions as `{0}`, `{1}`, … and the inline elements as `<0>…</0>`, so the sentence is translated whole
// (`共 <b>{n}</b> 条` -> `共 <0>{0}</0> 条`). Inline elements may hold only text and `{expression}`: anything
// deeper, a spread child, JSX or a `//` comment inside an expression, Han in an inline element's attributes, or an
// HTML entity makes the run POISONED: its own Han text and every Han text beneath its inline elements is skipped,
// none is translated on its own. (JSX inside an expression is its own parent and is analyzed independently.)
//
// Everything here is pure: it reads nodes and returns what collect.mjs should report.

import ts from "typescript";

export const HAN = /\p{Script=Han}/u;

// An HTML character reference as JSX decodes it (&amp; &nbsp; &#20013; &#x4e2d;). A bare "&" is just text.
export const ENTITY = /&(?:#\d+|#x[\da-f]+|[a-z][\da-z]*);/i;

// Text that already looks like a placeholder or a numbered tag: a key holding it could not be parsed back.
export const PLACEHOLDER_LIKE = /\{\d+\}|<\/?\d+>/;

// JSX trims only space, tab and line breaks. Not U+3000 / U+00A0, which are text (and common in Chinese copy).
const JSX_CORE = /[^ \t\r\n](?:[\s\S]*[^ \t\r\n])?/;
const JSX_SPACE = /[ \t\r\n]/;

// ---- JSX text ---------------------------------------------------------------------------------

/**
 * React's JSX text semantics (Babel's cleanJSXElementLiteralChild, without its tab-to-space step): split into lines;
 * strip leading space/tab on every line but the first and trailing space/tab on every line but the last; drop the
 * lines left empty; join the rest with one space. So whitespace holding a line break vanishes, same-line spaces stay.
 * @param {string} text
 * @returns {string}
 */
export function jsxTextValue(text) {
  const lines = text.split(/\r\n|\n|\r/);
  return lines
    .map((line, i) => {
      let out = line;
      if (i > 0) out = out.replace(/^[ \t]+/, "");
      if (i < lines.length - 1) out = out.replace(/[ \t]+$/, "");
      return out;
    })
    .filter(Boolean)
    .join(" ");
}

/**
 * A JsxText without its surrounding JSX whitespace: absolute offsets and React value. null when only whitespace.
 * (node.getStart() would also skip U+3000 / U+00A0, so the raw text is sliced from node.pos.)
 */
export function jsxTextCore(source, node) {
  const raw = source.slice(node.pos, node.end);
  const core = JSX_CORE.exec(raw);
  if (!core) return null;
  const start = node.pos + core.index;
  return { start, end: start + core[0].length, value: jsxTextValue(core[0]), raw };
}

// ---- runs -------------------------------------------------------------------------------------

/**
 * Split a JSX parent's children into runs at self-closing elements. Members are JsxText, `{expression}` (not the
 * empty `{}` or the comment-only `{/* *\/}`, which are dropped), and elements / fragments with children.
 * @param {readonly ts.JsxChild[]} children
 * @returns {ts.JsxChild[][]} the non-empty runs, in order
 */
export function splitRuns(children) {
  const runs = [[]];
  for (const child of children) {
    if (ts.isJsxSelfClosingElement(child)) runs.push([]);
    else if (ts.isJsxExpression(child) && !child.expression) continue;
    else runs.at(-1).push(child);
  }
  return runs.filter((run) => run.length > 0);
}

/**
 * What a run is.
 *  - `{kind: "none"}`: no direct Han text. Not a unit; its elements are ordinary parents.
 *  - `{kind: "texts", texts}`: Han text but no expression or element: each Han JsxText stands alone.
 *  - `{kind: "skip", reason, texts, consumed}`: poisoned. `texts` = every Han JsxText in the run and beneath it
 *    (inside its inline elements; JSX inside its expressions is analyzed on its own); `consumed` = every JSX parent
 *    beneath its inline elements.
 *  - `{kind: "unit", key, args, tags, start, end, consumed}`: one candidate; `consumed` = its inline elements.
 * @param {ts.JsxChild[]} run
 * @param {ts.SourceFile} sf
 */
export function analyzeRun(run, sf) {
  const source = sf.text;
  run = trimEdges(run);
  const hanTexts = run.filter((m) => ts.isJsxText(m) && HAN.test(m.text));
  if (hanTexts.length === 0) return { kind: "none" };
  if (run.every(ts.isJsxText)) return { kind: "texts", texts: hanTexts };

  const reason = poisonReason(run, sf);
  if (reason) return { kind: "skip", reason, ...beneath(run) };

  const unit = encodeRun(run, sf, source);
  if (!unit) return { kind: "skip", reason: "unsupported-shape", ...beneath(run) };
  return { kind: "unit", ...unit, consumed: run.filter(ts.isJsxElement) };
}

/**
 * Drop whitespace-only members at both ends of a run: JsxText and `{" "}`-style string-literal expressions. They are
 * surrounding whitespace, left in the source outside the span, so a unit's key never starts or ends with a space
 * that a rewrite would have to put back as `{" "}`. Interior `{" "}` stay (a space in the key).
 */
function trimEdges(run) {
  const blank = (m) =>
    (ts.isJsxText(m) && !JSX_CORE.test(m.text)) ||
    (ts.isJsxExpression(m) && !m.dotDotDotToken && m.expression && ts.isStringLiteral(m.expression) && /^\s*$/.test(m.expression.text));
  let first = 0;
  let last = run.length;
  while (first < last && blank(run[first])) first++;
  while (last > first && blank(run[last - 1])) last--;
  return run.slice(first, last);
}

/** Why a run with direct Han text cannot be a unit, or null. inline-elements wins over unsupported-shape. */
function poisonReason(run, sf) {
  let reason = null;
  const worse = (r) => {
    if (reason !== "inline-elements") reason = r;
  };
  for (const member of run) {
    if (ts.isJsxText(member)) {
      if (ENTITY.test(member.text)) worse("unsupported-shape"); // JSX would decode it; we do not guess
    } else if (ts.isJsxExpression(member)) {
      if (member.dotDotDotToken || containsJsx(member) || hasLineComment(member.expression, sf)) worse("unsupported-shape");
    } else if (ts.isJsxFragment(member)) {
      worse("unsupported-shape"); // no opening tag text to give back
    } else if (ts.isJsxElement(member)) {
      if (member.children.some((c) => isJsxNode(c) || containsJsx(c))) worse("inline-elements"); // depth > 1
      else if (hasHan(member.openingElement.attributes, sf)) worse("inline-elements");
      else if (
        member.children.some(
          (c) => (ts.isJsxText(c) && ENTITY.test(c.text)) || (ts.isJsxExpression(c) && (c.dotDotDotToken || hasLineComment(c.expression, sf))),
        )
      ) {
        worse("unsupported-shape");
      }
    }
  }
  return reason;
}

const isJsxNode = (node) => ts.isJsxElement(node) || ts.isJsxSelfClosingElement(node) || ts.isJsxFragment(node);

export function containsJsx(node) {
  return ts.forEachChild(node, (child) => isJsxNode(child) || containsJsx(child)) ?? false;
}

/**
 * Whether a `//` comment sits anywhere in the trivia of an expression (between its first and last token, or before
 * the closing `}`). Read from the comment ranges at every node and node-array boundary, so `//` inside a string,
 * template, regex or block comment never counts. An arg holding one cannot be written back as `{arg}`: the comment
 * would swallow the closing brace. With `start`/`end`, only comments lying within [start, end) count (a concatenation
 * chain is rewritten as a whole span: comments just before or after it stay in place).
 * @param {ts.Expression | undefined} expr
 */
export function hasLineComment(expr, sf, start = 0, end = Infinity) {
  if (!expr) return false;
  const text = sf.text;
  const positions = new Set();
  const walk = (node) => {
    positions.add(node.pos).add(node.end);
    ts.forEachChild(node, walk, (nodes) => {
      positions.add(nodes.pos).add(nodes.end);
      nodes.forEach(walk);
    });
  };
  walk(expr);
  for (const pos of positions) {
    const ranges = [...(ts.getLeadingCommentRanges(text, pos) ?? []), ...(ts.getTrailingCommentRanges(text, pos) ?? [])];
    if (ranges.some((r) => r.kind === ts.SyntaxKind.SingleLineCommentTrivia && r.pos >= start && r.end <= end)) return true;
  }
  return false;
}

/** Han in the attributes' source, or in a cooked string under them (`title={"中"}`). */
function hasHan(node, sf) {
  if (HAN.test(node.getText(sf))) return true;
  const walk = (n) => (ts.isStringLiteralLike(n) && HAN.test(n.text)) || (ts.forEachChild(n, walk) ?? false);
  return walk(node);
}

/**
 * The run's direct Han JsxText, and every Han JsxText and JSX parent beneath its inline elements, in document order.
 * JSX inside an `{expression}` member is not beneath the run: it is its own parent, analyzed independently.
 */
function beneath(run) {
  const texts = [];
  const consumed = [];
  const walk = (node) => {
    if (ts.isJsxText(node)) {
      if (HAN.test(node.text)) texts.push(node);
      return;
    }
    if (ts.isJsxElement(node) || ts.isJsxFragment(node)) consumed.push(node);
    ts.forEachChild(node, walk);
  };
  run.filter((m) => !ts.isJsxExpression(m)).forEach(walk);
  return { texts, consumed };
}

/**
 * Encode a run that passed poisonReason. The span runs from the first non-whitespace character of the run to the
 * last; each text member contributes the React value of its part inside the span, so the key describes exactly
 * `source.slice(start, end)`. null when a text piece already looks like a placeholder (unreachable from JSX text,
 * which cannot hold `{` or `<`, but checked so the key always parses back).
 */
function encodeRun(run, sf, source) {
  let start = startOf(run[0], sf);
  let end = run.at(-1).end;
  while (JSX_SPACE.test(source[start])) start++;
  while (JSX_SPACE.test(source[end - 1])) end--;

  const args = [];
  const tags = [];
  let key = "";
  let ambiguous = false;
  const text = (value) => {
    if (PLACEHOLDER_LIKE.test(value)) ambiguous = true;
    key += value;
  };
  const expression = (node) => {
    if (!node.expression) return; // {} or {/* */}
    if (ts.isStringLiteral(node.expression) && node.expression.text === " ") key += " "; // the {" "} idiom
    else {
      key += `{${args.length}}`;
      args.push(source.slice(node.getStart(sf) + 1, node.end - 1).trim());
    }
  };
  for (const member of run) {
    if (ts.isJsxText(member)) text(jsxTextValue(source.slice(Math.max(member.pos, start), Math.min(member.end, end))));
    else if (ts.isJsxExpression(member)) expression(member);
    else {
      const n = tags.length;
      tags.push(member.openingElement.getText(sf));
      key += `<${n}>`;
      for (const child of member.children) {
        if (ts.isJsxText(child)) text(jsxTextValue(source.slice(child.pos, child.end)));
        else expression(child);
      }
      key += `</${n}>`;
    }
  }
  return ambiguous ? null : { key, args, tags, start, end };
}

const startOf = (node, sf) => (ts.isJsxText(node) ? node.pos : node.getStart(sf));

// ---- templates --------------------------------------------------------------------------------

/**
 * A template literal with `${}`: key = cooked static parts joined by `{0}`, `{1}`, … (no whitespace collapsing:
 * template whitespace is significant); args = the source inside each `${ }`, trimmed, one per placeholder.
 * `{reason: "unsupported-shape"}` when a static part already looks like a placeholder, or has no cooked value, or a
 * `${}` holds a `//` line comment.
 * @param {ts.TemplateExpression} node
 * @param {ts.SourceFile} sf
 * @returns {{key: string, args: string[]} | {reason: "unsupported-shape"}}
 */
export function analyzeTemplate(node, sf) {
  const parts = [node.head, ...node.templateSpans.map((span) => span.literal)];
  if (parts.some((part) => part.text === undefined || PLACEHOLDER_LIKE.test(part.text))) return { reason: "unsupported-shape" };
  if (node.templateSpans.some((span) => hasLineComment(span.expression, sf))) return { reason: "unsupported-shape" };
  let key = node.head.text;
  const args = [];
  node.templateSpans.forEach((span, i) => {
    const open = i === 0 ? node.head : node.templateSpans[i - 1].literal; // ends just after `${`
    args.push(sf.text.slice(open.end, span.literal.getStart(sf)).trim()); // up to the `}`
    key += `{${i}}${span.literal.text}`;
  });
  return { key, args };
}

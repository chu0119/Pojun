// Extractor core: find the Han strings in one TS/TSX file and decide which may be translated.
//
// Default-deny. A Han string is a candidate only in an allowlisted display position (positions.mjs); every
// other Han string is reported as Skipped with the reason the parent gives, never silently dropped. The file is
// walked as an AST, so comments are never seen. Each string classifier below looks at one node and its parent only.
//
// JSX text is decided per run of a parent's children, and template literals with `${}` per allowlisted position
// (units.mjs): a sentence with expressions or inline elements is one candidate, never cut into pieces. No two
// candidates overlap: one found inside a unit or a template is demoted to a skip (R33).
//
// A display slot also forwards its value through conditionals, `||` / `??` / `&&`, wrappers and `+` concatenation
// (forward.mjs, Task 6b): a literal reached that way is an `expr` candidate, a concatenation a `template` candidate.
//
// Two positions are further guarded by a project-wide scan of the values the code compares (usesites.mjs):
// object-literal props, and Error messages. collectSources runs the scan and classifies every file with it;
// collectFile alone (no scan) keeps props as unsupported-shape and guards nothing.
//
// The prop guard is coarse: it blocks a display label whose text is compared anywhere. A reviewed, default-deny list
// (display-only.mjs, Task 22) lifts it for named prop sites, while the files that compare the text are exactly the ones
// the entry was reviewed against. collectSources applies it and reports what it did as `overrides`.
//
// collectProject (Task 7) is the filesystem layer over collectSources: it walks a root for .ts/.tsx, applies the
// ignore list, refuses a file that does not parse (R28), and hands the sources to collectSources.

import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import ts from "typescript";
import { normalizeKey } from "../key.mjs";
import { DISPLAY_ATTRS, UI_CALLS, GUARDED_CALLEES, PROP_KEYS } from "./positions.mjs";
import { COMPARISON_OPERATORS, comparedValues, isCompared, isComparedMessage, parseSource } from "./usesites.mjs";
import { ENTITY, HAN, analyzeRun, analyzeTemplate, jsxTextCore, splitRuns } from "./units.mjs";
import { analyzeChain, ascend } from "./forward.mjs";
import { DISPLAY_ONLY, planOverrides } from "./display-only.mjs";

/** @typedef {"en"|"ja"|"ko"} Lang */
/** @typedef {{key:string,file:string,line:number,position:"jsx-text"|"attr"|"ui-call"|"prop"|"template"|"expr",start:number,end:number,args:string[],context:string,tags?:string[],callee?:string}} Candidate */
/** @typedef {{file:string,line:number,text:string,reason:"compared-value"|"case-label"|"object-key"|"enum-value"|"regex"|"inline-elements"|"unsupported-shape"}} Skipped */

/**
 * @param {string} file path as it should be reported
 * @param {string} source file text
 * @param {{comparedValues?: import("./usesites.mjs").ComparedValues, overrides?: Map<string, {seen: boolean, applied: boolean}>}} [opts]
 *   `comparedValues`: the project-wide scan. Without it object-literal props are unsupported-shape and nothing is
 *   guarded; with it they are candidates (or compared-value skips), and Error messages the project compares are
 *   compared-value skips. `overrides` (collectSources passes it, from display-only.mjs): the active display-only
 *   entries of THIS file by text. A prop site with such a text is not guarded; collectFile records on the entry's state
 *   that it saw a site (`seen`) and that the unblocked site stayed a candidate (`applied`).
 * @returns {{candidates: Candidate[], skipped: Skipped[]}} both in source order
 */
export function collectFile(file, source, opts = {}) {
  const sf = parseSource(file, source);
  const ctx = {
    file,
    source,
    sf,
    compared: opts.comparedValues ?? null,
    overrides: opts.overrides ?? null,
    unblocked: [], // {state, candidate}: prop sites a display-only entry let through, checked for demotion at the end
    candidates: [],
    skipped: [], // {start, entry}: sorted by start at the end, since a parent reports texts deep beneath it
    consumed: new Set(), // JSX parents whose children a run beneath an ancestor already reported
    containers: [], // {candidate, reason}: units, templates and chains, which nothing else may overlap
    childSlots: new Set(), // JSX child {expression}s that are display slots: members of a run without direct Han text
    suppressed: new Set(), // string literals that are static parts of a chain already reported
  };
  visit(ctx, sf);
  demoteNested(ctx);
  for (const { state, candidate: c } of ctx.unblocked) if (ctx.candidates.includes(c)) state.applied = true; // not demoted into a unit
  return {
    candidates: ctx.candidates.sort((a, b) => a.start - b.start),
    skipped: ctx.skipped.sort((a, b) => a.start - b.start).map((s) => s.entry),
  };
}

/**
 * Collect a whole project: scan every file for the values it compares, then classify every file with that scan
 * (one shared code path with collectFile). Files come out in Map iteration order, each in source order.
 *
 * `overrides` says what the display-only list (display-only.mjs) did in this run: `applied` is the number of entries
 * that unblocked at least one site; `voided` lists, in list order, the entries that did not: `compared-in-changed`
 * (the scan's compared-file set of the text is not exactly the entry's `comparedIn`) or `site-not-found` (the set matches,
 * but the file has no prop site with that text). An entry whose site is blocked for another reason is neither.
 * @param {ReadonlyMap<string, string>} files file name as it should be reported -> source text
 * @param {{displayOnly?: readonly import("./display-only.mjs").DisplayOnlyEntry[]}} [opts] `displayOnly`: the list to
 *   apply (default DISPLAY_ONLY); it is validated, and a malformed list throws. For tests: pass [] for none.
 * @returns {{candidates: Candidate[], skipped: Skipped[], overrides: {applied: number, voided: {file: string, text: string, reason: "compared-in-changed"|"site-not-found"}[]}}}
 */
export function collectSources(files, opts = {}) {
  const compared = comparedValues(files);
  const plan = planOverrides(opts.displayOnly ?? DISPLAY_ONLY, compared);
  const out = { candidates: [], skipped: [] };
  for (const [file, source] of files) {
    const r = collectFile(file, source, { comparedValues: compared, overrides: plan.forFile(file) });
    out.candidates.push(...r.candidates);
    out.skipped.push(...r.skipped);
  }
  return { ...out, overrides: plan.report() };
}

// ---- project ----------------------------------------------------------------------------------

// Path segments (directory or file names) that are never read. A pattern is one segment: a plain name, or a glob in
// which `*` stands for any run of characters. opts.ignore adds to these, it never replaces them. language-switcher.tsx
// is the language picker, whose options are the languages' own names (中文, 日本語, ...): they must never be translated.
const DEFAULT_IGNORE = ["node_modules", ".next", "out", "mock", "*.test.*", "*.d.ts", "language-switcher.tsx"];

/**
 * Collect a whole source tree: every `.ts` / `.tsx` file under `root` (not `.js`, `.jsx`, `.d.ts`), minus the ignored
 * segments, classified together by collectSources. `file` on every entry is the path relative to `root` with forward
 * slashes, and files are processed in code-unit order of that path, so the output is the same on every OS. Symlinks
 * are not followed.
 *
 * Fails loud (R28): a file with TypeScript syntax errors rejects the whole run, naming the file and the line of the
 * first diagnostic. A recovered parse would give wrong offsets, so there is no partial result.
 * @param {string} root directory to walk
 * @param {{ignore?: string[], displayOnly?: readonly import("./display-only.mjs").DisplayOnlyEntry[]}} [opts] `ignore`: extra
 *   ignore patterns, each a single path segment (`legacy`, `*.gen.ts`); `displayOnly`: as for collectSources
 * @returns {Promise<{candidates: Candidate[], skipped: Skipped[], overrides: {applied: number, voided: object[]}, files: string[]}>}
 *   `files`: the relative paths read
 */
export async function collectProject(root, opts = {}) {
  const ignored = segmentMatcher([...DEFAULT_IGNORE, ...(opts.ignore ?? [])]);
  const names = await listSources(root, ignored);
  const sources = new Map();
  for (const name of names) {
    const source = await readFile(join(root, name), "utf8");
    assertParses(name, source);
    sources.set(name, source);
  }
  return { ...collectSources(sources, { displayOnly: opts.displayOnly }), files: names };
}

/** @returns {(name: string) => boolean} whether a file or directory name matches any pattern, whole-name and anchored */
function segmentMatcher(patterns) {
  const regexes = patterns.map((pattern) => {
    if (/[\\/]/.test(pattern)) throw new Error(`ignore pattern must be a single path segment, not a path: "${pattern}"`);
    const body = pattern.split("*").map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"));
    return new RegExp(`^${body.join(".*")}$`);
  });
  return (name) => regexes.some((re) => re.test(name));
}

/** Relative posix paths of the sources under root, sorted. An ignored directory is not entered. */
async function listSources(root, ignored) {
  const found = [];
  const walk = async (prefix) => {
    for (const entry of await readdir(join(root, prefix), { withFileTypes: true })) {
      if (ignored(entry.name)) continue;
      if (entry.isDirectory()) await walk(`${prefix}${entry.name}/`);
      else if (entry.isFile() && /\.tsx?$/.test(entry.name)) found.push(prefix + entry.name);
    }
  };
  await walk("");
  return found.sort(); // UTF-16 code-unit order: unlike localeCompare, the same on every machine
}

/** parseDiagnostics (internal to TypeScript, set by the parse itself) holds exactly the syntactic diagnostics. */
function assertParses(file, source) {
  const sf = parseSource(file, source);
  const [first] = sf.parseDiagnostics;
  if (!first) return;
  const line = sf.getLineAndCharacterOfPosition(first.start).line + 1;
  throw new Error(`${file}:${line}: syntax error: ${ts.flattenDiagnosticMessageText(first.messageText, " ")}`);
}

function visit(ctx, node) {
  if (ts.isJsxElement(node) || ts.isJsxFragment(node)) {
    if (!ctx.consumed.has(node)) visitJsxParent(ctx, node);
  } else if (ts.isStringLiteralLike(node)) visitString(ctx, node);
  else if (ts.isTemplateExpression(node)) visitTemplate(ctx, node);
  else if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) visitChain(ctx, node);
  else if (ts.isRegularExpressionLiteral(node) && HAN.test(node.text)) skip(ctx, node.getStart(ctx.sf), node.text, "regex");
  ts.forEachChild(node, (child) => visit(ctx, child));
}

// ---- reporting --------------------------------------------------------------------------------

/** 1-based line of `pos`, and that source line trimmed. */
function locate({ sf, source }, pos) {
  const starts = sf.getLineStarts();
  const index = sf.getLineAndCharacterOfPosition(pos).line;
  const lineEnd = index + 1 < starts.length ? starts[index + 1] : source.length;
  return { line: index + 1, context: source.slice(starts[index], lineEnd).trim() };
}

/**
 * `callee` (ui-call and template in a UI call) is the callee text as written, without `new`: "toast.error",
 * "confirm", "Error". `tags` is set on JSX units only (even when empty). Returns the candidate.
 */
function candidate(ctx, key, position, start, end, { callee, args = [], tags } = {}) {
  const { line, context } = locate(ctx, start);
  const entry = { key: normalizeKey(key), file: ctx.file, line, position, start, end, args, context };
  if (tags) entry.tags = tags;
  if (callee) entry.callee = callee;
  ctx.candidates.push(entry);
  return entry;
}

function skip(ctx, start, text, reason) {
  ctx.skipped.push({ start, entry: { file: ctx.file, line: locate(ctx, start).line, text, reason } });
}

/**
 * R33: candidates never overlap. One inside a unit or a template (a toast in a unit's `{expr}`, a confirm in a
 * template's `${}`) is demoted to a skip, with the reason of the innermost container holding it.
 */
function demoteNested(ctx) {
  const inside = (c, k) => c !== k && k.start <= c.start && c.end <= k.end;
  ctx.candidates = ctx.candidates.filter((c) => {
    const holders = ctx.containers.filter((k) => inside(c, k.candidate));
    if (holders.length === 0) return true;
    const innermost = holders.reduce((a, b) => (b.candidate.end - b.candidate.start < a.candidate.end - a.candidate.start ? b : a));
    const text = c.position === "template" ? ctx.source.slice(c.start, c.end) : c.key;
    skip(ctx, c.start, text, innermost.reason);
    return false;
  });
}

// ---- JSX text ---------------------------------------------------------------------------------

/**
 * JSX text is decided per run of the parent's children (units.mjs): a lone text is a jsx-text candidate whose span
 * is the text without surrounding whitespace; a run with expressions or inline elements is one unit; a poisoned run
 * skips every Han text in and beneath it. Elements a run already reported are marked consumed, so they are not
 * read again as parents when the walk reaches them (their attributes and expressions still are).
 *
 * The `{expression}`s of a run without direct Han text are display slots (Task 6b). In a unit or a poisoned run they
 * are part of a sentence, which the run decides as a whole: their leaves are not translated on their own.
 */
function visitJsxParent(ctx, node) {
  for (const run of splitRuns(node.children)) {
    const r = analyzeRun(run, ctx.sf);
    for (const parent of r.consumed ?? []) ctx.consumed.add(parent);
    if (r.kind === "none") {
      for (const m of run) if (ts.isJsxExpression(m) && !m.dotDotDotToken) ctx.childSlots.add(m);
    } else if (r.kind === "texts") r.texts.forEach((text) => loneText(ctx, text));
    else if (r.kind === "skip") {
      for (const text of r.texts) {
        const core = jsxTextCore(ctx.source, text);
        skip(ctx, core.start, core.value, r.reason);
      }
    } else if (r.kind === "unit") {
      const unit = candidate(ctx, r.key, "jsx-text", r.start, r.end, { args: r.args, tags: r.tags });
      ctx.containers.push({ candidate: unit, reason: "inline-elements" });
    }
  }
}

function loneText(ctx, node) {
  const core = jsxTextCore(ctx.source, node);
  if (ENTITY.test(core.raw)) skip(ctx, core.start, core.value, "unsupported-shape"); // JSX would decode it; we do not guess
  else candidate(ctx, core.value, "jsx-text", core.start, core.end);
}

// ---- string literals and templates -----------------------------------------------------------

/**
 * A string in an allowlisted position keeps that position (ui-call, prop, attr); one reached from a slot through
 * forwarding forms (or none: `{"文字"}` as a JSX child) is an `expr`. The static parts of a reported chain are skipped
 * here: the chain reported them.
 */
function visitString(ctx, node) {
  if (!HAN.test(node.text) || ctx.suppressed.has(node)) return;
  const start = node.getStart(ctx.sf);
  const slot = slotOf(ctx, node);
  const unblock = slot && displayOnlyEntry(ctx, node.text, slot);
  // A JSX attribute string is raw, but JSX decodes character references in it.
  if (slot?.position === "attr" && ENTITY.test(node.text)) skip(ctx, start, node.text, "unsupported-shape");
  else if (slot && !unblock && isGuarded(ctx, node.text, slot)) skip(ctx, start, node.text, "compared-value");
  else if (slot) {
    const c = candidate(ctx, node.text, slot.forwarded ? "expr" : slot.position, start, node.end, { callee: slot.callee });
    if (unblock) ctx.unblocked.push({ state: unblock, candidate: c });
  } else skip(ctx, start, node.text, skipReason(node));
}

/**
 * The display-only entry (display-only.mjs) that lets this prop site through the compared-value guard, or null. Only an
 * object-literal prop slot is ever asked: Error messages, templates and chains are guarded exactly as without the list.
 * Records that this file has a prop site with the entry's text, which is what separates a void entry whose site is gone.
 */
function displayOnlyEntry(ctx, text, slot) {
  if (slot.position !== "prop") return null;
  const state = ctx.overrides?.get(normalizeKey(text));
  if (state) state.seen = true;
  return state ?? null;
}

/**
 * The use-site guard (design §7.2), by the SLOT a string lands in, whether directly or forwarded. Off when collectFile
 * was given no scan.
 * - prop: blocked when its whole value is compared anywhere in the project (exact match).
 * - ui-call whose callee is in GUARDED_CALLEES (Error): the message flows into `e.message`, so it is blocked when it
 *   equals a compared value, or CONTAINS a substring needle from anywhere in the project: the argument of a
 *   `.includes/.startsWith/.endsWith/.indexOf/.lastIndexOf/.split/.replace/...`, or a Han run of a regex
 *   (`.includes("归档不存在")` blocks `new Error("归档不存在，请检查")`).
 * - jsx-text, attr, JSX child / attribute `{}`, toast and confirm go straight to the screen and are never guarded.
 */
function isGuarded({ compared }, text, slot) {
  if (!compared) return false;
  if (slot.position === "prop") return isCompared(text, compared);
  return GUARDED_CALLEES.has(slot.callee) && isComparedMessage(text, compared);
}

/**
 * A template with `${}` is a `template` candidate wherever a string would be one: the first argument of a UI call (and
 * confirm's object properties), a prop value (with the project scan), and, directly or forwarded, any slot (a JSX
 * child or display attribute `{}` included). Han is looked for in the static parts only: strings nested in a
 * substitution report themselves. An Error template is guarded by substring (its key holds placeholders, so an exact match is moot); a
 * prop template is not.
 */
function visitTemplate(ctx, node) {
  const staticParts = [node.head, ...node.templateSpans.map((span) => span.literal)];
  if (!staticParts.some((part) => HAN.test(part.text))) return;
  const start = node.getStart(ctx.sf);
  const text = ctx.source.slice(start, node.end);
  const display = slotOf(ctx, node);
  if (!display) return skip(ctx, start, text, skipReason(node));
  const t = analyzeTemplate(node, ctx.sf);
  if (t.reason) skip(ctx, start, text, t.reason);
  else if (ctx.compared && GUARDED_CALLEES.has(display.callee) && isComparedMessage(t.key, ctx.compared)) skip(ctx, start, text, "compared-value");
  else {
    const c = candidate(ctx, t.key, "template", start, node.end, { callee: display.callee, args: t.args });
    ctx.containers.push({ candidate: c, reason: "unsupported-shape" });
  }
}

/**
 * A `+` concatenation in a slot (forward.mjs) is a `template` candidate spanning the whole chain, guarded like a
 * template. One that is not a concatenation, or has no Han static text, or is poisoned, reports nothing itself: each
 * of its literals is then skipped where the walk meets it. A guarded one skips each Han literal as compared-value.
 */
function visitChain(ctx, node) {
  const slot = slotOf(ctx, node);
  if (!slot) return;
  const chain = analyzeChain(node, ctx.sf);
  if (!chain || chain.reason) return;
  for (const literal of chain.literals) ctx.suppressed.add(literal);
  if (ctx.compared && GUARDED_CALLEES.has(slot.callee) && isComparedMessage(chain.key, ctx.compared)) {
    for (const literal of chain.literals) if (HAN.test(literal.text)) skip(ctx, literal.getStart(ctx.sf), literal.text, "compared-value");
    return;
  }
  const c = candidate(ctx, chain.key, "template", chain.start, chain.end, { callee: slot.callee, args: chain.args });
  ctx.containers.push({ candidate: c, reason: "unsupported-shape" });
}

// ---- allowlisted positions -------------------------------------------------------------------

/**
 * The slot a value lands in, or null (Task 6b). Directly in an allowlisted position: that position, `forwarded:
 * false`. Otherwise the slot at the top of the value's ascent through forwarding forms (forward.mjs), `forwarded: true`:
 * a JSX child `{}` of a run without direct Han text (`jsx-child`), a display attribute `{}` (`jsx-attr`), or a
 * position of displayPosition (`ui-call` with its callee, `prop`).
 * @returns {{position: string, callee?: string, forwarded: boolean} | null}
 */
function slotOf(ctx, node) {
  const direct = displayPosition(ctx, node);
  if (direct) return { ...direct, forwarded: false };
  const top = ascend(node);
  const slot = jsxSlot(ctx, top) ?? displayPosition(ctx, top);
  return slot && { ...slot, forwarded: true };
}

function jsxSlot(ctx, node) {
  const expr = node.parent;
  if (!ts.isJsxExpression(expr) || expr.expression !== node) return null;
  if (ctx.childSlots.has(expr)) return { position: "jsx-child" };
  const attr = expr.parent;
  const display = ts.isJsxAttribute(attr) && attr.initializer === expr && ts.isIdentifier(attr.name) && DISPLAY_ATTRS.has(attr.name.text);
  return display ? { position: "jsx-attr" } : null;
}

/** @returns {{position: "attr" | "prop"} | {position: "ui-call", callee: string} | null} */
function displayPosition({ compared }, node) {
  const parent = node.parent;
  if (ts.isJsxAttribute(parent)) {
    return parent.initializer === node && ts.isIdentifier(parent.name) && DISPLAY_ATTRS.has(parent.name.text) ? { position: "attr" } : null;
  }
  if (isCallLike(parent)) {
    const callee = calleeName(parent.expression);
    return parent.arguments?.[0] === node && UI_CALLS.has(callee) ? { position: "ui-call", callee } : null;
  }
  if (ts.isPropertyAssignment(parent) && parent.initializer === node && ts.isObjectLiteralExpression(parent.parent)) {
    // confirm({ title: "…" }): a property of the object literal that is the call's first argument.
    const call = parent.parent.parent;
    if (isCallLike(call) && call.arguments?.[0] === parent.parent) {
      const callee = calleeName(call.expression);
      if (UI_CALLS.get(callee)?.has(propertyName(parent.name))) return { position: "ui-call", callee };
    }
    // { label: "…" } in any object literal. Only with the project scan: without it we cannot tell display from data.
    if (compared && PROP_KEYS.has(propertyName(parent.name))) return { position: "prop" };
  }
  return null;
}

/** `f(x)` or `new f(x)`: `new Error("…")` and `Error("…")` are the same UI call. (`new f` has no argument list at all.) */
function isCallLike(node) {
  return ts.isCallExpression(node) || ts.isNewExpression(node);
}

/** `toast` / `toast.error`; null for anything else (`window.confirm`, `a().b`), which is not allowlisted. */
function calleeName(expr) {
  if (ts.isIdentifier(expr)) return expr.text;
  if (ts.isPropertyAccessExpression(expr)) {
    const object = calleeName(expr.expression);
    return object && ts.isIdentifier(expr.name) ? `${object}.${expr.name.text}` : null;
  }
  return null;
}

/** Name of a property with an identifier or string-literal name; undefined for computed or numeric names. */
function propertyName(name) {
  return ts.isIdentifier(name) || ts.isStringLiteralLike(name) ? name.text : undefined;
}

// ---- why a Han string is not a candidate -----------------------------------------------------

/** @returns {Skipped["reason"]} The first rule that matches wins; anything unrecognised is unsupported-shape. */
function skipReason(node) {
  const parent = node.parent;
  if (ts.isRegularExpressionLiteral(node)) return "regex";
  if (ts.isLiteralTypeNode(parent)) return "enum-value";
  if (ts.isBinaryExpression(parent) && COMPARISON_OPERATORS.has(parent.operatorToken.kind)) return "compared-value";
  if (ts.isCaseClause(parent) && parent.expression === node) return "case-label";
  if (isKey(node)) return "object-key";
  if (isValueProperty(node)) return "enum-value";
  return "unsupported-shape";
}

/** A property name (`{ "k": 1 }`, `{ ["k"]: 1 }`) or an element-access key (`m["k"]`). */
function isKey(node) {
  const parent = node.parent;
  if (ts.isComputedPropertyName(parent)) return true;
  if (ts.isElementAccessExpression(parent)) return parent.argumentExpression === node;
  return "name" in parent && parent.name === node;
}

/** The string under `value:` in an object literal: the stored value of an option-like entry. */
function isValueProperty(node) {
  const parent = node.parent;
  return (
    ts.isPropertyAssignment(parent) &&
    parent.initializer === node &&
    ts.isObjectLiteralExpression(parent.parent) &&
    propertyName(parent.name) === "value"
  );
}

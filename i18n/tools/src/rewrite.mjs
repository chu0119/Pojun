// Source rewriter (Task 9): apply one locale's emitted replacements to a file of the build copy.
//
// Candidates come from the extractor (collect.mjs) with UTF-16, end-exclusive spans that never overlap (R33). The
// emitter (emit.mjs) decides what replaces each span. This module only splices: it changes nothing outside the spans,
// except for adding the Tagged import when a replacement uses <Tagged (R4).

import ts from "typescript";
import { parseSource } from "./extract/usesites.mjs";

export { inlineEmitter } from "./emit.mjs";

/** @typedef {import("./extract/collect.mjs").Candidate} Candidate */

const TAGGED_IMPORT = 'import { Tagged } from "@/components/i18n-tagged";';

/**
 * Replace each candidate's [start, end) with `emit(c)`; a null emit leaves the span as it is. `emit` is called once per
 * candidate. Throws (R46), changing nothing, on a span that is not inside the source or has start > end (checked for
 * every candidate), and on two emitting candidates whose spans overlap. Adjacent spans are fine.
 * @param {string} source
 * @param {Candidate[]} candidates
 * @param {(c: Candidate) => string | null} emit
 * @returns {string} the source itself when nothing was emitted
 */
export function rewriteFile(source, candidates, emit) {
  for (const c of candidates) {
    const ok = Number.isInteger(c.start) && Number.isInteger(c.end) && 0 <= c.start && c.start <= c.end && c.end <= source.length;
    if (!ok) throw new Error(`${where(c)}: bad span [${c.start}, ${c.end}) for a source of length ${source.length}`);
  }
  const edits = [];
  for (const c of candidates) {
    const text = emit(c);
    if (text !== null) edits.push({ c, text });
  }
  if (edits.length === 0) return source;

  edits.sort((a, b) => a.c.start - b.c.start || a.c.end - b.c.end);
  for (let i = 1; i < edits.length; i++) {
    const [prev, next] = [edits[i - 1].c, edits[i].c];
    if (next.start < prev.end) throw new Error(`${where(next)}: span [${next.start}, ${next.end}) overlaps [${prev.start}, ${prev.end}) at ${where(prev)}`);
  }
  let out = source;
  for (let i = edits.length - 1; i >= 0; i--) {
    const { c, text } = edits[i];
    out = out.slice(0, c.start) + text + out.slice(c.end);
  }
  const usesTagged = edits.some((e) => e.text.includes("<Tagged"));
  return usesTagged ? withTaggedImport(out, edits[0].c.file ?? "file.tsx") : out;
}

const where = (c) => `${c.file ?? "<source>"}:${c.line ?? "?"}`;

/**
 * Add the Tagged import unless the file already imports something named Tagged: after the last top-level import
 * (and any comment trailing it on its line); without imports, after the directive prologue ("use client"); without
 * either, at the top. Uses the file's own line break.
 */
function withTaggedImport(text, file) {
  const sf = parseSource(file, text);
  const imports = sf.statements.filter(ts.isImportDeclaration);
  if (imports.some(importsTagged)) return text;
  const nl = /\r\n|\n/.exec(text)?.[0] ?? "\n";

  let anchor = imports.at(-1);
  if (!anchor) {
    for (const statement of sf.statements) {
      if (!ts.isExpressionStatement(statement) || !ts.isStringLiteral(statement.expression)) break;
      anchor = statement; // the last directive of the prologue
    }
  }
  if (!anchor) return TAGGED_IMPORT + nl + text;
  const trailing = ts.getTrailingCommentRanges(text, anchor.end) ?? [];
  const at = trailing.at(-1)?.end ?? anchor.end;
  return text.slice(0, at) + nl + TAGGED_IMPORT + text.slice(at);
}

/** `import Tagged …`, `import { Tagged }`, `import { X as Tagged }`, `import * as Tagged`. */
function importsTagged(declaration) {
  const clause = declaration.importClause;
  if (!clause) return false;
  if (clause.name?.text === "Tagged") return true;
  const bindings = clause.namedBindings;
  if (!bindings) return false;
  if (ts.isNamespaceImport(bindings)) return bindings.name.text === "Tagged";
  return bindings.elements.some((e) => e.name.text === "Tagged");
}

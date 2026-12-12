// Extractor core: find the Han strings in one shell script (install.sh) and decide which may be translated.
//
// Default-deny, mirroring collect.mjs: every other Han-containing, non-comment line is reported as Skipped with a
// reason, never silently dropped. Unlike collect.mjs this is NOT an AST walk — bash has no practical JS parser here —
// so this is a line-and-statement scanner, not a full shell parser. Anything it cannot confidently classify becomes
// a shell-unsupported skip rather than a guess.
//
// Two kinds of unit:
//  - call-site: the first quoted argument of info/ok/warn/die/echo/printf, unless the statement redirects its
//    output to a file (then it is not a unit at all: shell-file-output).
//  - heredoc-body: each Han-containing line of an unquoted-delimiter heredoc whose output is not redirected to a
//    file. A quoted-delimiter heredoc (body is literal text, not shell syntax) and a file-redirected heredoc are
//    both reported line-by-line as skips instead, never scanned for units.
//
// Key construction scans a unit's raw text left to right for shell syntax (var expansion and special parameters,
// one-level command substitution, escapes, and — for printf — \n/\t/conversions) and turns each into a positional
// {i} placeholder, in the exact priority order of the design doc. Any `$` still left outside single quotes (a
// parameter-expansion operator such as `${v:-x}`) makes the unit unsupported rather than a candidate. A unit whose
// key has no Han left (only ever possible when its source already had none) is not a candidate — and, having no
// Han, is not a skip either: it is simply invisible, like any other non-Chinese line. `requireHan: false` (Task 4's rebuild self-check only) turns off that gate.

const HAN = /\p{Script=Han}/u;

/** @typedef {{key:string, file:string, line:number, position:"shell-call"|"shell-heredoc", quote:"double"|"single"|"heredoc",
 *   printfFormat:boolean, start:number, end:number, args:string[], context:string}} ShellCandidate */
/** @typedef {{file:string, line:number, text:string, reason:"shell-file-output"|"shell-unsupported"}} ShellSkipped */

// ---- placeholder patterns (priority order) -----------------------------------------------------

const VAR_PART = /\$\{[A-Za-z_][A-Za-z0-9_]*\}|\$[A-Za-z_][A-Za-z0-9_]*/.source;
// $0-$9 and the other special parameters, bare or braced. Same tier as VAR_PART: both are a plain reference. Only a
// single character fits in the braces, so `${#var}` (a length operator) and `${10}` are not matched: like every other
// parameter-expansion operator, they are left as a raw `$` and makeCandidate turns the unit into a skip.
const SPECIAL_PART = /\$\{[0-9#@*?!$-]\}|\$[0-9#@*?!$-]/.source;
const CMDSUB_PART = /\$\([^$`]*\)|`[^$`]*`/.source;
const ESC_DOLLAR_PART = /\\\$/.source;
const ESC_CHAR_PART = /\\[`"\\]/.source;
// In an unquoted heredoc `\\` is one literal backslash (and `\"` is not an escape at all, so ESC_CHAR_PART does not
// fit). Without this, `\\$VAR` would be read as `\` + an escaped `\$` + text, losing a live expansion.
const ESC_BACKSLASH_PART = /\\\\/.source;
// `%%` is matched here (ahead of the conversion alternative) only so a literal `%%` pair is always consumed as
// one atomic unit — never leaving its second `%` free to pair with a following letter as a spurious conversion.
// It is deliberately excluded from makeCandidate's replace callback (never pushed as a placeholder arg): per
// printf semantics, a bare `%%` is itself literal and is not a placeholder.
const PRINTF_PART = /\\n|\\t|%%|%-?\d*[A-Za-z]/.source;

/** @param {"double"|"single"|"heredoc"} quote @param {boolean} printfFormat */
function buildPlaceholderRegex(quote, printfFormat) {
  const parts = [VAR_PART, SPECIAL_PART, CMDSUB_PART];
  if (quote === "double" || quote === "heredoc") parts.push(ESC_DOLLAR_PART);
  if (quote === "double") parts.push(ESC_CHAR_PART);
  if (quote === "heredoc") parts.push(ESC_BACKSLASH_PART);
  if (printfFormat) parts.push(PRINTF_PART);
  return new RegExp(parts.join("|"), "g");
}

/**
 * True when the raw text has a `$(`/backtick this extractor cannot confidently delimit (nested, unbalanced), or when
 * a cleanly-delimited one has Han inside it: swallowing Han into an opaque, untranslated placeholder would hide it
 * from translation, which is exactly what default-deny must not do.
 * @param {string} text
 */
function hasUnsupportedSubstitution(text) {
  const dollarParenTotal = (text.match(/\$\(/g) ?? []).length;
  const backtickTotal = (text.match(/`/g) ?? []).length;
  const matches = text.match(new RegExp(CMDSUB_PART, "g")) ?? [];
  let consumedDollarParen = 0;
  let consumedBackticks = 0;
  for (const m of matches) {
    if (m.startsWith("$(")) {
      consumedDollarParen++;
      if (HAN.test(m.slice(2, -1))) return true;
    } else {
      consumedBackticks += 2;
      if (HAN.test(m.slice(1, -1))) return true;
    }
  }
  return consumedDollarParen !== dollarParenTotal || consumedBackticks !== backtickTotal;
}

// ---- quoted-string and redirection parsing ------------------------------------------------------

const DOUBLE_STRING = /"(?:\\[\s\S]|[^"\\])*"/y;
const SINGLE_STRING = /'[^']*'/y;

/** The quoted string (including its quotes) starting exactly at `startIndex`, or null if unterminated. */
function matchQuotedString(source, quoteChar, startIndex) {
  const re = quoteChar === '"' ? DOUBLE_STRING : SINGLE_STRING;
  re.lastIndex = startIndex;
  const m = re.exec(source);
  return m ? m[0] : null;
}

/** Whether `segment` (text up to the end of a statement) redirects output anywhere but /dev/tty, /dev/stderr, &2. */
function redirectsToFile(segment) {
  const re = />{1,2}\s*("[^"]*"|'[^']*'|\S+)/g;
  let m;
  while ((m = re.exec(segment))) {
    let target = m[1];
    if ((target.startsWith('"') && target.endsWith('"')) || (target.startsWith("'") && target.endsWith("'"))) {
      target = target.slice(1, -1);
    }
    if (target === "/dev/tty" || target === "/dev/stderr" || target === "&2") continue;
    return true;
  }
  return false;
}

// ---- lines ---------------------------------------------------------------------------------------

/** @returns {{start:number, end:number}[]} absolute [start,end) of every line, newline excluded */
function splitLines(source) {
  const lines = [];
  let start = 0;
  for (let i = 0; i < source.length; i++) {
    if (source[i] === "\n") {
      lines.push({ start, end: i });
      start = i + 1;
    }
  }
  lines.push({ start, end: source.length });
  return lines;
}

function lineIndexOf(lines, offset) {
  let lo = 0;
  let hi = lines.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (lines[mid].start <= offset) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

const isCommentLine = (text) => /^\s*#/.test(text);

// ---- heredocs ------------------------------------------------------------------------------------

const HEREDOC_OP = /<<(?!<)\s*(?:(['"])(\w+)\1|(\w+))/;

/**
 * Every heredoc in `lines`, each classified by its two independent booleans (brief §2): `quotedDelimiter` (its body
 * is literal text, never eligible for units) and `fileRedirected` (its statement's `>`/`>>` target is not
 * /dev/tty, /dev/stderr, or &2). Neither set: eligible for unit scanning.
 */
function findHeredocs(lines, source) {
  const heredocs = [];
  for (let i = 0; i < lines.length; i++) {
    const text = source.slice(lines[i].start, lines[i].end);
    if (isCommentLine(text)) continue; // a shell comment never opens a heredoc
    const m = HEREDOC_OP.exec(text);
    if (!m) continue;
    const quotedDelimiter = Boolean(m[1]);
    const delim = m[2] ?? m[3];
    const beforeOp = text.slice(0, m.index);
    const fileRedirected = redirectsToFile(beforeOp);
    let bodyEndLine = -1;
    for (let j = i + 1; j < lines.length; j++) {
      if (source.slice(lines[j].start, lines[j].end).trim() === delim) {
        bodyEndLine = j;
        break;
      }
    }
    if (bodyEndLine === -1) continue; // unterminated heredoc; defensively ignore rather than guess
    heredocs.push({ opLine: i, bodyStartLine: i + 1, bodyEndLine, quotedDelimiter, fileRedirected });
    i = bodyEndLine; // resume scanning after the body: never look for an operator inside it
  }
  return heredocs;
}

/** First run of 2+ spaces in `body`, whose head contains no Han, or null. */
function splitFlagColumn(body) {
  const m = /^(\S.*?)( {2,})/.exec(body);
  if (!m || HAN.test(m[1])) return null;
  return m[1].length + m[2].length;
}

// ---- call-site scan --------------------------------------------------------------------------

const CALL_RE = /(?<=^|[\s;|&(){}])(info|ok|warn|die|echo|printf)[ \t]+(["'])/g;

const findStatementCut = (text) => {
  const m = /;|&&|\|\|/.exec(text);
  return m ? m.index : text.length;
};

// ---- main ----------------------------------------------------------------------------------------

/**
 * @param {string} file path as it should be reported
 * @param {string} source install.sh's text (or a fixture standing in for it)
 * @param {{requireHan?: boolean}} [opts] `requireHan` (default true): false returns every structurally-matched unit
 *   as a candidate regardless of Han content — Task 4's rebuild self-check only, never the normal collect pipeline.
 * @returns {{candidates: ShellCandidate[], skipped: ShellSkipped[]}} both in source order
 */
export function collectShellFile(file, source, opts = {}) {
  const requireHan = opts.requireHan ?? true;
  const lines = splitLines(source);
  /** @type {ShellCandidate[]} */
  const candidates = [];
  /** @type {ShellSkipped[]} */
  const skipped = [];
  const skippedLines = new Set();

  function emitSkip(lineIdx, reason) {
    if (skippedLines.has(lineIdx)) return; // one skip entry per line
    skippedLines.add(lineIdx);
    const text = source.slice(lines[lineIdx].start, lines[lineIdx].end).trim();
    skipped.push({ file, line: lineIdx + 1, text, reason });
  }

  function locate(offset) {
    const idx = lineIndexOf(lines, offset);
    return { line: idx + 1, context: source.slice(lines[idx].start, lines[idx].end).trim() };
  }

  /** @returns {"candidate"|"unsupported"|"invisible"} */
  function makeCandidate(rawText, position, quote, printfFormat, start, end) {
    if (hasUnsupportedSubstitution(rawText)) return "unsupported";
    const args = [];
    const re = buildPlaceholderRegex(quote, printfFormat);
    const key = rawText.replace(re, (m) => (m === "%%" ? m : `{${args.push(m) - 1}}`)).normalize("NFC");
    // A `$` still in the key is an expansion no pattern above understood (`${v:-x}`, `${v%%p}`, `${#v}`, `$'..'`...).
    // As key text it would reach the emitter, which escapes every `$` in a translation, so each translated copy
    // would print it literally instead of expanding it. Skip the unit rather than parse operator syntax. Single
    // quotes are exempt: there `$` is literal text, with no expansion to lose.
    if (quote !== "single" && key.includes("$")) return "unsupported";
    if (!requireHan || HAN.test(key)) {
      const { line, context } = locate(start);
      candidates.push({ key, file, line, position, quote, printfFormat, start, end, args, context });
      return "candidate";
    }
    return "invisible";
  }

  // ---- heredocs: unit scan or line-level skip -----------------------------------------------
  const heredocs = findHeredocs(lines, source);
  const bodyLineHeredoc = new Map();
  for (const h of heredocs) for (let j = h.bodyStartLine; j < h.bodyEndLine; j++) bodyLineHeredoc.set(j, h);

  for (const h of heredocs) {
    for (let j = h.bodyStartLine; j < h.bodyEndLine; j++) {
      const { start, end } = lines[j];
      const lineText = source.slice(start, end);
      if (requireHan && !HAN.test(lineText)) continue;
      if (h.quotedDelimiter) {
        emitSkip(j, "shell-unsupported");
        continue;
      }
      if (h.fileRedirected) {
        emitSkip(j, "shell-file-output");
        continue;
      }
      const leadingWs = lineText.match(/^\s*/)[0].length;
      const body = lineText.slice(leadingWs);
      const skipLen = splitFlagColumn(body);
      const unitStart = skipLen == null ? start + leadingWs : start + leadingWs + skipLen;
      const unitText = skipLen == null ? body : body.slice(skipLen);
      const result = makeCandidate(unitText, "shell-heredoc", "heredoc", false, unitStart, end);
      if (result === "unsupported") emitSkip(j, "shell-unsupported");
    }
  }

  // ---- call sites ------------------------------------------------------------------------------
  CALL_RE.lastIndex = 0;
  let m;
  while ((m = CALL_RE.exec(source))) {
    const matchStart = m.index;
    const lineIdx = lineIndexOf(lines, matchStart);

    if (bodyLineHeredoc.has(lineIdx)) {
      CALL_RE.lastIndex = lines[bodyLineHeredoc.get(lineIdx).bodyEndLine].start;
      continue;
    }
    const lineText = source.slice(lines[lineIdx].start, lines[lineIdx].end);
    if (isCommentLine(lineText)) {
      CALL_RE.lastIndex = matchStart + m[0].length;
      continue;
    }

    const quoteChar = m[2];
    const quoteStart = matchStart + m[0].length - 1;
    const quoted = matchQuotedString(source, quoteChar, quoteStart);
    if (!quoted) {
      CALL_RE.lastIndex = matchStart + m[0].length; // unterminated string; give up on this match
      continue;
    }
    const contentStart = quoteStart + 1;
    const contentEnd = quoteStart + quoted.length - 1;
    const rawText = source.slice(contentStart, contentEnd);
    CALL_RE.lastIndex = contentEnd + 1; // resume scanning after the closing quote, never inside it

    const closingLineIdx = lineIndexOf(lines, contentEnd);
    const statementWindow = source.slice(contentEnd + 1, lines[closingLineIdx].end);
    const cut = findStatementCut(statementWindow);
    if (redirectsToFile(statementWindow.slice(0, cut))) {
      if (HAN.test(rawText)) emitSkip(closingLineIdx, "shell-file-output");
      continue;
    }

    const quote = quoteChar === '"' ? "double" : "single";
    const printfFormat = m[1] === "printf";
    const result = makeCandidate(rawText, "shell-call", quote, printfFormat, contentStart, contentEnd);
    if (result === "unsupported" && HAN.test(rawText)) emitSkip(lineIdx, "shell-unsupported");
  }

  // ---- generic fallback: any Han left uncovered on an ordinary line --------------------------
  for (let i = 0; i < lines.length; i++) {
    if (bodyLineHeredoc.has(i) || skippedLines.has(i)) continue;
    const { start, end } = lines[i];
    const text = source.slice(start, end);
    if (isCommentLine(text) || !HAN.test(text)) continue;
    let covered = true;
    for (let k = 0; k < text.length && covered; k++) {
      if (!HAN.test(text[k])) continue;
      const abs = start + k;
      if (!candidates.some((c) => c.start <= abs && abs < c.end)) covered = false;
    }
    if (!covered) emitSkip(i, "shell-unsupported");
  }

  candidates.sort((a, b) => a.start - b.start);
  skipped.sort((a, b) => a.line - b.line);
  return { candidates, skipped };
}

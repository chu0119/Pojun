// The body of the sync PR (Task 14; spec 7.5.6).
//
// GitHub renders it as markdown, so it can mention people, embed images or break out of a table, and much of it is
// untrusted: catalog text written by a model, Chinese source text, file names, error strings, CLI arguments. So every
// such value is shown only inside an inline code span (fence longer than any backtick run inside it), with newlines
// turned into ⏎, pipes escaped for the table, and cut at 200 characters. Secret-looking tokens, the key variables'
// names and the exact `secretValues` given (the LLM key: a third-party key may match no pattern) are redacted from each
// value before it is cut (so a cut cannot hide a token prefix) and once more from the whole body.
//
// GitHub rejects a body over 65536 characters and pr-publish.sh refuses one over 65000 BYTES (a CJK character is 3
// bytes), and the first sync adds thousands of rows. So the body is budgeted in UTF-8 bytes, at most BODY_LIMIT: each
// list section has its own byte budget (SECTION_BYTES) besides its row cap, so no list can push another out of the
// body, and the new-rows table, last, gets what is left. A table cut for either cap says how many rows it left out.

/** @typedef {"en"|"ja"|"ko"} Lang */
/** @typedef {{file: string, line: number, text: string, reason: string}} Skipped */
/** @typedef {{tag: string, newRows: {k: string, en?: string, ja?: string, ko?: string}[], changedRows: number, removedRows?: number, skipped: Skipped[], failed: {k: string, lang: Lang, errors: string[]}[], multiRefKeys: string[], sizeDelta?: string, gate: {name: string, ok: boolean}[], translationComplete?: boolean, secretValues?: (string | undefined)[]}} ReportInput */

/** The whole body, in UTF-8 bytes. */
export const BODY_LIMIT = 60000;
/** Each list section's table (header, rows and its "… and N more" line), in UTF-8 bytes. New rows get the rest. */
export const SECTION_BYTES = { gate: 4000, failed: 16000, skipped: 4000, multiRef: 8000 };
const CELL_LIMIT = 200;
const NEW_ROWS_CAP = 200;
const LIST_CAP = 100;
const TAG_PATTERN = /^v\d+\.\d+\.\d+$/;
/** @type {Lang[]} */
const LANGS = ["en", "ja", "ko"];
const NO_TRANSLATION = "no translation in catalog (renders Chinese)";
const SECRET = /\b(?:gh[pousr]_|github_pat_|sk-ant-)[A-Za-z0-9_-]+/g;
const SECRET_NAMES = ["ANTHROPIC_API_KEY", "I18N_LLM_API_KEY"];
const MIN_SECRET_VALUE = 8; // a shorter "secret" would shred ordinary words
const TRUNCATED = "… body truncated to fit GitHub's size limit; see the `i18n/catalog.jsonl` diff for the rest.";
const CATALOG_DIFF = "see the `i18n/catalog.jsonl` diff";
const more = (/** @type {number} */ n, where = CATALOG_DIFF) => `… and ${n} more (${where})`;
const bytes = (/** @type {string} */ s) => Buffer.byteLength(s, "utf8");
const byCodeUnit = (/** @type {string} */ a, /** @type {string} */ b) => (a < b ? -1 : a > b ? 1 : 0);

/** Exact values first (a pattern could rewrite part of one and hide the rest), then patterns, then names. */
function redact(/** @type {string} */ text, /** @type {string[]} */ values) {
  for (const v of values) text = text.split(v).join("[redacted]");
  text = text.replace(SECRET, "[redacted]");
  for (const name of SECRET_NAMES) text = text.split(name).join("[redacted]");
  return text;
}

/**
 * Any value as a table-safe inline code span. A backslash run right before a pipe is doubled and the pipe escaped, so
 * the pipe is always preceded by an odd number of backslashes and can never end the cell (GFM splits a row on any
 * pipe not escaped by a backslash, even inside a code span). The cost: such a run shows doubled in the rendered cell.
 */
function code(/** @type {unknown} */ value, /** @type {string[]} */ secrets) {
  let s = redact(String(value), secrets).replace(/\r\n|\r|\n/g, "⏎");
  const chars = [...s];
  if (chars.length > CELL_LIMIT) s = `${chars.slice(0, CELL_LIMIT).join("")}…`;
  s = s.replace(/(\\*)\|/g, "$1$1\\|");
  const longest = Math.max(0, ...(s.match(/`+/g) ?? []).map((run) => run.length));
  const fence = "`".repeat(longest + 1);
  return `${fence} ${s} ${fence}`; // CommonMark strips one space each side
}

const tableRow = (/** @type {string[]} */ cells) => `| ${cells.join(" | ")} |`;

/**
 * Header, then rows while at most `cap` rows and `maxBytes` bytes (the lines joined by newlines, the pointer line
 * included) allow, then a pointer to the rows left out, whichever cap stopped them.
 */
function table(/** @type {string[]} */ header, /** @type {string[][]} */ rows, /** @type {number} */ cap, /** @type {number} */ maxBytes, where = CATALOG_DIFF) {
  const lines = [tableRow(header), tableRow(header.map((h) => (h === "Sites" ? "---:" : "---")))];
  let used = bytes(lines.join("\n"));
  const pointer = bytes(`\n\n${more(rows.length, where)}`); // the longest it can be
  let shown = 0;
  for (const r of rows) {
    if (shown === cap) break;
    const line = tableRow(r);
    const last = shown + 1 === rows.length;
    if (used + bytes(`\n${line}`) + (last ? 0 : pointer) > maxBytes) break;
    lines.push(line);
    used += bytes(`\n${line}`);
    shown++;
  }
  if (rows.length > shown) lines.push("", more(rows.length - shown, where));
  return lines;
}

/**
 * The PR body. Pure. See the file comment for what is escaped and why; the total is at most BODY_LIMIT UTF-8 bytes.
 * `secretValues`: exact strings to redact everywhere (the CLI passes $I18N_LLM_API_KEY); values shorter than 8
 * characters, empty or missing are ignored.
 * @param {ReportInput} a
 * @returns {string}
 */
export function renderPrBody({ tag, newRows, changedRows, removedRows = 0, skipped, failed, multiRefKeys, sizeDelta, gate, translationComplete, secretValues = [] }) {
  if (typeof tag !== "string" || !TAG_PATTERN.test(tag)) throw new Error(`invalid tag ${JSON.stringify(tag)}: expected vX.Y.Z`);
  for (const [name, value] of Object.entries({ newRows, skipped, failed, multiRefKeys, gate })) {
    if (!Array.isArray(value)) throw new Error(`${name} must be an array`);
  }
  for (const [name, value] of Object.entries({ changedRows, removedRows })) {
    if (!Number.isInteger(value) || value < 0) throw new Error(`${name} must be a non-negative integer, got ${JSON.stringify(value)}`);
  }
  if (translationComplete !== undefined && typeof translationComplete !== "boolean") throw new Error("translationComplete must be a boolean");
  const secrets = secretValues.filter((v) => typeof v === "string" && v.length >= MIN_SECRET_VALUE);
  const cell = (/** @type {unknown} */ value) => code(value, secrets);

  const gateFailed = gate.some((g) => g?.ok !== true);
  const out = [`## Upstream sync: ${tag}`, ""];
  if (translationComplete === false) {
    out.push("> ⚠️ translation incomplete — this PR is a draft: the run stopped at the spend cap or the request cap, or some translations were rejected twice (see Failed translations). Which cap stopped it, and the requests and tokens or dollars it used, are in the sync run's Translate step log (`stopped by:`, `requests:`, `tokens:` or `spent:`).", "");
  }
  if (gate.length === 0) out.push("> ⚠️ gate: not run", "");
  else if (gateFailed) out.push("> ⚠️ gate failed — do not merge", "");

  out.push("### Gate", "");
  if (gate.length === 0) out.push("gate: not run.");
  else out.push(...table(["Check", "Result"], gate.map((g) => [cell(g?.name), g?.ok === true ? "✅ passed" : "❌ failed"]), gate.length, SECTION_BYTES.gate, "see the run's gate job"));

  out.push("", `### Failed translations (${failed.length})`, "");
  if (failed.length === 0) out.push("None.");
  else {
    out.push("These render Chinese in the language shown.", "");
    const rows = failed.map((f) => [cell(f?.k), cell(f?.lang), cell((Array.isArray(f?.errors) ? f.errors : [f?.errors]).join("; "))]);
    out.push(...table(["Key", "Language", "Errors"], rows, LIST_CAP, SECTION_BYTES.failed));
  }

  /** @type {Map<string, number>} */
  const byReason = new Map();
  for (const s of skipped) byReason.set(String(s?.reason), (byReason.get(String(s?.reason)) ?? 0) + 1);
  const reasons = [...byReason].sort((a, b) => b[1] - a[1] || byCodeUnit(a[0], b[0]));
  out.push("", `### Skipped strings (${skipped.length} sites)`, "");
  if (reasons.length === 0) out.push("None.");
  else {
    out.push("Not rewritten; each needs an extractor rule. The full list is in the collect output.", "");
    out.push(...table(["Reason", "Sites"], reasons.map(([reason, n]) => [cell(reason), String(n)]), reasons.length, SECTION_BYTES.skipped, "see `collect.json`"));
  }

  out.push("", `### Keys used in more than one file (${multiRefKeys.length})`, "");
  if (multiRefKeys.length === 0) out.push("None.");
  else {
    out.push("One translation serves every place; check that it fits each of them.", "");
    out.push(...table(["Key"], multiRefKeys.map((k) => [cell(k)]), LIST_CAP, SECTION_BYTES.multiRef));
  }

  out.push("", "### Size", "", sizeDelta === undefined || sizeDelta === "" ? "Not measured." : cell(sizeDelta));
  out.push("", "### Catalog", "", `- New rows: ${newRows.length}`, `- Changed rows: ${changedRows}`, `- Removed rows: ${removedRows}`);

  out.push("", `### New rows (${newRows.length})`, "");
  if (newRows.length === 0) out.push("None.");
  else {
    const rows = newRows.map((r) => [cell(r?.k), ...LANGS.map((l) => (typeof r?.[l] === "string" ? cell(r[l]) : "—"))]);
    // What is left of BODY_LIMIT once everything above (and the newline joining it to the table) is counted.
    const left = BODY_LIMIT - bytes(`${out.join("\n")}\n\n`);
    out.push(...table(["Key", ...LANGS], rows, NEW_ROWS_CAP, left));
  }

  let body = redact(`${out.join("\n")}\n`, secrets);
  if (bytes(body) > BODY_LIMIT) {
    // Not reached while the budgets above hold; a last guard. Whole lines are kept while they fit, then a blank line
    // so the notice is not read as one more table row. Cutting only removes text, so it cannot create a token for the
    // final redaction to miss.
    const tail = `\n${TRUNCATED}\n`;
    let kept = "";
    for (const line of body.split("\n")) {
      if (bytes(`${kept}${line}\n${tail}`) > BODY_LIMIT) break;
      kept += `${line}\n`;
    }
    body = kept + tail;
  }
  return redact(body, secrets);
}

/**
 * The renderPrBody input, derived from the catalog states rather than from a translator run, so it cannot drift:
 * newRows = rows not in the base catalog; changedRows = rows in both whose en|ja|ko differ; removedRows = base rows no
 * longer in the catalog (the stale rows translate pruned); multiRefKeys = new rows
 * with more than one ref; failed = for every collected key (de-duplicated, sorted) and language, one entry when the
 * catalog has no non-empty text for it (the UI shows Chinese there; a locked row is no exception).
 * @param {{tag: string, catalog: import("./catalog.mjs").Catalog, baseCatalog: import("./catalog.mjs").Catalog, collected: {candidates: {key: string}[], skipped: Skipped[]}, gate: {name: string, ok: boolean}[], sizeDelta?: string}} a
 * @returns {ReportInput}
 */
export function deriveReport({ tag, catalog, baseCatalog, collected, gate, sizeDelta }) {
  if (!Array.isArray(collected?.candidates) || !Array.isArray(collected?.skipped)) {
    throw new Error('collect file: expected an object with "candidates" and "skipped" arrays');
  }
  const keys = new Set();
  for (const c of collected.candidates) {
    if (typeof c?.key !== "string") throw new Error("collect file: every candidate needs a string key");
    keys.add(c.key);
  }
  /** @type {ReportInput["newRows"]} */
  const newRows = [];
  const multiRefKeys = [];
  let changedRows = 0;
  for (const row of catalog.rows()) {
    const old = baseCatalog.get(row.k);
    if (old === undefined) {
      /** @type {ReportInput["newRows"][number]} */
      const r = { k: row.k };
      for (const l of LANGS) if (row[l] !== undefined) r[l] = row[l];
      newRows.push(r);
      if (row.refs.length > 1) multiRefKeys.push(row.k);
    } else if (LANGS.some((l) => row[l] !== old[l])) changedRows++;
  }
  const removedRows = baseCatalog.rows().filter((r) => catalog.get(r.k) === undefined).length;
  /** @type {ReportInput["failed"]} */
  const failed = [];
  for (const k of [...keys].sort(byCodeUnit)) {
    const row = catalog.get(k);
    for (const lang of LANGS) {
      if (!((row?.[lang]?.length ?? 0) > 0)) failed.push({ k, lang, errors: [NO_TRANSLATION] });
    }
  }
  return { tag, newRows, changedRows, removedRows, skipped: collected.skipped, multiRefKeys, failed, sizeDelta, gate };
}

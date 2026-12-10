// Upstream-reference patches and their guard (Task 13).
//
// After every upstream sync a few files point at the upstream repository (install script, build script, compose file,
// README, a run-time download in hosttools.go). applyPatches re-applies the fixed list in patches/index.mjs so the
// fork's own releases, image and self-update are used, and verifyNoUpstreamRefs proves no upstream reference is left.
//
// Both are driven by the state of the files, never by memory of a previous run: a patch whose result is already there
// is skipped, and a file is written only when something changed. Anything that is neither (an anchor that moved or
// doubled, a half-patched file) is a PatchAnchorError, because a silent miss ships the upstream's URLs (AGENTS.md
// records an anchor mismatch that once swallowed a whole section). All files are checked in memory before the first
// one is written, so a failure leaves the tree exactly as it was.

import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

/** owner/name as GitHub allows them. REPO is spliced into a shell script and a Go raw string: nothing else may pass. */
export const REPO_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

/** An anchor that is not where the patch needs it: not found, found too often, or only part of the file is patched. */
export class PatchAnchorError extends Error {
  /**
   * @param {string} file
   * @param {string} anchor
   * @param {number} found how many unpatched occurrences there are
   * @param {number} expected how many there should be (for replaceAll: at least this many)
   * @param {number} patched how many times the patched form is already there
   * @param {boolean} atLeast expected is a minimum (replaceAll)
   */
  constructor(file, anchor, found, expected, patched, atLeast) {
    const already = patched > 0 ? ` (the patched form is there ${patched} time(s))` : "";
    super(`${file}: ${JSON.stringify(anchor)} found ${found} time(s), expected ${atLeast ? "at least " : ""}${expected}${already}`);
    this.name = "PatchAnchorError";
    this.file = file;
    this.anchor = anchor;
    this.found = found;
    this.expected = expected;
    this.patched = patched;
  }
}

/** One or more upstream references left in the verified files. `violations` is `{file, line, text}[]`, in file order. */
export class UpstreamRefError extends Error {
  /** @param {{file: string, line: number, text: string}[]} violations */
  constructor(violations) {
    super(`${violations.length} upstream reference(s) found:\n${violations.map((v) => `${v.file}:${v.line}: ${v.text}`).join("\n")}`);
    this.name = "UpstreamRefError";
    this.violations = violations;
  }
}

const occurrences = (text, needle) => text.split(needle).length - 1;

/** `with` with {{REPO}} / {{OWNER_LC}} filled in (split/join: no `$` pattern of String.replace can fire). */
function render(template, vars) {
  const out = template.split("{{REPO}}").join(vars.REPO).split("{{OWNER_LC}}").join(vars.OWNER_LC);
  const left = /\{\{[^{}]*\}\}/.exec(out);
  if (left) throw new Error(`patch text ${JSON.stringify(template)} has an unknown placeholder ${left[0]}`);
  return out;
}

function checkVars(vars) {
  const { REPO, OWNER_LC } = vars ?? {};
  if (typeof REPO !== "string" || !REPO_PATTERN.test(REPO)) {
    throw new Error(`invalid REPO ${JSON.stringify(REPO)}: expected owner/name with letters, digits, _, . and - only`);
  }
  if (OWNER_LC !== REPO.split("/")[0].toLowerCase()) {
    throw new Error(`invalid OWNER_LC ${JSON.stringify(OWNER_LC)}: expected the lowercased owner of REPO, ${JSON.stringify(REPO.split("/")[0].toLowerCase())}`);
  }
}

/** A validated, rendered patch: `to` is the text that must be there once it is applied. */
function prepare(patch, vars) {
  const { file, anchor, replaceAll, count } = patch ?? {};
  const all = replaceAll !== undefined;
  const find = all ? replaceAll : anchor;
  const bad = (why) => new Error(`invalid patch for ${JSON.stringify(file)}: ${why}`);
  if (typeof file !== "string" || file === "") throw bad("no file");
  if ((anchor === undefined) === (replaceAll === undefined)) throw bad("give exactly one of anchor and replaceAll");
  if (typeof find !== "string" || find === "") throw bad("the anchor is empty");
  if (typeof patch.with !== "string" || patch.with === "") throw bad("`with` is empty");
  if (count !== undefined && (all || !Number.isInteger(count) || count < 1)) throw bad("count is a positive integer and goes with anchor only");
  return { file, find, all, count: count ?? 1, to: render(patch.with, vars) };
}

/**
 * Apply one patch to the text of its file. `to` occurrences are set aside first, so the anchors counted are the ones
 * still to do: that is what lets a patched form that CONTAINS its anchor (anchor + more) be told from an unpatched
 * one, and keeps an already patched line from being patched again.
 * @returns {{text: string, applied: boolean}}
 */
function applyOne(text, { file, find, all, count, to }) {
  const parts = text.split(to);
  const patched = parts.length - 1;
  const left = parts.reduce((sum, part) => sum + occurrences(part, find), 0);
  if (left === 0 && patched >= count) return { text, applied: false }; // for replaceAll count is 1
  if (all ? left >= 1 : left === count) return { text: parts.map((part) => part.split(find).join(to)).join(to), applied: true };
  throw new PatchAnchorError(file, find, left, count, patched, all);
}

/**
 * Apply `patches` to the files under `root`, each patch in order and each file written at most once, only if it
 * changed (bytes, line endings and mode of the rest are kept). Nothing is written unless every patch can be applied
 * or is already applied.
 * @param {string} root repository root
 * @param {{file: string, anchor?: string, count?: number, replaceAll?: string, with: string}[]} patches
 * @param {{REPO: string, OWNER_LC: string}} vars owner/name, and its owner lowercased
 * @returns {Promise<{applied: string[], alreadyApplied: string[]}>} entries "<file>: <anchor or replaceAll text>", in patch order
 * @throws {Error} for vars or patches that are not valid (before any file is read)
 * @throws {PatchAnchorError} when a patch is neither applicable nor already applied
 */
export async function applyPatches(root, patches, vars) {
  checkVars(vars);
  const specs = patches.map((patch) => prepare(patch, vars));

  const state = new Map(); // file -> {text, original}
  for (const { file } of specs) {
    if (state.has(file)) continue;
    const buffer = await readFile(join(root, file));
    const text = buffer.toString("utf8");
    if (!Buffer.from(text, "utf8").equals(buffer)) throw new Error(`${file}: not valid UTF-8, refusing to rewrite it`);
    state.set(file, { text, original: text });
  }

  const applied = [];
  const alreadyApplied = [];
  for (const spec of specs) {
    const entry = state.get(spec.file);
    const result = applyOne(entry.text, spec);
    entry.text = result.text;
    (result.applied ? applied : alreadyApplied).push(`${spec.file}: ${spec.find}`);
  }

  for (const [file, { text, original }] of state) {
    if (text !== original) await writeFile(join(root, file), text);
  }
  return { applied, alreadyApplied };
}

const OWNER = /chu0119\//gi; // GitHub owners are case-insensitive, so any case counts as a reference
const SKILL = "chu0119/pojun-skill"; // a separate upstream project that stays linked
const MODULE = "chu0119/pojun/"; // the Go module path, github.com/chu0119/pojun/..., still named by the -X flag
const MODULE_HOST = /(?:^|[^\w./-])github\.com\/$/; // ...as a module path, not as part of a URL (https://github.com/...)

/** Is the `chu0119/` at `index` of `line` one of the two allowed ones? The exceptions are case-sensitive. */
function isAllowed(line, index) {
  const rest = line.slice(index);
  return rest.startsWith(SKILL) || (rest.startsWith(MODULE) && MODULE_HOST.test(line.slice(0, index)));
}

/**
 * Throw an UpstreamRefError listing every `file:line: text` in `files` (under `root`) that names the upstream owner
 * (`chu0119/`), except chu0119/pojun-skill and the Go module path github.com/chu0119/pojun/ . All files are read and
 * all violations are reported together. A file that is missing is an error.
 * @param {string} root
 * @param {string[]} files paths relative to root
 * @returns {Promise<void>}
 */
export async function verifyNoUpstreamRefs(root, files) {
  const violations = [];
  for (const file of files) {
    const lines = (await readFile(join(root, file), "utf8")).split(/\r?\n/);
    lines.forEach((line, i) => {
      for (const match of line.matchAll(OWNER)) {
        if (isAllowed(line, match.index)) continue;
        violations.push({ file, line: i + 1, text: line.trim() });
        break; // one entry per line
      }
    });
  }
  if (violations.length > 0) throw new UpstreamRefError(violations);
}

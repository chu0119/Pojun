// Build driver for the packed, language-selecting install.sh (Task 4): zh is install.sh verbatim; en/ja/ko are
// rewritten with collectShellFile (extract/shell.mjs) + shellEmitter (shell-emit.mjs) + rewriteFile (rewrite.mjs,
// unchanged from the web build). The four copies are packed behind the chooser (chooser.mjs) into one file that
// picks the right one at runtime. See chooser.mjs for the dispatch mechanism and docs/superpowers/specs/
// 2026-12-04-i18n-localization-design.md for the design.

import { execFile } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { loadCatalog } from "./catalog.mjs";
import { collectShellFile } from "./extract/shell.mjs";
import { loadGlossary } from "./glossary.mjs";
import { rewriteFile } from "./rewrite.mjs";
import { shellEmitter } from "./shell-emit.mjs";
import { CHOOSER_SOURCE } from "./chooser.mjs";

/** @typedef {"zh"|"en"|"ja"|"ko"} Locale */

export const LOCALES = ["zh", "en", "ja", "ko"];
// Catalog refs for installer keys (spec: "install.sh", never "web/src/install.sh").
const FILE = "install.sh";
// Fixed per language, not random: the same catalog always builds byte-identical output (Task 4 brief). A built
// copy that happens to contain a line equal to its own delimiter fails the build (pack, below) rather than
// silently picking another one, which a later rebuild could not reproduce.
const DELIMITERS = { zh: "POJUN_I18N_ZH", en: "POJUN_I18N_EN", ja: "POJUN_I18N_JA", ko: "POJUN_I18N_KO" };

const execFileP = promisify(execFile);

// The packed file's last line (see pack): nothing above it may run on its own when sourced.
const INVOCATION = 'pojun_i18n_main "$@"';

/**
 * Build the packed installer: read `installSh`, build a zh (verbatim) and a rewritten en/ja/ko copy of it, pack
 * them behind the chooser, self-check all four (bash -n, a structural re-extraction comparison, and a round-trip
 * through the actual packed bytes), then write the result to `out`.
 * `requireTranslations` (the release's guard, off by default): fail when any of en/ja/ko has no string translated
 * at all — an unseeded catalog would otherwise ship a chooser whose en/ja/ko copies are the Chinese one.
 * @param {{installSh: string, out: string, catalogPath: string, glossaryPath?: string, requireTranslations?: boolean}} a
 * @returns {Promise<{tally: Record<"en"|"ja"|"ko", import("./emit.mjs").Tally>, bytes: number}>}
 * @throws {Error} on a delimiter collision (from pack), a self-check violation (bash -n, re-extraction
 *   mismatch, or a packing round-trip mismatch), or an untranslated language under requireTranslations; nothing is
 *   written to `out` in that case
 */
export async function buildInstaller({ installSh, out, catalogPath, glossaryPath, requireTranslations = false }) {
  const source = await readFile(installSh, "utf8");
  const catalog = await loadCatalog(catalogPath);
  const glossary = glossaryPath ? await loadGlossary(glossaryPath) : { terms: [] };

  const { candidates } = collectShellFile(FILE, source);
  /** @type {Record<Locale, string>} */
  const copies = { zh: source };
  /** @type {Record<"en"|"ja"|"ko", import("./emit.mjs").Tally>} */
  const tally = {};
  for (const locale of ["en", "ja", "ko"]) {
    const emit = shellEmitter(locale, catalog, { glossary });
    copies[locale] = rewriteFile(source, candidates, emit);
    tally[locale] = emit.tally;
  }
  if (requireTranslations) {
    const untranslated = ["en", "ja", "ko"].filter((l) => tally[l].rewritten === 0);
    if (untranslated.length > 0) {
      throw new Error(
        `no install.sh string is translated for ${untranslated.join(", ")} (0 of ${candidates.length} rewritten): ` +
          `seed the catalog's installer strings before a release (i18n/README.md, "Installer build")`,
      );
    }
  }

  const packed = pack(copies); // throws on a delimiter collision, before any self-check runs
  await selfCheck(source, copies, packed);

  await mkdir(dirname(out), { recursive: true });
  await writeFile(out, packed);
  return { tally, bytes: Buffer.byteLength(packed, "utf8") };
}

/**
 * Three checks, each throwing (failing the whole build) on violation:
 *  - `bash -n` on each of the four pre-pack copies.
 *  - Re-running collectShellFile with requireHan:false on each non-zh copy finds the same number of candidates, in
 *    the same order, at the same position/quote/printfFormat as the same requireHan:false pass on the original
 *    source (only key/args may legitimately differ: a genuinely translated unit has no Han left for the default
 *    Han-gate to recognize, so both sides turn it off — the baseline must too, or an always-non-Han structural unit
 *    that is invisible under the default gate, such as a printf format string with no Chinese in it, would appear
 *    only on the rebuilt side and look like a spurious extra candidate). A mismatch means an escaping mistake
 *    shifted or merged spans. Then every byte outside those spans must equal the source's (checkRebuiltStructure):
 *    a translation may change text inside a quoted string or a heredoc line, never shell code. This is what catches
 *    a span that ends early and smuggles code out in a way that keeps the count unchanged (a newline that closes a
 *    heredoc and reopens one after the code), whatever escaping gap let it through.
 *  - Round-tripping `packed` recovers each of the four copies byte-for-byte: `packed` is sourced (its invocation
 *    line stripped first, so `pojun_i18n_main` itself never runs — only the chooser's function definitions and the
 *    four pojun_i18n_copy_<locale> functions are loaded), each copy function is then called on its own and its
 *    stdout compared against the pre-pack copy. This is the only check that exercises the actual packed bytes
 *    (heredoc quoting, the delimiter, the trailing-newline handling in `pack`) rather than the pre-pack strings;
 *    the other two checks above never look at `packed` at all.
 * @param {string} source
 * @param {Record<Locale, string>} copies
 * @param {string} packed
 */
async function selfCheck(source, copies, packed) {
  const dir = await mkdtemp(join(tmpdir(), "pojun-installer-check-"));
  try {
    for (const locale of LOCALES) {
      const file = join(dir, `${locale}.sh`);
      await writeFile(file, copies[locale]);
      try {
        await execFileP("bash", ["-n", file]);
      } catch (err) {
        throw new Error(`built ${locale} copy fails "bash -n": ${err.stderr?.trim() || err.message}`);
      }
    }

    for (const locale of ["en", "ja", "ko"]) checkRebuiltStructure(source, copies[locale], locale);

    for (const locale of LOCALES) {
      const extracted = await extractCopy(packed, locale);
      if (extracted !== copies[locale]) {
        throw new Error(`built ${locale} copy does not round-trip through packing byte-for-byte (packing introduced a discrepancy)`);
      }
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/**
 * The re-extraction check of selfCheck, for one rebuilt copy: see selfCheck's doc. Exported so a test can feed it a
 * hand-made copy that no emitter would produce (the emitter refuses what it can, so this is the net behind it).
 * @param {string} source
 * @param {string} copy
 * @param {"en"|"ja"|"ko"} locale
 * @throws {Error} on a violation
 */
export function checkRebuiltStructure(source, copy, locale) {
  const baseline = collectShellFile(FILE, source, { requireHan: false }).candidates;
  const rebuilt = collectShellFile(FILE, copy, { requireHan: false }).candidates;
  if (rebuilt.length !== baseline.length) {
    throw new Error(
      `built ${locale} copy: re-extraction found ${rebuilt.length} candidate(s), expected ${baseline.length} ` +
        `(an escaping mistake likely shifted or merged spans)`,
    );
  }
  for (let i = 0; i < baseline.length; i++) {
    const a = baseline[i];
    const b = rebuilt[i];
    if (a.position !== b.position || a.quote !== b.quote || a.printfFormat !== b.printfFormat) {
      throw new Error(
        `built ${locale} copy: candidate ${i} (${a.file}:${a.line} in install.sh) does not match after rebuild ` +
          `(position/quote/printfFormat changed: an escaping mistake likely shifted or merged spans)`,
      );
    }
  }
  // Gap i is the text before span i (gap n: after the last span). Each must be byte-identical on both sides.
  let from = 0;
  let fromRebuilt = 0;
  for (let i = 0; i <= baseline.length; i++) {
    const to = i < baseline.length ? baseline[i].start : source.length;
    const toRebuilt = i < rebuilt.length ? rebuilt[i].start : copy.length;
    if (source.slice(from, to) !== copy.slice(fromRebuilt, toRebuilt)) {
      const where = i < baseline.length ? `before candidate ${i} (install.sh:${baseline[i].line})` : "after the last candidate";
      throw new Error(`built ${locale} copy differs from install.sh outside the candidate spans, ${where}: a translation changed shell code`);
    }
    if (i < baseline.length) {
      from = baseline[i].end;
      fromRebuilt = rebuilt[i].end;
    }
  }
}

/**
 * Extract one locale's copy back out of `packed` (its stdout verbatim), by sourcing it with its invocation line
 * (INVOCATION) stripped first — so `pojun_i18n_main` itself never runs (no tty prompt, no mktemp, no exec) — and
 * then calling `pojun_i18n_copy_<locale>` directly. Exported alongside `pack` so a test can assert the round trip
 * against `pack`'s actual output directly, the same mechanism selfCheck uses.
 * @param {string} packed
 * @param {Locale} locale
 * @returns {Promise<string>}
 * @throws {Error} if `packed` does not end with the expected invocation line
 */
export async function extractCopy(packed, locale) {
  const suffix = `\n${INVOCATION}\n`;
  if (!packed.endsWith(suffix)) throw new Error("packed installer does not end with the expected invocation line");
  const noInvocation = packed.slice(0, -suffix.length);

  const dir = await mkdtemp(join(tmpdir(), "pojun-installer-extract-"));
  try {
    const file = join(dir, "no-invocation.sh");
    await writeFile(file, noInvocation);
    const { stdout } = await execFileP("bash", ["-c", `. "$1" && pojun_i18n_copy_${locale}`, "bash", file], {
      maxBuffer: 16 * 1024 * 1024,
    });
    return stdout;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/**
 * Pack the chooser and the four copies into one file: the chooser source, then one `pojun_i18n_copy_<locale>() {
 * cat <<'DELIM' ... DELIM }` function per language (fixed delimiters, so the same input always builds
 * byte-identical output), then the single invocation line (INVOCATION), which must be last so nothing runs before
 * every copy function is defined. A function body, not a `$(cat <<'DELIM' ...)` command-substitution assignment
 * (see chooser.mjs): bash 3.2's `$(...)` scanner misparses a bare case-pattern `)` even inside a quoted heredoc
 * once that heredoc sits inside a command substitution, and install.sh is full of `case` statements.
 *
 * A text's own trailing `\n`, if any, is stripped before it is interpolated: the heredoc already terminates its
 * last body line with a newline (every heredoc body line ends in one, including the one right before the closing
 * delimiter), so keeping the text's own trailing `\n` as well would round-trip as one extra blank line for any
 * text that already ends in `\n` — which install.sh (and so every one of the four real copies) always does.
 * @param {Record<Locale, string>} copies
 * @returns {string}
 * @throws {Error} if a copy contains a line equal to its own delimiter
 */
export function pack(copies) {
  const parts = [CHOOSER_SOURCE.trimEnd(), ""];
  for (const locale of LOCALES) {
    const text = copies[locale];
    const delimiter = DELIMITERS[locale];
    if (text.split("\n").includes(delimiter)) {
      throw new Error(`cannot pack the ${locale} copy: it has a line equal to its own heredoc delimiter (${delimiter})`);
    }
    const body = text.endsWith("\n") ? text.slice(0, -1) : text;
    parts.push(`pojun_i18n_copy_${locale}() {\ncat <<'${delimiter}'\n${body}\n${delimiter}\n}`);
  }
  parts.push(INVOCATION);
  return `${parts.join("\n")}\n`;
}

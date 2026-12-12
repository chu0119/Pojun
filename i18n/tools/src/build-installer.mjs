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

/**
 * Build the packed installer: read `installSh`, build a zh (verbatim) and a rewritten en/ja/ko copy of it, self-check
 * all four (bash -n, a structural re-extraction comparison, and zh byte-equality), then pack them behind the chooser
 * and write the result to `out`.
 * @param {{installSh: string, out: string, catalogPath: string, glossaryPath?: string}} a
 * @returns {Promise<{tally: Record<"en"|"ja"|"ko", import("./emit.mjs").Tally>, bytes: number}>}
 * @throws {Error} on a self-check violation (bash -n, re-extraction mismatch, or zh divergence) or a delimiter
 *   collision; nothing is written to `out` in that case
 */
export async function buildInstaller({ installSh, out, catalogPath, glossaryPath }) {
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

  await selfCheck(source, copies);

  const packed = pack(copies);
  await mkdir(dirname(out), { recursive: true });
  await writeFile(out, packed);
  return { tally, bytes: Buffer.byteLength(packed, "utf8") };
}

/**
 * Three checks, each throwing (failing the whole build) on violation:
 *  - `bash -n` on each of the four copies.
 *  - Re-running collectShellFile with requireHan:false on each non-zh copy finds the same number of candidates, in
 *    the same order, at the same position/quote/printfFormat as the same requireHan:false pass on the original
 *    source (only key/args may legitimately differ: a genuinely translated unit has no Han left for the default
 *    Han-gate to recognize, so both sides turn it off — the baseline must too, or an always-non-Han structural unit
 *    that is invisible under the default gate, such as a printf format string with no Chinese in it, would appear
 *    only on the rebuilt side and look like a spurious extra candidate). A mismatch means an escaping mistake
 *    shifted or merged spans.
 *  - The zh copy equals `source` byte-for-byte (zh never goes through rewriteFile; this is a defensive pin).
 * @param {string} source
 * @param {Record<Locale, string>} copies
 */
async function selfCheck(source, copies) {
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
  } finally {
    await rm(dir, { recursive: true, force: true });
  }

  if (copies.zh !== source) throw new Error("built zh copy differs from install.sh byte-for-byte: zh must never be rewritten");

  const baseline = collectShellFile(FILE, source, { requireHan: false }).candidates;
  for (const locale of ["en", "ja", "ko"]) {
    const rebuilt = collectShellFile(FILE, copies[locale], { requireHan: false }).candidates;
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
  }
}

/**
 * Pack the chooser and the four copies into one file: the chooser source, then one `pojun_i18n_copy_<locale>() {
 * cat <<'DELIM' ... DELIM }` function per language (fixed delimiters, so the same input always builds
 * byte-identical output), then the single invocation line, which must be last so nothing runs before every copy
 * function is defined. A function body, not a `$(cat <<'DELIM' ...)` command-substitution assignment (see
 * chooser.mjs): bash 3.2's `$(...)` scanner misparses a bare case-pattern `)` even inside a quoted heredoc once
 * that heredoc sits inside a command substitution, and install.sh is full of `case` statements.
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
    parts.push(`pojun_i18n_copy_${locale}() {\ncat <<'${delimiter}'\n${text}\n${delimiter}\n}`);
  }
  parts.push('pojun_i18n_main "$@"');
  return `${parts.join("\n")}\n`;
}

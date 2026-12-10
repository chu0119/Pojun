// Per-locale build orchestrator (Task 12): one static export of the web UI per locale.
//
// The real web/ is never written. One disposable work dir holds a pristine snapshot of web/ (without node_modules
// and build artefacts) and a build copy, whose node_modules is a clone / hard-link copy of the real one (a symlink
// fails under Turbopack: it refuses files outside turbopack.root). Locales are built one after another in that copy:
//
//   restore the copy from the snapshot -> rewrite src (not zh) -> touchpoints (layout, sidebar brand) ->
//   pin a content-derived build id -> `NEXT_EXPORT=1 npx --no-install next build` (it also type-checks) ->
//   brand-neutral check -> <outDir>/<locale>
//
// After two or more locales, every path under _next/static that two locale dirs share must have the same bytes: the
// Go server serves those paths for every locale without Vary and with an immutable cache.

import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { cp, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { loadCatalog } from "./catalog.mjs";
import { collectProject } from "./extract/collect.mjs";
import { loadGlossary } from "./glossary.mjs";
import { inlineEmitter, rewriteFile } from "./rewrite.mjs";
import { applyBrandName, applyBuildIdPin, applyTouchpoints } from "./touchpoints.mjs";

/** @typedef {"zh"|"en"|"ja"|"ko"} Locale */
/** @typedef {(cmd: string, args: string[], opts: {cwd: string, env: NodeJS.ProcessEnv}) => Promise<void>} Run */
/** @typedef {{tally: import("./emit.mjs").Tally | null, files: number, outDir: string}} LocaleResult */

export const LOCALES = ["zh", "en", "ja", "ko"];

// Top-level entries of web/ that are never copied: dependencies (cloned separately) and build artefacts.
const NOT_COPIED = new Set(["node_modules", ".next", "out", "tsconfig.tsbuildinfo"]);
const OUTPUT_TAIL_LINES = 40;
// Never handed to `next build`: CI runs it in a job that holds these (least privilege). I18N_LLM_API_KEY is the
// translator's key; the ANTHROPIC_* names are kept as defence in depth (the old key name, and the variables the
// Anthropic SDK reads by itself).
const SECRET_ENV = ["I18N_LLM_API_KEY", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL", "GITHUB_TOKEN", "GH_TOKEN"];
const execFileP = promisify(execFile);

/**
 * Build one static export per locale into `<outDir>/<locale>`, replacing what was there.
 * @param {{webDir: string, outDir: string, locales: Locale[], catalogPath: string, glossaryPath?: string, run?: Run,
 *   workDir?: string, keepWork?: boolean}} a `workDir`: where the work dir is created (default the OS temp dir);
 *   `keepWork`: do not delete it at the end (its path is in the result, and in the error on failure)
 * @returns {Promise<{locales: Record<string, LocaleResult>, workDir: string}>} per locale, in build order: the
 *   emitter's tally (null for zh, which is never rewritten), how many source files the rewrite changed, and where
 *   the export was copied
 * @throws {Error} before anything is written, when outDir is webDir or inside it (web/out too), when webDir is inside
 *   <outDir>/<locale> of a requested locale (paths compared after realpath), or when webDir has a symlink outside
 *   node_modules, .next and out
 */
export async function buildLocales({ webDir, outDir, locales, catalogPath, glossaryPath, run = defaultRun, workDir, keepWork = false }) {
  checkLocales(locales);
  const web = await realpath(resolve(webDir));
  const out = resolve(outDir); // reported as given; the overlap check uses its real path
  checkOverlap(web, await realpathLoose(out), locales);
  await assertNoSymlinks(web);
  const catalog = await loadCatalog(catalogPath).catch((err) => {
    throw new Error(`catalog ${catalogPath}: ${err.message}`, { cause: err });
  });
  const glossary = glossaryPath ? await loadGlossary(glossaryPath) : { terms: [] };

  // realpath: on macOS the temp dir is reached through the /var -> /private/var symlink, and Next resolves
  // turbopack.root from the config's real path; a cwd on the other spelling would look like "outside the root".
  const work = await realpath(await mkdtemp(join(workDir ?? tmpdir(), "pojun-i18n-")));
  const pristine = join(work, "pristine");
  const copy = join(work, "web");
  /** @type {Record<string, LocaleResult>} */
  const results = {};
  try {
    await copyFiltered(web, pristine);
    await mkdir(copy);
    if (await exists(join(web, "node_modules"))) await cloneTree(join(web, "node_modules"), join(copy, "node_modules"));
    const originalConfig = await readFile(join(pristine, "next.config.mjs"));
    // The spans point into the pristine sources, and every locale starts from them: collect once. Same file selection
    // (ignore list) as the `collect` command, so the catalog and the build agree on what is translatable.
    const byFile = groupByFile((await collectProject(join(pristine, "src"))).candidates);

    for (const locale of locales) {
      await restore(pristine, copy);
      let tally = null;
      let files = 0;
      if (locale !== "zh") {
        const emit = inlineEmitter(locale, catalog, { glossary });
        for (const [file, candidates] of byFile) {
          const path = join(copy, "src", file);
          const source = await readFile(path, "utf8");
          const rewritten = rewriteFile(source, candidates, emit);
          if (rewritten === source) continue;
          await writeFile(path, rewritten);
          files++;
        }
        tally = emit.tally;
      }
      await applyTouchpoints(copy, locale);
      await applyBrandName(copy, locale); // a no-op for zh
      await applyBuildIdPin(copy, await buildId(locale, copy, originalConfig));
      await run("npx", ["--no-install", "next", "build"], { cwd: copy, env: buildEnv() });
      await assertBrandNeutral(join(copy, "out"));

      const dest = join(out, locale);
      await rm(dest, { recursive: true, force: true }); // nothing from an earlier run may survive
      await mkdir(out, { recursive: true });
      await cp(join(copy, "out"), dest, { recursive: true, verbatimSymlinks: true });
      results[locale] = { tally, files, outDir: dest };
    }
    if (locales.length >= 2) await assertStaticConsistency(out, locales);
  } catch (err) {
    if (keepWork && err instanceof Error) err.message += ` (work dir kept: ${work})`;
    throw err;
  } finally {
    if (!keepWork) await rm(work, { recursive: true, force: true });
  }
  return { locales: results, workDir: work };
}

function checkLocales(locales) {
  if (!Array.isArray(locales) || locales.length === 0) throw new Error("no locales to build: expected some of zh, en, ja, ko");
  const bad = locales.find((l) => !LOCALES.includes(l));
  if (bad !== undefined) throw new Error(`unsupported locale ${JSON.stringify(bad)}: expected zh, en, ja or ko`);
  const dup = locales.find((l, i) => locales.indexOf(l) !== i);
  if (dup !== undefined) throw new Error(`locale ${JSON.stringify(dup)} is listed twice`);
}

/** process.env without SECRET_ENV, plus the static-export switches. */
function buildEnv() {
  const env = { ...process.env, NEXT_EXPORT: "1", NEXT_TELEMETRY_DISABLED: "1" };
  for (const name of SECRET_ENV) delete env[name];
  return env;
}

/** The real path of `path`, whose tail may not exist yet: the deepest existing ancestor is resolved. */
async function realpathLoose(path) {
  const rest = [];
  for (let at = resolve(path); ; at = dirname(at)) {
    try {
      return join(await realpath(at), ...rest.reverse());
    } catch (err) {
      if (err.code !== "ENOENT" || dirname(at) === at) throw err;
      rest.push(basename(at));
    }
  }
}

/** `child` is `parent` or lies under it (both real, absolute paths). */
function within(child, parent) {
  const rel = relative(parent, child);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/**
 * Refuse outputs that overlap the real web/: replacing <out>/<locale> would delete a webDir inside it, and an outDir
 * inside webDir (web/out included) would write into the real tree. Both paths are real paths, so a symlinked
 * spelling cannot slip past.
 */
function checkOverlap(web, out, locales) {
  if (within(out, web)) throw new Error(`refusing to build: output dir ${out} is the web dir ${web} or inside it`);
  for (const locale of locales) {
    const dest = join(out, locale);
    if (within(web, dest)) throw new Error(`refusing to build: web dir ${web} is inside ${dest}, which the ${locale} build replaces (output dir ${out})`);
  }
}

/**
 * Refuse a web/ that holds any symlink in the part that is copied (everything but NOT_COPIED at the top): the copy
 * would keep the link, and rewriting the copy would then write through it, outside the work dir.
 */
async function assertNoSymlinks(web) {
  const found = [];
  const walk = async (dir, top) => {
    for (const e of await readdir(dir, { withFileTypes: true })) {
      if (top && NOT_COPIED.has(e.name)) continue;
      const path = join(dir, e.name);
      if (e.isSymbolicLink()) found.push(path);
      else if (e.isDirectory()) await walk(path, false);
    }
  };
  await walk(web, true);
  if (found.length > 0) {
    throw new Error(`refusing to build: web dir ${web} has ${found.length} symlink(s) outside node_modules, .next and out; the build would write through them:\n${found.map((p) => `  - ${p}`).join("\n")}`);
  }
}

/** @returns {Map<string, import("./extract/collect.mjs").Candidate[]>} */
function groupByFile(candidates) {
  const byFile = new Map();
  for (const c of candidates) byFile.set(c.file, [...(byFile.get(c.file) ?? []), c]);
  return byFile;
}

const exists = (path) => stat(path).then(
  () => true,
  (err) => (err.code === "ENOENT" ? false : Promise.reject(err)),
);

/** Copy `from` to `to` without the top-level entries in NOT_COPIED (a nested `out/` under src is copied). */
async function copyFiltered(from, to) {
  await mkdir(to, { recursive: true });
  for (const name of await readdir(from)) {
    if (!NOT_COPIED.has(name)) await cp(join(from, name), join(to, name), { recursive: true, verbatimSymlinks: true });
  }
}

/** Empty the copy except node_modules (so .next, out, tsbuildinfo and Next's own edits go too), then refill it. */
async function restore(pristine, copy) {
  for (const name of await readdir(copy)) {
    if (name !== "node_modules") await rm(join(copy, name), { recursive: true, force: true });
  }
  await copyFiltered(pristine, copy);
}

/**
 * node_modules as an APFS clone (macOS `cp -Rc`) or hard links (Linux `cp -al`): fast, and Next has been measured not
 * to write into it (spike §2.6). Falls back to a full copy. Never a symlink.
 */
async function cloneTree(from, to) {
  const fast = { darwin: ["-Rc", from, to], linux: ["-al", from, to] }[process.platform];
  if (fast) {
    try {
      await execFileP("cp", fast, { maxBuffer: 16 * 1024 * 1024 });
      return;
    } catch {
      await rm(to, { recursive: true, force: true }); // e.g. a file system without clones: copy instead
    }
  }
  await cp(from, to, { recursive: true, verbatimSymlinks: true });
}

/**
 * `i18n-<locale>-<16 hex>`: sha256 over the locale, every file of the copy's src/ (after rewrite and touchpoints) by
 * sorted relative path, package-lock.json and the original next.config.mjs. Same input, same id; any change to them,
 * a new id. Each piece is framed as name NUL length NUL bytes, so no two inputs can run together.
 */
async function buildId(locale, copy, originalConfig) {
  const h = createHash("sha256");
  const frame = (name, bytes) => {
    h.update(`${name}\0${bytes.length}\0`);
    h.update(bytes);
  };
  frame("locale", Buffer.from(locale));
  for (const rel of await listFiles(join(copy, "src"))) frame(`src/${rel}`, await readFile(join(copy, "src", rel)));
  frame("package-lock.json", await readFile(join(copy, "package-lock.json")));
  frame("next.config.mjs", originalConfig);
  return `i18n-${locale}-${h.digest("hex").slice(0, 16)}`;
}

/** Relative posix paths of every file under `root`, sorted by code unit. */
async function listFiles(root) {
  const found = [];
  const walk = async (prefix) => {
    for (const e of await readdir(join(root, prefix), { withFileTypes: true })) {
      if (e.isDirectory()) await walk(`${prefix}${e.name}/`);
      else found.push(prefix + e.name);
    }
  };
  await walk("");
  return found.sort();
}

/**
 * The default `run`: spawn, keep the output, resolve on exit code 0. Otherwise reject with the exit code (or signal)
 * and the last OUTPUT_TAIL_LINES lines of stdout and stderr.
 * @type {Run}
 */
export function defaultRun(cmd, args, { cwd, env }) {
  const what = `${cmd} ${args.join(" ")}`;
  return new Promise((resolveRun, reject) => {
    const child = spawn(cmd, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    const keep = (chunk) => {
      output = (output + chunk).slice(-256 * 1024);
    };
    for (const stream of [child.stdout, child.stderr]) {
      stream.setEncoding("utf8");
      stream.on("data", keep);
    }
    child.on("error", (err) => reject(new Error(`${what} (in ${cwd}): ${err.message}`, { cause: err })));
    child.on("close", (code, signal) => {
      if (code === 0) return resolveRun();
      const lines = output.replace(/\s+$/, "").split(/\r?\n/).slice(-OUTPUT_TAIL_LINES);
      reject(new Error(`${what} (in ${cwd}) failed with ${signal ? `signal ${signal}` : `exit code ${code}`}; last ${lines.length} lines of output:\n${lines.join("\n")}`));
    });
  });
}

// ---- checks ------------------------------------------------------------------------------------

const BRANDS = ["POJUN", "破军", "破軍"]; // case-sensitive, like the CI grep; 破軍 is the ja / zh-Hant form
const ICO_MAGIC = Buffer.from([0, 0, 1, 0]);
const LOGO_REF = Buffer.from("/logo.png");
const BINARY_SNIFF = 32 * 1024;

/**
 * The CI step "Assert exported assets are brand-neutral" for one export: brand images are not at the root, only the
 * neutral icon.svg / favicon.ico are (and are small, and favicon.ico is an ICO), no html outside _next/ names the
 * product, no text file points at /logo.png, and the hashed logo copy is in _next/static/media. Every offender is
 * collected; one error lists them all.
 * @param {string} distDir
 * @returns {Promise<void>}
 */
export async function assertBrandNeutral(distDir) {
  const problems = [];
  const size = (name) => stat(join(distDir, name)).then(
    (s) => s.size,
    (err) => (err.code === "ENOENT" ? null : Promise.reject(err)),
  );

  for (const name of ["logo.png", "logo.svg", "logo-mono.svg", "icon.png"]) {
    if ((await size(name)) !== null) problems.push(`${name} must not exist at the root`);
  }
  const iconSize = await size("icon.svg");
  if (iconSize === null) problems.push("icon.svg is missing");
  else if (iconSize >= 4096) problems.push(`icon.svg is ${iconSize} bytes, expected under 4096`);
  const faviconSize = await size("favicon.ico");
  if (faviconSize === null) problems.push("favicon.ico is missing");
  else {
    if (faviconSize >= 20000) problems.push(`favicon.ico is ${faviconSize} bytes, expected under 20000`);
    const head = (await readFile(join(distDir, "favicon.ico"))).subarray(0, 4);
    if (!head.equals(ICO_MAGIC)) problems.push(`favicon.ico is not an ICO file (starts with ${head.toString("hex") || "nothing"}, expected 00000100)`);
  }
  const media = await readdir(join(distDir, "_next/static/media")).catch((err) => (err.code === "ENOENT" ? [] : Promise.reject(err)));
  if (!media.some((name) => /logo/i.test(name))) problems.push("_next/static/media has no file named like logo (the hashed logo is expected there)");

  for (const rel of await listFiles(distDir)) {
    const bytes = await readFile(join(distDir, rel));
    if (rel.endsWith(".html") && !rel.split("/").includes("_next")) {
      const text = bytes.toString("utf8");
      for (const brand of BRANDS) if (text.includes(brand)) problems.push(`${rel} contains ${brand}`);
    }
    const binary = bytes.subarray(0, BINARY_SNIFF).includes(0); // grep -I
    if (!binary && bytes.includes(LOGO_REF)) problems.push(`${rel} references /logo.png`);
  }

  if (problems.length > 0) throw new Error(`export ${distDir} is not brand-neutral (${problems.length} problem(s)):\n${problems.map((p) => `  - ${p}`).join("\n")}`);
}

const MAX_LISTED = 20;

/**
 * Every path under `_next/static/` that two or more of `<outDir>/<locale>` have must have the same bytes in all of
 * them: the server serves _next/static/** for every locale without Vary. A path only one locale has is fine.
 * Files are compared by size, then by a streamed sha256.
 * @param {string} outDir
 * @param {string[]} locales
 * @returns {Promise<void>}
 */
export async function assertStaticConsistency(outDir, locales) {
  /** @type {Map<string, string[]>} path -> locales that have it */
  const owners = new Map();
  for (const locale of locales) {
    const files = await listFiles(join(outDir, locale, "_next/static")).catch((err) => (err.code === "ENOENT" ? [] : Promise.reject(err)));
    for (const rel of files) owners.set(rel, [...(owners.get(rel) ?? []), locale]);
  }
  const offenders = [];
  for (const rel of [...owners.keys()].sort()) {
    const locs = owners.get(rel);
    if (locs.length < 2) continue;
    const paths = locs.map((l) => join(outDir, l, "_next/static", rel));
    const sizes = await Promise.all(paths.map(async (p) => (await stat(p)).size));
    const same = sizes.every((s) => s === sizes[0]) && new Set(await Promise.all(paths.map(hashFile))).size === 1;
    if (!same) offenders.push(`_next/static/${rel} (${locs.join(", ")})`);
  }
  if (offenders.length === 0) return;
  const listed = offenders.slice(0, MAX_LISTED).map((o) => `  - ${o}`);
  if (offenders.length > MAX_LISTED) listed.push(`  ... and ${offenders.length - MAX_LISTED} more`);
  throw new Error(
    `${offenders.length} path(s) under _next/static differ between locales in ${outDir}; the server shares these paths across locales, so they must be identical:\n${listed.join("\n")}`,
  );
}

function hashFile(path) {
  return new Promise((resolveHash, reject) => {
    const h = createHash("sha256");
    createReadStream(path)
      .on("data", (chunk) => h.update(chunk))
      .on("error", reject)
      .on("end", () => resolveHash(h.digest("hex")));
  });
}

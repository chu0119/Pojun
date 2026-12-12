// Command line entry: `node src/cli.mjs <command> [options]`. A new command is one more entry in COMMANDS.
// Errors end as one line on stderr: exit 2 for a usage mistake, exit 1 for anything that failed while running.

import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { LOCALES, buildLocales } from "./build-locales.mjs";
import { buildInstaller } from "./build-installer.mjs";
import { collectProject } from "./extract/collect.mjs";
import { collectShellFile } from "./extract/shell.mjs";
import { formatSummary, summarize } from "./extract/census.mjs";
import { loadCatalog, saveCatalog } from "./catalog.mjs";
import { loadGlossary } from "./glossary.mjs";
import { DEFAULT_MODEL, checkBaseUrl, createLlmClient, parseUsdPerMtok, ratesFor } from "./llm-client.mjs";
import { REPO_PATTERN, applyPatches, verifyNoUpstreamRefs } from "./patches.mjs";
import { PATCHES, VERIFY_FILES } from "../patches/index.mjs";
import { deriveReport, renderPrBody } from "./report.mjs";
import { humanEditedKeys, syncOnce } from "./sync.mjs";
import {
  DEFAULT_BATCH_SIZE,
  LANGS,
  STALE_KEEP_RELEASES,
  estimateRun,
  formatEstimate,
  formatProgress,
  formatReport,
  registerAndPlan,
  runTranslation,
} from "./translate.mjs";

class UsageError extends Error {}

/**
 * name -> {usage, required, optional, boolean, run}. `required` / `optional` are the names (without `--`) of options
 * that take a value; `boolean` those that do not; `run` gets an object of the values given (true for a boolean).
 */
const COMMANDS = {
  collect: {
    usage: "collect --root <dir> --out <file> [--install-sh <file>]",
    required: ["root", "out"],
    optional: ["install-sh"],
    run: collect,
  },
  translate: {
    usage:
      "translate --collect <collect.json> [--catalog <file>] [--glossary <file>] [--langs en,ja,ko] [--batch-size N] [--status-file <json>] [--dry-run]",
    required: ["collect"],
    optional: ["catalog", "glossary", "langs", "batch-size", "status-file"],
    boolean: ["dry-run"],
    run: translate,
  },
  "build-locales": {
    usage: "build-locales --web <dir> --out <dir> --locales zh,en,ja,ko [--catalog <file>] [--glossary <file>] [--keep-work]",
    required: ["web", "out", "locales"],
    optional: ["catalog", "glossary"],
    boolean: ["keep-work"],
    run: buildLocalesCommand,
  },
  "build-installer": {
    usage: "build-installer --install-sh <file> --out <file> [--catalog <file>] [--glossary <file>] [--require-translations]",
    required: ["install-sh", "out"],
    optional: ["catalog", "glossary"],
    boolean: ["require-translations"],
    run: buildInstallerCommand,
  },
  "apply-patches": {
    usage: "apply-patches --root <dir> --repo <owner/name>",
    required: ["root", "repo"],
    run: applyPatchesCommand,
  },
  "verify-refs": {
    usage: "verify-refs --root <dir>",
    required: ["root"],
    run: verifyRefsCommand,
  },
  sync: {
    usage: 'sync --repo-dir <dir> --upstream-url <url> --bot-author "Name <email>"',
    required: ["repo-dir", "upstream-url", "bot-author"],
    run: syncCommand,
  },
  "lock-human-edits": {
    usage: 'lock-human-edits --repo-dir <dir> --base <ref> --branch <ref> --bot-author "Name <email>" [--catalog <file>]',
    required: ["repo-dir", "base", "branch", "bot-author"],
    optional: ["catalog"],
    run: lockHumanEditsCommand,
  },
  report: {
    usage:
      "report --tag <vX.Y.Z> --catalog <file> --base-catalog <file> --collect <collect.json> --out <file> [--gate-file <json>] [--size-delta <text>] [--translation-complete true|false]",
    required: ["tag", "catalog", "base-catalog", "collect", "out"],
    optional: ["gate-file", "size-delta", "translation-complete"],
    run: reportCommand,
  },
};

// Defaults are relative to the tools directory (i18n/tools): ../catalog.jsonl, ../glossary.yml, ../UPSTREAM.
const DEFAULT_CATALOG = fileURLToPath(new URL("../../catalog.jsonl", import.meta.url));
const DEFAULT_GLOSSARY = fileURLToPath(new URL("../../glossary.yml", import.meta.url));
const UPSTREAM = fileURLToPath(new URL("../../UPSTREAM", import.meta.url));
// Catalog refs are repository paths (spec 7.1). `collect` reports paths relative to its --root, which is web/src.
const REF_PREFIX = "web/src/";

/**
 * Scan a source tree, write `{candidates, skipped}` as JSON, print the census and what the display-only list did (the
 * count of applied entries and void ones, then one line per void entry; collect.json does not carry them).
 * With --install-sh, also scan that file for shell-sourced strings (collectShellFile) and merge its candidates/
 * skipped in; they carry file: "install.sh" (repository-root-relative), never the web tree's relative paths.
 */
async function collect({ root, out, "install-sh": installerPath }) {
  const { candidates, skipped, files, overrides } = await collectProject(resolve(root));
  let allCandidates = candidates;
  let allSkipped = skipped;
  let installer;
  if (installerPath !== undefined) {
    const source = await readFile(resolve(installerPath), "utf8");
    installer = collectShellFile("install.sh", source);
    allCandidates = [...candidates, ...installer.candidates];
    allSkipped = [...skipped, ...installer.skipped];
  }
  await mkdir(dirname(resolve(out)), { recursive: true });
  await writeFile(out, `${JSON.stringify({ candidates: allCandidates, skipped: allSkipped }, null, 2)}\n`);
  console.log(`files scanned: ${files.length}`);
  console.log(formatSummary(summarize({ candidates, skipped })));
  console.log(`display-only overrides: ${overrides.applied} applied, ${overrides.voided.length} void`);
  for (const v of overrides.voided) console.log(`  void: ${v.file} ${v.text} (${v.reason})`);
  if (installerPath !== undefined) console.log(`installer: ${installer.candidates.length} candidate(s), ${installer.skipped.length} skipped`);
  console.log(`wrote ${out}`);
}

/**
 * `--name value` and `--name=value`; a boolean option is `--name` alone. Anything else, an unknown name, or a missing
 * required name is a UsageError.
 */
function parseFlags(args, { required = [], optional = [], boolean = [] }) {
  const allowed = new Set([...required, ...optional, ...boolean]);
  const flags = {};
  for (let i = 0; i < args.length; i++) {
    const m = /^--([^=]+)(?:=(.*))?$/s.exec(args[i]);
    if (!m) throw new UsageError(`unexpected argument "${args[i]}"`);
    const [, name, inline] = m;
    if (!allowed.has(name)) throw new UsageError(`unknown option --${name}`);
    if (boolean.includes(name)) {
      if (inline !== undefined) throw new UsageError(`--${name} takes no value`);
      flags[name] = true;
      continue;
    }
    const value = inline ?? args[++i];
    if (!value || (inline === undefined && value.startsWith("--"))) throw new UsageError(`--${name} needs a value`);
    flags[name] = value;
  }
  for (const name of required) if (flags[name] === undefined) throw new UsageError(`missing required option --${name}`);
  return flags;
}

/** `en,ja,ko` -> ["en","ja","ko"], each supported, duplicates dropped. */
function parseLangs(raw = LANGS.join(",")) {
  const langs = [...new Set(raw.split(",").map((l) => l.trim()))];
  const bad = langs.find((l) => !LANGS.includes(l));
  if (bad !== undefined) throw new UsageError(`unsupported language ${JSON.stringify(bad)} in --langs: expected ${LANGS.join(", ")}`);
  return langs;
}

function parseBatchSize(raw) {
  if (raw === undefined) return DEFAULT_BATCH_SIZE;
  if (!/^\d+$/.test(raw) || Number(raw) < 1) throw new UsageError("--batch-size must be a positive integer");
  return Number(raw);
}

/** The per-run spend cap. It has no default, and an invalid value is never echoed. */
function parseCap(raw) {
  if (raw === undefined || raw === "") throw new UsageError("I18N_MAX_USD_PER_RUN is not set: a real run needs a spend cap in US dollars, for example 5");
  if (!/^\d+(?:\.\d+)?$/.test(raw) || !(Number(raw) > 0)) {
    throw new UsageError("I18N_MAX_USD_PER_RUN must be a positive decimal number of US dollars, for example 5 or 0.50");
  }
  return Number(raw);
}

/** An environment variable, with "" (how GitHub passes an unset repository variable) read as unset. */
const envValue = (/** @type {string} */ name) => (process.env[name] === "" ? undefined : process.env[name]);

/**
 * The per-run request cap: a positive whole number, or undefined (no limit). Optional, except for a flat-rate run
 * (`required`), where it is the only bound. Never echoed.
 */
function parseMaxRequests(raw, required = false) {
  if (raw === undefined) {
    if (!required) return undefined;
    throw new UsageError(
      "I18N_MAX_REQUESTS_PER_RUN is not set: without prices (flat-rate plan) it is the only bound on a run, so a real run needs it; set a positive whole number of requests, for example 3 for a first small run (a high value effectively disables it)",
    );
  }
  if (!/^[1-9]\d*$/.test(raw) || !Number.isSafeInteger(Number(raw))) {
    throw new UsageError(
      `I18N_MAX_REQUESTS_PER_RUN must be a positive whole number of requests, for example 3, ${required ? "and is required without prices (flat-rate plan)" : "or unset for no request limit"}`,
    );
  }
  return Number(raw);
}

/**
 * Which LLM to use, from the environment (see i18n/README.md, "LLM provider"). I18N_LLM_PROFILE is anthropic (the
 * default) or compat. Both profiles pin their host in code (llm-client.mjs sdkOptions) and ignore the ambient
 * ANTHROPIC_* URL and credential variables. anthropic refuses I18N_LLM_BASE_URL and the price variables, so no
 * variable of ours can send its key to another host or change what a request costs; I18N_MODEL defaults to
 * claude-sonnet-5-5 and must be in PRICES. compat needs I18N_LLM_BASE_URL (https), I18N_MODEL and both prices, or
 * neither: flat-rate (a subscription plan), where nothing is counted in dollars, so
 * I18N_MAX_USD_PER_RUN is refused (it could not be enforced; dry run included) and a real run needs
 * I18N_MAX_REQUESTS_PER_RUN instead (translate). Exactly one price is refused. No value is echoed.
 * @returns {{profile: "anthropic" | "compat", model: string, baseUrl?: string, prices?: {input: string, output: string}, rates: import("./llm-client.mjs").Rates}}
 */
function llmConfig() {
  const profile = envValue("I18N_LLM_PROFILE") ?? "anthropic";
  if (profile !== "anthropic" && profile !== "compat") {
    throw new UsageError('I18N_LLM_PROFILE must be "anthropic" (the default, Anthropic\'s API) or "compat" (an Anthropic-compatible endpoint); set one of them or leave it unset');
  }
  const baseUrl = envValue("I18N_LLM_BASE_URL");
  const priceNames = { input: "I18N_PRICE_INPUT_PER_MTOK", output: "I18N_PRICE_OUTPUT_PER_MTOK" };
  if (profile === "anthropic") {
    if (baseUrl !== undefined) {
      throw new UsageError("I18N_LLM_BASE_URL is set but I18N_LLM_PROFILE is anthropic, which always talks to Anthropic's API: unset I18N_LLM_BASE_URL, or set I18N_LLM_PROFILE=compat");
    }
    for (const name of Object.values(priceNames)) {
      if (envValue(name) !== undefined) {
        throw new UsageError(`${name} is set but I18N_LLM_PROFILE is anthropic, which bills at Anthropic's list prices: unset ${name}, or set I18N_LLM_PROFILE=compat`);
      }
    }
    const model = envValue("I18N_MODEL") ?? DEFAULT_MODEL;
    try {
      return { profile, model, rates: ratesFor({ profile, model }) };
    } catch (err) {
      throw new UsageError(err.message);
    }
  }
  if (baseUrl === undefined) {
    throw new UsageError("I18N_LLM_BASE_URL is not set: the compat profile needs the https base URL of the Anthropic-compatible endpoint, for example https://llm.example.com/anthropic");
  }
  try {
    checkBaseUrl(baseUrl);
  } catch (err) {
    throw new UsageError(`I18N_LLM_BASE_URL is invalid: ${err.message}`);
  }
  const model = envValue("I18N_MODEL");
  if (model === undefined) throw new UsageError("I18N_MODEL is not set: the compat profile needs the provider's model name");
  const set = Object.values(priceNames).filter((name) => envValue(name) !== undefined);
  if (set.length === 0) {
    if (envValue("I18N_MAX_USD_PER_RUN") !== undefined) {
      throw new UsageError(
        `I18N_MAX_USD_PER_RUN is set but no prices are: it cannot be enforced without prices; unset it, or set both prices (${priceNames.input} and ${priceNames.output})`,
      );
    }
    return { profile, model, baseUrl, rates: ratesFor({ profile, model }) }; // flat-rate
  }
  if (set.length === 1) {
    const missing = Object.values(priceNames).find((name) => !set.includes(name));
    throw new UsageError(`${missing} is not set but ${set[0]} is: set both, or neither (flat-rate plan)`);
  }
  const prices = {};
  for (const [which, name] of Object.entries(priceNames)) {
    const raw = envValue(name);
    try {
      parseUsdPerMtok(raw);
    } catch (err) {
      throw new UsageError(`${name} is invalid: ${err.message}`);
    }
    prices[which] = raw;
  }
  return { profile, model, baseUrl, prices, rates: ratesFor({ profile, model, prices }) };
}

/**
 * Register the collected keys in the catalog, then translate what is missing. With --dry-run nothing is sent, no
 * API key is needed and the catalog file is not written: it prints how much would be requested and an ESTIMATE.
 * The provider comes from llmConfig (checked first, dry run included). A real run needs I18N_LLM_API_KEY and
 * I18N_MAX_USD_PER_RUN (I18N_MAX_REQUESTS_PER_RUN is optional); a flat-rate run (compat, no prices) needs
 * I18N_MAX_REQUESTS_PER_RUN instead and has no spend cap. After every request it prints a progress line to stderr
 * and saves the catalog; it saves it again at the end, even after a failure.
 * After a run that did not fail, rows unused for STALE_KEEP_RELEASES releases are pruned (locked rows never are).
 * --status-file (a real run only) gets {complete, stoppedForBudget, failed, pruned}, written even after a failure:
 * `complete` is true only when the run did not fail, did not stop for the budget, and no entry was rejected twice.
 */
async function translate(flags) {
  const langs = parseLangs(flags.langs);
  const batchSize = parseBatchSize(flags["batch-size"]);
  // Every UsageError of this command (flags included) must be thrown above "End of the configuration checks", before
  // the client exists and before any request:
  // i18n-sync.yml reads exit 2 (UsageError, see main) as "a configuration error, nothing was requested" and then does
  // not record that translate ran, so no halt issue opens. A UsageError after a request would hide a spend from the
  // halt marker. translate-cli.test.mjs pins this (each refusal: exit 2, zero requests).
  const { profile, model, baseUrl, prices, rates } = llmConfig();
  const dryRun = flags["dry-run"] === true;
  const statusPath = flags["status-file"] === undefined ? undefined : resolve(flags["status-file"]);
  if (dryRun && statusPath !== undefined) throw new UsageError("--status-file is for a real run; a dry run translates nothing");
  let apiKey;
  let maxUsd;
  let maxRequests;
  if (!dryRun) {
    apiKey = envValue("I18N_LLM_API_KEY");
    if (apiKey === undefined) {
      throw new UsageError("I18N_LLM_API_KEY is not set: a real run needs the LLM provider's API key in it (--dry-run does not; ANTHROPIC_API_KEY is no longer read)");
    }
    if (rates.flatRate) {
      maxRequests = parseMaxRequests(envValue("I18N_MAX_REQUESTS_PER_RUN"), true); // the only bound: no spend cap
    } else {
      maxUsd = parseCap(process.env.I18N_MAX_USD_PER_RUN);
      maxRequests = parseMaxRequests(envValue("I18N_MAX_REQUESTS_PER_RUN"));
    }
  }
  // End of the configuration checks: no UsageError below this line.

  const catalogPath = resolve(flags.catalog ?? DEFAULT_CATALOG);
  const collected = await readCollected(resolve(flags.collect));
  const glossary = await loadGlossary(resolve(flags.glossary ?? DEFAULT_GLOSSARY));
  const catalog = await loadCatalog(catalogPath);
  const release = (await readFile(UPSTREAM, "utf8")).trim();
  const INSTALLER_FILE = "install.sh"; // collectShellFile's fixed file value (cli.mjs collect()); the one path that must
  // never get REF_PREFIX, since it is already repository-root-relative.
  const candidates = collected.candidates.map((c) => (c.file === INSTALLER_FILE ? c : { ...c, file: REF_PREFIX + c.file }));
  const common = { catalog, candidates, release, langs };

  if (dryRun) {
    const plan = registerAndPlan(common); // in memory only: the catalog file is not written
    console.log(formatEstimate({ profile, model, rates, estimate: estimateRun({ plan, glossary, model, rates, batchSize }), batchSize }));
    return;
  }

  const client = createLlmClient({ profile, apiKey, model, baseUrl, prices });
  let report;
  let failedRun = false;
  let pruned = 0;
  // After every request: a progress line on stderr (stdout is the report, read by tests and logs), then a checkpoint,
  // so an interrupted run loses at most the request in flight. A checkpoint that fails aborts the run (exit 1).
  const onProgress = async (progress) => {
    console.error(formatProgress(progress));
    await saveCatalog(catalogPath, catalog);
  };
  try {
    report = await runTranslation({ ...common, glossary, client, maxUsd, maxRequests, batchSize, onProgress });
    console.log(formatReport({ model, report, maxUsd, maxRequests }));
    const before = catalog.rows().length;
    catalog.pruneStale(release, STALE_KEEP_RELEASES);
    pruned = before - catalog.rows().length;
    console.log(`pruned: ${pruned} catalog row(s) unused for ${STALE_KEEP_RELEASES} releases`);
  } catch (err) {
    failedRun = true;
    report = err?.report;
    if (report) console.log(formatReport({ model, report, maxUsd, maxRequests }));
    throw err;
  } finally {
    await saveCatalog(catalogPath, catalog);
    console.log(`catalog written: ${catalogPath}`);
    if (statusPath !== undefined) {
      const status = {
        complete: !failedRun && report !== undefined && !report.stoppedForBudget && report.failed.length === 0,
        stoppedForBudget: report?.stoppedForBudget === true,
        failed: report?.failed.length ?? 0,
        pruned,
      };
      await mkdir(dirname(statusPath), { recursive: true });
      await writeFile(statusPath, `${JSON.stringify(status)}\n`);
    }
  }
}

/**
 * Build one static export per locale (see build-locales.mjs) and print, per locale, the rewrite tally, how many
 * source files changed and where the export went. --catalog / --glossary default like translate.
 */
async function buildLocalesCommand(flags) {
  const locales = parseLocales(flags.locales);
  const catalogPath = await existingFile("catalog", resolve(flags.catalog ?? DEFAULT_CATALOG));
  const glossaryPath = await existingFile("glossary", resolve(flags.glossary ?? DEFAULT_GLOSSARY));
  const keepWork = flags["keep-work"] === true;
  const result = await buildLocales({ webDir: resolve(flags.web), outDir: resolve(flags.out), locales, catalogPath, glossaryPath, keepWork });
  for (const [locale, { tally, files, outDir }] of Object.entries(result.locales)) {
    const what = tally
      ? `rewritten ${tally.rewritten}, glossaryDeviations ${tally.glossaryDeviations}; unrewritten: ${Object.entries(tally.unrewritten)
          .map(([reason, n]) => `${reason} ${n}`)
          .join(", ")}`
      : "source language, not rewritten";
    console.log(`${locale}: ${what}; files rewritten ${files}; output ${outDir}`);
  }
  if (keepWork) console.log(`work dir kept: ${result.workDir}`);
}

/**
 * Build the packed, language-selecting install.sh (see build-installer.mjs) and print the per-language rewrite
 * tally and the output's size. --catalog / --glossary default like build-locales. --require-translations (the
 * release) fails, writing nothing, when en, ja or ko has no installer string translated.
 */
async function buildInstallerCommand(flags) {
  const catalogPath = await existingFile("catalog", resolve(flags.catalog ?? DEFAULT_CATALOG));
  const glossaryPath = await existingFile("glossary", resolve(flags.glossary ?? DEFAULT_GLOSSARY));
  const out = resolve(flags.out);
  const requireTranslations = flags["require-translations"] === true;
  const { tally, bytes } = await buildInstaller({ installSh: resolve(flags["install-sh"]), out, catalogPath, glossaryPath, requireTranslations });
  for (const [lang, t] of Object.entries(tally)) {
    const unrewritten = Object.entries(t.unrewritten)
      .map(([reason, n]) => `${reason} ${n}`)
      .join(", ");
    console.log(`${lang}: rewritten ${t.rewritten}, glossaryDeviations ${t.glossaryDeviations}; unrewritten: ${unrewritten}`);
  }
  console.log(`wrote ${out} (${bytes} bytes)`);
}

/**
 * Point the upstream-owned files under --root at the fork --repo (see patches/index.mjs): print what was applied and what
 * already was, then run verify-refs, so a leftover upstream reference is exit 1 here too. The files are written before
 * that check, so the patches stay applied when it fails.
 */
async function applyPatchesCommand({ root, repo }) {
  if (!REPO_PATTERN.test(repo)) {
    throw new UsageError(`invalid --repo ${JSON.stringify(repo)}: expected owner/name (letters, digits, _, . and - only)`);
  }
  const vars = { REPO: repo, OWNER_LC: repo.split("/")[0].toLowerCase() };
  const { applied, alreadyApplied } = await applyPatches(resolve(root), PATCHES, vars);
  for (const entry of applied) console.log(`applied: ${entry}`);
  for (const entry of alreadyApplied) console.log(`already applied: ${entry}`);
  await verifyRefs(root);
}

/** Exit 1 with one `file:line: text` per upstream reference left in the files that must be free of them. */
async function verifyRefsCommand({ root }) {
  await verifyRefs(root);
}

async function verifyRefs(root) {
  await verifyNoUpstreamRefs(resolve(root), VERIFY_FILES);
  console.log(`no upstream references in ${VERIFY_FILES.length} files`);
}

/**
 * Merge the newest upstream tag into sync/upstream (see sync.mjs). Prints the result as exactly one line of JSON;
 * noop, ready and conflict all exit 0 (they are outcomes, not failures). A local-path --upstream-url is resolved by
 * git relative to --repo-dir.
 */
async function syncCommand(flags) {
  const result = await syncOnce({ repoDir: resolve(flags["repo-dir"]), upstreamUrl: flags["upstream-url"], botAuthor: flags["bot-author"] });
  console.log(JSON.stringify(result));
}

/**
 * Lock the catalog rows a human edited on --branch since --base. The catalog defaults to <repo-dir>/i18n/catalog.jsonl
 * (the branch's working copy). A key a human later deleted is not in it and is skipped. Prints counts, never the keys.
 */
async function lockHumanEditsCommand(flags) {
  const repoDir = resolve(flags["repo-dir"]);
  const catalogPath = resolve(flags.catalog ?? join(repoDir, "i18n", "catalog.jsonl"));
  const keys = await humanEditedKeys({ repoDir, base: flags.base, branch: flags.branch, botAuthor: flags["bot-author"] });
  const catalog = await loadCatalog(catalogPath);
  const present = keys.filter((k) => catalog.get(k) !== undefined);
  if (present.length > 0) {
    catalog.lock(present);
    await saveCatalog(catalogPath, catalog);
  }
  console.log(`locked ${present.length} human-edited key(s); ${keys.length - present.length} no longer in the catalog`);
}

/**
 * Write the sync PR body (see report.mjs) to --out. --translation-complete false adds the draft banner. The exact
 * value of I18N_LLM_API_KEY, when set, is redacted (defence in depth: the publish job does not hold it).
 */
async function reportCommand(flags) {
  const complete = flags["translation-complete"];
  if (complete !== undefined && complete !== "true" && complete !== "false") throw new UsageError("--translation-complete must be true or false");
  const catalog = await loadCatalog(resolve(flags.catalog));
  const baseCatalog = await loadCatalog(resolve(flags["base-catalog"]));
  const collected = await readCollected(resolve(flags.collect));
  const gate = flags["gate-file"] === undefined ? [] : parseGate(await readJson("gate file", resolve(flags["gate-file"])), flags["gate-file"]);
  const derived = deriveReport({ tag: flags.tag, catalog, baseCatalog, collected, gate, sizeDelta: flags["size-delta"] });
  const body = renderPrBody({
    ...derived,
    ...(complete !== undefined && { translationComplete: complete === "true" }),
    secretValues: [process.env.I18N_LLM_API_KEY],
  });
  await mkdir(dirname(resolve(flags.out)), { recursive: true });
  await writeFile(flags.out, body);
  console.log(`wrote ${flags.out} (${Buffer.byteLength(body, "utf8")} bytes)`);
}

/** `[{"name": "...", "ok": true}, ...]`, nothing else. */
function parseGate(doc, path) {
  const ok = Array.isArray(doc) && doc.every((g) => g && typeof g === "object" && typeof g.name === "string" && typeof g.ok === "boolean");
  if (!ok) throw new Error(`gate file ${path}: expected a JSON array of {"name": string, "ok": boolean}`);
  return doc.map(({ name, ok: passed }) => ({ name, ok: passed }));
}

async function readJson(what, path) {
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch (err) {
    throw new Error(`${what} ${path}: ${err.message}`, { cause: err });
  }
}

/** `zh,en` -> ["zh","en"], order kept, each supported, duplicates dropped. */
function parseLocales(raw) {
  const locales = [...new Set(raw.split(",").map((l) => l.trim()))];
  const bad = locales.find((l) => !LOCALES.includes(l));
  if (bad !== undefined) throw new UsageError(`unsupported locale ${JSON.stringify(bad)} in --locales: expected ${LOCALES.join(", ")}`);
  return locales;
}

async function existingFile(flag, path) {
  try {
    await access(path);
  } catch {
    throw new Error(`--${flag} ${path}: no such file`);
  }
  return path;
}

async function readCollected(path) {
  let doc;
  try {
    doc = JSON.parse(await readFile(path, "utf8"));
  } catch (err) {
    throw new Error(`collect file ${path}: ${err.message}`, { cause: err });
  }
  if (!Array.isArray(doc?.candidates)) throw new Error(`collect file ${path}: expected an object with a "candidates" array`);
  return doc;
}

async function main(argv) {
  const [name, ...args] = argv;
  const command = Object.hasOwn(COMMANDS, name ?? "") ? COMMANDS[name] : undefined;
  if (!command) {
    const lines = Object.values(COMMANDS).map((c) => `  ${c.usage}`);
    throw new UsageError(`${name ? `unknown command "${name}"` : "missing command"}\nusage: node src/cli.mjs <command> [options]\n${lines.join("\n")}`);
  }
  let flags;
  try {
    flags = parseFlags(args, command);
  } catch (err) {
    if (err instanceof UsageError) err.message += ` (usage: ${command.usage})`;
    throw err;
  }
  await command.run(flags);
}

main(process.argv.slice(2)).catch((err) => {
  console.error(`error: ${err?.message ?? err}`);
  process.exitCode = err instanceof UsageError ? 2 : 1;
});

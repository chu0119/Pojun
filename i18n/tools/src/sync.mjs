// Upstream sync, git layer (Task 14). See docs/superpowers/specs/2026-12-04-i18n-localization-design.md section 7.5.
//
// syncOnce merges the newest upstream release tag into the long-lived branch `sync/upstream`. It is the only code that
// writes to that branch, so its rules are the safety rules of the whole pipeline:
//   - A reviewer's commit on the branch is never lost: there is no reset, no forced checkout, no branch deletion; an
//     existing branch is only ever fast-forwarded or merged into, and a local branch that diverged from origin's throws.
//   - Upstream tags never reach refs/tags (our release workflow fires on any v* tag): exactly one tag is fetched, with
//     --no-tags, into the private namespace refs/upstream/<tag>.
//   - Nothing is pushed. Pushing and the PR are the workflow's job.
//   - A merge conflict is the status "conflict" (merge aborted, tree clean); any other git failure throws, so a broken
//     setup is never reported as a conflict a human should go and resolve.
// Every read-only check (arguments, clean tree, tag, base, branch state) runs before the first command that changes
// anything, so a refusal leaves the repository as it was.
//
// humanEditedKeys lists the catalog keys a reviewer changed on the branch, so the pipeline can lock them (spec 7.1).

import { execFile } from "node:child_process";
import { realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Catalog } from "./catalog.mjs";
import { compareVersions } from "./key.mjs";

export const SYNC_BRANCH = "sync/upstream";
const REMOTE = "origin";
const TAG_PATTERN = /^v\d+\.\d+\.\d+$/;
const UPSTREAM_FILE = "i18n/UPSTREAM";
const CATALOG_FILE = "i18n/catalog.jsonl";
const LANGS = /** @type {const} */ (["en", "ja", "ko"]);
const LOCAL_BRANCH = `refs/heads/${SYNC_BRANCH}`;
const REMOTE_BRANCH = `refs/remotes/${REMOTE}/${SYNC_BRANCH}`;
// The base branch: local main, else origin's (a CI checkout of another ref may have no local main).
const BASE_CANDIDATES = ["refs/heads/main", `refs/remotes/${REMOTE}/main`];

/**
 * Runs `git <args>` in `cwd` and resolves with stdout. On a non-zero exit it rejects with an error whose `code` is the
 * exit status (exit 1 means "no" for rev-parse --verify --quiet and merge-base --is-ancestor; see runGit).
 * @typedef {(args: string[], cwd: string) => Promise<string>} Git
 */

/** A git command that exited non-zero. `code` is its exit status. */
export class GitError extends Error {
  /**
   * @param {string[]} args
   * @param {number | string | null} code
   * @param {string} stderr
   */
  constructor(args, code, stderr) {
    const oneLine = stderr.trim().split(/\r?\n/).join(" | ");
    super(`git ${subcommandOf(args)} failed (exit ${code}): ${oneLine || "(no output)"}`);
    this.name = "GitError";
    this.args = args;
    this.code = code;
    this.stderr = stderr;
  }
}

function subcommandOf(/** @type {string[]} */ args) {
  let i = 0;
  while (args[i] === "-c") i += 2;
  return args[i] ?? "";
}

// Variables that would point git at another repository than `cwd`.
const REPO_ENV = ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_NAMESPACE"];

/**
 * The default git runner: resolves with stdout, rejects with a GitError. Never prompts for credentials.
 * @type {Git}
 */
export function runGit(args, cwd) {
  /** @type {NodeJS.ProcessEnv} */
  const env = { ...process.env, GIT_TERMINAL_PROMPT: "0" };
  for (const k of REPO_ENV) delete env[k];
  return new Promise((resolve, reject) => {
    execFile("git", args, { cwd, env, encoding: "utf8", maxBuffer: 1 << 30 }, (err, stdout, stderr) => {
      if (!err) return resolve(stdout);
      reject(new GitError(args, typeof err.code === "number" ? err.code : (err.code ?? null), stderr || err.message));
    });
  });
}

/**
 * The newest `vX.Y.Z` tag (numeric compare); anything else (`junk`, `v0.4.130-rc1`, `v0.5`) is ignored.
 * @param {string[]} tags
 * @returns {string | null}
 */
export function newestUpstreamTag(tags) {
  let newest = null;
  for (const t of tags) {
    if (typeof t !== "string" || !TAG_PATTERN.test(t)) continue;
    if (newest === null || compareVersions(t, newest) > 0) newest = t;
  }
  return newest;
}

/**
 * Tag names from `git ls-remote --tags` output. An annotated tag is listed twice (`refs/tags/v1` and the peeled
 * `refs/tags/v1^{}`); it is returned once.
 * @param {string} stdout
 * @returns {string[]}
 */
export function parseLsRemoteTags(stdout) {
  const names = new Set();
  for (const line of stdout.split("\n")) {
    const ref = line.split("\t")[1]?.trim();
    if (!ref?.startsWith("refs/tags/")) continue;
    names.add(ref.slice("refs/tags/".length).replace(/\^\{\}$/, ""));
  }
  return [...names];
}

/**
 * `"Name <email>"` -> {name, email}. A commit is the bot's iff its author e-mail equals `email` (case-insensitive).
 * @param {unknown} botAuthor
 * @returns {{name: string, email: string}}
 */
export function parseBotAuthor(botAuthor) {
  const m = typeof botAuthor === "string" ? /^([^<>\r\n]*[^<>\s]) <([^<>\s@]+@[^<>\s@]+)>$/.exec(botAuthor) : null;
  if (!m) throw new Error(`invalid bot author ${JSON.stringify(botAuthor)}: expected "Name <email>"`);
  return { name: m[1], email: m[2] };
}

// Hooks are off for every merge and commit the tool makes: a developer's global hooks (core.hooksPath) must neither
// block a bot commit (leaving a merge half done) nor alter it. CI has none.
const NO_HOOKS = ["-c", "core.hooksPath=/dev/null"];

/** `-c` options for the bot's own commits and merges. */
function identity(/** @type {{name: string, email: string}} */ bot) {
  return [...NO_HOOKS, "-c", "commit.gpgsign=false", "-c", `user.name=${bot.name}`, "-c", `user.email=${bot.email}`];
}

/** Commit SHA of `ref`, or null when there is no such ref. */
async function resolveCommit(/** @type {Git} */ git, /** @type {string} */ cwd, /** @type {string} */ ref) {
  try {
    return (await git(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], cwd)).trim();
  } catch (err) {
    if (/** @type {any} */ (err)?.code === 1) return null;
    throw err;
  }
}

async function isAncestor(/** @type {Git} */ git, /** @type {string} */ cwd, /** @type {string} */ a, /** @type {string} */ b) {
  try {
    await git(["merge-base", "--is-ancestor", a, b], cwd);
    return true;
  } catch (err) {
    if (/** @type {any} */ (err)?.code === 1) return false;
    throw err;
  }
}

async function hasMergeHead(/** @type {Git} */ git, /** @type {string} */ cwd) {
  return (await resolveCommit(git, cwd, "MERGE_HEAD")) !== null;
}

/** The tag recorded in i18n/UPSTREAM at `commit`. Missing or not vX.Y.Z throws: never guess the last synced release. */
async function upstreamAt(/** @type {Git} */ git, /** @type {string} */ cwd, /** @type {string} */ commit, /** @type {string} */ label) {
  let text;
  try {
    text = await git(["cat-file", "blob", `${commit}:${UPSTREAM_FILE}`], cwd);
  } catch (err) {
    throw new Error(`${UPSTREAM_FILE} is missing on ${label}: ${/** @type {Error} */ (err).message}`, { cause: err });
  }
  const tag = text.trim();
  if (!TAG_PATTERN.test(tag)) throw new Error(`${UPSTREAM_FILE} on ${label} is not a vX.Y.Z tag: ${JSON.stringify(text.slice(0, 40))}`);
  return tag;
}

/**
 * Merge `ref` into the checked-out branch without committing. "merged" (MERGE_HEAD set), "up-to-date" (nothing to
 * merge, no MERGE_HEAD) or "conflict" (aborted, tree clean). Conflict means: the merge failed AND left unmerged paths.
 * Any other failure (unrelated histories, an untracked file in the way, ...) throws with git's message.
 */
async function mergeNoCommit(/** @type {Git} */ git, /** @type {string} */ cwd, /** @type {{name: string, email: string}} */ bot, /** @type {string} */ ref) {
  try {
    // rerere could resolve a conflict silently from a recorded resolution: a conflict must always reach a human.
    await git([...identity(bot), "-c", "rerere.enabled=false", "merge", "--no-ff", "--no-commit", ref], cwd);
  } catch (err) {
    const unmerged = (await git(["ls-files", "-u"], cwd)).trim() !== "";
    if (unmerged) {
      await git(["merge", "--abort"], cwd);
      return "conflict";
    }
    if (await hasMergeHead(git, cwd)) await git(["merge", "--abort"], cwd);
    throw new Error(`merging ${ref} failed (not a conflict): ${/** @type {Error} */ (err).message}`, { cause: err });
  }
  return (await hasMergeHead(git, cwd)) ? "merged" : "up-to-date";
}

/**
 * Commit as the bot. If the commit fails, the state before the merge is restored first, so a later run is not refused
 * for a merge in progress: a merge is aborted (which also drops a staged UPSTREAM); with no merge (the record commit)
 * i18n/UPSTREAM is restored from HEAD. Then it throws with git's message, or, if the restore failed too, with both.
 */
async function commitAsBot(/** @type {Git} */ git, /** @type {string} */ cwd, /** @type {{name: string, email: string}} */ bot, /** @type {string} */ message) {
  try {
    await git([...identity(bot), "commit", "-q", `--author=${bot.name} <${bot.email}>`, "-m", message], cwd);
  } catch (err) {
    const why = /** @type {Error} */ (err).message;
    try {
      if (await hasMergeHead(git, cwd)) await git(["merge", "--abort"], cwd);
      else await git(["restore", "--staged", "--worktree", "--", UPSTREAM_FILE], cwd);
    } catch (restoreErr) {
      throw new Error(
        `committing ${JSON.stringify(message)} failed (${why}), and restoring the previous state failed too (${/** @type {Error} */ (restoreErr).message}); the work tree needs manual cleanup`,
        { cause: err },
      );
    }
    throw new Error(`committing ${JSON.stringify(message)} failed, previous state restored: ${why}`, { cause: err });
  }
}

/**
 * One sync step; see the file comment for the safety rules. The last synced tag is the newer of i18n/UPSTREAM on the
 * base, on a local sync/upstream and on origin's: a tag at or below it is a noop (never a downgrade, and an open PR
 * at that tag is left alone on every scheduled run). The result leaves the repository on sync/upstream, except a noop,
 * which changes nothing. The remote-tracking refs are used as they are: the caller fetches origin beforehand.
 * @param {{repoDir: string, upstreamUrl: string, botAuthor: string, git?: Git}} a
 * @returns {Promise<{status: "noop"} | {status: "conflict", tag: string} | {status: "ready", tag: string, branch: "sync/upstream"}>}
 */
export async function syncOnce({ repoDir, upstreamUrl, botAuthor, git = runGit }) {
  const bot = parseBotAuthor(botAuthor);
  if (typeof upstreamUrl !== "string" || upstreamUrl === "") throw new Error("upstreamUrl is required");
  if (upstreamUrl.startsWith("-")) throw new Error(`upstreamUrl must not start with "-": ${JSON.stringify(upstreamUrl)}`);
  const cwd = await realpath(repoDir);

  // ---- read-only checks ----
  const top = (await git(["rev-parse", "--show-toplevel"], cwd)).trim();
  if (top !== cwd) throw new Error(`${repoDir} is not the top of a git work tree (that is ${top})`);
  if ((await git(["rev-parse", "--is-shallow-repository"], cwd)).trim() !== "false") {
    throw new Error(`${repoDir} is a shallow clone: ancestry checks need the full history (fetch-depth: 0)`);
  }
  if ((await git(["status", "--porcelain", "--untracked-files=no"], cwd)).trim() !== "" || (await hasMergeHead(git, cwd))) {
    throw new Error(`${repoDir} has uncommitted changes to tracked files (or a merge in progress); refusing to touch it`);
  }

  const tag = newestUpstreamTag(parseLsRemoteTags(await git(["ls-remote", "--tags", "--", upstreamUrl], cwd)));
  if (tag === null) throw new Error(`the upstream has no vX.Y.Z tag: ${upstreamUrl}`);

  let baseRef = null;
  for (const ref of BASE_CANDIDATES) {
    if ((await resolveCommit(git, cwd, ref)) !== null) {
      baseRef = ref;
      break;
    }
  }
  if (baseRef === null) throw new Error(`no base branch: neither ${BASE_CANDIDATES.join(" nor ")} exists`);
  const local = await resolveCommit(git, cwd, LOCAL_BRANCH);
  const remote = await resolveCommit(git, cwd, REMOTE_BRANCH);

  let lastSynced = await upstreamAt(git, cwd, baseRef, baseRef);
  for (const [sha, ref] of [[local, LOCAL_BRANCH], [remote, REMOTE_BRANCH]]) {
    if (sha === null) continue;
    const t = await upstreamAt(git, cwd, sha, ref);
    if (compareVersions(t, lastSynced) > 0) lastSynced = t;
  }
  if (compareVersions(tag, lastSynced) <= 0) return { status: "noop" };

  /** @type {"keep" | "fast-forward" | "from-remote" | "from-base"} */
  let plan;
  if (local !== null && remote !== null) {
    if (local === remote || (await isAncestor(git, cwd, remote, local))) plan = "keep";
    else if (await isAncestor(git, cwd, local, remote)) plan = "fast-forward";
    else {
      throw new Error(`${LOCAL_BRANCH} and ${REMOTE_BRANCH} have diverged; refusing to pick one (a human commit would be lost)`);
    }
  } else if (local !== null) plan = "keep";
  else if (remote !== null) plan = "from-remote";
  else plan = "from-base";

  // ---- changes start here ----
  if (!TAG_PATTERN.test(tag)) throw new Error(`refusing to fetch ${JSON.stringify(tag)}`); // already guaranteed; the refspec depends on it
  const upstreamRef = `refs/upstream/${tag}`;
  await git(["fetch", "--no-tags", "--", upstreamUrl, `+refs/tags/${tag}:${upstreamRef}`], cwd);
  if ((await resolveCommit(git, cwd, upstreamRef)) === null) throw new Error(`fetched ${tag} but ${upstreamRef} is not a commit`);

  if (plan === "from-base") await git(["checkout", "-q", "--no-track", "-b", SYNC_BRANCH, baseRef, "--"], cwd);
  else if (plan === "from-remote") await git(["checkout", "-q", "--no-track", "-b", SYNC_BRANCH, REMOTE_BRANCH, "--"], cwd);
  else {
    await git(["checkout", "-q", SYNC_BRANCH, "--"], cwd);
    if (plan === "fast-forward") await git([...NO_HOOKS, "merge", "-q", "--ff-only", REMOTE_BRANCH], cwd);
  }

  // A branch that outlived a merged PR (squash or merge commit) would conflict on the next release without this.
  if (!(await isAncestor(git, cwd, baseRef, "HEAD"))) {
    if ((await mergeNoCommit(git, cwd, bot, baseRef)) === "conflict") return { status: "conflict", tag };
    await commitAsBot(git, cwd, bot, `i18n: merge main into ${SYNC_BRANCH}`);
  }

  const merged = await mergeNoCommit(git, cwd, bot, `${upstreamRef}^{commit}`);
  if (merged === "conflict") return { status: "conflict", tag };
  await writeFile(join(cwd, UPSTREAM_FILE), `${tag}\n`, "utf8");
  await git(["add", "--", UPSTREAM_FILE], cwd);
  await commitAsBot(git, cwd, bot, merged === "merged" ? `i18n: merge upstream ${tag}` : `i18n: record upstream ${tag}`);
  return { status: "ready", tag, branch: SYNC_BRANCH };
}

/** The catalog at `commit`, or an empty one when the file does not exist there (or there is no commit). */
async function catalogAt(/** @type {Git} */ git, /** @type {string} */ cwd, /** @type {string | null} */ commit) {
  if (commit === null) return new Catalog();
  const entry = await git(["ls-tree", "-z", commit, "--", CATALOG_FILE], cwd);
  if (entry === "") return new Catalog();
  const text = await git(["cat-file", "blob", `${commit}:${CATALOG_FILE}`], cwd);
  try {
    return Catalog.fromJsonl(text);
  } catch (err) {
    throw new Error(`${CATALOG_FILE} at ${commit.slice(0, 12)}: ${/** @type {Error} */ (err).message}`, { cause: err });
  }
}

/**
 * Catalog keys whose en, ja or ko text a non-bot author changed on `branch` since `base`, de-duplicated and sorted by
 * code unit. Each non-merge commit in base..branch that touches i18n/catalog.jsonl is compared with its parent: a key
 * counts when its row exists after the commit and one of its texts differs (an added row with text counts; a deleted
 * row, and a change to only locked/refs/since/stale, do not). Upstream's commits never touch that path.
 * Merge commits are NOT examined (--no-merges): an edit a human makes while resolving a merge conflict is not seen.
 * @param {{repoDir: string, base: string, branch: string, botAuthor: string, git?: Git}} a
 * @returns {Promise<string[]>}
 */
export async function humanEditedKeys({ repoDir, base, branch, botAuthor, git = runGit }) {
  const bot = parseBotAuthor(botAuthor);
  const cwd = await realpath(repoDir);
  const resolved = [];
  for (const ref of [base, branch]) {
    if (typeof ref !== "string" || ref === "") throw new Error("base and branch are required");
    if (ref.startsWith("-")) throw new Error(`a ref must not start with "-": ${JSON.stringify(ref)}`);
    const sha = await resolveCommit(git, cwd, ref);
    if (sha === null) throw new Error(`unknown ref ${JSON.stringify(ref)}`);
    resolved.push(sha);
  }
  const log = await git(
    ["log", "--no-merges", "--full-history", "--format=%H%x00%P%x00%ae", `${resolved[0]}..${resolved[1]}`, "--", CATALOG_FILE],
    cwd,
  );
  const botEmail = bot.email.toLowerCase();
  const keys = new Set();
  for (const line of log.split("\n")) {
    if (line === "") continue;
    const [sha, parents, email] = line.split("\0");
    if (email.toLowerCase() === botEmail) continue;
    const before = await catalogAt(git, cwd, parents.split(" ")[0] || null);
    const after = await catalogAt(git, cwd, sha);
    for (const row of after.rows()) {
      const prev = before.get(row.k);
      if (LANGS.some((l) => row[l] !== prev?.[l])) keys.add(row.k);
    }
  }
  return [...keys].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

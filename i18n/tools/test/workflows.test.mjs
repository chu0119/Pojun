// Task 15a: the release-side GitHub Actions workflows (i18n-ci, i18n-release, localized-release) and the fingerprint of
// upstream's release.yml. Task 15b: the upstream sync workflow (i18n-sync), its trust split and its hand-over.
//
// The workflows are parsed with `yaml` and checked for their structure. The shell that decides something (the tag
// checks, the probe, the release notes, the image names) is not matched as text: the exact `run:` string is taken from
// the parsed workflow and executed with bash (`bash -e`, which is what the runner uses when no `shell:` is set) in a
// temp dir, against local bare git repositories where git is involved. No network.
//
// Global rules apply to every `.github/workflows/i18n-*.yml` and to localized-release.yml, so a workflow added later
// under that name (i18n-sync.yml) inherits them.

import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import YAML from "yaml";
import { PATCHES, VERIFY_FILES } from "../patches/index.mjs";
import { applyPatches } from "../src/patches.mjs";
import { fakeGh, ghCalls } from "./helpers/fake-bin.mjs";

const execFileP = promisify(execFile);
const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const WF_DIR = join(ROOT, ".github/workflows");

const NEW_WORKFLOWS = readdirSync(WF_DIR)
  .filter((f) => /^i18n-.*\.ya?ml$/.test(f) || f === "localized-release.yml")
  .sort();

const load = (name) => {
  const text = readFileSync(join(WF_DIR, name), "utf8");
  return { text, doc: YAML.parse(text) };
};

/** Every step of a workflow, with its job id and its index in that job. */
const allSteps = (doc) =>
  Object.entries(doc.jobs ?? {}).flatMap(([job, j]) => (j.steps ?? []).map((step, index) => ({ job, index, step })));

const stepsOf = (doc, job) => doc.jobs[job].steps;
const findStep = (steps, pred, what) => {
  const i = steps.findIndex(pred);
  assert.ok(i >= 0, `no step: ${what}`);
  return { i, step: steps[i] };
};
const runIncludes = (needle) => (s) => typeof s.run === "string" && s.run.includes(needle);
const named = (name) => (s) => s.name === name;

/** Every string in a YAML value, with its path. */
function* strings(v, path = []) {
  if (typeof v === "string") yield { path, s: v };
  else if (Array.isArray(v)) for (const [i, x] of v.entries()) yield* strings(x, [...path, i]);
  else if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) yield* strings(x, [...path, k]);
}

const TOKEN_RE = /\bGITHUB_TOKEN\b|\bgithub\.token\b/;
const BOT_TOKEN = "${{ secrets.I18N_BOT_TOKEN }}";
const PUSH_RE = /\bgit\b[^\n]*\bpush\b|\bgh\s+pr\b/;

/** A quoted heredoc (`<< 'EOF'`) is literal text, never executed: e.g. the git commands the conflict issue shows a human. */
const withoutLiteralHeredocs = (script) => script.replace(/<<\s*'([A-Za-z_]+)'\n[\s\S]*?\n\1\n/g, "<< '$1' (literal text)\n");

/** A step's run text plus the text of every i18n/scripts/*.sh it invokes: a push inside a script is still a push. */
const effectiveRun = (step) => {
  const run = step.run ?? "";
  const scripts = [...run.matchAll(/i18n\/scripts\/[A-Za-z0-9_.-]+\.sh/g)].map((m) => readFileSync(join(ROOT, m[0]), "utf8"));
  return withoutLiteralHeredocs([run, ...scripts].join("\n"));
};

/**
 * i18n-sync.yml may hand the default token only to (a) steps of the job `sync`, which grants no write, that read (the
 * workflow states, the environment policy and the halt issue with `gh api` GETs), and (b) steps of the jobs `conflict`
 * and `halt-marker`, whose only write is `issues`, that run `gh issue` / `gh label` and `gh api` GETs only (the halt
 * issues are read with the REST issues endpoint). None may push.
 */
function defaultTokenUseAllowedInSync(doc, job, step) {
  const writes = Object.entries(doc.jobs[job].permissions ?? {})
    .filter(([, v]) => v === "write")
    .map(([k]) => k);
  const text = effectiveRun(step).replace(/^\s*#.*$/gm, ""); // comments are prose, not commands
  if (/\bgit\b[^\n]*\bpush\b/.test(text)) return false;
  const calls = [...text.matchAll(/\bgh\s+([a-z-]+)(?:\s+([a-z-]+))?/g)].map(([, a, b]) => (a === "api" ? "api" : `${a} ${b}`));
  if (calls.length === 0) return false;
  // Every `gh api` call is a GET: no method or body flag on its line, and no continuation onto another line.
  const getsOnly = [...text.matchAll(/\bgh\s+api\b[^\n]*/g)].every(([l]) => !/\s(-X|--method|-f|-F|--field|--raw-field|--input)\b|\\$/.test(l));
  const reads = calls.every((c) => ["api", "issue list"].includes(c)) && getsOnly;
  const issues = calls.every((c) => /^(issue (list|create|edit|close)|label create)$/.test(c) || (c === "api" && getsOnly));
  return (job === "sync" && reads && writes.length === 0) || (["conflict", "halt-marker"].includes(job) && issues && writes.join(",") === "issues");
}

/** A minimal GitHub paths glob: `**` crosses directories, `*` does not. */
const globToRe = (g) =>
  new RegExp(
    "^" +
      g
        .split("**")
        .map((part) => part.split("*").map((s) => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join("[^/]*"))
        .join(".*") +
      "$",
  );
const covered = (patterns, file) => patterns.some((p) => globToRe(p).test(file));

/** The jobs a job depends on, transitively. */
function ancestors(doc, job, seen = new Set()) {
  const needs = doc.jobs[job].needs ?? [];
  for (const n of Array.isArray(needs) ? needs : [needs]) {
    if (!seen.has(n)) {
      seen.add(n);
      ancestors(doc, n, seen);
    }
  }
  return seen;
}

// ---- running the exact workflow shell ----------------------------------------------------------------------------

const made = [];
after(() => Promise.all(made.map((d) => rm(d, { recursive: true, force: true }))));
const tmp = async (prefix) => {
  const d = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  made.push(d);
  return d;
};

const HOME = await tmp("pojun-wf-home-");
/** A hermetic environment: no inherited GIT_* or GITHUB_* values, no global or system git config. */
const baseEnv = () => {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) if (!/^(GIT_|GITHUB_|RUNNER_)/.test(k)) env[k] = v;
  return { ...env, HOME, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0" };
};

/** Run a workflow `run:` string as the runner does (bash -e); resolves to {code, stdout, stderr}. */
async function runStep(script, cwd, env) {
  try {
    const { stdout, stderr } = await execFileP("bash", ["--noprofile", "--norc", "-e", "-c", script], {
      cwd,
      env: { ...baseEnv(), ...env },
    });
    return { code: 0, stdout, stderr };
  } catch (err) {
    return { code: err.code, stdout: err.stdout ?? "", stderr: err.stderr ?? "" };
  }
}

const git = async (cwd, ...args) =>
  (await execFileP("git", args, { cwd, env: baseEnv() })).stdout.trim();

/**
 * A bare `origin` whose main holds i18n/UPSTREAM = `upstream` (written verbatim), and a full clone of it, as
 * actions/checkout leaves it (HEAD at that commit, refs/remotes/origin/main present).
 */
async function repoPair(upstream) {
  const dir = await tmp("pojun-wf-git-");
  const origin = join(dir, "origin.git");
  const seed = join(dir, "seed");
  const work = join(dir, "work");
  await git(dir, "init", "-q", "--bare", "-b", "main", origin);
  await git(dir, "init", "-q", "-b", "main", seed);
  await mkdir(join(seed, "i18n"));
  await writeFile(join(seed, "i18n/UPSTREAM"), upstream);
  await git(seed, "add", "i18n/UPSTREAM");
  await git(seed, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "-m", "c1");
  await git(seed, "push", "-q", origin, "main");
  await git(dir, "clone", "-q", origin, work);
  return { origin, seed, work, sha: await git(work, "rev-parse", "HEAD") };
}

/**
 * build.sh as apply-patches leaves it: the real file with the build.sh PATCHES applied (or as it is, once a sync has
 * merged it patched with the fork's own repository name).
 */
async function patchedBuildSh() {
  const real = await readFile(join(ROOT, "build.sh"), "utf8");
  if (real.includes("selfupdate.Repo=")) return real;
  const dir = await tmp("pojun-wf-build-");
  await writeFile(join(dir, "build.sh"), real);
  await applyPatches(dir, PATCHES.filter((p) => p.file === "build.sh"), { REPO: "some-owner/some-repo", OWNER_LC: "some-owner" });
  return readFile(join(dir, "build.sh"), "utf8");
}
const UNPATCHED_BUILD_SH = '#!/usr/bin/env bash\ngo build -ldflags "-s -w -X main.version=${POJUN_BUILD_VERSION}" ./cmd/pojun\n';

/**
 * The i18n-release situation: origin's main has a commit `before` (i18n/UPSTREAM = `before`, or no such file when
 * `before` is undefined) followed by the pushed commit (UPSTREAM = `after`, build.sh = `buildSh`). `work` is a full
 * clone as actions/checkout leaves it with fetch-depth 0. Strings are written verbatim.
 */
async function releaseRepo({ before, after, buildSh }) {
  const dir = await tmp("pojun-wf-rel-");
  const origin = join(dir, "origin.git");
  const seed = join(dir, "seed");
  const work = join(dir, "work");
  const commit = (msg) => git(seed, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "--allow-empty", "-m", msg);
  await git(dir, "init", "-q", "--bare", "-b", "main", origin);
  await git(dir, "init", "-q", "-b", "main", seed);
  await mkdir(join(seed, "i18n"));
  await writeFile(join(seed, "build.sh"), buildSh);
  if (before !== undefined) await writeFile(join(seed, "i18n/UPSTREAM"), before);
  await git(seed, "add", "-A");
  await commit("before");
  const beforeSha = await git(seed, "rev-parse", "HEAD");
  await writeFile(join(seed, "i18n/UPSTREAM"), after);
  await git(seed, "add", "-A");
  await commit("after");
  await git(seed, "push", "-q", origin, "main");
  await git(dir, "clone", "-q", origin, work);
  return { origin, seed, work, sha: await git(work, "rev-parse", "HEAD"), before: beforeSha };
}

/** A directory holding a `git` that fails `ls-remote` with 128 and hands everything else to the real git. */
async function lsRemoteFailingGit() {
  const realGit = (await execFileP("bash", ["-c", "command -v git"])).stdout.trim();
  const dir = await tmp("pojun-wf-shim-");
  await writeFile(
    join(dir, "git"),
    `#!/usr/bin/env bash\nif [ "$1" = "ls-remote" ]; then echo "shim: ls-remote failed" >&2; exit 128; fi\nexec "${realGit}" "$@"\n`,
    { mode: 0o755 },
  );
  return dir;
}

/**
 * The commands a shell script would execute (first word of every simple command, including inside $(…)), ignoring
 * single-quoted literals, comments and leading `VAR=value` assignments. Rough, but errs towards reporting.
 */
function executedCommands(script) {
  return script
    .replace(/^\s*#.*$/gm, "")
    .replace(/'[^']*'/g, "''")
    .split(/\n|;|&&|\|\||\||\$\(|`|\(|\)/)
    .map((s) =>
      s
        .trim()
        .replace(/^(?:(?:!|if|then|else|elif|do|while|until|exec|command)\s+)+/, "")
        .replace(/^(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)+/, ""),
    )
    .filter(Boolean)
    .map((s) => s.split(/\s+/)[0]);
}
const INTERPRETERS = /^(node|npm|npx|go|make|python3?|bash|sh|zsh|source|\.|perl|ruby)$/;
const runsRepoCode = (script) =>
  executedCommands(script).filter((c) => INTERPRETERS.test(c) || /^\.{1,2}\//.test(c) || /\.(sh|mjs|cjs|js|py)$/.test(c));

const originRefs = async (origin) => (await git(origin, "for-each-ref", "--format=%(refname) %(objecttype)")).split("\n");

// ---- global rules ------------------------------------------------------------------------------------------------

describe("all new workflows (i18n-*.yml and localized-release.yml)", () => {
  test("the three release-side workflows and the sync workflow exist", () => {
    for (const f of ["i18n-ci.yml", "i18n-release.yml", "localized-release.yml", "i18n-sync.yml"]) assert.ok(NEW_WORKFLOWS.includes(f), f);
  });

  for (const name of NEW_WORKFLOWS) {
    describe(name, () => {
      const { text, doc } = load(name);

      test("declares top-level permissions", () => {
        assert.ok(doc.permissions && typeof doc.permissions === "object", "top-level `permissions` must be explicit");
      });

      test("no ${{ … }} expression inside any run block (values reach the shell through env)", () => {
        const bad = allSteps(doc).filter(({ step }) => typeof step.run === "string" && step.run.includes("${{"));
        assert.deepEqual(bad.map(({ job, index }) => `${job}[${index}]`), []);
      });

      test("names neither the upstream owner nor the fork owner, comments included", () => {
        const hits = text.split("\n").flatMap((l, i) => (/chu0119|shidevil/i.test(l) ? [`${i + 1}: ${l}`] : []));
        assert.deepEqual(hits, []);
      });

      test("the default token is never used to push a tag or a branch, or to open a PR", () => {
        // Allowed: the GitHub Release creation and the GHCR login, in localized-release.yml only.
        // Allowed: the GitHub Release creation and the GHCR login in localized-release.yml; in i18n-sync.yml, the
        // release.yml state read and the conflict issue (see defaultTokenUseAllowedInSync).
        const allowed = (job, step) =>
          (name === "localized-release.yml" &&
            (/^softprops\/action-gh-release@/.test(step.uses ?? "") ||
              (/^docker\/login-action@/.test(step.uses ?? "") && step.with?.registry === "ghcr.io"))) ||
          (name === "i18n-sync.yml" && defaultTokenUseAllowedInSync(doc, job, step));
        for (const { path, s } of strings(doc)) {
          if (!TOKEN_RE.test(s)) continue;
          const [top, job, key, index] = path;
          const ok = top === "jobs" && key === "steps" && allowed(job, doc.jobs[job].steps[index]);
          assert.ok(ok, `default token referenced at ${path.join(".")}`);
        }
        // A checkout without an explicit token persists the default one. A job that pushes or opens a PR (in its run
        // text or in an i18n/scripts/*.sh it runs) must either check out with the bot token, or persist nothing and
        // hand the bot token to every pushing step itself.
        for (const [job, j] of Object.entries(doc.jobs)) {
          const pushing = (j.steps ?? []).filter((s) => PUSH_RE.test(effectiveRun(s)));
          if (pushing.length === 0) continue;
          const co = (j.steps ?? []).filter((s) => /^actions\/checkout@/.test(s.uses ?? ""));
          assert.ok(co.length > 0, `${job} pushes without a checkout`);
          for (const s of co) {
            const viaCheckout = s.with?.token === BOT_TOKEN;
            const viaStep = s.with?.["persist-credentials"] === false && pushing.every((p) => Object.values(p.env ?? {}).includes(BOT_TOKEN));
            assert.ok(viaCheckout || viaStep, `${job} pushes: check out with I18N_BOT_TOKEN, or persist nothing and give each pushing step I18N_BOT_TOKEN`);
          }
        }
      });

      test("actions are used at the major versions upstream uses", () => {
        const upstream = new Map();
        for (const f of ["release.yml", "ci.yml"]) {
          for (const { step } of allSteps(load(f).doc)) {
            if (step.uses) upstream.set(step.uses.split("@")[0], step.uses.split("@")[1]);
          }
        }
        for (const { job, step } of allSteps(doc)) {
          if (!step.uses) continue;
          const [action, ver] = step.uses.split("@");
          if (upstream.has(action)) assert.equal(ver, upstream.get(action), `${job}: ${step.uses}`);
        }
      });
    });
  }
});

// ---- fingerprint -------------------------------------------------------------------------------------------------

describe("i18n/upstream-release-yml.sha256", () => {
  test("is the sha256sum line of .github/workflows/release.yml as it is in the repository", async () => {
    const line = await readFile(join(ROOT, "i18n/upstream-release-yml.sha256"), "utf8");
    const m = /^([0-9a-f]{64}) {2}\.github\/workflows\/release\.yml\n$/.exec(line);
    assert.ok(m, `not a sha256sum line: ${JSON.stringify(line)}`);
    const actual = createHash("sha256").update(await readFile(join(WF_DIR, "release.yml"))).digest("hex");
    assert.equal(m[1], actual, "release.yml changed: review it against localized-release.yml, then update the fingerprint");
  });
});

// ---- i18n-ci -----------------------------------------------------------------------------------------------------

describe("i18n-ci.yml", () => {
  const { doc } = load("i18n-ci.yml");

  test("runs on pull_request and on push to main, with the same paths", () => {
    assert.deepEqual(Object.keys(doc.on).sort(), ["pull_request", "push"]);
    assert.deepEqual(doc.on.push.branches, ["main"]);
    assert.deepEqual([...doc.on.pull_request.paths].sort(), [...doc.on.push.paths].sort());
  });

  test("paths cover every real file the test suite reads, so a sync PR that moves an anchor fails here", () => {
    const required = [
      ...VERIFY_FILES, // patches.test.mjs copies these
      "web/src/app/layout.tsx", // touchpoints.test.mjs
      "web/src/components/language-switcher.tsx", // rewrite / language-switcher tests read all of web/src
      "web/next.config.mjs", // touchpoints.test.mjs
      "web/package.json", // the web dependencies the TS loader resolves react from
      "web/package-lock.json",
      "i18n/UPSTREAM",
      "i18n/catalog.jsonl",
      "i18n/glossary.yml",
      "i18n/tools/src/cli.mjs",
      ".github/workflows/release.yml", // the fingerprint test
      ".github/workflows/ci.yml", // the i18n-sync gate mirrors its PostgreSQL service
      "i18n/scripts/pr-publish.sh", // effectiveRun and sync-scripts.test.mjs read i18n/scripts/*.sh
      ...NEW_WORKFLOWS.map((f) => `.github/workflows/${f}`), // this file
    ];
    for (const trigger of ["push", "pull_request"]) {
      const missing = required.filter((f) => !covered(doc.on[trigger].paths, f));
      assert.deepEqual(missing, [], `${trigger}.paths`);
    }
  });

  test("permissions are contents: read only", () => {
    assert.deepEqual(doc.permissions, { contents: "read" });
  });

  test("Node 22; npm ci in web/ (the tests load web/src with web's react) and in i18n/tools, then npm test", () => {
    const steps = allSteps(doc).map((x) => x.step);
    const node = findStep(steps, (s) => /^actions\/setup-node@/.test(s.uses ?? ""), "setup-node");
    assert.equal(String(node.step.with["node-version"]), "22");
    const webCi = findStep(steps, (s) => s["working-directory"] === "web" && /^npm ci\b/.test(s.run ?? ""), "npm ci in web");
    const tools = findStep(
      steps,
      (s) => s["working-directory"] === "i18n/tools" && /npm ci/.test(s.run ?? "") && /npm test/.test(s.run ?? ""),
      "npm ci && npm test in i18n/tools",
    );
    assert.ok(webCi.i < tools.i, "web dependencies must be installed before the tests run");
  });
});

// ---- i18n-release ------------------------------------------------------------------------------------------------

describe("i18n-release.yml", () => {
  const { text, doc } = load("i18n-release.yml");
  const steps = stepsOf(doc, Object.keys(doc.jobs)[0]);
  const tagStep = () => findStep(steps, runIncludes("git push"), "the tag push").step;

  test("triggers only on a push to main that changes i18n/UPSTREAM", () => {
    assert.deepEqual(doc.on, { push: { branches: ["main"], paths: ["i18n/UPSTREAM"] } });
  });

  test("one run at a time, never cancelled midway", () => {
    assert.deepEqual(doc.concurrency, { group: "i18n-release", "cancel-in-progress": false });
  });

  // R80: the checkout needs no secret, so a push that is not a release (merging this branch before the operator set
  // the token, for example) stays green; the bot token is required only right before the tag is pushed with it.
  test("a single job: checkout without a token, persisting nothing; the tag step alone gets I18N_BOT_TOKEN", () => {
    assert.equal(Object.keys(doc.jobs).length, 1);
    const co = findStep(steps, (s) => /^actions\/checkout@/.test(s.uses ?? ""), "checkout").step;
    assert.equal(co.with?.token, undefined);
    assert.equal(co.with?.["persist-credentials"], false, "nothing persisted: the push gets the bot token itself");
    assert.equal(tagStep().env?.I18N_BOT_TOKEN, "${{ secrets.I18N_BOT_TOKEN }}");
    const holders = [...strings(doc)].filter(({ s }) => s.includes("secrets.")).map(({ path }) => path.join("."));
    assert.deepEqual(holders, [`jobs.tag.steps.${steps.indexOf(tagStep())}.env.I18N_BOT_TOKEN`]);
    assert.doesNotMatch(text, TOKEN_RE);
  });

  test("I18N_BOT_TOKEN missing: a non-release push is still green; a release fails loud before ls-remote and the push", async () => {
    for (const [before, after] of [[undefined, "v0.4.130\n"], ["v1.2.3\n", "v1.2.3\n"]]) {
      const r = await releaseRepo({ before, after, buildSh: await patchedBuildSh() });
      const res = await runTag(r, { I18N_BOT_TOKEN: "" });
      assert.equal(res.code, 0, res.stdout + res.stderr);
      assert.match(res.stdout, /::notice::/);
      assert.doesNotMatch(res.stdout, /I18N_BOT_TOKEN/);
    }
    const shim = await lsRemoteFailingGit(); // a missing token must fail before ls-remote is even tried
    const r = await releaseRepo({ before: "v1.2.2\n", after: "v1.2.3\n", buildSh: await patchedBuildSh() });
    const res = await runTag(r, { I18N_BOT_TOKEN: "", PATH: `${shim}:${process.env.PATH}` });
    assert.notEqual(res.code, 0);
    assert.match(res.stdout, /::error::secret I18N_BOT_TOKEN is not set/);
    assert.doesNotMatch(res.stdout, /ls-remote/);
    assert.deepEqual(await originRefs(r.origin), ["refs/heads/main commit"]);
  });

  test("the bot token reaches git only as a github.com-scoped auth header in the environment, masked", () => {
    const run = tagStep().run;
    assert.match(run, /echo "::add-mask::\$header"/);
    assert.match(run, /GIT_CONFIG_KEY_0="http\.https:\/\/github\.com\/\.extraheader"/);
    assert.doesNotMatch(run, /\$I18N_BOT_TOKEN[^\n]*\bgit\b|\bgit\b[^\n]*\$I18N_BOT_TOKEN/, "never in a git argv");
  });

  test("the code-execution check itself: flags interpreters and repo scripts, allows git, grep and cat", () => {
    for (const bad of [
      "bash build.sh",
      "node i18n/tools/src/cli.mjs build-locales",
      "npm ci",
      "go test ./server/",
      "./build.sh --target linux/amd64",
      "FOO=1 ./build.sh",
      "if ./check.sh; then echo ok; fi",
      'x="$(node -e 1)"',
      "sh -c 'echo'",
      ". ./env.sh",
      "source env",
      "make",
      "build.sh",
    ]) {
      assert.notDeepEqual(runsRepoCode(bad), [], bad);
    }
    for (const good of [
      "grep -q 'selfupdate.Repo=' build.sh",
      "git push origin refs/tags/v1:refs/tags/v1",
      "tag=\"$(cat i18n/UPSTREAM)\"",
      'echo "::error::node npm go in a message"',
      "if ! grep -q 'x' build.sh; then exit 1; fi",
    ]) {
      assert.deepEqual(runsRepoCode(good), [], good);
    }
  });

  test("never runs repository code: only checkout, and no step executes a script or tool from the repo", () => {
    for (const s of steps) {
      if (s.uses) assert.match(s.uses, /^actions\/checkout@/, `unexpected action ${s.uses}`);
      if (s.run) assert.deepEqual(runsRepoCode(s.run), [], `${s.name ?? "step"} runs code`);
    }
  });

  test("full history (the pushed-over commit is needed); SHA and BEFORE reach the tag step through env", () => {
    const co = findStep(steps, (s) => /^actions\/checkout@/.test(s.uses ?? ""), "checkout").step;
    assert.equal(co.with?.["fetch-depth"], 0);
    assert.equal(tagStep().env?.SHA, "${{ github.sha }}");
    assert.equal(tagStep().env?.BEFORE, "${{ github.event.before }}");
  });

  /** Run the tag step on a releaseRepo, BEFORE = its previous commit unless given, with a fake bot token. */
  const runTag = (r, env = {}) => runStep(tagStep().run, r.work, { SHA: r.sha, BEFORE: r.before, I18N_BOT_TOKEN: "fake-bot-token", ...env });
  const ONLY_MAIN = ["refs/heads/main commit"];

  test("UPSTREAM went up: pushes exactly refs/tags/<tag>, annotated, at the commit, by the bot", async () => {
    const r = await releaseRepo({ before: "v1.2.2\n", after: "v1.2.3\n", buildSh: await patchedBuildSh() });
    const res = await runTag(r);
    assert.equal(res.code, 0, res.stdout + res.stderr);
    assert.equal(await git(r.origin, "cat-file", "-t", "refs/tags/v1.2.3"), "tag", "must be an annotated tag");
    assert.equal(await git(r.origin, "rev-parse", "refs/tags/v1.2.3^{commit}"), r.sha);
    const msg = await git(r.origin, "for-each-ref", "--format=%(contents)", "refs/tags/v1.2.3");
    assert.match(msg, /upstream v1\.2\.3/i);
    const tagger = await git(r.origin, "for-each-ref", "--format=%(taggername) %(taggeremail)", "refs/tags/v1.2.3");
    assert.match(tagger, /^pojun-i18n-bot </);
    assert.deepEqual((await originRefs(r.origin)).sort(), ["refs/heads/main commit", "refs/tags/v1.2.3 tag"]);
  });

  test("version order is numeric (v0.4.9 -> v0.4.10 is a release)", async () => {
    const r = await releaseRepo({ before: "v0.4.9\n", after: "v0.4.10\n", buildSh: await patchedBuildSh() });
    assert.equal((await runTag(r)).code, 0);
    assert.equal(await git(r.origin, "cat-file", "-t", "refs/tags/v0.4.10"), "tag");
  });

  test("bootstrap: the push that introduces i18n/UPSTREAM is not a release (skip, green, no tag)", async () => {
    const r = await releaseRepo({ before: undefined, after: "v0.4.130\n", buildSh: UNPATCHED_BUILD_SH });
    const res = await runTag(r);
    assert.equal(res.code, 0, res.stdout + res.stderr);
    assert.match(res.stdout, /::notice::.*introduces i18n\/UPSTREAM/);
    assert.deepEqual(await originRefs(r.origin), ONLY_MAIN);
  });

  test("all-zero BEFORE (no previous commit): skip, green, no tag", async () => {
    const r = await releaseRepo({ before: "v1.2.2\n", after: "v1.2.3\n", buildSh: await patchedBuildSh() });
    const res = await runTag(r, { BEFORE: "0".repeat(40) });
    assert.equal(res.code, 0, res.stdout + res.stderr);
    assert.match(res.stdout, /::notice::/);
    assert.deepEqual(await originRefs(r.origin), ONLY_MAIN);
  });

  test("UPSTREAM unchanged (trimmed): skip, green, no tag", async () => {
    const r = await releaseRepo({ before: " v1.2.3 \r\n", after: "v1.2.3\n", buildSh: await patchedBuildSh() });
    const res = await runTag(r);
    assert.equal(res.code, 0, res.stdout + res.stderr);
    assert.match(res.stdout, /::notice::.*still v1\.2\.3/);
    assert.deepEqual(await originRefs(r.origin), ONLY_MAIN);
  });

  for (const [before, after] of [["v1.2.4\n", "v1.2.3\n"], ["v0.4.10\n", "v0.4.9\n"], ["v2.0.0\n", "v1.9.9\n"]]) {
    test(`UPSTREAM went down (${before.trim()} -> ${after.trim()}): fails, no tag`, async () => {
      const r = await releaseRepo({ before, after, buildSh: await patchedBuildSh() });
      const res = await runTag(r);
      assert.notEqual(res.code, 0);
      assert.match(res.stdout, /::error::.*not newer/);
      assert.deepEqual(await originRefs(r.origin), ONLY_MAIN);
    });
  }

  test("previous UPSTREAM not a vX.Y.Z: fails, no tag", async () => {
    const r = await releaseRepo({ before: "garbage\n", after: "v1.2.3\n", buildSh: await patchedBuildSh() });
    assert.notEqual((await runTag(r)).code, 0);
    assert.deepEqual(await originRefs(r.origin), ONLY_MAIN);
  });

  test("BEFORE not in the clone: fails, no tag", async () => {
    const r = await releaseRepo({ before: "v1.2.2\n", after: "v1.2.3\n", buildSh: await patchedBuildSh() });
    assert.notEqual((await runTag(r, { BEFORE: "1".repeat(40) })).code, 0);
    assert.deepEqual(await originRefs(r.origin), ONLY_MAIN);
  });

  test("build.sh without the apply-patches edits: fails naming the cause, no tag (the version is not burned)", async () => {
    const r = await releaseRepo({ before: "v1.2.2\n", after: "v1.2.3\n", buildSh: UNPATCHED_BUILD_SH });
    const res = await runTag(r);
    assert.notEqual(res.code, 0);
    assert.match(res.stdout, /apply-patches has not been applied to this commit; refusing to burn the version/);
    assert.deepEqual(await originRefs(r.origin), ONLY_MAIN);
  });

  test("tag already on origin: logs a skip, exits 0, origin unchanged", async () => {
    const r = await releaseRepo({ before: "v1.2.2\n", after: "v1.2.3\n", buildSh: await patchedBuildSh() });
    await git(r.seed, "tag", "v1.2.3");
    await git(r.seed, "push", "-q", r.origin, "refs/tags/v1.2.3");
    const before = await originRefs(r.origin);
    const res = await runTag(r);
    assert.equal(res.code, 0, res.stderr);
    assert.match(res.stdout, /already exists/);
    assert.deepEqual(await originRefs(r.origin), before);
  });

  for (const bad of ["v1.2", "1.2.3", "v1.2.3-rc1", "v1.2.3 \n", "", "v1.2.3\nv1.2.4\n", "v01.2.3x", "../v1.2.3"]) {
    test(`invalid UPSTREAM ${JSON.stringify(bad)}: fails, nothing pushed`, async () => {
      const r = await releaseRepo({ before: "v0.0.1\n", after: bad, buildSh: await patchedBuildSh() });
      const res = await runTag(r);
      assert.notEqual(res.code, 0);
      assert.deepEqual(await originRefs(r.origin), ONLY_MAIN);
    });
  }

  test("ls-remote fails (exit 128) while origin is reachable: fails instead of treating it as `tag absent`", async () => {
    const r = await releaseRepo({ before: "v1.2.2\n", after: "v1.2.3\n", buildSh: await patchedBuildSh() });
    const shim = await lsRemoteFailingGit();
    const res = await runTag(r, { PATH: `${shim}:${process.env.PATH}` });
    assert.notEqual(res.code, 0);
    assert.match(res.stdout, /::error::git ls-remote failed \(exit 128\)/);
    assert.deepEqual(await originRefs(r.origin), ONLY_MAIN, "a push would have succeeded: nothing may be pushed");
  });

  test("origin unreachable: fails, nothing pushed", async () => {
    const r = await releaseRepo({ before: "v1.2.2\n", after: "v1.2.3\n", buildSh: await patchedBuildSh() });
    await git(r.work, "remote", "set-url", "origin", join(dirname(r.origin), "nowhere.git"));
    assert.notEqual((await runTag(r)).code, 0);
    assert.deepEqual(await originRefs(r.origin), ONLY_MAIN);
  });
});

// ---- localized-release -------------------------------------------------------------------------------------------

describe("localized-release.yml", () => {
  const { doc } = load("localized-release.yml");

  test("triggers on v* tags; top-level permissions are contents: read only", () => {
    assert.deepEqual(doc.on, { push: { tags: ["v*"] } });
    assert.deepEqual(doc.permissions, { contents: "read" });
  });

  test("repository code never runs with a write token: write is granted per job, only where needed", () => {
    const want = {
      guard: { contents: "read" },
      frontend: { contents: "read" },
      binaries: { contents: "read" },
      "docker-cred-check": { contents: "read" },
      release: { contents: "write" }, // creates the GitHub Release
      docker: { contents: "read", packages: "write" }, // pushes the image
    };
    assert.deepEqual(Object.keys(doc.jobs).sort(), Object.keys(want).sort());
    for (const [job, perms] of Object.entries(want)) assert.deepEqual(doc.jobs[job].permissions, perms, job);
  });

  test("no checkout persists its credentials", () => {
    const checkouts = allSteps(doc).filter(({ step }) => /^actions\/checkout@/.test(step.uses ?? ""));
    assert.ok(checkouts.length >= 5);
    for (const { job, step } of checkouts) assert.equal(step.with?.["persist-credentials"], false, job);
  });

  describe("the tag guard", () => {
    const guard = () => findStep(stepsOf(doc, "guard"), (s) => typeof s.run === "string", "guard run step");

    test("a guard job that every other job depends on", () => {
      assert.ok(doc.jobs.guard, "jobs.guard");
      assert.equal(doc.jobs.guard.needs, undefined);
      for (const job of Object.keys(doc.jobs)) {
        if (job !== "guard") assert.ok(ancestors(doc, job).has("guard"), `${job} must need guard`);
      }
    });

    test("checks out full history, then its first command step is the check, fed by env", () => {
      const steps = stepsOf(doc, "guard");
      assert.match(steps[0].uses, /^actions\/checkout@/);
      assert.equal(steps[0].with?.["fetch-depth"], 0);
      assert.equal(guard().i, 1);
      assert.equal(guard().step.env?.TAG, "${{ github.ref_name }}");
    });

    const cases = [
      ["v1.2.3", "v1.2.3\n", true, "tag equals UPSTREAM"],
      ["v1.2.4", "v1.2.3\n", false, "tag differs from UPSTREAM"],
      ["v1.2", "v1.2\n", false, "not vX.Y.Z (even though equal)"],
      ["v1.2.3-rc1", "v1.2.3-rc1\n", false, "pre-release suffix"],
      ["v1.2.3", "", false, "empty UPSTREAM"],
    ];
    for (const [tag, upstream, ok, what] of cases) {
      test(`${what}: ${ok ? "passes" : "fails"}`, async () => {
        const r = await repoPair(upstream);
        const res = await runStep(guard().step.run, r.work, { TAG: tag });
        if (ok) assert.equal(res.code, 0, res.stdout + res.stderr);
        else assert.notEqual(res.code, 0);
      });
    }

    test("UPSTREAM missing: fails", async () => {
      const r = await repoPair("v1.2.3\n");
      await rm(join(r.work, "i18n/UPSTREAM"));
      assert.notEqual((await runStep(guard().step.run, r.work, { TAG: "v1.2.3" })).code, 0);
    });

    test("tagged commit not on main (e.g. the unreviewed sync/upstream branch): fails", async () => {
      const r = await repoPair("v1.2.3\n");
      await git(r.work, "checkout", "-q", "-b", "side");
      await writeFile(join(r.work, "x"), "x");
      await git(r.work, "add", "x");
      await git(r.work, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "-m", "side");
      const res = await runStep(guard().step.run, r.work, { TAG: "v1.2.3" });
      assert.notEqual(res.code, 0);
      assert.match(res.stdout + res.stderr, /main/);
    });
  });

  describe("frontend", () => {
    const steps = () => stepsOf(doc, "frontend");

    test("npm ci in web and in i18n/tools", () => {
      findStep(steps(), (s) => s["working-directory"] === "web" && /^npm ci\b/.test(s.run ?? ""), "npm ci in web");
      findStep(steps(), (s) => s["working-directory"] === "i18n/tools" && /^npm ci\b/.test(s.run ?? ""), "npm ci in i18n/tools");
    });

    test("build-locales for zh,en,ja,ko from the repo root, --out outside web/, uploaded as the artifact", () => {
      const { step } = findStep(steps(), runIncludes("build-locales"), "build-locales");
      const argv = step.run.trim().split(/\s+/);
      assert.deepEqual(argv.slice(0, 3), ["node", "i18n/tools/src/cli.mjs", "build-locales"]);
      const opt = (k) => {
        const i = argv.indexOf(`--${k}`);
        assert.ok(i > 0 && argv[i + 1], `--${k}`);
        return argv[i + 1];
      };
      assert.equal(step["working-directory"], undefined, "run from the repository root");
      assert.deepEqual(opt("locales").split(",").sort(), ["en", "ja", "ko", "zh"]);
      const web = resolve(ROOT, opt("web"));
      assert.equal(web, resolve(ROOT, "web"));
      const out = resolve(ROOT, opt("out"));
      const rel = relative(web, out);
      assert.ok(rel.startsWith("..") || isAbsolute(rel), `--out ${opt("out")} must not be web/ or inside it`);
      assert.equal(opt("out"), "server/webui/dist");
      const up = findStep(steps(), (s) => /^actions\/upload-artifact@/.test(s.uses ?? ""), "upload").step;
      assert.equal(up.with.path, opt("out"));
      assert.equal(up.with.name, "web-dist");
    });

    test("builds the installer, refusing an unseeded catalog (--require-translations), and uploads it as the 'installer' artifact", () => {
      const build = findStep(steps(), runIncludes("build-installer"), "build-installer");
      assert.equal(
        build.step.run.trim(),
        "node i18n/tools/src/cli.mjs build-installer --install-sh install.sh --out dist-installer/install.sh --require-translations",
      );
      const uploads = steps().filter((s) => /^actions\/upload-artifact@/.test(s.uses ?? ""));
      const up = uploads.find((s) => s.with?.name === "installer");
      assert.ok(up, "an upload-artifact step named installer");
      assert.equal(up.with.path, "dist-installer/install.sh");
    });
  });

  describe("binaries", () => {
    const steps = () => stepsOf(doc, "binaries");
    const build = () => findStep(steps(), (s) => /\.\/build\.sh/.test(s.run ?? "") && s.env?.POJUN_PACKAGE === "1", "the release build");
    const linuxAmd64 = (s) => /matrix\.goos == 'linux'/.test(s.if ?? "") && /matrix\.goarch == 'amd64'/.test(s.if ?? "");

    test("the per-locale dist is downloaded into server/webui/dist", () => {
      const dl = findStep(steps(), (s) => /^actions\/download-artifact@/.test(s.uses ?? ""), "download").step;
      assert.deepEqual(dl.with, { name: "web-dist", path: "server/webui/dist" });
    });

    test("the build step's env carries POJUN_UPDATE_REPO = github.repository and upstream's knobs", () => {
      const { env } = build().step;
      assert.equal(env.POJUN_UPDATE_REPO, "${{ github.repository }}");
      assert.equal(env.POJUN_BUILD_VERSION, "${{ github.ref_name }}");
      assert.equal(env.POJUN_SKIP_FRONTEND, "1");
      assert.equal(env.POJUN_SKIP_NPM_CI, "1");
      assert.equal(env.POJUN_COMPRESS, "0");
      assert.equal(env.POJUN_PACKAGE_DIR, "dist");
    });

    test("linux/amd64: the embedui smoke test runs against the downloaded dist before the real build", () => {
      const smoke = findStep(steps(), runIncludes("TestWebuiEmbeddedDistSmoke"), "embedui smoke");
      assert.match(smoke.step.run, /go test -tags embedui \.\/server\/ -run TestWebuiEmbeddedDistSmoke -count=1/);
      assert.ok(linuxAmd64(smoke.step), "linux/amd64 leg");
      assert.ok(smoke.i < build().i);
    });

    test("the KillWxapkg build is kept (hosttools downloads that asset from our release)", () => {
      const k = findStep(steps(), runIncludes("Ackites/KillWxapkg"), "KillWxapkg").step;
      assert.match(k.if, /matrix\.goos == 'linux'/);
    });

    describe("R64 probe", () => {
      const probe = () => findStep(steps(), (s) => /grep -a/.test(s.run ?? ""), "probe");

      test("linux/amd64, after the real build, probe repo from run_id/run_attempt, no packaging", () => {
        const { i, step } = probe();
        assert.ok(linuxAmd64(step));
        assert.ok(i > build().i);
        assert.equal(step.env.PROBE, "ci-probe/${{ github.run_id }}-${{ github.run_attempt }}");
        assert.equal(step.env.POJUN_PACKAGE, "0");
        assert.match(step.run, /POJUN_UPDATE_REPO="\$PROBE"/);
        assert.match(step.run, /POJUN_OUTPUT_DIR="\$RUNNER_TEMP\//, "the probe must not write under dist/");
      });

      /** Run the probe with a fake build.sh, in a dir whose dist/ holds the "real" binary. */
      async function runProbe(fakeBuild, realBinary) {
        const dir = await tmp("pojun-wf-probe-");
        const runnerTemp = join(dir, "runner-temp");
        await mkdir(runnerTemp);
        await writeFile(join(dir, "build.sh"), `#!/usr/bin/env bash\nset -eu\n${fakeBuild}\n`, { mode: 0o755 });
        await mkdir(join(dir, "dist/pojun-linux-amd64"), { recursive: true });
        if (realBinary !== null) await writeFile(join(dir, "dist/pojun-linux-amd64/pojun"), realBinary);
        const { step } = probe();
        const env = { ...step.env, PROBE: "ci-probe/42-1", RUNNER_TEMP: runnerTemp };
        delete env.POJUN_BUILD_VERSION;
        return runStep(step.run, dir, env);
      }
      const writesRepo = (repoExpr) =>
        `out="\${POJUN_OUTPUT_DIR:-dist}/pojun-linux-amd64"; mkdir -p "$out"; printf 'bin\\0%s\\0bin' "${repoExpr}" > "$out/pojun"`;

      test("passes when build.sh honours POJUN_UPDATE_REPO and POJUN_OUTPUT_DIR", async () => {
        const res = await runProbe(writesRepo("$POJUN_UPDATE_REPO"), "real\0owner/name\0");
        assert.equal(res.code, 0, res.stdout + res.stderr);
      });

      test("fails when the override does not reach the binary (an unpatched build.sh)", async () => {
        const res = await runProbe(writesRepo("upstream/default"), "real\0owner/name\0");
        assert.notEqual(res.code, 0);
      });

      test("fails when the real binary carries the probe value", async () => {
        const res = await runProbe(writesRepo("$POJUN_UPDATE_REPO"), "real\0ci-probe/42-1\0");
        assert.notEqual(res.code, 0);
      });

      test("fails when the real binary is missing (absent file is not `string absent`)", async () => {
        const res = await runProbe(writesRepo("$POJUN_UPDATE_REPO"), null);
        assert.notEqual(res.code, 0);
        assert.match(res.stdout, /::error::the release binary .* is missing/);
      });
    });
  });

  describe("release", () => {
    const notes = () => findStep(stepsOf(doc, "release"), runIncludes("CHANGELOG.md"), "release notes").step;

    test("downloads the 'installer' artifact into dist/install.sh instead of copying the repository's", () => {
      const steps = stepsOf(doc, "release");
      assert.ok(
        !steps.some((s) => /cp install\.sh dist\/install\.sh/.test(s.run ?? "")),
        "no more copying install.sh straight from the repository",
      );
      const dl = steps.find((s) => /^actions\/download-artifact@/.test(s.uses ?? "") && s.with?.name === "installer");
      assert.ok(dl, "a download-artifact step named installer");
      assert.equal(dl.with.path, "dist");
    });

    test("notes get the repository from github.repository through env; body_path is that file", () => {
      assert.equal(notes().env?.REPO, "${{ github.repository }}");
      const gh = findStep(stepsOf(doc, "release"), (s) => /^softprops\/action-gh-release@/.test(s.uses ?? ""), "gh-release").step;
      assert.equal(gh.with.body_path, "${{ runner.temp }}/release-notes.md");
    });

    const CHANGELOG = "# Changelog\n\n## [1.2.3] - 2026-12-01\n\n- fixed [x]\n\n## [1.2.2]\n\n- older\n";
    async function runNotes(changelog) {
      const dir = await tmp("pojun-wf-notes-");
      await writeFile(join(dir, "CHANGELOG.md"), changelog);
      const res = await runStep(notes().run, dir, {
        REPO: "Some-Owner/Pojun-English",
        GITHUB_REF_NAME: "v1.2.3",
        RUNNER_TEMP: dir,
      });
      let body = "";
      try {
        body = await readFile(join(dir, "release-notes.md"), "utf8");
      } catch {}
      return { ...res, body };
    }

    test("install command, image and CHANGELOG link name our repository; the version's section is included", async () => {
      const { code, body, stderr } = await runNotes(CHANGELOG);
      assert.equal(code, 0, stderr);
      assert.ok(body.includes("curl -fsSL https://github.com/Some-Owner/Pojun-English/releases/latest/download/install.sh | sudo bash"));
      assert.ok(body.includes("ghcr.io/some-owner/pojun-english:v1.2.3"));
      assert.ok(body.includes("https://github.com/Some-Owner/Pojun-English/blob/main/CHANGELOG.md"));
      assert.ok(body.includes("- fixed [x]"));
      assert.ok(!body.includes("- older"), "only this version's section");
    });

    test("no CHANGELOG section for the version: fails, as upstream", async () => {
      const { code, stdout } = await runNotes("# Changelog\n\n## [1.2.2]\n\n- older\n");
      assert.notEqual(code, 0);
      assert.match(stdout, /::error::/);
    });
  });

  describe("docker", () => {
    const images = () => findStep(stepsOf(doc, "docker"), (s) => s.id === "images", "image list").step;

    test("the owner comes from github.repository_owner through env", () => {
      assert.equal(images().env?.OWNER, "${{ github.repository_owner }}");
    });

    for (const [ok, user, want] of [
      ["true", "hubuser", "ghcr.io/some-owner/pojun-english,hubuser/pojun-english"],
      ["false", "hubuser", "ghcr.io/some-owner/pojun-english"],
    ]) {
      test(`lower-cases the owner for GHCR; Docker Hub ${ok === "true" ? "added" : "skipped"}`, async () => {
        const dir = await tmp("pojun-wf-img-");
        const out = join(dir, "out");
        await writeFile(out, "");
        const res = await runStep(images().run, dir, {
          OWNER: "Some-Owner",
          DOCKERHUB_OK: ok,
          DOCKERHUB_USERNAME: user,
          GITHUB_OUTPUT: out,
        });
        assert.equal(res.code, 0, res.stderr);
        assert.equal(await readFile(out, "utf8"), `images=${want}\n`);
      });
    }

    test("GHCR login is the only other use of the default token", () => {
      const login = findStep(stepsOf(doc, "docker"), (s) => s.with?.registry === "ghcr.io", "ghcr login").step;
      assert.equal(login.with.password, "${{ secrets.GITHUB_TOKEN }}");
    });
  });
});

// ---- README: the repository settings that keep upstream-controlled runs away from main (R75) ----------------------

describe("i18n/README.md requires every setting that keeps a workflow token from reaching main", () => {
  const readme = readFileSync(join(ROOT, "i18n/README.md"), "utf8");
  for (const [what, re] of [
    ["direct pushes blocked", /Direct pushes blocked: changes only through pull requests/],
    ["no bypass for GitHub Actions", /\*\*No bypass\*\* for GitHub Actions or the GitHub Actions app/],
    ["a human approving review", /\*\*At least 1 approving review\*\* from a human required/],
    ["stale approvals dismissed", /Stale approvals dismissed when new commits are pushed/],
    ["Actions may not approve PRs", /"Allow GitHub Actions to create and approve pull requests" left off/],
    // R86: an allowlisted name is trusted whatever its later content.
    ["an allowlisted workflow is disabled unless its future versions are accepted", /The allowlist trusts a name, not content\. Unless you accept that every future upstream version of this file runs before review, disable it/],
    ["only upstream's three workflows are said to be disabled", /^- Upstream's three workflows are disabled \(step 5\)/m],
    ["an allowlisted workflow left enabled is not covered", /What is \*\*not\*\* covered:[^\n]*an allowlisted workflow left enabled/],
    ["the tag rule stops only v* tags", /stops only `v\*` tags/],
    ["review: only allowlisted names may appear", /only names on `i18n\/upstream-workflows\.txt` may appear/],
    ["files that are not workflows under .github/workflows", /can never be on the allowlist/],
    ["the hand-merge guard line runs from the repository root", /Both issues' hand-merge commands end with [^\n]*from the repository root/],
  ]) {
    test(what, () => assert.match(readme, re));
  }
});

// ---- continue-on-error only where a failure must be recorded, not stop the job -----------------------------------

describe("continue-on-error: only on the i18n-sync gate steps", () => {
  // The gate job records every gate's outcome for the PR; a failure anywhere else must stop its job.
  const GATE_IDS = ["go-mod", "go-build", "go-vet", "go-test", "web-npm-ci", "web-tsc", "web-test", "i18n-test", "build-locales", "installer-build", "installer-smoke", "embedui-smoke", "probe"];
  for (const name of NEW_WORKFLOWS) {
    test(`${name}: no job and no other step continues on error`, () => {
      const { doc } = load(name);
      for (const [job, j] of Object.entries(doc.jobs)) {
        assert.equal(j["continue-on-error"], undefined, `${name}: job ${job}`);
        for (const step of j.steps ?? []) {
          if (step["continue-on-error"] === undefined) continue;
          const allowed = name === "i18n-sync.yml" && job === "gate" && GATE_IDS.includes(step.id) && step["continue-on-error"] === true;
          assert.ok(allowed, `${name}: ${job} step ${step.id ?? step.name ?? step.uses}`);
        }
      }
    });
  }
});

// ---- R72: secrets in the environment, no cache on the release path ---------------------------------------------

describe("I18N_LLM_API_KEY and I18N_BOT_TOKEN are secrets of the environment i18n-sync (main only)", () => {
  for (const name of NEW_WORKFLOWS) {
    test(`${name}: every job that names either secret declares environment i18n-sync (except i18n-sync's secret-scope probe)`, () => {
      const { doc } = load(name);
      for (const [job, j] of Object.entries(doc.jobs)) {
        // ANTHROPIC_API_KEY (the old name) is matched too: should it come back, it must obey the same rule.
        const refs = [...strings(j)].filter(({ s }) => /secrets\.(I18N_LLM_API_KEY|ANTHROPIC_API_KEY|I18N_BOT_TOKEN)\b/.test(s));
        if (refs.length === 0) continue;
        if (name === "i18n-sync.yml" && job === "secret-scope") {
          // Its whole point is to have no environment; it may only compare the secrets with '' in its step env.
          assert.equal(j.environment, undefined, `${name}: ${job} must declare no environment`);
          for (const { path, s } of refs) {
            assert.match(s, /^\$\{\{ secrets\.(I18N_LLM_API_KEY|I18N_BOT_TOKEN) != '' \}\}$/, `${job}: ${path.join(".")}`);
            assert.deepEqual([path[0], path[1], path[2]], ["steps", 0, "env"], `${job}: ${path.join(".")}`);
          }
          continue;
        }
        assert.equal(j.environment, "i18n-sync", `${name}: ${job}`);
      }
      assert.ok(![...strings(doc.env ?? {})].some(({ s }) => /secrets\./.test(s)), `${name}: workflow-level env holds a secret`);
    });
  }
});

describe("no Actions cache in i18n-sync.yml and localized-release.yml", () => {
  for (const name of ["i18n-sync.yml", "localized-release.yml"]) {
    test(`${name}: no cache action, no gha cache, setup-go cache: false, setup-node without cache and package-manager-cache: false`, () => {
      const { text, doc } = load(name);
      assert.doesNotMatch(text, /type=gha/);
      let setups = 0;
      for (const { job, step } of allSteps(doc)) {
        const action = (step.uses ?? "").split("@")[0];
        assert.notEqual(action, "actions/cache", job);
        if (!action.startsWith("actions/setup-")) continue;
        setups++;
        assert.equal(step.with?.["cache-dependency-path"], undefined, `${job}: ${action}`);
        // setup-go caches unless told not to (its default is true), so `cache: false` is required there.
        if (action === "actions/setup-go") assert.equal(step.with?.cache, false, `${job}: setup-go`);
        else assert.equal(step.with?.cache, undefined, `${job}: ${action}`);
        // setup-node v5 caches npm by itself when package.json names a packageManager.
        if (action === "actions/setup-node") assert.equal(step.with?.["package-manager-cache"], false, `${job}: setup-node`);
      }
      assert.ok(setups > 0);
    });
  }
});

// ---- i18n-sync ---------------------------------------------------------------------------------------------------

describe("i18n-sync.yml", () => {
  let cached;
  const wf = () => (cached ??= load("i18n-sync.yml"));
  const doc = () => wf().doc;
  const steps = (job) => doc().jobs[job].steps;
  const READY = "steps.sync.outputs.status == 'ready'";
  const isCheckout = (s) => /^actions\/checkout@/.test(s.uses ?? "");
  const usesAction = (name) => (s) => (s.uses ?? "").split("@")[0] === name;
  const ci = () => load("ci.yml").doc;
  const tools = (s) => s["working-directory"] === "i18n/tools";

  // The sync job's steps, by what they do (a predicate each; the test below asserts their order).
  const SYNC_STEPS = {
    preflight: (s) => /disabled_manually/.test(s.run ?? ""),
    checkout: isCheckout,
    environment: (s) => (s.run ?? "").trim() === "bash i18n/scripts/check-environment.sh",
    halt: (s) => (s.run ?? "").trim() === "bash i18n/scripts/halt-check.sh",
    fetchBranch: (s) => /git ls-remote --exit-code --heads origin/.test(s.run ?? ""),
    setupNode: usesAction("actions/setup-node"),
    npmCi: (s) => tools(s) && s.run === "npm ci",
    sync: (s) => s.id === "sync",
    guard: (s) => /git diff --quiet refs\/remotes\/origin\/main HEAD -- i18n\/tools i18n\/scripts/.test(s.run ?? ""),
    workflowGuard: (s) => (s.run ?? "").trim() === "bash i18n/scripts/workflow-guard.sh",
    identity: (s) => /git config user\.email/.test(s.run ?? ""),
    applyPatches: (s) => /node src\/cli\.mjs apply-patches/.test(s.run ?? ""),
    fingerprint: (s) => s.id === "fingerprint",
    lock: (s) => /node src\/cli\.mjs lock-human-edits/.test(s.run ?? ""),
    collect: (s) => /node src\/cli\.mjs collect/.test(s.run ?? ""),
    translate: (s) => /node src\/cli\.mjs translate/.test(s.run ?? ""),
    translateStatus: (s) => s.id === "translate-status",
    commitCatalog: (s) => /git add -- i18n\/catalog\.jsonl/.test(s.run ?? ""),
    handover: (s) => /git bundle create/.test(s.run ?? ""),
    upload: usesAction("actions/upload-artifact"),
    translateRan: (s) => s.id === "translate-ran",
  };
  const syncStep = (what) => findStep(steps("sync"), SYNC_STEPS[what], what);

  test("triggers every 30 minutes and by hand; one run at a time, never cancelled midway; top-level contents: read", () => {
    // :17 and :47, not :00 and :30: GitHub delays scheduled runs at the start of the hour and may drop them under load.
    assert.deepEqual(doc().on, { schedule: [{ cron: "17,47 * * * *" }], workflow_dispatch: {} });
    assert.deepEqual(doc().concurrency, { group: "i18n-sync", "cancel-in-progress": false });
    assert.deepEqual(doc().permissions, { contents: "read" });
  });

  test("six jobs; needs and conditions exactly: sync after secret-scope, gate and conflict after sync, publish after both, halt-marker after all", () => {
    const j = doc().jobs;
    assert.deepEqual(Object.keys(j).sort(), ["conflict", "gate", "halt-marker", "publish", "secret-scope", "sync"]);
    assert.equal(j["secret-scope"].needs, undefined);
    assert.equal(j["secret-scope"].if, undefined);
    assert.equal(j.sync.needs, "secret-scope");
    assert.deepEqual(j["halt-marker"].needs, ["sync", "gate", "publish"]);
    assert.equal(j["halt-marker"].if, "always()", "after every run, whatever failed");
    for (const job of ["sync", "gate", "publish", "conflict", "halt-marker"]) assert.ok(ancestors(doc(), job).has("secret-scope"), `${job} must depend on secret-scope`);
    assert.equal(j.gate.needs, "sync");
    assert.deepEqual(j.publish.needs, ["sync", "gate"]);
    assert.equal(j.conflict.needs, "sync");
    assert.equal(j.sync.if, undefined);
    assert.equal(j.gate.if, "needs.sync.outputs.status == 'ready'");
    // A refused workflow change fails the sync job (fail closed) and still needs its issue.
    assert.equal(j.conflict.if, "${{ !cancelled() && (needs.sync.outputs.status == 'conflict' || needs.sync.outputs.workflow_guard != '') }}");
    // Publish runs whatever the gate's result (a red or failed gate is shown on a draft PR; a missing gate.json fails
    // publish), but not after a human cancelled the run, and only after a successful sync.
    assert.equal(j.publish.if, "${{ !cancelled() && needs.sync.result == 'success' && needs.sync.outputs.status == 'ready' }}");
  });

  test("explicit, minimal permissions on every job", () => {
    const want = {
      "secret-scope": {}, // explicit and empty: the job reads two booleans and nothing else
      sync: { contents: "read", actions: "read", issues: "read" }, // the release.yml state, the environment, the halt issue
      gate: { contents: "read" },
      publish: { contents: "read" }, // the bot token carries its own rights
      conflict: { contents: "read", issues: "write" },
      "halt-marker": { contents: "read", issues: "write" },
    };
    for (const [job, perms] of Object.entries(want)) assert.deepEqual(doc().jobs[job].permissions, perms, job);
  });

  describe("secret-scope: neither sync secret may be a repository or organization secret", () => {
    const job = () => doc().jobs["secret-scope"];
    const step = () => job().steps[0];

    test("no environment, empty permissions, no checkout, one step fed by two booleans", () => {
      assert.equal(job().environment, undefined);
      assert.deepEqual(job().permissions, {});
      assert.equal(job().steps.length, 1);
      assert.equal(step().uses, undefined, "no action, no checkout");
      assert.deepEqual(step().env, {
        LLM_KEY_VISIBLE: "${{ secrets.I18N_LLM_API_KEY != '' }}",
        BOT_TOKEN_VISIBLE: "${{ secrets.I18N_BOT_TOKEN != '' }}",
      });
      assert.doesNotMatch(step().run, /\$\{\{/);
    });

    const run = async (llmKey, bot) => runStep(step().run, await tmp("pojun-wf-scope-"), { LLM_KEY_VISIBLE: llmKey, BOT_TOKEN_VISIBLE: bot });
    const MOVE = "move it into the environment i18n-sync and delete the repository/organization secret";

    test("false/false: passes", async () => {
      const r = await run("false", "false");
      assert.equal(r.code, 0, r.stdout + r.stderr);
      assert.doesNotMatch(r.stdout, /::error::/);
    });

    for (const [a, b, names] of [
      ["true", "false", ["I18N_LLM_API_KEY"]],
      ["false", "true", ["I18N_BOT_TOKEN"]],
      ["true", "true", ["I18N_LLM_API_KEY", "I18N_BOT_TOKEN"]],
    ]) {
      test(`${a}/${b}: fails, naming ${names.join(" and ")}`, async () => {
        const r = await run(a, b);
        assert.notEqual(r.code, 0);
        const errors = r.stdout.split("\n").filter((l) => l.startsWith("::error::"));
        assert.deepEqual(errors.map((l) => /::error::(\S+)/.exec(l)[1]), names);
        for (const l of errors) assert.ok(l.includes(MOVE), l);
      });
    }

    for (const [a, b] of [["", "false"], ["false", ""], ["True", "false"], ["false", "1"], ["yes", "no"]]) {
      test(`unexpected values ${JSON.stringify(a)}/${JSON.stringify(b)}: fails closed`, async () => {
        const r = await run(a, b);
        assert.notEqual(r.code, 0);
        assert.match(r.stdout, /::error::cannot tell whether/);
      });
    }
  });

  test("one checkout per job, none persists credentials; sync, gate and publish fetch the full history", () => {
    for (const job of ["sync", "gate", "publish", "conflict", "halt-marker"]) {
      const co = steps(job).filter(isCheckout);
      assert.equal(co.length, 1, job);
      assert.equal(co[0].with?.["persist-credentials"], false, job);
      if (!["conflict", "halt-marker"].includes(job)) assert.equal(co[0].with?.["fetch-depth"], 0, `${job}: fetch-depth 0 (the sync CLI refuses shallow clones; bundles need the base)`);
    }
  });

  test("the bot author is one workflow-level constant", () => {
    assert.deepEqual(doc().env, { I18N_BOT_AUTHOR: "pojun-i18n-bot <pojun-i18n-bot@users.noreply.github.com>" });
  });

  /** Every `secrets.X` in the workflow: {name, form: "value" | "presence" | "other", path}. */
  const secretRefs = () =>
    [...strings(doc())].flatMap(({ path, s }) =>
      [...s.matchAll(/secrets\.([A-Za-z0-9_]+)/g)].map(([, name]) => ({
        name,
        form: s === `\${{ secrets.${name} }}` ? "value" : s === `\${{ secrets.${name} != '' }}` ? "presence" : "other",
        path: path.join("."),
      })),
    );

  test("the old key name is gone: no ANTHROPIC_ anywhere in i18n-sync.yml or check-environment.sh", () => {
    assert.doesNotMatch(wf().text, /ANTHROPIC/);
    assert.doesNotMatch(readFileSync(join(ROOT, "i18n/scripts/check-environment.sh"), "utf8"), /ANTHROPIC/);
    assert.match(readFileSync(join(ROOT, "i18n/scripts/check-environment.sh"), "utf8"), /put I18N_LLM_API_KEY and I18N_BOT_TOKEN there/);
  });

  const PROVIDER_VARIABLES = ["I18N_LLM_PROFILE", "I18N_LLM_BASE_URL", "I18N_MODEL", "I18N_PRICE_INPUT_PER_MTOK", "I18N_PRICE_OUTPUT_PER_MTOK"];
  // Environment secrets, so a public repository's logs mask which provider and model run (a variable is printed).
  const PROVIDER_SECRETS = ["I18N_LLM_BASE_URL", "I18N_MODEL"];
  const CAP_VARIABLES = ["I18N_MAX_USD_PER_RUN", "I18N_MAX_REQUESTS_PER_RUN"];

  test("the provider variables reach the translate step only, each as a plain ${{ vars.X }} (an unset one arrives as '')", () => {
    const tr = syncStep("translate").i;
    for (const name of PROVIDER_VARIABLES) {
      const refs = [...strings(doc())].filter(({ s }) => s.includes(`vars.${name}`));
      const expected = PROVIDER_SECRETS.includes(name) ? [] : [[`jobs.sync.steps.${tr}.env.${name}`, `\${{ vars.${name} }}`]];
      assert.deepEqual(refs.map(({ path, s }) => [path.join("."), s]), expected, name);
    }
  });

  // Task 19: the preflight requires at least one of the two caps (which one a profile needs is the CLI's rule), so both
  // cap variables reach it; no provider variable does (M18).
  test("the two cap variables reach exactly the preflight and the translate step, each as a plain ${{ vars.X }}", () => {
    const pre = syncStep("preflight").i;
    const tr = syncStep("translate").i;
    for (const name of CAP_VARIABLES) {
      const refs = [...strings(doc())].filter(({ s }) => s.includes(`vars.${name}`));
      assert.deepEqual(
        refs.map(({ path, s }) => [path.join("."), s]),
        [
          [`jobs.sync.steps.${pre}.env.${name}`, `\${{ vars.${name} }}`],
          [`jobs.sync.steps.${tr}.env.${name}`, `\${{ vars.${name} }}`],
        ],
        name,
      );
    }
  });

  test("no provider variable is in the preflight env (M18): the preflight checks caps, not the provider", () => {
    const env = syncStep("preflight").step.env;
    assert.deepEqual(Object.keys(env).filter((k) => PROVIDER_VARIABLES.includes(k) || /LLM|MODEL|PRICE/.test(k) && k !== "HAS_I18N_LLM_API_KEY"), []);
    assert.doesNotMatch(syncStep("preflight").step.run, /I18N_LLM_PROFILE|I18N_LLM_BASE_URL|I18N_MODEL|I18N_PRICE_/);
  });

  test("secrets: each value lives in exactly the step that needs it; elsewhere only a presence boolean in the preflight", () => {
    const refs = secretRefs();
    const where = (name, form) => refs.filter((r) => r.name === name && r.form === form).map((r) => r.path);
    const at = (job, what, key) => `jobs.${job}.steps.${what}.env.${key}`;
    const pre = syncStep("preflight").i;
    const tr = syncStep("translate").i;
    const push = findStep(steps("publish"), (s) => /pr-publish\.sh/.test(s.run ?? ""), "pr-publish").i;
    const conflict = findStep(steps("conflict"), (s) => /conflict-issue\.sh/.test(s.run ?? ""), "conflict-issue").i;
    assert.deepEqual(refs.filter((r) => r.form === "other"), [], "a secret inside a larger expression");
    assert.deepEqual([...new Set(refs.map((r) => r.name))].sort(), ["GITHUB_TOKEN", "I18N_BOT_TOKEN", "I18N_LLM_API_KEY", ...PROVIDER_SECRETS].sort());
    assert.deepEqual(where("I18N_LLM_API_KEY", "value"), [at("sync", tr, "I18N_LLM_API_KEY")]);
    for (const name of PROVIDER_SECRETS) {
      assert.deepEqual(where(name, "value"), [at("sync", tr, name)], name);
      assert.deepEqual(where(name, "presence"), [], name);
    }
    assert.deepEqual(where("I18N_LLM_API_KEY", "presence"), [at("secret-scope", 0, "LLM_KEY_VISIBLE"), at("sync", pre, "HAS_I18N_LLM_API_KEY")]);
    assert.deepEqual(where("I18N_BOT_TOKEN", "value"), [at("publish", push, "GH_TOKEN")]);
    assert.deepEqual(where("I18N_BOT_TOKEN", "presence"), [at("secret-scope", 0, "BOT_TOKEN_VISIBLE"), at("sync", pre, "HAS_I18N_BOT_TOKEN")]);
    assert.deepEqual(where("GITHUB_TOKEN", "value"), [
      at("sync", pre, "GH_TOKEN"),
      at("sync", syncStep("environment").i, "GH_TOKEN"),
      at("sync", syncStep("halt").i, "GH_TOKEN"),
      at("conflict", conflict, "GH_TOKEN"),
      at("halt-marker", 1, "GH_TOKEN"),
    ]);
    assert.deepEqual(where("GITHUB_TOKEN", "presence"), []);
    assert.doesNotMatch(wf().text, /\bgithub\.token\b/);
  });

  test("the gate job references no secret at all (it runs upstream code)", () => {
    const hits = [...strings(doc().jobs.gate)].filter(({ s }) => /secrets\.|github\.token/.test(s));
    assert.deepEqual(hits, []);
  });

  test("the secrets' environment: sync and publish declare i18n-sync, gate and conflict declare none", () => {
    assert.equal(doc().jobs.sync.environment, "i18n-sync");
    assert.equal(doc().jobs.publish.environment, "i18n-sync");
    assert.equal(doc().jobs.gate.environment, undefined);
    assert.equal(doc().jobs.conflict.environment, undefined);
  });

  test("the halt check and the translate_ran record are wired as halt-marker expects", () => {
    assert.deepEqual(syncStep("halt").step.env, {
      GH_TOKEN: "${{ secrets.GITHUB_TOKEN }}",
      GH_REPO: "${{ github.repository }}",
      EVENT: "${{ github.event_name }}",
    });
    assert.deepEqual(syncStep("environment").step.env, { GH_TOKEN: "${{ secrets.GITHUB_TOKEN }}", REPO: "${{ github.repository }}" });
    for (const k of ["preflight", "environment", "halt"]) assert.equal(syncStep(k).step.if, undefined, `${k} always runs`);
    assert.equal(syncStep("translate").step.id, "translate");
    const ran = syncStep("translateRan").step;
    // A configuration error (the CLI's exit 2, before any request) is not "translate ran": no false halt issue.
    assert.equal(ran.if, "always() && steps.translate.outcome != 'skipped' && steps.translate.outputs.usage_error != 'true'");
    assert.equal(ran.run.trim(), 'echo "translate_ran=true" >> "$GITHUB_OUTPUT"');
    assert.equal(doc().jobs.sync.outputs.translate_ran, "${{ steps.translate-ran.outputs.translate_ran }}");
  });

  test("halt-marker: no environment, main checkout, one script step fed by the run's results and the default token", () => {
    const j = doc().jobs["halt-marker"];
    assert.equal(j.environment, undefined);
    assert.equal(j.steps.length, 2);
    assert.ok(isCheckout(j.steps[0]));
    assert.equal(j.steps[0].with?.ref, undefined);
    assert.equal(j.steps[1].run.trim(), "bash i18n/scripts/halt-marker.sh");
    assert.deepEqual(j.steps[1].env, {
      GH_TOKEN: "${{ secrets.GITHUB_TOKEN }}",
      GH_REPO: "${{ github.repository }}",
      TAG: "${{ needs.sync.outputs.tag }}",
      TRANSLATE_RAN: "${{ needs.sync.outputs.translate_ran }}",
      SYNC_RESULT: "${{ needs.sync.result }}",
      GATE_RESULT: "${{ needs.gate.result }}",
      PUBLISH_RESULT: "${{ needs.publish.result }}",
      RUN_URL: "${{ github.server_url }}/${{ github.repository }}/actions/runs/${{ github.run_id }}",
    });
    const refs = [...strings(j)].filter(({ s }) => /secrets\./.test(s)).map(({ s }) => s);
    assert.deepEqual(refs, ["${{ secrets.GITHUB_TOKEN }}"], "no secret but the default token");
  });

  test("actions at the same major versions as localized-release.yml", () => {
    const ours = new Map(allSteps(load("localized-release.yml").doc).flatMap(({ step }) => (step.uses ? [step.uses.split("@")] : [])));
    for (const { job, step } of allSteps(doc())) {
      if (!step.uses) continue;
      const [action, ver] = step.uses.split("@");
      assert.equal(ver, ours.get(action), `${job}: ${step.uses}`);
    }
  });

  test("no force anywhere: no --force, --force-with-lease, --mirror, -f or +refspec on a push (workflow and scripts)", () => {
    const texts = [
      ...allSteps(doc()).map(({ step }) => effectiveRun(step)),
      ...readdirSync(join(ROOT, "i18n/scripts")).map((f) => readFileSync(join(ROOT, "i18n/scripts", f), "utf8")),
    ];
    for (const t of texts) {
      assert.doesNotMatch(t, /--force|--mirror|--delete/);
      for (const line of t.split("\n")) {
        if (/^\s*(#|echo|fail)/.test(line) || !/\bgit\b.*\bpush\b/.test(line)) continue;
        const args = line.slice(line.search(/\bpush\b/)).split(/\s+/);
        assert.ok(!args.some((a) => /^["']?\+/.test(a) || a === "-f"), line);
      }
      for (const line of t.split("\n").filter((l) => /\+refs\//.test(l))) assert.match(line, /\bgit fetch\b/, line);
    }
  });

  test("never git add -A / --all / .: commits name their files", () => {
    for (const { step } of allSteps(doc())) assert.doesNotMatch(effectiveRun(step), /\bgit add (-A|--all|\.(\s|$))/);
  });

  test("artifacts: names and paths agree between upload and download, kept 3 days", () => {
    const up = (job) => steps(job).filter(usesAction("actions/upload-artifact")).map((s) => s.with);
    const down = (job) => steps(job).filter(usesAction("actions/download-artifact")).map((s) => s.with);
    const HANDOVER = { name: "i18n-sync-handover", path: "${{ runner.temp }}/handover" };
    const GATE = { name: "i18n-sync-gate", path: "${{ runner.temp }}/gate" };
    const pick = (w) => ({ name: w.name, path: w.path });
    assert.deepEqual(up("sync").map(pick), [HANDOVER]);
    assert.deepEqual(up("gate").map(pick), [GATE]);
    for (const w of [...up("sync"), ...up("gate")]) {
      assert.equal(w["retention-days"], 3);
      assert.equal(w["if-no-files-found"], "error");
    }
    assert.deepEqual(down("gate"), [HANDOVER]);
    assert.deepEqual(down("publish"), [HANDOVER, GATE]);
  });

  describe("sync job", () => {
    test("job outputs: status and tag from the sync step, release_changed from the fingerprint", () => {
      assert.deepEqual(doc().jobs.sync.outputs, {
        status: "${{ steps.sync.outputs.status }}",
        tag: "${{ steps.sync.outputs.tag }}",
        release_changed: "${{ steps.fingerprint.outputs.release_changed }}",
        tip: "${{ steps.handover.outputs.tip }}",
        bundle_sha256: "${{ steps.handover.outputs.bundle_sha256 }}",
        catalog_sha256: "${{ steps.handover.outputs.catalog_sha256 }}",
        base_catalog_sha256: "${{ steps.handover.outputs.base_catalog_sha256 }}",
        collect_sha256: "${{ steps.handover.outputs.collect_sha256 }}",
        translate_ran: "${{ steps.translate-ran.outputs.translate_ran }}",
        translation_complete: "${{ steps.translate-status.outputs.translation_complete }}",
        workflow_guard: "${{ steps.workflow-guard.outputs.blocked }}",
      });
      assert.equal(syncStep("handover").step.id, "handover");
    });

    test("steps in order: preflight first, then checkout, sync, guard, patches, fingerprint, lock, collect, translate, hand-over", () => {
      const order = Object.keys(SYNC_STEPS).map((k) => [k, syncStep(k).i]);
      for (let n = 1; n < order.length; n++) {
        assert.ok(order[n - 1][1] < order[n][1], `${order[n - 1][0]} must come before ${order[n][0]}`);
      }
      assert.equal(syncStep("preflight").i, 0, "the preflight runs before anything is checked out");
      const ap = syncStep("applyPatches").step.run;
      assert.ok(ap.indexOf("verify-refs") > ap.indexOf("apply-patches"), "verify-refs after apply-patches");
      assert.equal(steps("sync").length, Object.keys(SYNC_STEPS).length, "no unlisted step");
    });

    test("every step after the sync CLI runs only when it reported `ready` (except the translate_ran record)", () => {
      const all = steps("sync");
      const ran = syncStep("translateRan").i;
      for (let i = syncStep("sync").i + 1; i < all.length; i++) if (i !== ran) assert.equal(all[i].if, READY, `${all[i].name ?? all[i].uses}`);
    });

    test("runs only our tools: git, gh (preflight), jq, and node src/cli.mjs from i18n/tools; npm ci only before the sync", () => {
      const syncAt = syncStep("sync").i;
      for (const [i, s] of steps("sync").entries()) {
        if (s.uses) {
          assert.ok(["actions/checkout", "actions/setup-node", "actions/upload-artifact"].includes(s.uses.split("@")[0]), s.uses);
          continue;
        }
        for (const cmd of runsRepoCode(s.run)) {
          if (cmd === "node") {
            assert.ok(tools(s), `${s.name}: node outside i18n/tools`);
            assert.deepEqual(s.run.match(/\bnode\s+\S+/g).filter((m) => m !== "node src/cli.mjs"), [], `${s.name}: node runs something else`);
          } else if (cmd === "npm") {
            assert.ok(tools(s) && s.run === "npm ci" && i < syncAt, `${s.name}: npm`);
          } else if (cmd === "bash") {
            if (s.run.trim() === "bash i18n/scripts/workflow-guard.sh") {
              // From the merged tree: only once the tools guard has checked that i18n/scripts is main's.
              assert.ok(i > syncStep("guard").i, `${s.name}: after the tools guard`);
              continue;
            }
            // Our scripts, from main's checkout, before the sync CLI changes the tree.
            assert.match(s.run.trim(), /^bash i18n\/scripts\/(check-environment|halt-check)\.sh$/, s.name);
            assert.ok(i < syncAt, `${s.name}: before the sync`);
          } else assert.fail(`${s.name ?? i}: runs ${cmd}`);
        }
      }
    });

    // The base URL and the model are environment secrets, not variables: a public repository's run logs print a
    // step's variables in plain text but mask secrets, and the operator does not publish which provider and model run.
    test("the translate step alone holds the API key, the provider settings and both caps; default languages and batch size", () => {
      const { step } = syncStep("translate");
      assert.deepEqual(step.env, {
        I18N_LLM_API_KEY: "${{ secrets.I18N_LLM_API_KEY }}",
        I18N_LLM_PROFILE: "${{ vars.I18N_LLM_PROFILE }}",
        I18N_LLM_BASE_URL: "${{ secrets.I18N_LLM_BASE_URL }}",
        I18N_MODEL: "${{ secrets.I18N_MODEL }}",
        I18N_PRICE_INPUT_PER_MTOK: "${{ vars.I18N_PRICE_INPUT_PER_MTOK }}",
        I18N_PRICE_OUTPUT_PER_MTOK: "${{ vars.I18N_PRICE_OUTPUT_PER_MTOK }}",
        I18N_MAX_USD_PER_RUN: "${{ vars.I18N_MAX_USD_PER_RUN }}",
        I18N_MAX_REQUESTS_PER_RUN: "${{ vars.I18N_MAX_REQUESTS_PER_RUN }}",
      });
      assert.ok(tools(step));
      assert.equal(
        step.run.trim(),
        [
          "set +e",
          'node src/cli.mjs translate --collect "$RUNNER_TEMP/collect.json" --catalog ../catalog.jsonl --glossary ../glossary.yml --status-file "$RUNNER_TEMP/translate-status.json"',
          "rc=$?",
          'if [ "$rc" -eq 2 ]; then',
          '  echo "usage_error=true" >> "$GITHUB_OUTPUT"',
          "fi",
          'exit "$rc"',
        ].join("\n"),
      );
      for (const job of Object.keys(doc().jobs)) assert.ok(!JSON.stringify(doc().jobs[job].env ?? {}).includes("secrets."), `${job}: job-level env`);
    });

    // The CLI exits 2 only for a UsageError, all thrown before any request (cli.mjs, pinned by translate-cli.test.mjs).
    for (const [rc, usage] of [[0, false], [1, false], [2, true], [3, false]]) {
      test(`translate step: the CLI's exit ${rc} is the step's exit; usage_error=true is recorded only for exit 2`, async () => {
        const dir = await tmp("pojun-wf-translate-");
        await mkdir(join(dir, "bin"));
        await writeFile(join(dir, "bin", "node"), `#!/bin/sh\nexit ${rc}\n`, { mode: 0o755 });
        const out = join(dir, "github-output");
        await writeFile(out, "");
        const r = await runStep(syncStep("translate").step.run, dir, { PATH: `${join(dir, "bin")}:${process.env.PATH}`, GITHUB_OUTPUT: out, RUNNER_TEMP: dir });
        assert.equal(r.code, rc, r.stdout + r.stderr);
        assert.equal(readFileSync(out, "utf8"), usage ? "usage_error=true\n" : "");
      });
    }

    test("the preflight does not claim the provider variables are valid (the translate step checks them)", () => {
      const run = syncStep("preflight").step.run;
      assert.doesNotMatch(run, /variables valid/);
      assert.match(run, /provider variables are checked when Translate starts/);
    });

    test("CLI arguments: the upstream URL from the repository variable, this repository for the patches, origin/main as base", () => {
      const s = syncStep("sync").step;
      assert.equal(s.env?.I18N_UPSTREAM_URL, "${{ vars.I18N_UPSTREAM_URL }}");
      assert.match(s.run, /node src\/cli\.mjs sync --repo-dir \.\.\/\.\. --upstream-url "\$I18N_UPSTREAM_URL" --bot-author "\$I18N_BOT_AUTHOR" >/);
      assert.ok(tools(s));
      assert.match(syncStep("applyPatches").step.run, /node src\/cli\.mjs apply-patches --root \.\.\/\.\. --repo "\$GITHUB_REPOSITORY"\n/);
      assert.match(syncStep("applyPatches").step.run, /node src\/cli\.mjs verify-refs --root \.\.\/\.\.\n/);
      assert.equal(
        syncStep("lock").step.run.trim(),
        'node src/cli.mjs lock-human-edits --repo-dir ../.. --base origin/main --branch sync/upstream --bot-author "$I18N_BOT_AUTHOR"',
      );
      assert.match(syncStep("collect").step.run, /node src\/cli\.mjs collect --root \.\.\/\.\.\/web\/src --out "\$RUNNER_TEMP\/collect\.json"/);
      for (const k of ["lock", "collect", "applyPatches"]) assert.ok(tools(syncStep(k).step), k);
    });

    test("Collect step passes --install-sh ../../install.sh", () => {
      assert.match(syncStep("collect").step.run, /node src\/cli\.mjs collect --root \.\.\/\.\.\/web\/src --out "\$RUNNER_TEMP\/collect\.json" --install-sh \.\.\/\.\.\/install\.sh/);
    });

    describe("preflight", () => {
      const pre = () => syncStep("preflight").step;
      const GOOD = {
        HAS_I18N_LLM_API_KEY: "true",
        HAS_I18N_BOT_TOKEN: "true",
        I18N_UPSTREAM_URL: "https://github.com/some-owner/Some.Repo-1.git",
        I18N_MAX_USD_PER_RUN: "5",
        I18N_MAX_REQUESTS_PER_RUN: "", // an unset repository variable arrives as ''
        GH_TOKEN: "fake-default-token",
        REPO: "some-owner/some-repo",
      };

      test("env: presence booleans (never a secret value), the variables, the default token and the repository", () => {
        assert.deepEqual(pre().env, {
          HAS_I18N_LLM_API_KEY: "${{ secrets.I18N_LLM_API_KEY != '' }}",
          HAS_I18N_BOT_TOKEN: "${{ secrets.I18N_BOT_TOKEN != '' }}",
          I18N_UPSTREAM_URL: "${{ vars.I18N_UPSTREAM_URL }}",
          I18N_MAX_USD_PER_RUN: "${{ vars.I18N_MAX_USD_PER_RUN }}",
          I18N_MAX_REQUESTS_PER_RUN: "${{ vars.I18N_MAX_REQUESTS_PER_RUN }}",
          GH_TOKEN: "${{ secrets.GITHUB_TOKEN }}",
          REPO: "${{ github.repository }}",
        });
      });

      // R78: all three upstream workflows must be disabled (a disabled workflow does not run on push or PR, whatever
      // its content); the workflow guard checks everything else under .github/workflows.
      const UPSTREAM_WF = ["release.yml", "ci.yml", "macos-install-smoke.yml"];
      async function runPre(env, states = {}, ghFail = {}) {
        const dir = await tmp("pojun-wf-pre-");
        const bin = await fakeGh(join(dir, "bin"));
        const log = join(dir, "gh.log");
        const key = (wf) => `api repos/${env.REPO ?? GOOD.REPO}/actions/workflows/${wf}`;
        const res = await runStep(pre().run, dir, {
          ...GOOD,
          ...env,
          PATH: `${bin}:${process.env.PATH}`,
          FAKE_GH_LOG: log,
          FAKE_GH_OUT: JSON.stringify(Object.fromEntries(UPSTREAM_WF.map((wf) => [key(wf), states[wf] ?? "disabled_manually"]))),
          FAKE_GH_FAIL: JSON.stringify(Object.fromEntries(Object.entries(ghFail).map(([wf, f]) => [key(wf), f]))),
        });
        return { ...res, calls: ghCalls(existsSync(log) ? readFileSync(log, "utf8") : "") };
      }

      test("all set and the three upstream workflows disabled_manually: passes, after one GET of each state", async () => {
        const r = await runPre({});
        assert.equal(r.code, 0, r.stdout + r.stderr);
        assert.deepEqual(
          r.calls.map((c) => c.argv),
          UPSTREAM_WF.map((wf) => ["api", `repos/some-owner/some-repo/actions/workflows/${wf}`, "--jq", ".state"]),
        );
      });

      for (const wf of UPSTREAM_WF) {
        for (const state of ["active", "disabled_inactivity", "deleted", ""]) {
          test(`${wf} ${JSON.stringify(state)}: fails, naming it and telling the operator to disable it`, async () => {
            const r = await runPre({}, { [wf]: state });
            assert.notEqual(r.code, 0);
            const errors = r.stdout.split("\n").filter((l) => l.startsWith("::error::"));
            assert.equal(errors.length, 1, r.stdout);
            assert.match(errors[0], new RegExp(`::error::upstream's ${wf.replace(".", "\\.")} is .*not disabled_manually.*Disable it`));
          });
        }
        test(`the state of ${wf} cannot be read (404, no actions: read): fails`, async () => {
          const r = await runPre({}, {}, { [wf]: { stderr: "HTTP 404: Not Found", code: 1 } });
          assert.notEqual(r.code, 0);
          assert.match(r.stdout, new RegExp(`::error::could not read the state of ${wf.replace(".", "\\.")}`));
        });
      }

      for (const [what, env, re] of [
        ["I18N_LLM_API_KEY missing", { HAS_I18N_LLM_API_KEY: "false" }, /secret I18N_LLM_API_KEY is not set/],
        ["I18N_BOT_TOKEN missing", { HAS_I18N_BOT_TOKEN: "false" }, /I18N_BOT_TOKEN/],
        ["upstream URL empty", { I18N_UPSTREAM_URL: "" }, /I18N_UPSTREAM_URL is not set/],
        ["upstream URL http", { I18N_UPSTREAM_URL: "http://github.com/a/b.git" }, /I18N_UPSTREAM_URL is not/],
        ["upstream URL lookalike host", { I18N_UPSTREAM_URL: "https://github.com.evil.example/a/b" }, /I18N_UPSTREAM_URL is not/],
        ["upstream URL extra path", { I18N_UPSTREAM_URL: "https://github.com/a/b/c" }, /I18N_UPSTREAM_URL is not/],
        ["upstream URL trailing slash", { I18N_UPSTREAM_URL: "https://github.com/a/b/" }, /I18N_UPSTREAM_URL is not/],
        ["upstream URL two lines", { I18N_UPSTREAM_URL: "https://github.com/a/b\nhttps://github.com/c/d" }, /I18N_UPSTREAM_URL is not/],
        ["upstream URL option", { I18N_UPSTREAM_URL: "--upload-pack=x" }, /I18N_UPSTREAM_URL is not/],
        ["cap empty", { I18N_MAX_USD_PER_RUN: "" }, /I18N_MAX_USD_PER_RUN/],
        ["cap zero", { I18N_MAX_USD_PER_RUN: "0" }, /I18N_MAX_USD_PER_RUN/],
        ["cap 0.00", { I18N_MAX_USD_PER_RUN: "0.00" }, /I18N_MAX_USD_PER_RUN/],
        ["cap negative", { I18N_MAX_USD_PER_RUN: "-1" }, /I18N_MAX_USD_PER_RUN/],
        ["cap exponent", { I18N_MAX_USD_PER_RUN: "1e3" }, /I18N_MAX_USD_PER_RUN/],
        ["cap padded", { I18N_MAX_USD_PER_RUN: " 5" }, /I18N_MAX_USD_PER_RUN/],
        // Task 19: at least one cap; a set one must be well-formed (which one a profile needs is the CLI's rule).
        ["neither cap", { I18N_MAX_USD_PER_RUN: "", I18N_MAX_REQUESTS_PER_RUN: "" }, /neither I18N_MAX_USD_PER_RUN nor I18N_MAX_REQUESTS_PER_RUN is set/],
        ["request cap zero", { I18N_MAX_USD_PER_RUN: "", I18N_MAX_REQUESTS_PER_RUN: "0" }, /I18N_MAX_REQUESTS_PER_RUN must be a positive whole number/],
        ["request cap decimal", { I18N_MAX_USD_PER_RUN: "", I18N_MAX_REQUESTS_PER_RUN: "1.5" }, /I18N_MAX_REQUESTS_PER_RUN must be a positive whole number/],
        ["request cap padded", { I18N_MAX_USD_PER_RUN: "", I18N_MAX_REQUESTS_PER_RUN: " 3" }, /I18N_MAX_REQUESTS_PER_RUN must be a positive whole number/],
        ["request cap fine, spend cap malformed", { I18N_MAX_USD_PER_RUN: "1e3", I18N_MAX_REQUESTS_PER_RUN: "3" }, /I18N_MAX_USD_PER_RUN must be/],
        ["spend cap fine, request cap malformed", { I18N_MAX_USD_PER_RUN: "5", I18N_MAX_REQUESTS_PER_RUN: "abc" }, /I18N_MAX_REQUESTS_PER_RUN must be/],
      ]) {
        test(`${what}: fails loud before any API call`, async () => {
          const r = await runPre(env);
          assert.notEqual(r.code, 0);
          assert.match(r.stdout, re);
          assert.deepEqual(r.calls, [], "no gh call once a local check failed");
        });
      }

      for (const [what, caps] of [
        ["the request cap alone (a flat-rate plan)", { I18N_MAX_USD_PER_RUN: "", I18N_MAX_REQUESTS_PER_RUN: "500" }],
        ["both caps", { I18N_MAX_USD_PER_RUN: "5", I18N_MAX_REQUESTS_PER_RUN: "3" }],
      ]) {
        test(`accepts ${what}`, async () => {
          const r = await runPre(caps);
          assert.equal(r.code, 0, r.stdout + r.stderr);
        });
      }

      test("the neither-cap error names both variables and which profile requires which, exactly", async () => {
        const r = await runPre({ I18N_MAX_USD_PER_RUN: "", I18N_MAX_REQUESTS_PER_RUN: "" });
        const errors = r.stdout.split("\n").filter((l) => l.startsWith("::error::"));
        assert.equal(errors.length, 1, r.stdout);
        assert.equal(
          errors[0],
          "::error::neither I18N_MAX_USD_PER_RUN nor I18N_MAX_REQUESTS_PER_RUN is set: set the repository variable I18N_MAX_USD_PER_RUN (required for the Anthropic profile and for compat with prices) or I18N_MAX_REQUESTS_PER_RUN (required for compat without prices, the flat-rate plan)",
        );
        // Wrong for anthropic and priced compat, which accept the request cap and refuse only a missing spend cap.
        assert.doesNotMatch(errors[0], /does not take|US dollars, with prices/);
      });

      for (const [url, cap] of [["https://github.com/a/b", "0.50"], ["https://github.com/a_b/c.d", "10"]]) {
        test(`accepts ${url} with a cap of ${cap}`, async () => {
          const r = await runPre({ I18N_UPSTREAM_URL: url, I18N_MAX_USD_PER_RUN: cap });
          assert.equal(r.code, 0, r.stdout + r.stderr);
        });
      }
    });

    describe("fetching origin's sync/upstream", () => {
      const step = () => syncStep("fetchBranch").step;

      test("present on origin: fetched into refs/remotes/origin/sync/upstream (moved since the clone)", async () => {
        const r = await repoPair("v1.0.0\n");
        await git(r.seed, "push", "-q", r.origin, "main:refs/heads/sync/upstream");
        await writeFile(join(r.seed, "x"), "x");
        await git(r.seed, "add", "x");
        await git(r.seed, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "-m", "c2");
        await git(r.seed, "push", "-q", r.origin, "HEAD:refs/heads/sync/upstream");
        const res = await runStep(step().run, r.work, {});
        assert.equal(res.code, 0, res.stderr);
        assert.equal(await git(r.work, "rev-parse", "refs/remotes/origin/sync/upstream"), await git(r.seed, "rev-parse", "HEAD"));
      });

      test("absent on origin (exit 2): fine, nothing fetched", async () => {
        const r = await repoPair("v1.0.0\n");
        const res = await runStep(step().run, r.work, {});
        assert.equal(res.code, 0, res.stderr);
        await assert.rejects(git(r.work, "rev-parse", "--verify", "-q", "refs/remotes/origin/sync/upstream"));
      });

      test("ls-remote fails (exit 128): fails instead of treating the branch as absent", async () => {
        const r = await repoPair("v1.0.0\n");
        const shim = await lsRemoteFailingGit();
        const res = await runStep(step().run, r.work, { PATH: `${shim}:${process.env.PATH}` });
        assert.notEqual(res.code, 0);
        assert.match(res.stdout, /::error::git ls-remote failed \(exit 128\)/);
      });
    });

    /** A `node` that logs its argv, prints FAKE_NODE_STDOUT, writes FAKE_NODE_OUT_JSON to its --out, exits FAKE_NODE_CODE. */
    async function fakeNode() {
      const dir = await tmp("pojun-wf-node-");
      await writeFile(
        join(dir, "node"),
        `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "$FAKE_NODE_LOG"
prev=""
for a in "$@"; do
  if [ "$prev" = "--out" ] && [ -n "\${FAKE_NODE_OUT_JSON:-}" ]; then printf '%s' "$FAKE_NODE_OUT_JSON" > "$a"; fi
  prev="$a"
done
printf '%s' "\${FAKE_NODE_STDOUT:-}"
exit "\${FAKE_NODE_CODE:-0}"
`,
        { mode: 0o755 },
      );
      return dir;
    }

    /** Run a sync-job step with the fake node in <dir>/i18n/tools (or `cwd`); returns the result and GITHUB_OUTPUT. */
    async function runWithFakeNode(run, { env = {}, cwd } = {}) {
      const dir = await tmp("pojun-wf-fn-");
      const bin = await fakeNode();
      const out = join(dir, "github-output");
      await writeFile(out, "");
      const work = cwd ?? join(dir, "i18n/tools");
      await mkdir(work, { recursive: true });
      const res = await runStep(run, work, {
        PATH: `${bin}:${process.env.PATH}`,
        FAKE_NODE_LOG: join(dir, "node.log"),
        RUNNER_TEMP: dir,
        GITHUB_OUTPUT: out,
        I18N_UPSTREAM_URL: "https://github.com/a/b.git",
        I18N_BOT_AUTHOR: "pojun-i18n-bot <pojun-i18n-bot@users.noreply.github.com>",
        ...env,
      });
      return { ...res, output: await readFile(out, "utf8"), nodeLog: existsSync(join(dir, "node.log")) ? await readFile(join(dir, "node.log"), "utf8") : "" };
    }

    describe("the sync CLI's JSON line", () => {
      const run = () => syncStep("sync").step.run;
      for (const [line, output] of [
        ['{"status":"noop"}\n', "status=noop\ntag=\n"],
        ['{"status":"ready","tag":"v0.4.131","branch":"sync/upstream"}\n', "status=ready\ntag=v0.4.131\n"],
        ['{"status":"conflict","tag":"v10.20.30"}\n', "status=conflict\ntag=v10.20.30\n"],
      ]) {
        test(`${line.trim()} -> outputs ${JSON.stringify(output)}`, async () => {
          const r = await runWithFakeNode(run(), { env: { FAKE_NODE_STDOUT: line } });
          assert.equal(r.code, 0, r.stdout + r.stderr);
          assert.equal(r.output, output);
          assert.equal(r.nodeLog, "src/cli.mjs sync --repo-dir ../.. --upstream-url https://github.com/a/b.git --bot-author pojun-i18n-bot <pojun-i18n-bot@users.noreply.github.com>\n");
        });
      }

      for (const [what, line, code] of [
        ["unknown status", '{"status":"weird"}\n'],
        ["status with a newline (output injection)", '{"status":"noop\\ntag=v9.9.9"}\n'],
        ["ready without a tag", '{"status":"ready"}\n'],
        ["tag not vX.Y.Z", '{"status":"ready","tag":"v1.2"}\n'],
        ["tag with a newline (output injection)", '{"status":"ready","tag":"v1.2.3\\nstatus=noop"}\n'],
        ["tag with shell", '{"status":"conflict","tag":"v1.2.3$(id)"}\n'],
        ["tag not a string", '{"status":"ready","tag":123}\n'],
        ["two lines", '{"status":"noop"}\n{"status":"ready","tag":"v1.2.3"}\n'],
        ["no output", ""],
        ["not JSON", "noop\n"],
        ["an array", '["ready"]\n'],
        ["the CLI failed", '{"status":"ready","tag":"v1.2.3"}\n', "1"],
      ]) {
        test(`${what}: fails, no output written`, async () => {
          const r = await runWithFakeNode(run(), { env: { FAKE_NODE_STDOUT: line, FAKE_NODE_CODE: code ?? "0" } });
          assert.notEqual(r.code, 0);
          assert.equal(r.output, "");
        });
      }
    });

    describe("collect: an empty scan is a defect (R38)", () => {
      const run = () => syncStep("collect").step.run;
      const json = (n) => JSON.stringify({ candidates: Array.from({ length: n }, (_, i) => ({ key: `k${i}` })), skipped: [] });
      for (const [what, stdout, n, ok] of [
        ["216 files, 2 candidates", "files scanned: 216\ncandidates: 2\n", 2, true],
        ["0 files", "files scanned: 0\ncandidates: 2\n", 2, false],
        ["0 candidates", "files scanned: 216\ncandidates: 0\n", 0, false],
        ["no census line", "candidates: 2\n", 2, false],
      ]) {
        test(`${what}: ${ok ? "passes" : "fails"}`, async () => {
          const r = await runWithFakeNode(run(), { env: { FAKE_NODE_STDOUT: stdout, FAKE_NODE_OUT_JSON: json(n) } });
          if (ok) assert.equal(r.code, 0, r.stdout + r.stderr);
          else {
            assert.notEqual(r.code, 0);
            assert.match(r.stdout, /::error::collect found/);
          }
        });
      }
      test("the CLI failing fails the step", async () => {
        const r = await runWithFakeNode(run(), { env: { FAKE_NODE_STDOUT: "files scanned: 216\n", FAKE_NODE_OUT_JSON: json(2), FAKE_NODE_CODE: "1" } });
        assert.notEqual(r.code, 0);
      });
      // collect also runs with --install-sh, so collect.json carries install.sh's ~235 candidates too: they must not
      // count, or a web scan that regressed to zero would pass on the installer's strings alone.
      const mixed = (web, installer) =>
        JSON.stringify({
          candidates: [
            ...Array.from({ length: web }, (_, i) => ({ key: `w${i}`, file: "app/page.tsx" })),
            ...Array.from({ length: installer }, (_, i) => ({ key: `i${i}`, file: "install.sh" })),
          ],
          skipped: [],
        });
      test("0 web candidates but 235 from install.sh: fails", async () => {
        const r = await runWithFakeNode(run(), { env: { FAKE_NODE_STDOUT: "files scanned: 216\n", FAKE_NODE_OUT_JSON: mixed(0, 235) } });
        assert.notEqual(r.code, 0);
        assert.match(r.stdout, /::error::collect found 216 file\(s\) and 0 candidate\(s\) under web\/src/);
      });
      test("2 web candidates and 235 from install.sh: passes", async () => {
        const r = await runWithFakeNode(run(), { env: { FAKE_NODE_STDOUT: "files scanned: 216\n", FAKE_NODE_OUT_JSON: mixed(2, 235) } });
        assert.equal(r.code, 0, r.stdout + r.stderr);
      });
    });

    /**
     * A repository as the sync CLI leaves it: on sync/upstream (one commit ahead of origin/main), with the six patched
     * files and the catalog tracked, and the bot identity configured by the identity step.
     */
    async function syncedRepo() {
      const r = await repoPair("v1.0.0\n");
      const files = [...VERIFY_FILES, "i18n/catalog.jsonl", "i18n/tools/src/cli.mjs", "i18n/scripts/x.sh", "web/src/page.tsx", ".github/workflows/release.yml"];
      for (const f of files) {
        await mkdir(dirname(join(r.work, f)), { recursive: true });
        await writeFile(join(r.work, f), `${f}\n`);
      }
      await git(r.work, "add", "-A");
      await git(r.work, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "-m", "files");
      await git(r.work, "push", "-q", "origin", "main");
      await git(r.work, "checkout", "-q", "-b", "sync/upstream");
      await writeFile(join(r.work, "i18n/UPSTREAM"), "v1.2.3\n");
      await git(r.work, "add", "i18n/UPSTREAM");
      await git(r.work, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "-m", "i18n: merge upstream v1.2.3");
      const id = await runStep(syncStep("identity").step.run, r.work, { I18N_BOT_AUTHOR: doc().env.I18N_BOT_AUTHOR });
      assert.equal(id.code, 0, id.stderr);
      return r;
    }
    const lastCommit = (cwd) => git(cwd, "log", "-1", "--format=%s|%an|%ae|%H");

    test("the bot identity step configures exactly the I18N_BOT_AUTHOR name and e-mail", async () => {
      const r = await syncedRepo();
      assert.equal(await git(r.work, "config", "user.name"), "pojun-i18n-bot");
      assert.equal(await git(r.work, "config", "user.email"), "pojun-i18n-bot@users.noreply.github.com");
    });

    describe("guard: the tools that hold the API key must be main's", () => {
      const run = () => syncStep("guard").step.run;
      test("unchanged tools: passes", async () => {
        const r = await syncedRepo();
        await writeFile(join(r.work, "web/src/page.tsx"), "changed\n");
        await git(r.work, "commit", "-qam", "web change");
        assert.equal((await runStep(run(), r.work, {})).code, 0);
      });
      for (const f of ["i18n/tools/src/cli.mjs", "i18n/scripts/x.sh", "i18n/tools/node_modules/yaml/index.js", "i18n/tools/.npmrc"]) {
        test(`${f} differs from origin/main: fails`, async () => {
          const r = await syncedRepo();
          await mkdir(dirname(join(r.work, f)), { recursive: true });
          await writeFile(join(r.work, f), "upstream code\n");
          await git(r.work, "add", "-f", f);
          await git(r.work, "commit", "-qm", "upstream adds");
          const res = await runStep(run(), r.work, {});
          assert.notEqual(res.code, 0);
          assert.match(res.stdout, /::error::sync\/upstream changes i18n\/tools or i18n\/scripts/);
        });
      }
      test("not on sync/upstream: fails", async () => {
        const r = await syncedRepo();
        await git(r.work, "checkout", "-q", "main");
        assert.notEqual((await runStep(run(), r.work, {})).code, 0);
      });
    });

    describe("committing the patches", () => {
      const run = () => syncStep("applyPatches").step.run;

      test("the files it adds are exactly the patched files (patches/index.mjs), never git add -A", () => {
        const adds = [...run().matchAll(/git add -- ([^\n]+)/g)].map((m) => m[1].trim().split(/\s+/).sort());
        assert.equal(adds.length, 1);
        assert.deepEqual(adds[0], [...new Set(PATCHES.map((p) => p.file))].sort());
        assert.deepEqual(adds[0], [...VERIFY_FILES].sort());
      });

      test("a patched file changed: one bot commit `i18n: apply release patches` with only the patched files", async () => {
        const r = await syncedRepo();
        await writeFile(join(r.work, "build.sh"), "patched\n");
        await writeFile(join(r.work, "web/src/page.tsx"), "unrelated edit\n");
        const res = await runWithFakeNode(run(), { cwd: join(r.work, "i18n/tools"), env: { GITHUB_REPOSITORY: "some-owner/some-repo" } });
        assert.equal(res.code, 0, res.stdout + res.stderr);
        const [subject, name, email] = (await lastCommit(r.work)).split("|");
        assert.deepEqual([subject, name, email], ["i18n: apply release patches", "pojun-i18n-bot", "pojun-i18n-bot@users.noreply.github.com"]);
        assert.equal(await git(r.work, "show", "--name-only", "--format=", "HEAD"), "build.sh");
        assert.match(await git(r.work, "status", "--porcelain"), /web\/src\/page\.tsx/, "the unrelated edit is not committed");
        assert.match(res.nodeLog, /^src\/cli\.mjs apply-patches --root \.\.\/\.\. --repo some-owner\/some-repo\nsrc\/cli\.mjs verify-refs --root \.\.\/\.\.\n$/);
      });

      test("nothing changed: no commit", async () => {
        const r = await syncedRepo();
        const before = await lastCommit(r.work);
        const res = await runWithFakeNode(run(), { cwd: join(r.work, "i18n/tools"), env: { GITHUB_REPOSITORY: "o/r" } });
        assert.equal(res.code, 0, res.stderr);
        assert.equal(await lastCommit(r.work), before);
      });
    });

    describe("fingerprint of upstream's release.yml: a change is recorded, the run goes on (R69)", () => {
      async function runFp(releaseYml) {
        const dir = await tmp("pojun-wf-fp-");
        await mkdir(join(dir, "i18n"));
        await mkdir(join(dir, ".github/workflows"), { recursive: true });
        await writeFile(join(dir, "i18n/upstream-release-yml.sha256"), await readFile(join(ROOT, "i18n/upstream-release-yml.sha256")));
        if (releaseYml !== null) await writeFile(join(dir, ".github/workflows/release.yml"), releaseYml);
        const out = join(dir, "out");
        await writeFile(out, "");
        const res = await runStep(syncStep("fingerprint").step.run, dir, { GITHUB_OUTPUT: out });
        return { ...res, output: await readFile(out, "utf8") };
      }
      test("runs from the repository root", () => assert.equal(syncStep("fingerprint").step["working-directory"], undefined));
      test("unchanged: release_changed=false", async () => {
        const r = await runFp(await readFile(join(WF_DIR, "release.yml")));
        assert.equal(r.code, 0, r.stderr);
        assert.equal(r.output, "release_changed=false\n");
      });
      test("changed: release_changed=true, a warning, exit 0", async () => {
        const r = await runFp("name: release\n# changed upstream\n");
        assert.equal(r.code, 0, r.stderr);
        assert.equal(r.output, "release_changed=true\n");
        assert.match(r.stdout, /::warning::/);
      });
      test("deleted: release_changed=true, exit 0", async () => {
        const r = await runFp(null);
        assert.equal(r.code, 0);
        assert.equal(r.output, "release_changed=true\n");
      });
    });

    describe("workflow guard (R78): nothing unreviewed under .github/workflows leaves the job", () => {
      test("right after the tools guard; before the patches, the translate step, the hand-over and the upload; no env", () => {
        const g = syncStep("workflowGuard");
        assert.equal(g.i, syncStep("guard").i + 1);
        for (const later of ["applyPatches", "translate", "handover", "upload"]) assert.ok(g.i < syncStep(later).i, later);
        assert.equal(g.step.id, "workflow-guard");
        assert.equal(g.step.if, READY);
        assert.equal(g.step.env, undefined);
        assert.equal(g.step["working-directory"], undefined, "from the repository root");
      });

      test("the script reads the allowlist from origin/main only, never from the merged tree", () => {
        const script = readFileSync(join(ROOT, "i18n/scripts/workflow-guard.sh"), "utf8");
        assert.match(script, /^BASE=refs\/remotes\/origin\/main$/m);
        assert.match(script, /git show "\$BASE:\$ALLOWLIST"/);
        // Every other line that names the allowlist is its definition, the OURS list (compared with main) or a message.
        const uses = script
          .split("\n")
          .filter((l) => !/^\s*#/.test(l) && /\$ALLOWLIST|upstream-workflows\.txt/.test(l))
          .filter((l) => !/^ALLOWLIST=|^OURS=|git show "\$BASE:\$ALLOWLIST"|^\s*(fail|echo) "|\|\| fail "|then echo "/.test(l));
        assert.deepEqual(uses, []);
      });

      // Not equality: the operator allows a new upstream workflow by adding its name on main (a normal PR) before the
      // sync PR that brings the file is merged, and that PR must not turn i18n-ci red.
      test("i18n/upstream-workflows.txt names every file in .github/workflows, the three upstream ones and our four included", () => {
        const names = readFileSync(join(ROOT, "i18n/upstream-workflows.txt"), "utf8")
          .split("\n")
          .map((l) => l.replace(/#.*/, "").trim())
          .filter(Boolean);
        for (const f of readdirSync(WF_DIR)) assert.ok(names.includes(f), `${f}: a workflow added on main must be on the list, or every sync stops`);
        for (const f of [...NEW_WORKFLOWS, "release.yml", "ci.yml", "macos-install-smoke.yml"]) assert.ok(names.includes(f), f);
      });
    });

    describe("translate status: translation_complete is 'true' only for a complete run (R83)", () => {
      const runStatus = async (content) => {
        const t = await tmp("pojun-wf-status-");
        if (content !== null) await writeFile(join(t, "translate-status.json"), content);
        const out = join(t, "out");
        await writeFile(out, "");
        const r = await runStep(syncStep("translateStatus").step.run, t, { RUNNER_TEMP: t, GITHUB_OUTPUT: out });
        return { ...r, output: await readFile(out, "utf8") };
      };
      test("right after the translate step, when ready; no env", () => {
        assert.equal(syncStep("translateStatus").i, syncStep("translate").i + 1);
        assert.equal(syncStep("translateStatus").step.if, READY);
        assert.equal(syncStep("translateStatus").step.env, undefined);
      });
      for (const [what, content, value] of [
        ["complete", '{"complete":true,"stoppedForBudget":false,"failed":0,"pruned":0}\n', "true"],
        ["stopped for the budget", '{"complete":false,"stoppedForBudget":true,"failed":0,"pruned":0}\n', "false"],
        ["entries rejected twice", '{"complete":false,"stoppedForBudget":false,"failed":3,"pruned":0}\n', "false"],
        ["no status file", null, "false"],
        ["not JSON", "{", "false"],
        ["complete is a string", '{"complete":"true"}', "false"],
      ]) {
        test(`${what}: translation_complete=${value}`, async () => {
          const r = await runStatus(content);
          assert.equal(r.code, 0, r.stdout + r.stderr);
          assert.equal(r.output, `translation_complete=${value}\n`);
        });
      }
    });

    describe("committing the catalog", () => {
      const run = () => syncStep("commitCatalog").step.run;
      test("tag via env; a changed catalog is committed by the bot as `i18n: translate upstream <tag>`", async () => {
        assert.deepEqual(syncStep("commitCatalog").step.env, { TAG: "${{ steps.sync.outputs.tag }}" });
        const r = await syncedRepo();
        await writeFile(join(r.work, "i18n/catalog.jsonl"), "{}\n");
        const res = await runStep(run(), r.work, { TAG: "v1.2.3" });
        assert.equal(res.code, 0, res.stderr);
        const [subject, , email] = (await lastCommit(r.work)).split("|");
        assert.deepEqual([subject, email], ["i18n: translate upstream v1.2.3", "pojun-i18n-bot@users.noreply.github.com"]);
        assert.equal(await git(r.work, "show", "--name-only", "--format=", "HEAD"), "i18n/catalog.jsonl");
      });
      test("unchanged catalog: no commit", async () => {
        const r = await syncedRepo();
        const before = await lastCommit(r.work);
        assert.equal((await runStep(run(), r.work, { TAG: "v1.2.3" })).code, 0);
        assert.equal(await lastCommit(r.work), before);
      });
      test("another tracked file left modified: fails (nothing incomplete is handed over)", async () => {
        const r = await syncedRepo();
        await writeFile(join(r.work, "web/src/page.tsx"), "dirty\n");
        const res = await runStep(run(), r.work, { TAG: "v1.2.3" });
        assert.notEqual(res.code, 0);
        assert.match(res.stdout, /::error::/);
      });
    });
  });

  describe("gate job", () => {
    const gs = () => steps("gate");
    // name in gate.json -> [step id, predicate]
    const GATES = [
      ["go mod download", "go-mod", (s) => /go mod download/.test(s.run ?? "")],
      ["go build ./...", "go-build", (s) => s.run === "go build ./..."],
      ["go vet ./...", "go-vet", (s) => s.run === "go vet ./..."],
      ["go test -p 1 ./... (PostgreSQL)", "go-test", (s) => s.run === "go test -p 1 ./... -count=1"],
      ["web npm ci", "web-npm-ci", (s) => s["working-directory"] === "web" && s.run === "npm ci"],
      // typegen first: tsc needs the git-ignored next-env.d.ts (image imports such as @/assets/logo.png), which only
      // `next build` or `next typegen` writes; a fresh checkout has none.
      ["web tsc --noEmit", "web-tsc", (s) => s["working-directory"] === "web" && s.run === "npx next typegen && npx tsc --noEmit"],
      ["web npm test", "web-test", (s) => s["working-directory"] === "web" && s.run === "npm test"],
      ["i18n tools npm test", "i18n-test", (s) => tools(s) && s.run === "npm ci && npm test"],
      ["build-locales zh,en,ja,ko", "build-locales", (s) => /build-locales/.test(s.run ?? "")],
      ["installer build", "installer-build", (s) => /build-installer/.test(s.run ?? "")],
      ["installer language smoke", "installer-smoke", (s) => /bash -n/.test(s.run ?? "")],
      ["embedded dist smoke (embedui)", "embedui-smoke", (s) => /TestWebuiEmbeddedDistSmoke/.test(s.run ?? "")],
      ["self-update probe (POJUN_UPDATE_REPO)", "probe", (s) => /probe-selfupdate\.sh/.test(s.run ?? "")],
    ];
    const gate = (id) => findStep(gs(), GATES.find((g) => g[1] === id)[2], id);
    const record = () => findStep(gs(), (s) => /gate-record\.sh/.test(s.run ?? ""), "gate-record");
    const bundle = () => findStep(gs(), (s) => /git fetch -q "\$bundle"/.test(s.run ?? ""), "bundle checkout");

    test("PostgreSQL service and DSN exactly as ci.yml's backend job", () => {
      assert.deepEqual(doc().jobs.gate.services, ci().jobs.backend.services);
      assert.deepEqual(doc().jobs.gate.env, { POJUN_PG_DSN: ci().jobs.backend.env.POJUN_PG_DSN });
    });

    test("the same commands as ci.yml for Go and the web unit tests", () => {
      const ciRuns = allSteps(ci()).map(({ step }) => step.run);
      for (const id of ["go-build", "go-vet", "go-test"]) assert.ok(ciRuns.includes(gate(id).step.run), id);
      const ciTest = findStep(stepsOf(ci(), "frontend"), (s) => s.name === "Unit tests", "ci unit tests").step;
      assert.equal(gate("web-test").step.run, ciTest.run);
      assert.equal(gate("web-test").step["working-directory"], ciTest["working-directory"]);
      assert.equal(findStep(gs(), usesAction("actions/setup-go"), "setup-go").step.with["go-version-file"], "go.mod");
    });

    test("every gate has an id and continue-on-error, and only the gates do (setup failures stay failures)", () => {
      for (const [, id] of GATES) {
        const { step } = gate(id);
        assert.equal(step.id, id);
        assert.equal(step["continue-on-error"], true, id);
      }
      const withCoe = gs().filter((s) => s["continue-on-error"] !== undefined).map((s) => s.id);
      assert.deepEqual(withCoe.sort(), GATES.map((g) => g[1]).sort());
    });

    test("order: checkout main, the handover, sync/upstream from the bundle, then the gates; Go before web before locales before smoke and probe", () => {
      const co = findStep(gs(), isCheckout, "checkout").i;
      const dl = findStep(gs(), usesAction("actions/download-artifact"), "download").i;
      assert.ok(co < dl && dl < bundle().i);
      const ids = GATES.map((g) => gate(g[1]).i);
      assert.ok(bundle().i < Math.min(...ids));
      for (let n = 1; n < ids.length; n++) assert.ok(ids[n - 1] < ids[n], `${GATES[n - 1][1]} before ${GATES[n][1]}`);
      assert.ok(record().i > Math.max(...ids));
      const up = findStep(gs(), usesAction("actions/upload-artifact"), "upload");
      assert.ok(up.i > record().i);
      assert.equal(record().step.if, "always()");
      assert.equal(up.step.if, "always()");
    });

    test("build-locales: all four locales from i18n/tools into server/webui/dist; the smoke test checks that embed", () => {
      const { step } = gate("build-locales");
      assert.ok(tools(step));
      assert.equal(step.run.trim(), "node src/cli.mjs build-locales --web ../../web --out ../../server/webui/dist --locales zh,en,ja,ko");
      const locales = /--locales (\S+)/.exec(step.run)[1].split(",").sort();
      assert.deepEqual(locales, ["en", "ja", "ko", "zh"]);
      assert.match(gate("embedui-smoke").step.run, /go test -tags embedui \.\/server\/ -run TestWebuiEmbeddedDistSmoke -count=1/);
      assert.match(gate("embedui-smoke").step.run, /grep -q -- '--- PASS: TestWebuiEmbeddedDistSmoke'/);
    });

    test("installer-build: builds the installer after build-locales and before embedui-smoke, continue-on-error, running build-installer", () => {
      const { step, i } = gate("installer-build");
      assert.ok(tools(step));
      assert.equal(step["continue-on-error"], true);
      assert.match(step.run, /node src\/cli\.mjs build-installer --install-sh \.\.\/\.\.\/install\.sh --out "\$RUNNER_TEMP\/installer\/install\.sh"/);
      assert.ok(gate("build-locales").i < i);
      assert.ok(i < gate("embedui-smoke").i);
    });

    test("installer-smoke: checks bash -n and --lang=<L> --help for all four languages", () => {
      const { step, i } = gate("installer-smoke");
      assert.equal(step["continue-on-error"], true);
      assert.match(step.run, /bash -n "\$f"/);
      assert.match(step.run, /for L in zh en ja ko; do bash -c '\. "\$1" "\$\{@:2\}"' INSTALLER "\$f" --lang=\$L --help/);
      assert.ok(gate("installer-build").i < i);
      assert.ok(i < gate("embedui-smoke").i);
    });

    test("installer-smoke: forces a fixed $0 for every invocation before diffing, so the check cannot fail on $0 alone", () => {
      const { step } = gate("installer-smoke");
      // The baseline call's $0 would otherwise be the literal "install.sh"; the packed call's $0 would otherwise be
      // $f (an absolute temp path), since build-installer's chooser dispatch preserves the caller's own $0 through
      // to the sourced copy. Both are instead sourced under `bash -c '. "$1" "${@:2}"' INSTALLER ...`, which fixes
      // $0 to the same literal name for every invocation.
      assert.match(step.run, /bash -c '\. "\$1" "\$\{@:2\}"' INSTALLER install\.sh --help > "\$RUNNER_TEMP\/help-plain\.txt"/);
      assert.match(step.run, /for L in zh en ja ko; do bash -c '\. "\$1" "\$\{@:2\}"' INSTALLER "\$f" --lang=\$L --help > "\$RUNNER_TEMP\/help-\$L\.txt"; done/);
      assert.match(step.run, /diff -q "\$RUNNER_TEMP\/help-plain\.txt" "\$RUNNER_TEMP\/help-zh\.txt"/);
    });

    // The step itself, run against a fake plain and packed installer whose help text per language comes from the
    // environment: en and ko must have no Han, ja must have kana (kanji alone is normal Japanese, so Han proves
    // nothing there), and a check that cannot read its input must fail the step, never read as "no match" (the old
    // `if grep -qP` passed whenever grep itself errored, as GNU grep -P does under a non-UTF-8 locale).
    describe("installer-smoke: the Han / kana check, run", () => {
      const HELP = { en: "Usage: install.sh [options]", ja: "使い方: install.sh [オプション]", ko: "사용법: install.sh [옵션]" };
      const FAKE_PACKED = `L=""; for a in "$@"; do case "$a" in --lang=*) L="\${a#--lang=}" ;; esac; done
case "$L" in zh) echo "用法: install.sh [选项]" ;; en) echo "$FAKE_EN" ;; ja) echo "$FAKE_JA" ;; ko) echo "$FAKE_KO" ;; esac
if [ "$L" = ko ] && [ -n "\${FAKE_KO_DIR:-}" ]; then rm -f "$RUNNER_TEMP/help-ko.txt"; mkdir "$RUNNER_TEMP/help-ko.txt"; fi
`;
      async function smoke(help, extraEnv = {}) {
        const cwd = await tmp("pojun-wf-smoke-");
        await writeFile(join(cwd, "install.sh"), 'echo "用法: install.sh [选项]"\n');
        await mkdir(join(cwd, "installer"));
        await writeFile(join(cwd, "installer", "install.sh"), FAKE_PACKED);
        const env = { RUNNER_TEMP: cwd, FAKE_EN: help.en, FAKE_JA: help.ja, FAKE_KO: help.ko, ...extraEnv };
        return runStep(gate("installer-smoke").step.run, cwd, env);
      }

      test("translated en/ja/ko help: passes", async () => {
        const r = await smoke(HELP);
        assert.equal(r.code, 0, r.stdout + r.stderr);
      });
      test("en help with Han left: fails", async () => {
        const r = await smoke({ ...HELP, en: "Usage: 用法" });
        assert.notEqual(r.code, 0);
        assert.match(r.stdout, /::error::en help still has Han text/);
      });
      test("ko help with Han left: fails", async () => {
        const r = await smoke({ ...HELP, ko: "사용법 用法" });
        assert.notEqual(r.code, 0);
        assert.match(r.stdout, /::error::ko help still has Han text/);
      });
      test("ja help with kanji but no kana (still the Chinese copy): fails", async () => {
        const r = await smoke({ ...HELP, ja: "用法: install.sh [选项]" });
        assert.notEqual(r.code, 0);
        assert.match(r.stdout, /::error::ja help has no kana/);
      });
      test("a help file the check cannot read fails the step instead of passing it", async () => {
        // FAKE_KO_DIR: the fake replaces ko's help file with a directory, which the check cannot read.
        const r = await smoke(HELP, { FAKE_KO_DIR: "1" });
        assert.notEqual(r.code, 0);
      });
      test("no Han check passes on a non-UTF-8 locale by mistake: LC_ALL=C still fails an en help with Han", async () => {
        const r = await smoke({ ...HELP, en: "Usage: 用法" }, { LC_ALL: "C", LANG: "C" });
        assert.notEqual(r.code, 0);
        assert.match(r.stdout, /::error::en help still has Han text/);
      });
    });

    test("probe: run-unique PROBE and localized-release's probe knobs; never POJUN_UPDATE_REPO in its env", () => {
      const { step } = gate("probe");
      assert.equal(step.env.PROBE, "ci-probe/${{ github.run_id }}-${{ github.run_attempt }}");
      for (const [k, v] of Object.entries({ POJUN_SKIP_FRONTEND: "1", POJUN_SKIP_NPM_CI: "1", POJUN_COMPRESS: "0", POJUN_PACKAGE: "0" })) {
        assert.equal(step.env[k], v, k);
      }
      assert.equal(step.env.POJUN_BUILD_VERSION, "${{ needs.sync.outputs.tag }}");
      assert.equal(step.env.POJUN_UPDATE_REPO, undefined);
      assert.equal(step.run.trim(), 'bash i18n/scripts/probe-selfupdate.sh "$RUNNER_TEMP/probe"');
    });

    test("the recorder gets every gate's outcome (and nothing else) through env, and the release fingerprint result", () => {
      const { step } = record();
      assert.equal(step.run.trim(), 'bash i18n/scripts/gate-record.sh "$RUNNER_TEMP/gate" server/webui/dist');
      const script = readFileSync(join(ROOT, "i18n/scripts/gate-record.sh"), "utf8");
      const scriptVars = [...new Set(script.match(/OUTCOME_[A-Z0-9_]+/g))].sort();
      const envVars = Object.keys(step.env).filter((k) => k.startsWith("OUTCOME_")).sort();
      assert.deepEqual(envVars, scriptVars, "env and script name the same outcomes");
      const recorded = envVars.map((k) => /^\$\{\{ steps\.([a-z0-9-]+)\.outcome \}\}$/.exec(step.env[k])?.[1]);
      assert.deepEqual(recorded.sort(), GATES.map((g) => g[1]).sort());
      assert.equal(step.env.RELEASE_CHANGED, "${{ needs.sync.outputs.release_changed }}");
      assert.deepEqual(Object.keys(step.env).filter((k) => !k.startsWith("OUTCOME_")), ["RELEASE_CHANGED"]);
      // The JSON names, in the script's order, are the names this test knows (the PR shows them).
      const names = [...script.matchAll(/^([^|\n#][^|\n]*)\|OUTCOME_/gm)].map((m) => m[1]);
      assert.deepEqual(names, GATES.map((g) => g[0]));
    });

    test("Record the gate results step passes OUTCOME_INSTALLER_BUILD and OUTCOME_INSTALLER_SMOKE", () => {
      const { step } = record();
      assert.equal(step.env.OUTCOME_INSTALLER_BUILD, "${{ steps.installer-build.outcome }}");
      assert.equal(step.env.OUTCOME_INSTALLER_SMOKE, "${{ steps.installer-smoke.outcome }}");
    });

    test("the bundle step validates the tag and checks out sync/upstream from the bundle", () => {
      const { step } = bundle();
      assert.equal(step.env?.TAG, "${{ needs.sync.outputs.tag }}");
      assert.match(step.run, /git checkout -q sync\/upstream/);
      assert.equal(step["continue-on-error"], undefined);
    });
  });

  describe("publish job", () => {
    const ps = () => steps("publish");
    const push = () => findStep(ps(), (s) => /pr-publish\.sh/.test(s.run ?? ""), "pr-publish");
    const report = () => findStep(ps(), (s) => /node src\/cli\.mjs report/.test(s.run ?? ""), "report");

    test("checks out main itself (never the bundle or the PR), and never checks out or switches to another ref", () => {
      const co = findStep(ps(), isCheckout, "checkout").step;
      assert.equal(co.with.ref, "main");
      for (const s of ps()) assert.doesNotMatch(effectiveRun(s), /\bgit\s+(checkout|switch|worktree|restore|reset)\b/, s.name ?? s.uses);
    });

    test("runs only git, gh, jq, our report CLI from main's i18n/tools and our pr-publish.sh", () => {
      for (const s of ps()) {
        if (s.uses) {
          assert.ok(["actions/checkout", "actions/setup-node", "actions/download-artifact"].includes(s.uses.split("@")[0]), s.uses);
          continue;
        }
        for (const cmd of runsRepoCode(s.run)) {
          if (cmd === "node") assert.ok(tools(s) && /^node src\/cli\.mjs report /.test(s.run.trim()), s.name);
          else if (cmd === "npm") assert.ok(tools(s) && s.run === "npm ci", s.name);
          else if (cmd === "bash") assert.match(s.run.trim(), /^bash i18n\/scripts\/(pr-publish\.sh|verify-handover\.sh "\$RUNNER_TEMP\/handover")$/, s.name);
          else assert.fail(`${s.name}: runs ${cmd}`);
        }
      }
    });

    test("the report gets the hand-over data and the gate results; it runs before the push", () => {
      const { step, i } = report();
      assert.ok(tools(step));
      assert.equal(
        step.run.trim(),
        'node src/cli.mjs report --tag "$TAG" --catalog "$RUNNER_TEMP/handover/catalog.jsonl" --base-catalog "$RUNNER_TEMP/handover/base-catalog.jsonl" --collect "$RUNNER_TEMP/handover/collect.json" --out "$RUNNER_TEMP/pr-body.md" --gate-file "$RUNNER_TEMP/gate/gate.json" --size-delta "$(cat "$RUNNER_TEMP/gate/size-delta.txt")" --translation-complete "${TRANSLATION_COMPLETE:-false}"',
      );
      // The draft banner comes from the sync job's own output (a job output: the gate cannot write it).
      assert.deepEqual(step.env, { TAG: "${{ needs.sync.outputs.tag }}", TRANSLATION_COMPLETE: "${{ needs.sync.outputs.translation_complete }}" });
      assert.ok(i < push().i);
    });

    test("only the push step holds the bot token; it gets the tip, tag, body, gate file and fingerprint result", () => {
      assert.deepEqual(push().step.env, {
        GH_TOKEN: "${{ secrets.I18N_BOT_TOKEN }}",
        GH_REPO: "${{ github.repository }}",
        TAG: "${{ needs.sync.outputs.tag }}",
        TIP: "${{ steps.bundle.outputs.tip }}",
        RELEASE_CHANGED: "${{ needs.sync.outputs.release_changed }}",
        BODY_FILE: "${{ runner.temp }}/pr-body.md",
        GATE_FILE: "${{ runner.temp }}/gate/gate.json",
        // R83: a translation stopped by the spend cap, or with entries rejected twice, publishes a draft.
        TRANSLATE_RAN: "${{ needs.sync.outputs.translate_ran }}",
        TRANSLATION_COMPLETE: "${{ needs.sync.outputs.translation_complete }}",
      });
      assert.equal(push().i, ps().length - 1, "the last step");
      const bundle = findStep(ps(), (s) => s.id === "bundle", "bundle step");
      assert.ok(bundle.i < report().i);
    });

    test("the hand-over is verified against the sync job's outputs after the fetch, before the report and the push", () => {
      const verify = findStep(ps(), (s) => /verify-handover\.sh/.test(s.run ?? ""), "verify-handover");
      const bundle = findStep(ps(), (s) => s.id === "bundle", "bundle step");
      assert.ok(bundle.i < verify.i && verify.i < report().i && verify.i < push().i);
      assert.equal(verify.step.if, undefined, "the check always runs");
      assert.deepEqual(verify.step.env, {
        EXPECTED_TIP: "${{ needs.sync.outputs.tip }}",
        EXPECTED_BUNDLE_SHA256: "${{ needs.sync.outputs.bundle_sha256 }}",
        EXPECTED_CATALOG_SHA256: "${{ needs.sync.outputs.catalog_sha256 }}",
        EXPECTED_BASE_CATALOG_SHA256: "${{ needs.sync.outputs.base_catalog_sha256 }}",
        EXPECTED_COLLECT_SHA256: "${{ needs.sync.outputs.collect_sha256 }}",
      });
      // Every file the report reads from the hand-over is one the script verifies.
      const script = readFileSync(join(ROOT, "i18n/scripts/verify-handover.sh"), "utf8");
      for (const f of report().step.run.match(/handover\/[a-z.-]+/g)) assert.ok(script.includes(`\n${f.slice("handover/".length)}|`), f);
    });

    describe("the gate results must be there before anything is published", () => {
      async function runBundleStep(files) {
        const r = await repoPair("v1.0.0\n");
        const t = await tmp("pojun-wf-pubgate-");
        await mkdir(join(t, "gate"));
        for (const [f, text] of Object.entries(files)) await writeFile(join(t, "gate", f), text);
        const out = join(t, "out");
        await writeFile(out, "");
        const step = findStep(ps(), (s) => s.id === "bundle", "bundle step").step;
        return runStep(step.run, r.work, { RUNNER_TEMP: t, TAG: "v1.0.0", GITHUB_OUTPUT: out });
      }
      for (const [what, files] of [
        ["size-delta.txt missing", { "gate.json": "[]" }],
        ["size-delta.txt empty", { "gate.json": "[]", "size-delta.txt": "" }],
        ["gate.json missing", { "size-delta.txt": "zh 1 kB" }],
        ["gate.json empty", { "gate.json": "", "size-delta.txt": "zh 1 kB" }],
      ]) {
        test(`${what}: fails before the bundle is touched`, async () => {
          const res = await runBundleStep(files);
          assert.notEqual(res.code, 0);
          assert.match(res.stdout, /::error::the gate results \(gate\.json, size-delta\.txt\) are missing/);
        });
      }
    });
  });

  describe("conflict job", () => {
    test("main checkout, then conflict-issue.sh with the default token (issues: write only), the tag and the reason", () => {
      const cs = steps("conflict");
      assert.equal(cs.length, 2);
      assert.ok(isCheckout(cs[0]));
      assert.equal(cs[1].run.trim(), 'bash i18n/scripts/conflict-issue.sh "$REASON"');
      assert.deepEqual(cs[1].env, {
        GH_TOKEN: "${{ secrets.GITHUB_TOKEN }}",
        GH_REPO: "${{ github.repository }}",
        TAG: "${{ needs.sync.outputs.tag }}",
        REASON: "${{ needs.sync.outputs.workflow_guard != '' && 'workflow-change' || 'merge-conflict' }}",
        BLOCKED: "${{ needs.sync.outputs.workflow_guard }}",
      });
      // The script itself (the issue text, a quoted heredoc, aside) runs no git and no gh beyond issues and labels.
      const script = withoutLiteralHeredocs(readFileSync(join(ROOT, "i18n/scripts/conflict-issue.sh"), "utf8"));
      assert.doesNotMatch(script, /\bgh\s+(pr|api|release|workflow|repo)\b/);
      assert.deepEqual(executedCommands(script).filter((c) => c === "git"), []);
    });
  });

  // The hand-over, rehearsed with the workflow's own run strings: a real `sync` (local upstream) makes sync/upstream
  // on a clone of origin (a merge commit plus a bot commit), the sync job's hand-over step bundles it, the gate job's
  // step checks it out on a fresh clone of main, the publish job's step fetches it on another, and pr-publish.sh pushes
  // it to origin, which already has an older sync/upstream (a fast-forward) or a reviewer's commit (rejected, loud).
  describe("hand-over rehearsal (bundle -> gate -> publish -> push)", () => {
    const BOT = "pojun-i18n-bot <pojun-i18n-bot@users.noreply.github.com>";
    const CLI = fileURLToPath(new URL("../src/cli.mjs", import.meta.url));
    const commitAs = (cwd, msg) => git(cwd, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "-m", msg);

    async function rehearse({ humanOnOrigin }) {
      const dir = await tmp("pojun-wf-handover-");
      const U = join(dir, "upstream");
      const O = join(dir, "origin.git");
      const seed = join(dir, "seed");
      await git(dir, "init", "-q", "-b", "main", U);
      await writeFile(join(U, "app.txt"), "app 1.0\n");
      await git(U, "add", "app.txt");
      await commitAs(U, "upstream 1.0");
      await git(U, "-c", "user.name=t", "-c", "user.email=t@example.com", "tag", "-a", "v1.0.0", "-m", "v1.0.0");
      await git(dir, "clone", "-q", "--no-tags", U, seed);
      await mkdir(join(seed, "i18n"));
      await writeFile(join(seed, "i18n/UPSTREAM"), "v1.0.0\n");
      await writeFile(join(seed, "i18n/catalog.jsonl"), "");
      await git(seed, "add", "-A");
      await commitAs(seed, "ours");
      await git(dir, "init", "-q", "--bare", "-b", "main", O);
      await git(seed, "push", "-q", O, "main");
      // An older sync/upstream on origin: main plus a reviewer's catalog commit (still at v1.0.0).
      await git(seed, "checkout", "-q", "-b", "sync/upstream");
      await writeFile(join(seed, "notes.txt"), "older sync\n");
      await git(seed, "add", "notes.txt");
      await commitAs(seed, "older sync");
      await git(seed, "push", "-q", O, "sync/upstream");
      await writeFile(join(U, "app.txt"), "app 1.1\n");
      await git(U, "add", "app.txt");
      await commitAs(U, "upstream 1.1");
      await git(U, "-c", "user.name=t", "-c", "user.email=t@example.com", "tag", "-a", "v1.1.0", "-m", "v1.1.0");

      // sync job
      const S = join(dir, "sync");
      await git(dir, "clone", "-q", O, S);
      const { stdout } = await execFileP("node", [CLI, "sync", "--repo-dir", S, "--upstream-url", U, "--bot-author", BOT], { env: baseEnv() });
      assert.deepEqual(JSON.parse(stdout), { status: "ready", tag: "v1.1.0", branch: "sync/upstream" });
      await writeFile(join(S, "i18n/catalog.jsonl"), '{"k":"保存","en":"Save"}\n');
      await git(S, "add", "i18n/catalog.jsonl");
      await git(S, "-c", "user.name=pojun-i18n-bot", "-c", "user.email=pojun-i18n-bot@users.noreply.github.com", "commit", "-q", "-m", "i18n: translate upstream v1.1.0");
      const tip = await git(S, "rev-parse", "HEAD");
      const range = (await git(S, "rev-list", "--parents", "origin/main..sync/upstream")).split("\n");
      assert.ok(range.some((l) => l.split(" ").length === 3), "the range holds a merge commit");
      const syncTemp = join(dir, "sync-temp");
      await mkdir(syncTemp);
      await writeFile(join(syncTemp, "collect.json"), '{"candidates":[],"skipped":[]}\n');
      const syncOut = join(syncTemp, "github-output");
      await writeFile(syncOut, "");
      const ho = await runStep(syncStep("handover").step.run, S, { RUNNER_TEMP: syncTemp, TAG: "v1.1.0", RELEASE_CHANGED: "true", GITHUB_OUTPUT: syncOut });
      assert.equal(ho.code, 0, ho.stdout + ho.stderr);
      const handover = join(syncTemp, "handover");
      const outputs = Object.fromEntries((await readFile(syncOut, "utf8")).trim().split("\n").map((l) => l.split("=")));
      const sha = (f) => createHash("sha256").update(readFileSync(join(handover, f))).digest("hex");
      assert.deepEqual(outputs, {
        tip,
        bundle_sha256: sha("sync.bundle"),
        catalog_sha256: sha("catalog.jsonl"),
        base_catalog_sha256: sha("base-catalog.jsonl"),
        collect_sha256: sha("collect.json"),
      });
      assert.deepEqual(readdirSync(handover).sort(), ["base-catalog.jsonl", "catalog.jsonl", "collect.json", "sync-result.json", "sync.bundle"]);
      assert.deepEqual(JSON.parse(await readFile(join(handover, "sync-result.json"), "utf8")), { status: "ready", tag: "v1.1.0", release_changed: true });
      assert.equal(await readFile(join(handover, "catalog.jsonl"), "utf8"), '{"k":"保存","en":"Save"}\n');
      assert.equal(await readFile(join(handover, "base-catalog.jsonl"), "utf8"), "");

      // the artifact: the same files in a fresh RUNNER_TEMP
      const artifactTemp = async () => {
        const t = await tmp("pojun-wf-runner-");
        await mkdir(join(t, "handover"));
        for (const f of readdirSync(handover)) await writeFile(join(t, "handover", f), await readFile(join(handover, f)));
        await mkdir(join(t, "gate"));
        await writeFile(join(t, "gate/gate.json"), JSON.stringify([{ name: "go build ./...", ok: true }]));
        await writeFile(join(t, "gate/size-delta.txt"), "zh 1 kB, en 1 kB, ja 1 kB, ko 1 kB\n");
        return t;
      };

      // gate job: a fresh clone of main (no local sync/upstream)
      const G = join(dir, "gate");
      await git(dir, "clone", "-q", O, G);
      const gateTemp = await artifactTemp();
      const gr = await runStep(findStep(steps("gate"), (s) => /git fetch -q "\$bundle"/.test(s.run ?? ""), "bundle").step.run, G, { RUNNER_TEMP: gateTemp, TAG: "v1.1.0" });
      assert.equal(gr.code, 0, gr.stdout + gr.stderr);
      assert.equal(await git(G, "rev-parse", "HEAD"), tip);
      assert.equal(await git(G, "symbolic-ref", "--short", "HEAD"), "sync/upstream");

      // publish job: another fresh clone of main
      if (humanOnOrigin) {
        const H = join(dir, "human");
        await git(dir, "clone", "-q", "-b", "sync/upstream", O, H);
        await writeFile(join(H, "human.txt"), "reviewer\n");
        await git(H, "add", "human.txt");
        await commitAs(H, "reviewer fix");
        await git(H, "push", "-q", "origin", "sync/upstream");
      }
      const P = join(dir, "publish");
      await git(dir, "clone", "-q", O, P);
      const pubTemp = await artifactTemp();
      const out = join(pubTemp, "github-output");
      await writeFile(out, "");
      const pb = await runStep(findStep(steps("publish"), (s) => s.id === "bundle", "bundle").step.run, P, { RUNNER_TEMP: pubTemp, TAG: "v1.1.0", GITHUB_OUTPUT: out });
      assert.equal(pb.code, 0, pb.stdout + pb.stderr);
      assert.equal(await readFile(out, "utf8"), `tip=${tip}\n`);
      assert.equal(await git(P, "symbolic-ref", "--short", "HEAD"), "main", "publish stays on main");
      const verify = findStep(steps("publish"), (s) => /verify-handover\.sh/.test(s.run ?? ""), "verify").step;
      const vr = await runStep(verify.run.replace("bash i18n/scripts/", `bash ${join(ROOT, "i18n/scripts")}/`), P, {
        RUNNER_TEMP: pubTemp,
        EXPECTED_TIP: outputs.tip,
        EXPECTED_BUNDLE_SHA256: outputs.bundle_sha256,
        EXPECTED_CATALOG_SHA256: outputs.catalog_sha256,
        EXPECTED_BASE_CATALOG_SHA256: outputs.base_catalog_sha256,
        EXPECTED_COLLECT_SHA256: outputs.collect_sha256,
      });
      assert.equal(vr.code, 0, vr.stdout + vr.stderr);

      const shim = await tmp("pojun-wf-gh-");
      const bin = await fakeGh(join(shim, "bin"));
      await writeFile(join(pubTemp, "pr-body.md"), "body\n");
      const originBefore = await git(O, "rev-parse", "refs/heads/sync/upstream");
      const pp = await runStep(`bash ${join(ROOT, "i18n/scripts/pr-publish.sh")}`, P, {
        PATH: `${bin}:${process.env.PATH}`,
        FAKE_GH_LOG: join(shim, "gh.log"),
        FAKE_GH_OUT: JSON.stringify({ "pr list": "[]" }),
        GH_TOKEN: "fake-bot-token",
        TAG: "v1.1.0",
        TIP: tip,
        RELEASE_CHANGED: "true",
        BODY_FILE: join(pubTemp, "pr-body.md"),
        GATE_FILE: join(pubTemp, "gate/gate.json"),
      });
      const calls = ghCalls(existsSync(join(shim, "gh.log")) ? readFileSync(join(shim, "gh.log"), "utf8") : "");
      return { pp, tip, originBefore, origin: await git(O, "rev-parse", "refs/heads/sync/upstream"), calls };
    }

    test("origin has an older sync/upstream: the tip is pushed as a fast-forward and the PR opened", async () => {
      const r = await rehearse({ humanOnOrigin: false });
      assert.equal(r.pp.code, 0, r.pp.stdout + r.pp.stderr);
      assert.equal(r.origin, r.tip);
      assert.ok(r.calls.some((c) => c.argv[0] === "pr" && c.argv[1] === "create"));
    });

    test("a reviewer pushed to origin's sync/upstream meanwhile: the push is rejected loud, the reviewer's commit stays", async () => {
      const r = await rehearse({ humanOnOrigin: true });
      assert.notEqual(r.pp.code, 0);
      assert.match(r.pp.stdout, /::error::.*someone pushed to sync\/upstream/);
      assert.equal(r.origin, r.originBefore);
      assert.ok(!r.calls.some((c) => c.argv[0] === "pr" && c.argv[1] !== "list"));
    });
  });
});

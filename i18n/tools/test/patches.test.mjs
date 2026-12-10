// applyPatches / verifyNoUpstreamRefs (Task 13): the fixed edits a synced tree needs so the fork's own releases, image
// and self-update are used, and the guard that no upstream repository reference is left.
//
// The fixtures are COPIES OF THE REAL FILES (install.sh, build.sh, docker-compose.yml, .env.example, README.md,
// hosttools/hosttools.go), so an upstream sync that moves or rewrites an anchor makes this suite fail, not a release.
// The repository's own copies are the upstream text today; once a sync PR has merged them patched, restoreUpstream()
// undoes the patches first, so the "first run" tests keep starting from upstream state (the sync gate runs npm test on
// the patched tree).
//
// Expected outputs are worked out here by plain split/join from the original text, not by calling the code under test.

import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { copyFile, mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { PATCHES, VERIFY_FILES } from "../patches/index.mjs";
import { PatchAnchorError, UpstreamRefError, applyPatches, verifyNoUpstreamRefs } from "../src/patches.mjs";

const execFileP = promisify(execFile);
const CLI = fileURLToPath(new URL("../src/cli.mjs", import.meta.url));
const REPO_ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const FILES = ["install.sh", "build.sh", "docker-compose.yml", ".env.example", "README.md", "hosttools/hosttools.go"];
const REPO = "shidevil/Pojun-English";
const VARS = { REPO, OWNER_LC: "shidevil" };

const made = [];
after(() => Promise.all(made.map((dir) => rm(dir, { recursive: true, force: true }))));

const tmp = async (prefix) => {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  made.push(dir);
  return dir;
};
const swap = (text, from, to) => text.split(from).join(to);
const occurrences = (text, needle) => text.split(needle).length - 1;
const render = (template, vars) => swap(swap(template, "{{REPO}}", vars.REPO), "{{OWNER_LC}}", vars.OWNER_LC);

/** If the repo's own files are already patched, put the upstream text back (see the header). */
async function restoreUpstream(dir) {
  const repo = /^REPO="([^"]+)"$/m.exec(await readFile(join(dir, "install.sh"), "utf8"))?.[1];
  if (repo === undefined || repo === "chu0119/Pojun") return;
  const vars = { REPO: repo, OWNER_LC: repo.split("/")[0].toLowerCase() };
  for (const p of [...PATCHES].reverse()) {
    const file = join(dir, p.file);
    await writeFile(file, swap(await readFile(file, "utf8"), render(p.with, vars), p.anchor ?? p.replaceAll));
  }
}

/** A temp dir holding the six real files as upstream ships them (modes kept by copyFile). */
async function fixture() {
  const dir = await tmp("pojun-patches-");
  for (const f of FILES) {
    await mkdir(dirname(join(dir, f)), { recursive: true });
    await copyFile(join(REPO_ROOT, f), join(dir, f));
  }
  await restoreUpstream(dir);
  return dir;
}

const text = (dir, f) => readFile(join(dir, f), "utf8");
const bytes = async (dir) => Object.fromEntries(await Promise.all(FILES.map(async (f) => [f, await readFile(join(dir, f))])));
async function assertUntouched(dir, before) {
  const now = await bytes(dir);
  for (const f of FILES) assert.ok(now[f].equals(before[f]), `${f} was modified`);
}

/** What each file must look like after one run: the substitutions, [from, to, how many times `from` is in the upstream file]. */
const SUBST = {
  "install.sh": [
    ['REPO="chu0119/Pojun"', `REPO="${REPO}"`, 1],
    ["chu0119/Pojun|killwxapkg_linux_{arch}|killwxapkg", `${REPO}|killwxapkg_linux_{arch}|killwxapkg`, 1],
  ],
  "docker-compose.yml": [["ghcr.io/chu0119/pojun", "ghcr.io/shidevil/pojun-english", 1]],
  ".env.example": [["ghcr.io/chu0119/pojun", "ghcr.io/shidevil/pojun-english", 2]],
  "build.sh": [
    [
      '-ldflags "-s -w -buildid= -X main.version=${POJUN_BUILD_VERSION}"',
      `-ldflags "-s -w -buildid= -X main.version=\${POJUN_BUILD_VERSION} -X github.com/chu0119/pojun/selfupdate.Repo=\${POJUN_UPDATE_REPO:-${REPO}}"`,
      3,
    ],
  ],
  "README.md": [
    ["ghcr.io/chu0119/pojun", "ghcr.io/shidevil/pojun-english", null],
    ["chu0119/Pojun", REPO, null],
  ],
  "hosttools/hosttools.go": [["chu0119/Pojun", REPO, 2]],
};

function expected(original, file) {
  let out = original;
  for (const [from, to, times] of SUBST[file]) {
    if (times !== null) assert.equal(occurrences(original, from), times, `${file}: upstream text changed, ${JSON.stringify(from)} is not there ${times} time(s)`);
    else assert.ok(occurrences(original, from) > 0, `${file}: ${JSON.stringify(from)} is gone from upstream`);
    out = swap(out, from, to);
  }
  return out;
}

describe("PATCHES and VERIFY_FILES", () => {
  test("PATCHES is exactly the planned list, in order", () => {
    assert.deepEqual(
      PATCHES.map((p) => [p.file, p.anchor ?? null, p.replaceAll ?? null, p.count ?? 1]),
      [
        ["install.sh", 'REPO="chu0119/Pojun"', null, 1],
        ["install.sh", "chu0119/Pojun|killwxapkg_linux_{arch}|killwxapkg", null, 1],
        ["docker-compose.yml", "ghcr.io/chu0119/pojun", null, 1],
        [".env.example", "ghcr.io/chu0119/pojun", null, 2],
        ["build.sh", '-ldflags "-s -w -buildid= -X main.version=${POJUN_BUILD_VERSION}"', null, 3],
        ["README.md", null, "ghcr.io/chu0119/pojun", 1],
        ["README.md", null, "chu0119/Pojun", 1],
        ["hosttools/hosttools.go", "chu0119/Pojun", null, 2],
      ],
    );
  });

  test("VERIFY_FILES is the six files, and every patched file is verified", () => {
    assert.deepEqual([...VERIFY_FILES].sort(), [...FILES].sort());
    for (const p of PATCHES) assert.ok(VERIFY_FILES.includes(p.file), p.file);
  });
});

describe("applyPatches on copies of the real files", () => {
  test("one run writes exactly the planned substitutions and nothing else, and reports every patch as applied", async () => {
    const dir = await fixture();
    const before = await bytes(dir);
    const result = await applyPatches(dir, PATCHES, VARS);
    for (const f of FILES) assert.equal(await text(dir, f), expected(before[f].toString("utf8"), f), f);
    assert.deepEqual(result.alreadyApplied, []);
    assert.deepEqual(result.applied, [
      'install.sh: REPO="chu0119/Pojun"',
      "install.sh: chu0119/Pojun|killwxapkg_linux_{arch}|killwxapkg",
      "docker-compose.yml: ghcr.io/chu0119/pojun",
      ".env.example: ghcr.io/chu0119/pojun",
      'build.sh: -ldflags "-s -w -buildid= -X main.version=${POJUN_BUILD_VERSION}"',
      "README.md: ghcr.io/chu0119/pojun",
      "README.md: chu0119/Pojun",
      "hosttools/hosttools.go: chu0119/Pojun",
    ]);
  });

  test("build.sh: every -ldflags line carries the Repo override INSIDE its quotes, with a shell default of the fork's repo", async () => {
    const dir = await fixture();
    await applyPatches(dir, PATCHES, VARS);
    const flagLines = (await text(dir, "build.sh")).split("\n").filter((l) => l.includes("-ldflags"));
    assert.equal(flagLines.length, 3);
    for (const l of flagLines) {
      assert.equal(
        l.trim(),
        `-ldflags "-s -w -buildid= -X main.version=\${POJUN_BUILD_VERSION} -X github.com/chu0119/pojun/selfupdate.Repo=\${POJUN_UPDATE_REPO:-${REPO}}" \\`,
      );
    }
  });

  test("build.sh: the flag string expands in bash to the default repo, or to POJUN_UPDATE_REPO when it is set", async () => {
    const dir = await fixture();
    await applyPatches(dir, PATCHES, VARS);
    const literal = /-ldflags ("[^"\n]*")/.exec(await text(dir, "build.sh"))[1];
    const expand = async (env) => (await execFileP("bash", ["-c", `printf %s ${literal}`], { env: { PATH: process.env.PATH, POJUN_BUILD_VERSION: "1.2.3", ...env } })).stdout;
    assert.equal(await expand({}), `-s -w -buildid= -X main.version=1.2.3 -X github.com/chu0119/pojun/selfupdate.Repo=${REPO}`);
    assert.equal(await expand({ POJUN_UPDATE_REPO: "other/name" }), "-s -w -buildid= -X main.version=1.2.3 -X github.com/chu0119/pojun/selfupdate.Repo=other/name");
  });

  test("running it twice: every patch is alreadyApplied, nothing is rewritten, and no line gets a second -X Repo override", async () => {
    const dir = await fixture();
    const first = await applyPatches(dir, PATCHES, VARS);
    const afterFirst = await bytes(dir);
    const old = new Date(1_000_000_000_000);
    for (const f of FILES) await utimes(join(dir, f), old, old);

    const second = await applyPatches(dir, PATCHES, VARS);
    assert.deepEqual(second.applied, []);
    assert.deepEqual(second.alreadyApplied, first.applied);
    await assertUntouched(dir, afterFirst);
    for (const f of FILES) assert.equal((await stat(join(dir, f))).mtimeMs, old.getTime(), `${f} was rewritten`);
    const build = await text(dir, "build.sh");
    assert.equal(occurrences(build, "selfupdate.Repo="), 3);
    for (const l of build.split("\n").filter((l) => l.includes("-ldflags"))) assert.equal(occurrences(l, "selfupdate.Repo="), 1);
  });

  test("modes are kept (install.sh and build.sh stay executable)", async () => {
    const dir = await fixture();
    const modes = async () => Object.fromEntries(await Promise.all(FILES.map(async (f) => [f, (await stat(join(dir, f))).mode & 0o777])));
    const before = await modes();
    assert.ok(before["install.sh"] & 0o100 && before["build.sh"] & 0o100, "the real scripts should be executable");
    await applyPatches(dir, PATCHES, VARS);
    assert.deepEqual(await modes(), before);
  });

  test("line endings and the final newline are kept (CRLF install.sh, no newline at the end of docker-compose.yml)", async () => {
    const dir = await fixture();
    const crlf = swap(await text(dir, "install.sh"), "\n", "\r\n");
    const compose = (await text(dir, "docker-compose.yml")).replace(/\n$/, "");
    await writeFile(join(dir, "install.sh"), crlf);
    await writeFile(join(dir, "docker-compose.yml"), compose);
    await applyPatches(dir, PATCHES, VARS);
    assert.equal(await text(dir, "install.sh"), expected(crlf, "install.sh"));
    assert.equal(await text(dir, "docker-compose.yml"), expected(compose, "docker-compose.yml"));
  });

  test("README: chu0119/Pojun and ghcr.io/chu0119/pojun go everywhere, chu0119/pojun-skill is left alone", async () => {
    const dir = await fixture();
    const before = await text(dir, "README.md");
    const pojun = occurrences(before, "chu0119/Pojun");
    const image = occurrences(before, "ghcr.io/chu0119/pojun");
    const skill = occurrences(before, "chu0119/pojun-skill");
    assert.ok(pojun > 1 && image >= 1 && skill >= 1, "README.md should have all three kinds of reference");
    await applyPatches(dir, PATCHES, VARS);
    const after = await text(dir, "README.md");
    assert.equal(occurrences(after, "chu0119/Pojun"), 0);
    assert.equal(occurrences(after, "ghcr.io/chu0119/pojun"), 0);
    assert.equal(occurrences(after, REPO), pojun);
    assert.equal(occurrences(after, "ghcr.io/shidevil/pojun-english"), image);
    assert.equal(occurrences(after, "chu0119/pojun-skill"), skill);
    assert.equal(occurrences(after, "chu0119/"), skill);
  });

  test("the owner is lowercased in the image name only: GHCR needs it, the repo keeps its case", async () => {
    const dir = await fixture();
    await applyPatches(dir, PATCHES, { REPO: "Shidevil/Pojun-English", OWNER_LC: "shidevil" });
    assert.match(await text(dir, "docker-compose.yml"), /\$\{POJUN_IMAGE:-ghcr\.io\/shidevil\/pojun-english\}/);
    assert.match(await text(dir, "install.sh"), /^REPO="Shidevil\/Pojun-English"$/m);
  });

  test("the patched install.sh and build.sh pass bash -n", async () => {
    const dir = await fixture();
    await applyPatches(dir, PATCHES, VARS);
    for (const f of ["install.sh", "build.sh"]) await execFileP("/bin/bash", ["-n", join(dir, f)]);
  });

  test("restoreUpstream undoes the patches exactly (so these tests also start clean from an already patched repo)", async () => {
    const dir = await fixture();
    const upstream = await bytes(dir);
    await applyPatches(dir, PATCHES, VARS);
    await restoreUpstream(dir);
    await assertUntouched(dir, upstream);
  });
});

describe("applyPatches: fail loud, write nothing", () => {
  test("install.sh without its REPO= line: PatchAnchorError naming file, anchor, found and expected; all six files untouched", async () => {
    const dir = await fixture();
    await writeFile(join(dir, "install.sh"), (await text(dir, "install.sh")).replace(/^REPO=.*\n/m, ""));
    const before = await bytes(dir);
    await assert.rejects(applyPatches(dir, PATCHES, VARS), (err) => {
      assert.ok(err instanceof PatchAnchorError);
      assert.equal(err.file, "install.sh");
      assert.equal(err.anchor, 'REPO="chu0119/Pojun"');
      assert.equal(err.found, 0);
      assert.equal(err.expected, 1);
      assert.match(err.message, /install\.sh: .*REPO=.*chu0119\/Pojun.* found 0 time\(s\), expected 1/);
      return true;
    });
    await assertUntouched(dir, before);
  });

  test("a failure in the LAST file leaves the earlier files unpatched too (everything is checked before anything is written)", async () => {
    const dir = await fixture();
    await writeFile(join(dir, "hosttools/hosttools.go"), (await text(dir, "hosttools/hosttools.go")).replace("chu0119/Pojun", "gone/away"));
    const before = await bytes(dir);
    await assert.rejects(applyPatches(dir, PATCHES, VARS), (err) => err instanceof PatchAnchorError && err.file === "hosttools/hosttools.go" && err.found === 1 && err.expected === 2);
    await assertUntouched(dir, before);
  });

  test("count: 3 with only two -ldflags lines is a PatchAnchorError (found 2, expected 3)", async () => {
    const dir = await fixture();
    const build = (await text(dir, "build.sh")).replace("-buildid= -X main.version", "-buildid= -X main.release");
    await writeFile(join(dir, "build.sh"), build);
    const before = await bytes(dir);
    await assert.rejects(applyPatches(dir, PATCHES, VARS), (err) => err instanceof PatchAnchorError && err.file === "build.sh" && err.found === 2 && err.expected === 3);
    await assertUntouched(dir, before);
  });

  test("a 4th, unpatched -ldflags line in an already patched build.sh is NOT reported as already applied", async () => {
    const dir = await fixture();
    await applyPatches(dir, PATCHES, VARS);
    const flag = '-ldflags "-s -w -buildid= -X main.version=${POJUN_BUILD_VERSION}"';
    await writeFile(join(dir, "build.sh"), `${await text(dir, "build.sh")}go build ${flag} ./cmd/new\n`);
    const before = await bytes(dir);
    await assert.rejects(applyPatches(dir, PATCHES, VARS), (err) => err instanceof PatchAnchorError && err.file === "build.sh" && err.found === 1 && err.expected === 3);
    await assertUntouched(dir, before);
  });

  test("a build.sh with one line patched by hand is refused, not given a second -X on that line", async () => {
    const dir = await fixture();
    const [from, to] = SUBST["build.sh"][0];
    await writeFile(join(dir, "build.sh"), (await text(dir, "build.sh")).replace(from, to));
    const before = await bytes(dir);
    await assert.rejects(applyPatches(dir, PATCHES, VARS), (err) => err instanceof PatchAnchorError && err.file === "build.sh" && err.found === 2 && err.expected === 3);
    await assertUntouched(dir, before);
  });

  test("one of two ghcr.io references patched by hand in .env.example: refused (found 1, expected 2)", async () => {
    const dir = await fixture();
    await writeFile(join(dir, ".env.example"), (await text(dir, ".env.example")).replace("ghcr.io/chu0119/pojun", "ghcr.io/shidevil/pojun-english"));
    const before = await bytes(dir);
    await assert.rejects(applyPatches(dir, PATCHES, VARS), (err) => err instanceof PatchAnchorError && err.file === ".env.example" && err.found === 1 && err.expected === 2);
    await assertUntouched(dir, before);
  });

  test("replaceAll with no occurrence and no patched form is a PatchAnchorError", async () => {
    const dir = await fixture();
    await writeFile(join(dir, "README.md"), swap(await text(dir, "README.md"), "ghcr.io/chu0119/pojun", "ghcr.io/somebody/else"));
    const before = await bytes(dir);
    await assert.rejects(applyPatches(dir, PATCHES, VARS), (err) => err instanceof PatchAnchorError && err.file === "README.md" && err.anchor === "ghcr.io/chu0119/pojun" && err.found === 0);
    await assertUntouched(dir, before);
  });

  test("a file that is not valid UTF-8 is refused instead of being rewritten with replacement characters", async () => {
    const dir = await fixture();
    await writeFile(join(dir, "README.md"), Buffer.concat([await readFile(join(dir, "README.md")), Buffer.from([0xff, 0xfe, 0x0a])]));
    const before = await bytes(dir);
    await assert.rejects(applyPatches(dir, PATCHES, VARS), /README\.md: not valid UTF-8/);
    await assertUntouched(dir, before);
  });

  test("a file that does not exist is an error, not a skip", async () => {
    const dir = await fixture();
    await rm(join(dir, "docker-compose.yml"));
    await assert.rejects(applyPatches(dir, PATCHES, VARS), { code: "ENOENT" });
  });
});

describe("applyPatches: the rules, on small files", () => {
  const patch = (extra) => ({ file: "a.txt", with: "NEW", ...extra });
  async function one(content) {
    const dir = await tmp("pojun-patches-small-");
    await writeFile(join(dir, "a.txt"), content);
    return dir;
  }

  test("an anchor is replaced everywhere it occurs, `count` times exactly", async () => {
    const dir = await one("x OLD y OLD z\n");
    const r = await applyPatches(dir, [patch({ anchor: "OLD", count: 2 })], VARS);
    assert.equal(await text(dir, "a.txt"), "x NEW y NEW z\n");
    assert.deepEqual(r, { applied: ["a.txt: OLD"], alreadyApplied: [] });
  });

  test("the patched form found fewer than `count` times is not 'already applied' (found 0, expected 2, patched once)", async () => {
    const dir = await one("NEW\n");
    await assert.rejects(applyPatches(dir, [patch({ anchor: "OLD", count: 2 })], VARS), (err) => err instanceof PatchAnchorError && err.found === 0 && err.expected === 2 && err.patched === 1);
    assert.equal(await text(dir, "a.txt"), "NEW\n");
  });

  test("an anchor that occurs more often than `count` is refused (found 3, expected 2)", async () => {
    const dir = await one("OLD OLD OLD\n");
    await assert.rejects(applyPatches(dir, [patch({ anchor: "OLD", count: 2 })], VARS), (err) => err instanceof PatchAnchorError && err.found === 3 && err.expected === 2);
    assert.equal(await text(dir, "a.txt"), "OLD OLD OLD\n");
  });

  test("replaceAll needs at least one occurrence, replaces all, and is idempotent", async () => {
    const dir = await one("OLD OLD OLD\n");
    const p = patch({ replaceAll: "OLD" });
    assert.deepEqual(await applyPatches(dir, [p], VARS), { applied: ["a.txt: OLD"], alreadyApplied: [] });
    assert.equal(await text(dir, "a.txt"), "NEW NEW NEW\n");
    assert.deepEqual(await applyPatches(dir, [p], VARS), { applied: [], alreadyApplied: ["a.txt: OLD"] });
    await assert.rejects(applyPatches(await one("nothing here\n"), [p], VARS), (err) => err instanceof PatchAnchorError && err.found === 0);
  });

  test("a patched form that contains its anchor (anchor + more) is applied once and then recognised", async () => {
    const dir = await one("go OLD\ngo OLD\n");
    const p = patch({ anchor: "OLD", count: 2, with: "OLD+" });
    assert.equal((await applyPatches(dir, [p], VARS)).applied.length, 1);
    assert.equal(await text(dir, "a.txt"), "go OLD+\ngo OLD+\n");
    assert.equal((await applyPatches(dir, [p], VARS)).alreadyApplied.length, 1);
    assert.equal(await text(dir, "a.txt"), "go OLD+\ngo OLD+\n");
  });

  test("an unpatched anchor beside an already patched one is patched, not skipped as 'already applied'", async () => {
    const dir = await one("NEW\nOLD\n");
    const r = await applyPatches(dir, [patch({ anchor: "OLD" })], VARS);
    assert.equal(await text(dir, "a.txt"), "NEW\nNEW\n");
    assert.deepEqual(r, { applied: ["a.txt: OLD"], alreadyApplied: [] });
  });

  test("`with` is inserted literally: $-patterns and single braces survive, {{REPO}} and {{OWNER_LC}} are filled in", async () => {
    const dir = await one("OLD\n");
    await applyPatches(dir, [patch({ anchor: "OLD", with: "$& $' $` $$ ${X:-{{REPO}}} {arch} {{OWNER_LC}}" })], VARS);
    assert.equal(await text(dir, "a.txt"), "$& $' $` $$ ${X:-shidevil/Pojun-English} {arch} shidevil\n");
  });

  test("patches of one file are applied in order, each seeing the result of the one before", async () => {
    const dir = await one("A\n");
    await applyPatches(dir, [patch({ anchor: "A", with: "B" }), patch({ anchor: "B", with: "C" })], VARS);
    assert.equal(await text(dir, "a.txt"), "C\n");
  });

  test("an unknown {{PLACEHOLDER}} in `with`, and malformed patches, are rejected before any file is touched", async () => {
    const dir = await one("OLD\n");
    for (const bad of [
      patch({ anchor: "OLD", with: "{{NOPE}}" }),
      patch({ anchor: "OLD", with: "" }),
      patch({ anchor: "" }),
      patch({}),
      patch({ anchor: "OLD", replaceAll: "OLD" }),
      patch({ anchor: "OLD", count: 0 }),
      patch({ anchor: "OLD", count: 1.5 }),
      patch({ replaceAll: "OLD", count: 2 }),
    ]) {
      await assert.rejects(applyPatches(dir, [patch({ anchor: "OLD" }), bad], VARS), (err) => !(err instanceof PatchAnchorError), JSON.stringify(bad));
      assert.equal(await text(dir, "a.txt"), "OLD\n");
    }
  });
});

describe("applyPatches: --repo values are spliced into a shell script and a Go raw string, so hostile ones are refused", () => {
  const HOSTILE = [
    ["a backtick", "own`er/name"],
    ["a command substitution", "owner/$(id)"],
    ["a dollar sign", "owner/na$me"],
    ["a space", "own er/name"],
    ["a trailing newline", "owner/name\n"],
    ["an embedded newline", "owner/na\nme"],
    ["a double quote", 'owner/na"me'],
    ["a single quote", "owner/na'me"],
    ["a semicolon", "owner/name;rm -rf /"],
    ["no slash", "ownername"],
    ["two slashes", "owner/name/extra"],
    ["an empty owner", "/name"],
    ["an empty name", "owner/"],
    ["an empty value", ""],
  ];
  for (const [what, repo] of HOSTILE) {
    test(`${what} (${JSON.stringify(repo)}): rejected, all six files untouched`, async () => {
      const dir = await fixture();
      const before = await bytes(dir);
      await assert.rejects(applyPatches(dir, PATCHES, { REPO: repo, OWNER_LC: repo.split("/")[0].toLowerCase() }), (err) => err instanceof Error && !(err instanceof PatchAnchorError) && /REPO/.test(err.message));
      await assertUntouched(dir, before);
    });
  }

  test("OWNER_LC must be the lowercased owner of REPO, and both must be strings", async () => {
    const dir = await fixture();
    const before = await bytes(dir);
    for (const vars of [
      { REPO: "Shidevil/Pojun-English", OWNER_LC: "Shidevil" },
      { REPO: "shidevil/Pojun-English", OWNER_LC: "someoneelse" },
      { REPO: "shidevil/Pojun-English", OWNER_LC: "" },
      { REPO: "shidevil/Pojun-English" },
      { OWNER_LC: "shidevil" },
      { REPO: 42, OWNER_LC: "shidevil" },
      undefined,
    ]) {
      await assert.rejects(applyPatches(dir, PATCHES, vars), (err) => err instanceof Error && !(err instanceof PatchAnchorError), JSON.stringify(vars));
    }
    await assertUntouched(dir, before);
  });
});

describe("verifyNoUpstreamRefs", () => {
  test("a patched tree is clean", async () => {
    const dir = await fixture();
    await applyPatches(dir, PATCHES, VARS);
    assert.equal(await verifyNoUpstreamRefs(dir, VERIFY_FILES), undefined);
  });

  test("an unpatched tree is refused with every file:line at once, not the first only", async () => {
    const dir = await fixture();
    const want = [];
    for (const f of VERIFY_FILES) {
      (await text(dir, f)).split("\n").forEach((line, i) => {
        if (/chu0119\/(?!pojun-skill)/.test(line)) want.push(`${f}:${i + 1}: ${line.trim()}`);
      });
    }
    assert.ok(want.length >= 15, "the upstream files have many references");
    await assert.rejects(verifyNoUpstreamRefs(dir, VERIFY_FILES), (err) => {
      assert.ok(err instanceof UpstreamRefError);
      assert.deepEqual(err.violations.map((v) => `${v.file}:${v.line}: ${v.text}`), want);
      for (const w of want) assert.ok(err.message.includes(w), w);
      return true;
    });
  });

  test("a NEW chu0119/Pojun line in a patched install.sh is flagged with its file and line number", async () => {
    const dir = await fixture();
    await applyPatches(dir, PATCHES, VARS);
    const install = await text(dir, "install.sh");
    const last = install.split("\n").length; // the new line comes after the final newline's empty slot
    await writeFile(join(dir, "install.sh"), `${install}  # see https://github.com/chu0119/Pojun/issues\n`);
    await assert.rejects(verifyNoUpstreamRefs(dir, VERIFY_FILES), (err) => {
      assert.ok(err instanceof UpstreamRefError);
      assert.equal(err.violations.length, 1);
      assert.match(err.message, new RegExp(`^.*\\ninstall\\.sh:${last}: # see https://github\\.com/chu0119/Pojun/issues$`));
      return true;
    });
  });

  test("the exceptions: chu0119/pojun-skill and the Go module path github.com/chu0119/pojun/ are fine, everything else is not", async () => {
    const dir = await tmp("pojun-verify-");
    const lines = [
      /* 1 */ "ok  -X github.com/chu0119/pojun/selfupdate.Repo=a/b",
      /* 2 */ "ok  [skill](https://github.com/chu0119/pojun-skill)",
      /* 3 */ "BAD https://github.com/chu0119/Pojun/releases",
      /* 4 */ "BAD github.com/chu0119/pojun (no trailing slash: not the module path)",
      /* 5 */ "BAD chu0119/pojun/selfupdate (not the module path without github.com/)",
      /* 6 */ "BAD ghcr.io/chu0119/pojun",
      /* 7 */ "BAD https://github.com/chu0119/pojun/releases (a URL, not the module path)",
      /* 8 */ "BAD Chu0119/Pojun (GitHub owners are case-insensitive)",
      /* 9 */ "BAD CHU0119/pojun-skill (the exception is case-sensitive)",
      /* 10 */ "BAD chu0119/pojun-skill and chu0119/Pojun on one line",
      /* 11 */ 'ok  "github.com/chu0119/pojun/server"',
      /* 12 */ "BAD github.com/chu0119/pojun/selfupdate then github.com/chu0119/Pojun.git",
      /* 13 */ "ok  nothing to see",
      /* 14 */ "BAD   padded chu0119/Pojun   ",
      /* 15 */ "BAD chu0119/Pojun twice chu0119/Pojun (one entry per line)",
    ];
    await writeFile(join(dir, "x.txt"), lines.join("\n"));
    await assert.rejects(verifyNoUpstreamRefs(dir, ["x.txt"]), (err) => {
      assert.ok(err instanceof UpstreamRefError);
      assert.deepEqual(
        err.violations.map((v) => v.line),
        [3, 4, 5, 6, 7, 8, 9, 10, 12, 14, 15],
      );
      assert.deepEqual(err.violations.find((v) => v.line === 14), { file: "x.txt", line: 14, text: "BAD   padded chu0119/Pojun" });
      return true;
    });
    await writeFile(join(dir, "y.txt"), [lines[0], lines[1], lines[10], lines[12]].join("\r\n"));
    assert.equal(await verifyNoUpstreamRefs(dir, ["y.txt"]), undefined);
  });

  test("violations from several files come in one error, in file order", async () => {
    const dir = await tmp("pojun-verify-");
    await writeFile(join(dir, "a.txt"), "one\nchu0119/Pojun\n");
    await writeFile(join(dir, "b.txt"), "clean\n");
    await writeFile(join(dir, "c.txt"), "chu0119/Pojun\nchu0119/Pojun\n");
    await assert.rejects(verifyNoUpstreamRefs(dir, ["a.txt", "b.txt", "c.txt"]), (err) => err instanceof UpstreamRefError && err.violations.map((v) => `${v.file}:${v.line}`).join() === "a.txt:2,c.txt:1,c.txt:2");
  });

  test("a file that is not there is an error, not a pass", async () => {
    const dir = await tmp("pojun-verify-");
    await assert.rejects(verifyNoUpstreamRefs(dir, ["missing.txt"]), { code: "ENOENT" });
  });
});

describe("cli apply-patches and verify-refs", () => {
  async function cli(args) {
    try {
      const { stdout, stderr } = await execFileP(process.execPath, [CLI, ...args]);
      return { code: 0, stdout, stderr };
    } catch (err) {
      return { code: err.code, stdout: err.stdout, stderr: err.stderr };
    }
  }

  test("apply-patches: lists what it applied, keeps the owner's case in the repo and lowercases it in the image, then verifies", async () => {
    const dir = await fixture();
    const r = await cli(["apply-patches", "--root", dir, "--repo", "Shidevil/Pojun-English"]);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.stderr, "");
    const lines = r.stdout.trim().split("\n");
    assert.equal(lines.filter((l) => l.startsWith("applied: ")).length, PATCHES.length);
    assert.ok(lines.includes('applied: install.sh: REPO="chu0119/Pojun"'));
    assert.equal(lines.filter((l) => l.startsWith("already applied: ")).length, 0);
    assert.match(lines.at(-1), /^no upstream references in 6 files$/);
    assert.match(await text(dir, "install.sh"), /^REPO="Shidevil\/Pojun-English"$/m);
    assert.match(await text(dir, "docker-compose.yml"), /ghcr\.io\/shidevil\/pojun-english/);
  });

  test("apply-patches twice: the second run reports everything as already applied and changes nothing", async () => {
    const dir = await fixture();
    await cli(["apply-patches", "--root", dir, "--repo", REPO]);
    const before = await bytes(dir);
    const r = await cli(["apply-patches", "--root", dir, `--repo=${REPO}`]);
    assert.equal(r.code, 0, r.stderr);
    const lines = r.stdout.trim().split("\n");
    assert.equal(lines.filter((l) => l.startsWith("already applied: ")).length, PATCHES.length);
    assert.equal(lines.filter((l) => l.startsWith("applied: ")).length, 0);
    await assertUntouched(dir, before);
  });

  test("apply-patches: a leftover upstream reference elsewhere in a verified file is exit 1, naming file:line (the patches stay applied)", async () => {
    const dir = await fixture();
    await writeFile(join(dir, ".env.example"), `${await text(dir, ".env.example")}# docs: https://github.com/chu0119/Pojun/wiki\n`);
    const r = await cli(["apply-patches", "--root", dir, "--repo", REPO]);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /^error: .*\n\.env\.example:\d+: # docs: https:\/\/github\.com\/chu0119\/Pojun\/wiki\n$/);
    assert.match(await text(dir, "install.sh"), new RegExp(`^REPO="${REPO}"$`, "m"));
  });

  test("apply-patches: a drifted anchor is exit 1 with one line naming it, and nothing is written", async () => {
    const dir = await fixture();
    await writeFile(join(dir, "install.sh"), (await text(dir, "install.sh")).replace(/^REPO=.*\n/m, ""));
    const before = await bytes(dir);
    const r = await cli(["apply-patches", "--root", dir, "--repo", REPO]);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /^error: install\.sh: .* found 0 time\(s\), expected 1\n$/);
    await assertUntouched(dir, before);
  });

  test("verify-refs: exit 0 on a patched tree, exit 1 with one file:line per violation on stderr on an unpatched one", async () => {
    const dir = await fixture();
    const bad = await cli(["verify-refs", "--root", dir]);
    assert.equal(bad.code, 1);
    assert.equal(bad.stdout, "");
    assert.match(bad.stderr, /^error: \d+ upstream reference\(s\) found:\n/);
    assert.match(bad.stderr, /^install\.sh:\d+: REPO="chu0119\/Pojun"$/m);
    assert.match(bad.stderr, /^hosttools\/hosttools\.go:\d+: .*chu0119\/Pojun\/releases\/latest/m);
    await applyPatches(dir, PATCHES, VARS);
    const good = await cli(["verify-refs", "--root", dir]);
    assert.equal(good.code, 0, good.stderr);
    assert.equal(good.stdout, "no upstream references in 6 files\n");
  });

  for (const [what, repo] of [
    ["a space", "own er/name"],
    ["a backtick", "ow`ner/name"],
    ["a command substitution", "owner/$(id)"],
    ["a newline", "owner/na\nme"],
    ["no slash", "ownername"],
    ["three parts", "a/b/c"],
  ]) {
    test(`apply-patches --repo with ${what}: exit 2 (usage), nothing written`, async () => {
      const dir = await fixture();
      const before = await bytes(dir);
      const r = await cli(["apply-patches", "--root", dir, `--repo=${repo}`]);
      assert.equal(r.code, 2);
      assert.match(r.stderr, /^error: invalid --repo .*expected owner\/name/);
      await assertUntouched(dir, before);
    });
  }

  for (const [name, args, re] of [
    ["apply-patches without --repo", ["apply-patches", "--root", "x"], /missing required option --repo \(usage: apply-patches --root <dir> --repo <owner\/name>\)/],
    ["apply-patches without --root", ["apply-patches", "--repo", REPO], /missing required option --root/],
    ["verify-refs without --root", ["verify-refs"], /missing required option --root \(usage: verify-refs --root <dir>\)/],
    ["verify-refs with an unknown option", ["verify-refs", "--root", "x", "--fix"], /unknown option --fix/],
  ]) {
    test(`${name}: exit 2 with the usage`, async () => {
      const r = await cli(args);
      assert.equal(r.code, 2);
      assert.match(r.stderr, re);
    });
  }

  test("the unknown-command message lists both new commands", async () => {
    const r = await cli(["nope"]);
    assert.equal(r.code, 2);
    assert.match(r.stderr, /apply-patches --root <dir> --repo <owner\/name>/);
    assert.match(r.stderr, /verify-refs --root <dir>/);
  });
});

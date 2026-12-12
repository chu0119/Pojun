// build-installer.mjs (Task 4): the chooser (chooser.mjs) run as a real bash subprocess, then buildInstaller's
// self-checks and packing.
//
// Every chooser subprocess is spawned detached (a new session): on POSIX this calls setsid(), so the child has no
// controlling terminal at all, regardless of whatever tty this test happens to run under. `[ -r /dev/tty ]` lies in
// that situation (it only checks permission bits, not whether open() succeeds) — that mismatch is exactly why
// chooser.mjs attempts a real open instead (see its tty-detection comment) — so the detached spawn gives every test
// below a deterministic, environment-independent "no interactive tty" chooser run: most cases want exactly that,
// and the one case that specifically asserts "no hang without a tty" gets the real mechanism, not a guess.
//
// The live-interactive-prompt branch (a real /dev/tty, a person typing or pressing Enter) is not exercised here:
// nothing in this repo fakes /dev/tty for install.sh's own existing prompts either (brief, Step 1); verify it by
// hand (`sudo ./install.sh` without -y/--lang, in a real terminal) once this lands.

import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildInstaller, extractCopy, pack } from "../src/build-installer.mjs";

const REPO_ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const REAL_CATALOG = fileURLToPath(new URL("../../catalog.jsonl", import.meta.url));
const REAL_GLOSSARY = fileURLToPath(new URL("../../glossary.yml", import.meta.url));

// ---- the chooser: a fake packed file, built with the real pack(), wrapping the real chooser source -----------

/**
 * @param {Partial<Record<"zh"|"en"|"ja"|"ko", string>>} bodies defaults to `echo "I am <tag>, args: $*"`
 * Goes through the real pack() (not a hand-rolled packed format) so these tests exercise exactly what
 * buildInstaller emits, case statements (`)`) and all — see chooser.mjs's packing-format comment for why that
 * distinction matters.
 */
function fakePacked(bodies = {}) {
  const copies = {};
  for (const locale of ["zh", "en", "ja", "ko"]) copies[locale] = bodies[locale] ?? `echo "I am ${locale}, args: $*"`;
  return pack(copies);
}

/**
 * Run a packed file as a real bash subprocess, detached (see file banner): resolves with {code, stdout, stderr}.
 * code is null when the process was killed by a signal.
 */
function runChooser(path, args = [], envVars = {}) {
  return new Promise((resolveRun) => {
    execFile(
      "bash",
      [path, ...args],
      { env: { PATH: process.env.PATH, ...envVars }, timeout: 5000, detached: true },
      (err, stdout, stderr) => {
        resolveRun({ code: err ? (err.code ?? null) : 0, stdout, stderr });
      },
    );
  });
}

describe("the chooser", () => {
  let dir;
  const write = async (name, text) => {
    const path = join(dir, name);
    await writeFile(path, text);
    return path;
  };

  test.before(async () => {
    dir = await mkdtemp(join(tmpdir(), "pojun-chooser-"));
  });
  test.after(() => rm(dir, { recursive: true, force: true }));

  // ---- detection ------------------------------------------------------------------------------------------
  test("LC_ALL=ja_JP.UTF-8 selects ja with no --lang", async () => {
    const path = await write("detect-ja.sh", fakePacked());
    const r = await runChooser(path, [], { LC_ALL: "ja_JP.UTF-8" });
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.stdout, "I am ja, args: \n");
  });

  test("LANG=en_US.UTF-8, no LC_ALL/LC_MESSAGES, selects en", async () => {
    const path = await write("detect-en.sh", fakePacked());
    const r = await runChooser(path, [], { LANG: "en_US.UTF-8" });
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.stdout, "I am en, args: \n");
  });

  test("LANG=fr_FR.UTF-8 (unmapped) selects en", async () => {
    const path = await write("detect-unmapped.sh", fakePacked());
    const r = await runChooser(path, [], { LANG: "fr_FR.UTF-8" });
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.stdout, "I am en, args: \n");
  });

  test("no locale env at all selects en", async () => {
    const path = await write("detect-none.sh", fakePacked());
    const r = await runChooser(path, [], {});
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.stdout, "I am en, args: \n");
  });

  // ---- --lang ---------------------------------------------------------------------------------------------
  test("--lang=ko selects ko regardless of LC_ALL", async () => {
    const path = await write("lang-ko.sh", fakePacked());
    const r = await runChooser(path, ["--lang=ko"], { LC_ALL: "ja_JP.UTF-8" });
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.stdout, "I am ko, args: \n");
  });

  test("--lang=xx exits 2 and lists zh/en/ja/ko, without running any copy", async () => {
    const path = await write("lang-bad.sh", fakePacked());
    const r = await runChooser(path, ["--lang=xx"], {});
    assert.equal(r.code, 2);
    assert.match(r.stderr, /zh.*en.*ja.*ko/);
    assert.equal(r.stdout, "");
  });

  test("--lang=ko is removed from the arguments the chosen copy receives", async () => {
    const path = await write("lang-removed.sh", fakePacked());
    const r = await runChooser(path, ["--lang=ko", "--mode=binary"], {});
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.stdout, "I am ko, args: --mode=binary\n");
  });

  // ---- unattended -------------------------------------------------------------------------------------------
  test("-y with no --lang never prompts: uses the detected language", async () => {
    const path = await write("yes-no-prompt.sh", fakePacked());
    const r = await runChooser(path, ["-y"], { LANG: "ja_JP.UTF-8" });
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.stdout, "I am ja, args: -y\n");
  });

  test("no tty (detached spawn, no --lang, no -y) never hangs: resolves quickly using the detected language", async () => {
    const path = await write("no-tty.sh", fakePacked());
    const start = Date.now();
    const r = await runChooser(path, [], { LANG: "ko_KR.UTF-8" });
    assert.ok(Date.now() - start < 4000, "chooser should not have waited for a prompt");
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.stdout, "I am ko, args: \n");
  });

  // ---- passthrough ------------------------------------------------------------------------------------------
  test("other arguments reach the chosen copy unchanged, in order", async () => {
    const path = await write("passthrough.sh", fakePacked());
    const r = await runChooser(path, ["--mode=binary", "-y", "extra"], { LANG: "en_US.UTF-8" });
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.stdout, "I am en, args: --mode=binary -y extra\n");
  });

  test("the chosen copy's exit code is the chooser's exit code", async () => {
    const path = await write("exit-code.sh", fakePacked({ en: "exit 42\n" }));
    const r = await runChooser(path, [], { LANG: "en_US.UTF-8" });
    assert.equal(r.code, 42);
  });

  test("$0 inside the chosen copy is the chooser script's own path, not the temp file's", async () => {
    const path = await write("zero.sh", fakePacked({ en: 'echo "ZERO=$0"\n' }));
    const r = await runChooser(path, [], { LANG: "en_US.UTF-8" });
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.stdout, `ZERO=${path}\n`);
  });
});

// ---- buildInstaller: self-checks, packing, and the real tree --------------------------------------------------

/**
 * A tiny install.sh-shaped fixture: a usage() heredoc (unquoted delimiter EOF, like the real one) plus a call
 * site. Ends with a trailing newline, like every real file (and like install.sh itself): the packing round-trip
 * check (build-installer.mjs's selfCheck) treats a copy's own trailing newline as implicit in its heredoc body,
 * same as any text file's.
 */
function fixtureInstallSh({ usageLines = ["你好吗"] } = {}) {
  return `${[
    "#!/usr/bin/env bash",
    "info(){ printf '%s\\n' \"$*\"; }",
    "usage(){",
    "  cat <<EOF",
    ...usageLines,
    "EOF",
    "}",
    'info "测试测试测试测试测试"',
    "usage",
  ].join("\n")}\n`;
}

async function writeCatalog(path, rows) {
  const text = rows.map((r) => JSON.stringify({ locked: false, refs: [], since: "v0.1.0", ...r })).join("\n");
  await writeFile(path, `${text}\n`);
}

describe("buildInstaller", () => {
  let dir;
  test.before(async () => {
    dir = await mkdtemp(join(tmpdir(), "pojun-build-installer-"));
  });
  test.after(() => rm(dir, { recursive: true, force: true }));

  // ---- packing fidelity (pack()/extractCopy(), the mechanism selfCheck's round-trip check also uses) -----------

  test("pack()+extractCopy() round-trips a copy's own trailing newline exactly, not with an extra blank line", async () => {
    // Every real copy (install.sh included) ends with "\n". The heredoc already terminates its last body line
    // with one; keeping the text's own trailing "\n" too would double it to "a\nb\n\n" on extraction.
    const copies = { zh: "a\nb\n", en: "a\nb\n", ja: "a\nb\n", ko: "a\nb\n" };
    const packed = pack(copies);
    assert.equal(await extractCopy(packed, "zh"), "a\nb\n");
  });

  test("the packing round-trip comparison (same mechanism selfCheck uses) catches a packing-fidelity bug", async () => {
    // Simulate a hypothetical future pack() regression by corrupting the already-packed text directly (never the
    // shipped pack()/selfCheck code): one byte inside the zh heredoc body, delimiter and every other copy intact.
    // This proves the round-trip comparison (extracted !== original) actually fires on real corruption.
    const copies = { zh: "a\nb\n", en: "a\nb\n", ja: "a\nb\n", ko: "a\nb\n" };
    const packed = pack(copies);
    const corrupted = packed.replace("cat <<'POJUN_I18N_ZH'\na\nb\n", "cat <<'POJUN_I18N_ZH'\na\nX\n");
    assert.notEqual(corrupted, packed, "the corruption must actually change the packed text");
    assert.notEqual(await extractCopy(corrupted, "zh"), copies.zh);
  });

  test("a catalog with an unescaped-looking but validator-accepted translation still produces a copy that passes bash -n", async () => {
    const installSh = join(dir, "escaping-install.sh");
    await writeFile(installSh, fixtureInstallSh());
    const catalogPath = join(dir, "escaping-catalog.jsonl");
    // Looks dangerous for a double-quoted shell string (quote, backtick, dollar, backslash) but is plain prose to
    // the generic validator (no placeholder/Han/length-ratio/glossary issues), same as a real future bug.
    await writeCatalog(catalogPath, [{ k: "测试测试测试测试测试", en: 'He said "ok" `now` $X plus a \\backslash' }]);
    const out = join(dir, "escaping-out.sh");
    const result = await buildInstaller({ installSh, out, catalogPath });
    assert.equal(result.tally.en.rewritten, 1);
  });

  test("a hand-crafted catalog row whose stored translation breaks shell quoting makes the WHOLE build throw, not just that language", async () => {
    const installSh = join(dir, "collision-install.sh");
    await writeFile(installSh, fixtureInstallSh({ usageLines: ["你好吗"] }));
    const catalogPath = join(dir, "collision-catalog.jsonl");
    // "EOF" is plain prose to the generic validator (it knows nothing about install.sh's own heredoc delimiter),
    // so it is used verbatim — and as the whole heredoc body line, it prematurely closes usage()'s own `cat <<EOF`.
    // That reshaping is still syntactically valid bash (the real closing EOF becomes an ordinary command, a no-op
    // bare word), so bash -n does not catch it; the re-extraction self-check does, finding fewer candidates after
    // the heredoc boundary moved.
    await writeCatalog(catalogPath, [{ k: "你好吗", en: "EOF" }]);
    const out = join(dir, "collision-out.sh");
    await assert.rejects(buildInstaller({ installSh, out, catalogPath }), /re-extraction found/);
    assert.equal(existsSync(out), false, "nothing should be written when a self-check fails");
  });

  test("the flag-plus-padding substring of every usage() line is byte-identical across all four built copies", async () => {
    const installSh = join(dir, "flags-install.sh");
    const alpha = "  --alpha=X   你好世界一二三四五六";
    const beta = "  --beta      测试测试测试测试测试";
    await writeFile(installSh, fixtureInstallSh({ usageLines: [alpha, beta] }));
    const catalogPath = join(dir, "flags-catalog.jsonl");
    await writeCatalog(catalogPath, [
      { k: "你好世界一二三四五六", en: "hello world one two three four five six", ja: "こんにちは世界一二三四五六", ko: "안녕하세요 세계 일이삼사오육" },
      { k: "测试测试测试测试测试", en: "test test test test test", ja: "テストテストテストテストテスト", ko: "테스트 테스트 테스트 테스트" },
    ]);
    const out = join(dir, "flags-out.sh");
    await buildInstaller({ installSh, out, catalogPath });
    const packed = await readFile(out, "utf8");
    const prefixAlpha = "  --alpha=X   ";
    const prefixBeta = "  --beta      ";
    for (const prefix of [prefixAlpha, prefixBeta]) {
      const count = packed.split(prefix).length - 1;
      assert.equal(count, 4, `expected ${JSON.stringify(prefix)} once per locale (zh/en/ja/ko) in the packed file`);
    }
  });

  test("building twice from the same catalog produces byte-identical output (fixed, not random, heredoc delimiters)", async () => {
    const installSh = join(dir, "repro-install.sh");
    await writeFile(installSh, fixtureInstallSh());
    const catalogPath = join(dir, "repro-catalog.jsonl");
    await writeCatalog(catalogPath, [{ k: "你好吗", en: "how are you" }]);
    const outA = join(dir, "repro-out-a.sh");
    const outB = join(dir, "repro-out-b.sh");
    await buildInstaller({ installSh, out: outA, catalogPath });
    await buildInstaller({ installSh, out: outB, catalogPath });
    assert.equal(await readFile(outA, "utf8"), await readFile(outB, "utf8"));
  });

  test("a catalog whose translation happens to contain a line equal to a copy's delimiter makes the build throw, rather than silently picking another one", async () => {
    const installSh = join(dir, "delim-install.sh");
    await writeFile(installSh, fixtureInstallSh({ usageLines: ["你好吗"] }));
    const catalogPath = join(dir, "delim-catalog.jsonl");
    await writeCatalog(catalogPath, [{ k: "你好吗", en: "POJUN_I18N_EN" }]);
    const out = join(dir, "delim-out.sh");
    await assert.rejects(buildInstaller({ installSh, out, catalogPath }), /POJUN_I18N_EN/);
    assert.equal(existsSync(out), false, "nothing should be written when packing fails");
  });

  test("building from the real install.sh and the real catalog produces a packed file that passes bash -n and, for every of zh/en/ja/ko, --lang=<L> --help exits 0 and prints the POJUN banner", async () => {
    const installSh = join(REPO_ROOT, "install.sh");
    const out = join(dir, "real-out.sh");
    await buildInstaller({ installSh, out, catalogPath: REAL_CATALOG, glossaryPath: REAL_GLOSSARY });
    await new Promise((resolveCheck, reject) => {
      execFile("bash", ["-n", out], (err, _stdout, stderr) => (err ? reject(new Error(stderr)) : resolveCheck()));
    });
    for (const lang of ["zh", "en", "ja", "ko"]) {
      const r = await new Promise((resolveRun) => {
        execFile(
          "bash",
          [out, `--lang=${lang}`, "--help"],
          { env: { PATH: process.env.PATH }, timeout: 10000, detached: true },
          (err, stdout) => resolveRun({ code: err ? (err.code ?? null) : 0, stdout }),
        );
      });
      assert.equal(r.code, 0, `--lang=${lang} --help`);
      assert.match(r.stdout, /POJUN/, `--lang=${lang} --help should print the POJUN banner`);
    }
  });
});

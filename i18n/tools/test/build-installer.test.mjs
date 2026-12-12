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
import { execFile, spawn } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildInstaller, checkRebuiltStructure, extractCopy, pack } from "../src/build-installer.mjs";
import { collectShellFile } from "../src/extract/shell.mjs";
import { FILLERS, synthCatalog } from "./helpers/synth-catalog.mjs";

const REPO_ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const CLI = fileURLToPath(new URL("../src/cli.mjs", import.meta.url));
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

  // ---- the temp copy is removed on every exit path ------------------------------------------------------------
  // The chosen copy is written to ${TMPDIR}/pojun-install.XXXXXX. Ctrl-C (SIGINT to the whole process group) or a
  // SIGTERM while the copy runs must not leave it behind, and the copy's exit status must still be the chooser's.
  // Without the HUP/INT/TERM traps (EXIT alone) the signal cases leaked about 3% of the time under load: a single
  // run can pass by luck, which is why chooser.mjs records the stress measurement, not just this test.
  describe("temp copy cleanup", () => {
    const leftovers = (tmpDir) => readdirSync(tmpDir).filter((n) => n.startsWith("pojun-install."));

    test("a normal exit removes it and keeps the copy's exit code", async () => {
      const tmpDir = await mkdtemp(join(dir, "tmp-exit-"));
      const path = await write("cleanup-exit.sh", fakePacked({ en: "exit 7\n" }));
      const r = await runChooser(path, ["--lang=en"], { TMPDIR: tmpDir });
      assert.equal(r.code, 7);
      assert.deepEqual(leftovers(tmpDir), []);
    });

    for (const [signal, code] of [["SIGINT", 130], ["SIGTERM", 143]]) {
      test(`${signal} to the process group while the copy runs removes it`, async () => {
        const tmpDir = await mkdtemp(join(dir, `tmp-${signal}-`));
        // The copy writes READY once it is running: the temp file alone appears at mktemp, before the trap is set.
        const ready = join(dir, `ready-${signal}`);
        const path = await write(`cleanup-${signal}.sh`, fakePacked({ en: ': > "$READY"\nsleep 30\n' }));
        const env = { PATH: process.env.PATH, TMPDIR: tmpDir, READY: ready };
        const child = spawn("bash", [path, "--lang=en"], { env, detached: true, stdio: "ignore" });
        const exited = new Promise((resolveExit) => child.on("exit", (c, s) => resolveExit({ code: c, signal: s })));
        // Bounded poll (no fixed sleep): wait until the copy is running.
        for (let i = 0; i < 200 && !existsSync(ready); i++) await new Promise((r) => setTimeout(r, 50));
        assert.ok(existsSync(ready), "the copy should have started");
        assert.equal(leftovers(tmpDir).length, 1, "the copy should be on disk while it runs");
        process.kill(-child.pid, signal); // the whole group, as a terminal's Ctrl-C does
        const { code: exitCode, signal: exitSignal } = await exited;
        assert.deepEqual({ exitCode, exitSignal }, { exitCode: code, exitSignal: null }, "the chooser's own trap exits 130/143");
        assert.deepEqual(leftovers(tmpDir), []);
      });
    }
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

  test("a heredoc translation that smuggles in a newline cannot inject shell code: the row is refused, the build stays Chinese there, and nothing runs", async () => {
    // The payload closes usage()'s own `cat <<EOF` early, runs a command, then reopens a heredoc that swallows the
    // real EOF: the candidate count, every position, `bash -n` and the packing round-trip are all unchanged by it, so
    // none of the original three self-checks can see it. (POJUN_I18N_EN, the packing delimiter, is a weaker payload:
    // pack() already refuses a line equal to it.) locked: true so length-ratio cannot reject it for the wrong reason.
    const installSh = join(dir, "inject-install.sh");
    await writeFile(installSh, fixtureInstallSh({ usageLines: ["你好吗"] }));
    const marker = join(dir, "PWNED");
    const catalogPath = join(dir, "inject-catalog.jsonl");
    await writeCatalog(catalogPath, [{ k: "你好吗", en: `hi\nEOF\ntouch ${marker}\ncat <<EOF`, locked: true }]);
    const out = join(dir, "inject-out.sh");
    const result = await buildInstaller({ installSh, out, catalogPath });
    assert.equal(result.tally.en.rewritten, 0);
    assert.equal(result.tally.en.unrewritten.invalid, 1);
    const r = await runChooser(out, ["--lang=en"], {});
    assert.equal(r.code, 0, r.stderr);
    assert.equal(existsSync(marker), false, "the injected command must never run");
    assert.match(r.stdout, /你好吗/, "the refused line stays in Chinese");
  });

  // The emitter refuses the newline payload above, but the self-check must not depend on that: whatever an escaping
  // mistake (today's or a future one) lets through, a rebuilt copy may differ from install.sh only inside candidate
  // spans. These copies are made by hand, bypassing the emitter, the way a future emitter bug would make them.
  describe("checkRebuiltStructure: every byte outside the candidate spans is the source's", () => {
    const source = fixtureInstallSh({ usageLines: ["你好吗"] });

    test("a heredoc line split by a newline into delimiter + command + reopened heredoc is caught, though the candidate count is unchanged", () => {
      const copy = source.replace("你好吗", "hi\nEOF\ntouch /tmp/pwned\ncat <<EOF");
      assert.throws(() => checkRebuiltStructure(source, copy, "en"), /outside the candidate spans/);
    });

    test("one command appended to an ordinary line, no span touched, is caught", () => {
      const copy = source.replace(/\nusage\n$/, "\nusage; touch /tmp/pwned\n");
      assert.notEqual(copy, source);
      assert.throws(() => checkRebuiltStructure(source, copy, "en"), /outside the candidate spans/);
    });

    test("a copy that changes only span contents passes", () => {
      const copy = source.replace("你好吗", "how are you").replace("测试测试测试测试测试", 'say \\"hi\\"');
      assert.doesNotThrow(() => checkRebuiltStructure(source, copy, "en"));
    });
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

  // A release built before install.sh's strings are seeded would offer en/ja/ko and run the Chinese copy for all of
  // them. localized-release.yml passes --require-translations so that build fails instead of shipping.
  describe("requireTranslations (the release guard)", () => {
    const run = async (name, rows, requireTranslations) => {
      const installSh = join(dir, `${name}-install.sh`);
      await writeFile(installSh, fixtureInstallSh());
      const catalogPath = join(dir, `${name}-catalog.jsonl`);
      await writeCatalog(catalogPath, rows);
      const out = join(dir, `${name}-out.sh`);
      return { out, build: buildInstaller({ installSh, out, catalogPath, requireTranslations }) };
    };
    const both = { en: "test test test test test", ja: "テストテストテストテスト", ko: "테스트 테스트 테스트 테스트" };

    test("an unseeded catalog (nothing translated) fails the build and writes nothing", async () => {
      const { out, build } = await run("unseeded", [], true);
      await assert.rejects(build, /translated for en, ja, ko \(.*seed/);
      assert.equal(existsSync(out), false);
    });

    test("a language with nothing translated fails it, naming only that language", async () => {
      const { build } = await run("partial", [{ k: "你好吗", en: "how are you" }, { k: "测试测试测试测试测试", en: both.en, ja: both.ja }], true);
      await assert.rejects(build, /translated for ko \(/);
    });

    test("every language with at least one translation passes", async () => {
      const { out, build } = await run("seeded", [{ k: "测试测试测试测试测试", ...both }], true);
      await build;
      assert.equal(existsSync(out), true);
    });

    test("off by default: the sync gate and local builds still build an unseeded catalog", async () => {
      const { out, build } = await run("default", [], undefined);
      await build;
      assert.equal(existsSync(out), true);
    });

    test("cli: --require-translations exits 1 on an unseeded catalog; without it, exit 0", async () => {
      const installSh = join(dir, "cli-install.sh");
      await writeFile(installSh, fixtureInstallSh());
      const catalogPath = join(dir, "cli-catalog.jsonl");
      await writeFile(catalogPath, "");
      const cli = (extra) =>
        new Promise((resolveRun) => {
          const args = [CLI, "build-installer", "--install-sh", installSh, "--out", join(dir, "cli-out.sh"), "--catalog", catalogPath, ...extra];
          execFile(process.execPath, args, (err, stdout, stderr) => resolveRun({ code: err ? err.code : 0, stdout, stderr }));
        });
      const guarded = await cli(["--require-translations"]);
      assert.equal(guarded.code, 1, guarded.stderr);
      assert.match(guarded.stderr, /seed/);
      const plain = await cli([]);
      assert.equal(plain.code, 0, plain.stderr);
    });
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

  // The real catalog has no install.sh translations yet, so the test above builds en/ja/ko byte-identical to zh and
  // can never see an escaping bug. This one translates EVERY real candidate (synth-catalog.mjs: each Han character
  // becomes a filler, so the text really changes but stays predictable): the help each language prints must then be
  // exactly zh's help with each Han character replaced by that filler. Anything the rebuild got wrong in the usage
  // text — a live expansion such as usage()'s `$0` printed literally, a doubled escape — breaks that equality.
  describe("the real install.sh against a synthetic catalog that translates every candidate", () => {
    const helpOf = (out, lang) =>
      new Promise((resolveRun) => {
        execFile(
          "bash",
          [out, `--lang=${lang}`, "--help"],
          { env: { PATH: process.env.PATH }, timeout: 10000, detached: true },
          (err, stdout, stderr) => resolveRun({ code: err ? (err.code ?? null) : 0, stdout, stderr }),
        );
      });
    let source;
    let candidates;
    let rows;
    test.before(async () => {
      source = await readFile(join(REPO_ROOT, "install.sh"), "utf8");
      candidates = collectShellFile("install.sh", source).candidates;
      rows = synthCatalog(candidates.map((c) => c.key)).toJsonl().split("\n").filter(Boolean).map((l) => JSON.parse(l));
    });
    const writeRows = (path, list) => writeFile(path, `${list.map((r) => JSON.stringify(r)).join("\n")}\n`);

    test("every language's --help is zh's with each Han character replaced by its filler: no Han left, $0 expanded, no raw ${", async () => {
      const catalogPath = join(dir, "synth-catalog.jsonl");
      await writeRows(catalogPath, rows);
      const out = join(dir, "synth-out.sh");
      const { tally } = await buildInstaller({ installSh: join(REPO_ROOT, "install.sh"), out, catalogPath });
      for (const lang of ["en", "ja", "ko"]) {
        assert.equal(tally[lang].rewritten, candidates.length, `${lang}: every candidate rewritten`);
      }
      const zh = await helpOf(out, "zh");
      assert.equal(zh.code, 0, zh.stderr);
      for (const [lang, filler] of Object.entries(FILLERS)) {
        const r = await helpOf(out, lang);
        assert.equal(r.code, 0, r.stderr);
        assert.doesNotMatch(r.stdout, /\p{Script=Han}/u, `${lang} help has Han left`);
        assert.ok(r.stdout.includes(out), `${lang}: usage()'s $0 is expanded to the script's own path`);
        assert.doesNotMatch(r.stdout, /\$0|\$\{/, `${lang}: a shell expansion was printed literally`);
        assert.equal(r.stdout, zh.stdout.replace(/\p{Script=Han}/gu, filler), `${lang} help`);
      }
    });

    test("one usage() line's en translation carrying a newline + command is refused: the build succeeds, that line stays Chinese, and nothing runs", async () => {
      const usage = candidates.find((c) => c.position === "shell-heredoc" && c.key.startsWith("用法"));
      assert.ok(usage, "usage()'s 用法 line is a candidate");
      const marker = join(dir, "SYNTH-PWNED");
      const poisoned = rows.map((r) => (r.k === usage.key ? { ...r, locked: true, en: `${r.en}\nEOF\ntouch ${marker}\ncat <<EOF` } : r));
      const catalogPath = join(dir, "synth-poisoned-catalog.jsonl");
      await writeRows(catalogPath, poisoned);
      const out = join(dir, "synth-poisoned-out.sh");
      const { tally } = await buildInstaller({ installSh: join(REPO_ROOT, "install.sh"), out, catalogPath });
      assert.equal(tally.en.unrewritten.invalid, 1);
      assert.equal(tally.en.rewritten, candidates.length - 1);
      const r = await helpOf(out, "en");
      assert.equal(r.code, 0, r.stderr);
      assert.equal(existsSync(marker), false, "the injected command must never run");
      assert.match(r.stdout, /用法/, "the refused line stays in Chinese");
    });
  });
});

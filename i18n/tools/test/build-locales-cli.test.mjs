// `cli.mjs build-locales` (Task 12), run as a child process like the other CLI tests. The fixture web/ carries a
// fake `node_modules/.bin/next`, so the real default `run` (npx --no-install next build, spawned in the copy) and the
// node_modules clone are exercised without a real Next build. The fake writes a brand-neutral out/, or fails with
// 50 lines of output when FAKE_NEXT_FAIL=1.

import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const execFileP = promisify(execFile);
const CLI = fileURLToPath(new URL("../src/cli.mjs", import.meta.url));

const FAKE_NEXT = `#!/usr/bin/env node
const fs = require("fs");
const path = require("path");
if (process.argv.slice(2).join(" ") !== "build") { console.error("fake next: expected 'build'"); process.exit(5); }
if (process.env.NEXT_EXPORT !== "1") { console.error("fake next: NEXT_EXPORT is not 1"); process.exit(4); }
if (process.env.FAKE_NEXT_FAIL === "1") {
  for (let i = 1; i <= 50; i++) console.log("line " + i);
  process.exit(3);
}
const lang = /<html lang="(\\w+)"/.exec(fs.readFileSync("src/app/layout.tsx", "utf8"))[1];
const hello = fs.readFileSync("src/components/hello.tsx", "utf8");
const files = {
  "index.html": "<html lang=\\"" + lang + "\\"><body>" + hello.replace(/[<>]/g, "") + "</body></html>",
  "icon.svg": "<svg/>",
  "favicon.ico": Buffer.from([0, 0, 1, 0, 1, 0]),
  "_next/static/media/logo.0a1b.png": "png",
  "_next/static/chunks/shared.js": "same",
};
for (const [rel, body] of Object.entries(files)) {
  fs.mkdirSync(path.dirname(path.join("out", rel)), { recursive: true });
  fs.writeFileSync(path.join("out", rel), body);
}
`;

let root;
let web;
let catalogPath;
let glossaryPath;
before(async () => {
  root = await mkdtemp(join(tmpdir(), "pojun-bl-cli-"));
  web = join(root, "web");
  const files = {
    "package.json": '{"private":true}\n',
    "package-lock.json": '{"lockfileVersion":3}\n',
    "next.config.mjs": "const nextConfig = {\n  reactCompiler: true,\n};\nexport default nextConfig;\n",
    "src/app/layout.tsx":
      'import { Toaster } from "@/components/ui/sonner";\n\nexport default function RootLayout({ children }) {\n  return (\n    <html lang="en">\n      <body>\n        {children}\n        <Toaster />\n      </body>\n    </html>\n  );\n}\n',
    "src/config/app-config.ts": 'export const APP_CONFIG = {\n  name: "破军",\n};\n', // the anchor applyBrandName needs in every locale but zh
    "src/components/hello.tsx": "export function Hello() {\n  return <p>你好世界</p>;\n}\n",
    "node_modules/.bin/next": FAKE_NEXT,
  };
  for (const [rel, body] of Object.entries(files)) {
    await mkdir(dirname(join(web, rel)), { recursive: true });
    await writeFile(join(web, rel), body);
  }
  await chmod(join(web, "node_modules/.bin/next"), 0o755);
  catalogPath = join(root, "catalog.jsonl");
  await writeFile(catalogPath, `${JSON.stringify({ k: "你好世界", ja: "こんにちは世界", locked: false, refs: [], since: "v0.4.130" })}\n`);
  glossaryPath = join(root, "glossary.yml");
  await writeFile(glossaryPath, "terms:\n  - zh: 漏洞\n    en: vulnerability\n    ja: 脆弱性\n    ko: 취약점\n");
});
after(() => rm(root, { recursive: true, force: true }));

async function cli(args, env = {}) {
  try {
    const { stdout, stderr } = await execFileP(process.execPath, [CLI, "build-locales", ...args], { env: { ...process.env, ...env } });
    return { code: 0, stdout, stderr };
  } catch (err) {
    return { code: err.code, stdout: err.stdout, stderr: err.stderr };
  }
}

describe("cli build-locales: usage", () => {
  // Like translate: a flag-parsing mistake also prints the usage; a bad --locales value (like a bad --langs) does not.
  for (const [name, args, re, usage] of [
    ["no options", [], /missing required option --web/, true],
    ["no --locales", ["--web", "w", "--out", "o"], /missing required option --locales/, true],
    ["an unknown option", ["--web", "w", "--out", "o", "--locales", "zh", "--fast"], /unknown option --fast/, true],
    ["an unknown locale", ["--web", "w", "--out", "o", "--locales", "zh,fr"], /^error: unsupported locale "fr" in --locales: expected zh, en, ja, ko\n$/, false],
    ["an empty locale list", ["--web", "w", "--out", "o", "--locales", ","], /^error: unsupported locale "" in --locales/, false],
  ]) {
    test(`${name}: exit 2${usage ? " with the usage" : ""}`, async () => {
      const r = await cli(args);
      assert.equal(r.code, 2);
      assert.match(r.stderr, re);
      if (usage) assert.match(r.stderr, /usage: build-locales --web <dir> --out <dir> --locales zh,en,ja,ko \[--catalog <file>\] \[--glossary <file>\] \[--keep-work\]\)/);
    });
  }

  for (const flag of ["catalog", "glossary"]) {
    test(`an explicitly given --${flag} that does not exist: exit 1, one line naming it, nothing built`, async () => {
      const missing = join(root, `no-such-${flag}`);
      const out = join(root, `out-missing-${flag}`);
      const r = await cli(["--web", web, "--out", out, "--locales", "ja", `--${flag}`, missing, ...(flag === "glossary" ? ["--catalog", catalogPath] : [])]);
      assert.equal(r.code, 1);
      assert.equal(r.stderr, `error: --${flag} ${missing}: no such file\n`);
      assert.equal(existsSync(out), false);
    });
  }
});

describe("cli build-locales: a run", () => {
  test("builds each locale with the real default run and prints the tally, the rewritten-file count and the output dir", async () => {
    const out = join(root, "out-ok");
    const r = await cli(["--web", web, "--out", out, "--locales", "zh,ja", "--catalog", catalogPath, "--glossary", glossaryPath]);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(
      r.stdout,
      [
        `zh: source language, not rewritten; files rewritten 0; output ${join(out, "zh")}`,
        `ja: rewritten 1, glossaryDeviations 0; unrewritten: missing 0, invalid 0, crossed-tags 0, reorder-impure 0; files rewritten 1; output ${join(out, "ja")}`,
        "",
      ].join("\n"),
    );
    assert.match(await readFile(join(out, "ja/index.html"), "utf8"), /<html lang="ja"><body>.*こんにちは世界/s);
    assert.match(await readFile(join(out, "zh/index.html"), "utf8"), /<html lang="zh"><body>.*你好世界/s);
  });

  test("without --catalog / --glossary it uses i18n/catalog.jsonl and i18n/glossary.yml, like translate", async () => {
    const out = join(root, "out-defaults");
    const r = await cli(["--web", web, "--out", out, "--locales", "ja"]);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.stderr, "");
    // One site; whether the real catalog translates 你好世界 does not matter, only that both defaults loaded.
    assert.match(r.stdout, new RegExp(`^ja: rewritten [01], glossaryDeviations 0; unrewritten: missing [01], invalid 0, crossed-tags 0, reorder-impure 0; files rewritten [01]; output ${join(out, "ja").replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\n$`));
  });

  test("a failing next build: exit 1, the exit code and the last 40 lines of its output", async () => {
    const r = await cli(["--web", web, "--out", join(root, "out-fail"), "--locales", "ja", "--catalog", catalogPath, "--glossary", glossaryPath], { FAKE_NEXT_FAIL: "1" });
    assert.equal(r.code, 1);
    assert.match(r.stderr, /npx --no-install next build .*failed with exit code 3; last 40 lines of output:/);
    assert.match(r.stderr, /^line 11$/m);
    assert.match(r.stderr, /^line 50$/m);
    assert.doesNotMatch(r.stderr, /^line 10$/m);
  });

  test("--keep-work prints where the work dir is, and it is kept", async () => {
    const r = await cli(["--web", web, "--out", join(root, "out-keep"), "--locales", "ja", "--catalog", catalogPath, "--glossary", glossaryPath, "--keep-work"]);
    assert.equal(r.code, 0, r.stderr);
    const kept = /^work dir kept: (.+)$/m.exec(r.stdout)?.[1];
    assert.ok(kept, r.stdout);
    assert.match(await readFile(join(kept, "web/src/components/hello.tsx"), "utf8"), /こんにちは世界/);
    await rm(kept, { recursive: true, force: true });
  });
});

// `cli.mjs collect`'s --install-sh flag (Task 5): collectProject's web-tree scan is unaffected either way; when
// --install-sh is given, install.sh's own shell-sourced strings (collectShellFile) are merged into the same
// collect.json, carrying file: "install.sh" (repository-root-relative, never prefixed). Run as a child process, like
// collect-project.test.mjs's "cli: collect" block covers the --install-sh-less behavior this file must not disturb.

import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const execFileP = promisify(execFile);
const CLI = fileURLToPath(new URL("../src/cli.mjs", import.meta.url));

let root;
before(async () => {
  root = await mkdtemp(join(tmpdir(), "pojun-collect-cli-"));
});
after(() => rm(root, { recursive: true, force: true }));

async function cli(args) {
  try {
    const { stdout, stderr } = await execFileP(process.execPath, [CLI, "collect", ...args]);
    return { code: 0, stdout, stderr };
  } catch (err) {
    return { code: err.code, stdout: err.stdout, stderr: err.stderr };
  }
}

describe("cli collect --install-sh", () => {
  test("without --install-sh, collect() behaves exactly as before (no shell candidates)", async () => {
    const dir = join(root, "no-installer");
    await mkdir(join(dir, "src"), { recursive: true });
    await writeFile(join(dir, "src/a.tsx"), 'export const A = () => <div>保存</div>;\n');
    const out = join(dir, "collect.json");
    const r = await cli(["--root", join(dir, "src"), "--out", out]);
    assert.equal(r.code, 0, r.stderr);
    assert.doesNotMatch(r.stdout, /installer:/);
    const json = JSON.parse(await readFile(out, "utf8"));
    assert.deepEqual(json.candidates.map((c) => c.file), ["a.tsx"]);
    assert.equal(json.skipped.length, 0);
  });

  test("with --install-sh pointing at a tiny fixture install.sh, collect.json's candidates include ones with file === 'install.sh'", async () => {
    const dir = join(root, "with-installer");
    await mkdir(join(dir, "src"), { recursive: true });
    await writeFile(join(dir, "src/a.tsx"), 'export const A = () => <div>保存</div>;\n');
    const installSh = join(dir, "install.sh");
    // The same call-site fixture extract-shell.test.mjs uses for collectShellFile directly.
    await writeFile(installSh, 'die "未知参数: $arg（用 --help 查看帮助）"\n');
    const out = join(dir, "collect.json");
    const r = await cli(["--root", join(dir, "src"), "--out", out, "--install-sh", installSh]);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /^installer: 1 candidate\(s\), 0 skipped$/m);
    const json = JSON.parse(await readFile(out, "utf8"));
    const installerCandidates = json.candidates.filter((c) => c.file === "install.sh");
    assert.equal(installerCandidates.length, 1);
    assert.equal(installerCandidates[0].key, "未知参数: {0}（用 --help 查看帮助）");
    // The web candidate keeps its existing unprefixed, root-relative file: merging in install.sh does not touch it.
    assert.ok(json.candidates.some((c) => c.file === "a.tsx"));
  });

  test("an --install-sh fixture containing only a file-redirected heredoc contributes a shell-file-output skip and no candidate", async () => {
    const dir = join(root, "redirect-only");
    await mkdir(join(dir, "src"), { recursive: true });
    const installSh = join(dir, "install.sh");
    // The same file-redirected-heredoc fixture extract-shell.test.mjs uses: never scanned for units.
    await writeFile(installSh, "cat > docker-compose.yml <<EOF\nPOSTGRES_PASSWORD: ${POSTGRES_PASSWORD:?请在 .env 设置 POSTGRES_PASSWORD}\nEOF\n");
    const out = join(dir, "collect.json");
    const r = await cli(["--root", join(dir, "src"), "--out", out, "--install-sh", installSh]);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /^installer: 0 candidate\(s\), 1 skipped$/m);
    const json = JSON.parse(await readFile(out, "utf8"));
    assert.equal(json.candidates.filter((c) => c.file === "install.sh").length, 0);
    assert.deepEqual(
      json.skipped.filter((s) => s.file === "install.sh").map((s) => s.reason),
      ["shell-file-output"],
    );
  });
});

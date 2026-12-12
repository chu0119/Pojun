import { test } from "node:test";
import assert from "node:assert/strict";
import { collectShellFile } from "../src/extract/shell.mjs";

// Fixtures drawn directly from install.sh's real lines (see the design doc), so the real-tree test
// (extract-shell-real.test.mjs) has nothing left to surprise it.

test("call-site unit: die with $VAR, double quotes, no printf escapes", () => {
  // in 'die "未知参数: $arg（用 --help 查看帮助）"', the opening quote is at index 4, the closing quote at
  // index 30 (verified: s.indexOf('"') === 4, s.lastIndexOf('"') === 30) — the content span is [5, 30).
  assert.deepEqual(collectShellFile("install.sh", 'die "未知参数: $arg（用 --help 查看帮助）"'), {
    candidates: [
      {
        key: "未知参数: {0}（用 --help 查看帮助）",
        file: "install.sh",
        line: 1,
        position: "shell-call",
        quote: "double",
        printfFormat: false,
        start: 5,
        end: 30,
        args: ["$arg"],
        context: 'die "未知参数: $arg（用 --help 查看帮助）"',
      },
    ],
    skipped: [],
  });
});

test("call-site unit: printf, single quotes, two \\n escapes get fresh indices each", () => {
  // in "printf '\\n请选择部署形态：\\n'", the opening quote is at index 7, the closing quote at index 20
  // (verified via node) — the content span is [8, 20).
  assert.deepEqual(collectShellFile("install.sh", "printf '\\n请选择部署形态：\\n'"), {
    candidates: [
      {
        key: "{0}请选择部署形态：{1}",
        file: "install.sh",
        line: 1,
        position: "shell-call",
        quote: "single",
        printfFormat: true,
        start: 8,
        end: 20,
        args: ["\\n", "\\n"],
        context: "printf '\\n请选择部署形态：\\n'",
      },
    ],
    skipped: [],
  });
});

test("call-site unit: a multi-line double-quoted die message is one candidate; context is only the first line", () => {
  const multiLine =
    'die "未检测到 systemd（/run/systemd/system 不存在）：二进制部署以 systemd 管理服务。\n  容器/WSL 环境（无 systemd）请用 --mode=docker；确要在无 systemd 机器跑，见 docs/部署手册.md 手工章节。"';
  // opening quote at index 4, closing quote at index 140 (verified via node) — content span [5, 140).
  assert.deepEqual(collectShellFile("install.sh", multiLine), {
    candidates: [
      {
        key:
          "未检测到 systemd（/run/systemd/system 不存在）：二进制部署以 systemd 管理服务。\n  容器/WSL 环境（无 systemd）请用 --mode=docker；确要在无 systemd 机器跑，见 docs/部署手册.md 手工章节。",
        file: "install.sh",
        line: 1,
        position: "shell-call",
        quote: "double",
        printfFormat: false,
        start: 5,
        end: 140,
        args: [],
        context: 'die "未检测到 systemd（/run/systemd/system 不存在）：二进制部署以 systemd 管理服务。',
      },
    ],
    skipped: [],
  });
});

test("heredoc: flag-column split excludes the flag + padding; the continuation line keeps its whole text", () => {
  const usage =
    "usage(){\n  cat <<EOF\n  --mode=binary|docker   二进制（默认，推荐）或 Docker。不给则交互选择\n                         （管道执行 curl ... | bash 时同样会从 /dev/tty 交互）\nEOF\n}\n";
  const r = collectShellFile("install.sh", usage);
  assert.equal(r.skipped.length, 0);
  assert.deepEqual(
    r.candidates.map((c) => [c.key, c.position, c.quote, c.printfFormat, c.args]),
    [
      ["二进制（默认，推荐）或 Docker。不给则交互选择", "shell-heredoc", "heredoc", false, []],
      ["（管道执行 curl ... | bash 时同样会从 /dev/tty 交互）", "shell-heredoc", "heredoc", false, []],
    ],
  );
});

test("heredoc: a real $VAR expansion inside the unquoted heredoc becomes a placeholder", () => {
  const imageLine = "usage(){\n  cat <<EOF\n  --image=REF            镜像名（默认 $IMAGE）\nEOF\n}\n";
  const r = collectShellFile("install.sh", imageLine);
  assert.equal(r.skipped.length, 0);
  assert.equal(r.candidates.length, 1);
  assert.equal(r.candidates[0].key, "镜像名（默认 {0}）");
  assert.deepEqual(r.candidates[0].args, ["$IMAGE"]);
});

test("heredoc redirected to a file: never scanned for units, every Han line is shell-file-output", () => {
  const compose =
    'cat > docker-compose.yml <<EOF\nPOSTGRES_PASSWORD: ${POSTGRES_PASSWORD:?请在 .env 设置 POSTGRES_PASSWORD}\nEOF\n';
  const r = collectShellFile("install.sh", compose);
  assert.deepEqual(r.candidates, []);
  assert.equal(r.skipped[0].reason, "shell-file-output");
});

test("redirected call site: not a unit at all", () => {
  assert.deepEqual(collectShellFile("install.sh", 'echo "写入配置" > "$LOG"').candidates, []);
});

test("unsupported: a $() with Han inside it is never guessed at", () => {
  const r = collectShellFile("install.sh", 'die "出错: $(cmd 失败原因)"');
  assert.deepEqual(r.candidates, []);
  assert.equal(r.skipped[0].reason, "shell-unsupported");
});

test("printf %% immediately followed by a letter: the %% pair is consumed atomically as literal text, never a placeholder, and the following letter is untouched", () => {
  // printf semantics: %% is itself an atomic literal (one output `%`), never the start of a conversion — so
  // whatever follows it (even a letter that would otherwise look like `%d`) is plain text. The buggy regex used
  // to let the SECOND `%` pair with the following "d" as a spurious conversion placeholder, leaving the first
  // `%` as untouched literal text ahead of it — i.e. it mis-split "%%d" as literal "%" + placeholder "%d".
  const r = collectShellFile("install.sh", 'printf "中文%%d之后\\n"');
  assert.equal(r.skipped.length, 0);
  assert.equal(r.candidates.length, 1);
  assert.equal(r.candidates[0].key, "中文%%d之后{0}");
  assert.deepEqual(r.candidates[0].args, ["\\n"]);
});

test("printf %% with no following letter (real install.sh:819 shape): still no spurious placeholder", () => {
  const r = collectShellFile("install.sh", "printf 'POJUN_CPU_QUOTA 格式非法（示例 6 或 600%%）\\n'");
  assert.equal(r.skipped.length, 0);
  assert.equal(r.candidates.length, 1);
  assert.equal(r.candidates[0].key, "POJUN_CPU_QUOTA 格式非法（示例 6 或 600%%）{0}");
  assert.deepEqual(r.candidates[0].args, ["\\n"]);
});

test("no Han anywhere in the call site: invisible, not even a skip; requireHan:false reports it", () => {
  assert.deepEqual(collectShellFile("install.sh", 'die "$msg"'), { candidates: [], skipped: [] });
  const r = collectShellFile("install.sh", 'die "$msg"', { requireHan: false });
  assert.equal(r.candidates.length, 1);
  assert.equal(r.candidates[0].key, "{0}");
  assert.deepEqual(r.candidates[0].args, ["$msg"]);
});

test("no Han anywhere in a heredoc body line: invisible, not even a skip; requireHan:false reports it", () => {
  // Task 4's rebuild self-check re-extracts a *translated* copy with requireHan:false to find the same units a
  // translation leaves with no Han left. The heredoc body scan used to gate on Han before even reaching that
  // option (always skipping a non-Han line, requireHan or not) — this pins the fix.
  const script = "cat <<EOF\n$msg\nEOF\n";
  assert.deepEqual(collectShellFile("install.sh", script), { candidates: [], skipped: [] });
  const r = collectShellFile("install.sh", script, { requireHan: false });
  assert.equal(r.candidates.length, 1);
  assert.equal(r.candidates[0].key, "{0}");
  assert.deepEqual(r.candidates[0].args, ["$msg"]);
});

# Installer languages: implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `install.sh`, the one-line installer, asks for a language (default from the system locale, `--lang` to skip) and runs in Chinese, English, Japanese or Korean, built by the same sync/translate/release pipeline that already localizes the web UI.

**Architecture:** A new shell extractor (`extract/shell.mjs`) finds the installer's terminal messages and `--help` text the same way the TS/TSX extractor finds UI strings — default-deny, every Han character either a candidate or a reported skip. Its candidates feed the existing `collect` → `translate` pipeline unchanged (new keys, same catalog, same validator). A new emitter (`shell-emit.mjs`) and build driver (`build-installer.mjs`) reuse `rewriteFile` from `rewrite.mjs` to produce one translated copy of `install.sh` per language, then pack the four copies behind a small, bash-3.2-safe chooser into one release asset.

**Tech Stack:** Node.js (`node:test`, `node:assert/strict`), the existing `i18n/tools` CLI (`src/cli.mjs`), bash (POSIX + bash 3.2 compatible), GitHub Actions (`i18n-sync.yml`, `localized-release.yml`).

**Spec:** `docs/superpowers/specs/2026-12-11-installer-languages-design.md`

## Global Constraints

- **bash 3.2.** The chooser and every packed copy must run under macOS's bash 3.2: no associative arrays, no `${var,,}`, no `mapfile`/`readarray`, no `|&`, no `;&`.
- **`curl | sudo bash`.** Nothing may run until the whole file is read: the chooser's invocation is the last non-blank line of the packed file; everything above it is inert definitions (variable/function/heredoc assignments).
- **Argument size.** A translated copy is run from a temporary file (`mktemp`), never passed as a single shell argument (Linux's 128 KiB `MAX_ARG_STRLEN`).
- **`$0`.** The chosen copy runs with `$0` as the user's original invocation, not the temp file's path.
- **Sync PRs must not touch `i18n/tools/` or `i18n/scripts/`** (the i18n-sync gate refuses such a branch). This feature lands through ordinary PRs to `main`, before any sync run uses it.
- **The request cap.** A flat-rate run needs `I18N_MAX_REQUESTS_PER_RUN`; seeding ~240 new installer keys × 3 languages at batch size 40 is ~18 requests before retries.
- **Catalog refs for installer keys must read exactly `install.sh`**, never `web/src/install.sh`.
- **Non-goal, do not touch:** the Docker image-name mismatch in `install.sh`; republishing the already-published v0.4.133 release; the web app's own language (its cookie/Accept-Language logic is untouched).

## Review Focus

- A message or heredoc line the extractor cannot confidently parse must become a reported skip, never a silent drop and never a crash — Task 2's real-tree completeness test and its "unsupported shape" fixtures.
- The language question must never block an unattended install: `-y`/`--yes` without `--lang`, and no readable `/dev/tty`, must both skip straight past it — Task 4's chooser tests.
- A translation that is missing an escape (a stray `"`, `'`, `` ` ``, `$`, or a literal `%` in a printf-format unit) must never reach a shipped script: `build-installer`'s self-checks (`bash -n` per copy) must fail the whole build, not just that language — Task 4's self-check tests, with a deliberately broken catalog entry.
- `--help`'s option column must stay aligned in every language, since nothing but the description text's length changes — Task 2's test that the flag-plus-padding substring is byte-identical across all four built copies.
- `$IMAGE` (and any other real shell expansion) inside `usage()`'s heredoc must still expand at runtime in every language, using whatever `--image` the user passed — Task 3's placeholder-restoration test built on that exact real line.

---

### Task 1: Protect inline CLI flags and env-var assignments

**Files:**
- Modify: `i18n/tools/src/key.mjs` (`protectedTokens`)
- Test: `i18n/tools/test/key.test.mjs`

**Interfaces:**
- Consumes: nothing new.
- Produces: `protectedTokens(text)` additionally finds, in order of first appearance, de-duplicated with everything else it already finds: an inline CLI flag (`--mode=docker`, `--help`, `-y`) and an ALL-CAPS shell env-var assignment (`POJUN_MEM_MAX=24G`, `POJUN_CPU_QUOTA=600%`). Later tasks' shell messages rely on this; nothing else does.

- [ ] **Step 1: Write the failing tests**

In `key.test.mjs`, add a `describe("protectedTokens: shell flags and env assignments", ...)` block (next to the existing `describe("protectedTokens: file paths", ...)`) with cases built from the real `install.sh`:

```js
assert.deepEqual(protectedTokens("未知参数: $arg（用 --help 查看帮助）"), ["--help"]);
assert.deepEqual(
  protectedTokens("容器/WSL 环境（无 systemd）请用 --mode=docker；确要在无 systemd 机器跑，见 docs/部署手册.md 手工章节。"),
  ["--mode=docker"],
  // NOT "docs/部署手册.md": PATH_RUN is `[A-Za-z0-9_.~@%+/-]+`, deliberately ASCII-only (see its comment in
  // key.mjs) — a CJK filename never matched the existing path rule, before or after this task. Out of scope here.
);
assert.deepEqual(protectedTokens("例: sudo POJUN_MEM_MAX=24G POJUN_CPU_QUOTA=600% ./install.sh --mode=binary"), [
  "POJUN_MEM_MAX=24G",
  "POJUN_CPU_QUOTA=600%",
  "./install.sh",
  "--mode=binary",
]);
assert.deepEqual(protectedTokens("非交互，全部用默认值"), []); // no flag present: nothing to protect
assert.deepEqual(protectedTokens("支持 -y 和 --yes"), ["-y", "--yes"]);
```

(`./install.sh` already passes today via the existing path rule — that assertion pins that nothing regresses, not new behavior. `docs/部署手册.md` is deliberately absent from the expected list, for the reason noted inline above.)

This task also touches one pre-existing fixture: `test/key.test.mjs`'s `"a span never crosses a line break"` test asserts `protectedTokens("运行 \`nmap\n-sV\` 扫描")` returns `[]`. That test's intent (per its own title) is that no code-span match crosses the newline — it is not, and was never meant to be, a claim that this text has no protectable content of any kind; the old `[]` was only ever correct because, before this task, no other rule existed that could match anything in it. Once the FLAG regex exists, `-sV` (preceded by a newline, which is not `\w` or `-`, so the lookbehind does not exclude it) is a real, in-scope match — nmap's `-sV` genuinely is a flag. Update that one assertion to `["-sV"]`; leave the test's other two assertions and the FLAG regex itself untouched — do not add a `\n` exclusion to the lookbehind, which the brief does not ask for and which would weaken the regex for no stated reason.

- [ ] **Step 2: Run the tests to verify they fail**

Run: `cd i18n/tools && node --test test/key.test.mjs`
Expected: FAIL on the flag/env-assignment cases (deepEqual mismatch: missing `--help`, `--mode=docker`, etc.)

- [ ] **Step 3: Implement the two new token kinds in `protectedTokens`**

Add two regexes next to `CODE_SPAN`/`CWE`/`MITRE`:
- A flag: `-{1,2}[A-Za-z][\w-]*(?:=[A-Za-z0-9._:/%-]+)?`, matched with a `(?<![\w-])` guard before it so it cannot start mid-word.
- An env assignment: `\b[A-Z][A-Z0-9_]{2,}=[A-Za-z0-9._:/%-]+`.

Add both to the `candidates(...)` list inside `protectedTokens`, in the same `{index, text}` shape the existing ones use, so they go through the same overlap-resolution sort (longest-first at a given index) and dedup. No change to `candidates()`, `urlToken`, or `pathToken`.

- [ ] **Step 4: Run the tests to verify they pass**

Run: `cd i18n/tools && node --test test/key.test.mjs`
Expected: PASS, and the full suite still passes (`npm test`), confirming no existing UI-string protectedTokens case regressed.

- [ ] **Step 5: Commit**

```bash
git add i18n/tools/src/key.mjs i18n/tools/test/key.test.mjs
git commit -m "i18n: protect inline CLI flags and env-var assignments in protectedTokens"
```

---

### Task 2: Shell extractor (`collectShellFile`)

**Files:**
- Create: `i18n/tools/src/extract/shell.mjs`
- Test: `i18n/tools/test/extract-shell.test.mjs` (fixtures)
- Test: `i18n/tools/test/extract-shell-real.test.mjs` (the real `install.sh`)

**Interfaces:**
- Consumes: nothing from earlier tasks.
- Produces (used by Tasks 3, 4 and 5):
  ```js
  /** @typedef {{key:string, file:string, line:number, position:"shell-call"|"shell-heredoc", quote:"double"|"single"|"heredoc",
   *   printfFormat:boolean, start:number, end:number, args:string[], context:string}} ShellCandidate */
  /** @typedef {{file:string, line:number, text:string, reason:"shell-file-output"|"shell-unsupported"}} ShellSkipped */
  /** @param {string} file @param {string} source @param {{requireHan?: boolean}} [opts] @returns {{candidates: ShellCandidate[], skipped: ShellSkipped[]}} */
  export function collectShellFile(file, source, opts) { ... }
  ```
  `start`/`end` are UTF-16 offsets into `source` (same convention as `collect.mjs`'s `Candidate`), spanning exactly the text that becomes the key (placeholders included, surrounding quotes/heredoc markers/flag-column padding excluded). `args[i]` is the exact original source substring for `{i}` in `key`, in order of first appearance. Both arrays are in source order.

**What a unit is** (default-deny: every other Han-containing, non-comment line is a skip, never dropped):

1. **Call-site unit.** The first quoted-string argument (single or double quotes, may span physical lines) of a top-level or mid-statement call to `info`, `ok`, `warn`, `die`, `echo`, or `printf`, matched where the keyword is preceded by start-of-line, whitespace, `;`, `|`, `&`, `(`, `)`, `{`, `}`, `||`, or `&&`, and followed by whitespace then the quote. `quote` is `"double"` or `"single"` per which mark opens the string. `printfFormat` is `true` only when the matched keyword is literally `printf` (its first argument is a format string that printf itself parses); `false` for `info`/`ok`/`warn`/`die`/`echo`. A call whose statement (same line, after the closing quote, before any `;`/`&&`/`||`/newline) carries a redirection other than `/dev/tty`, `/dev/stderr`, or `>&2` is **not** a unit: report it as skipped with reason `shell-file-output`.
2. **Heredoc-body unit.** Each line of `usage()`'s unquoted heredoc (`cat <<EOF ... EOF`, delimiter unquoted, so `$`/backtick expand) whose output is not redirected to a file. `position: "shell-heredoc"`, `quote: "heredoc"`, `printfFormat: false`.
   - If the line, after its leading whitespace, starts with an option flag or an ALL-CAPS env-var assignment followed by two or more spaces (`--mode=binary|docker   ...`, `POJUN_MEM_HIGH=16G   ...`), the unit's span is the description **after** that padding only; the flag/variable token, its leading whitespace and the padding up to the description are excluded from `start`/`end` entirely (left untouched by any later rewrite, with zero extra code — confirm this with Step-4's byte-identical-column test).
   - Otherwise (a section label, a wrapped continuation line, an example line) the whole line, minus leading whitespace, is the unit.
   - A heredoc whose output is redirected to a file (the real example: the `docker-compose.yml` heredoc) is never scanned for units: every Han-containing line inside it is a skip, reason `shell-file-output`.
3. **Key construction.** Scan the unit's raw text left to right for, in this priority: `\$\{[A-Za-z_][A-Za-z0-9_]*\}` or `\$[A-Za-z_][A-Za-z0-9_]*` (a real shell expansion); `\$\([^$`]*\)` or `` `[^$`]*` `` (one-level command substitution, no nested `$(`/backtick — if the text contains a `$(`/backtick that this cannot confidently delimit, do not guess: skip the whole unit as `shell-unsupported`); `\\\$` (escaped dollar, double-quote or heredoc context only); `\\` followed by `` ` ``, `"`, or `\` (double-quote escapes); when `printfFormat`, additionally `\\n`, `\\t`, and a printf conversion (`%%?-?\d*s`, `%d`, etc. — a bare `%%` is itself literal and is not a placeholder). Each match becomes the next `{i}` in the key (`i` = count of placeholders found so far, duplicates get their own index) and its exact matched source text becomes `args[i]`. Everything else is literal key text. **Per the spec's "Keys" rule — "a unit with no Han character left in its key is not a candidate" — a unit matched by 1 or 2 whose key, after this substitution, contains no Han character (e.g. `die "$msg"`, with no literal Chinese at the call site at all — placeholder substitution only ever replaces `$`/`` ` ``/escape/`%` syntax, never Han text, so this can only happen when the unit had no Han in its source to begin with) is not emitted as a candidate, and — since it has no Han in its source — is also not a skip under rule 5 below; it is simply not reported, exactly like any other call site in the file whose text is already fully non-Chinese.** `collectShellFile` also accepts an optional `{ requireHan }` option, default `true`; when a caller passes `{ requireHan: false }`, every unit matched by 1 or 2 is returned as a candidate regardless of Han content (used only by Task 4's rebuild self-check below, never by the normal `collect` pipeline, to check structural correspondence between the zh source and an already-translated, Han-free copy).
4. **Context.** The trimmed text of the source line containing `start` (same as `collect.mjs`'s `locate()`).
5. **Skips.** Every Han-containing, non-comment line not covered by 1 or 2 above is one skip entry per line, reason `shell-unsupported`, unless it is inside a file-redirected heredoc (reason `shell-file-output`).

- [ ] **Step 1: Write the failing fixture tests**

In `extract-shell.test.mjs`, cases built directly from the real file (so Task 2's real-tree test in Step 5 has nothing left to surprise it):

```js
// call-site units, both quote kinds, both printfFormat values
assert.deepEqual(collectShellFile("install.sh", 'die "未知参数: $arg（用 --help 查看帮助）"'), {
  candidates: [{ key: "未知参数: {0}（用 --help 查看帮助）", file: "install.sh", line: 1, position: "shell-call",
    quote: "double", printfFormat: false, start: 5, end: 30, args: ["$arg"], context: 'die "未知参数: $arg（用 --help 查看帮助）"' }],
  // start/end verified: in 'die "未知参数: $arg（用 --help 查看帮助）"', the opening quote is at index 4,
  // the closing quote at index 30 (Node: s.indexOf('"') / s.lastIndexOf('"')) — the span is [5, 30).
  skipped: [],
});
assert.deepEqual(collectShellFile("install.sh", "printf '\\n请选择部署形态：\\n'"), {
  // two placeholders get fresh indices even though both match the same two-char escape "\n" (per the Key
  // construction rule above: "duplicates get their own index"): key "{0}请选择部署形态：{1}", args: ["\\n", "\\n"]
  candidates: [{ key: "{0}请选择部署形态：{1}" /* ... */ }], skipped: [],
});

// a multi-line double-quoted die message (the real systemd-missing error)
const multiLine = 'die "未检测到 systemd（/run/systemd/system 不存在）：二进制部署以 systemd 管理服务。\n  容器/WSL 环境（无 systemd）请用 --mode=docker；确要在无 systemd 机器跑，见 docs/部署手册.md 手工章节。"';
// one candidate spanning both lines; key has no placeholders (no $VAR here), context is only the FIRST line trimmed

// heredoc: flag-column split
const usage = 'usage(){\n  cat <<EOF\n  --mode=binary|docker   二进制（默认，推荐）或 Docker。不给则交互选择\n                         （管道执行 curl ... | bash 时同样会从 /dev/tty 交互）\nEOF\n}\n';
// expect 2 candidates: key "二进制（默认，推荐）或 Docker。不给则交互选择" (start excludes "  --mode=binary|docker   "),
// and key "（管道执行 curl ... | bash 时同样会从 /dev/tty 交互）" (the continuation line, no flag, whole-line-minus-indent)

// heredoc: a real $VAR expansion inside the unquoted heredoc
const imageLine = 'usage(){\n  cat <<EOF\n  --image=REF            镜像名（默认 $IMAGE）\nEOF\n}\n';
// expect key "镜像名（默认 {0}）", args: ["$IMAGE"]

// file-output heredoc: skip, not a candidate
const compose = 'cat > docker-compose.yml <<EOF\nPOSTGRES_PASSWORD: ${POSTGRES_PASSWORD:?请在 .env 设置 POSTGRES_PASSWORD}\nEOF\n';
assert.deepEqual(collectShellFile("install.sh", compose).candidates, []);
assert.deepEqual(collectShellFile("install.sh", compose).skipped[0].reason, "shell-file-output");

// redirected call site: skip, not a candidate
assert.deepEqual(collectShellFile("install.sh", 'echo "写入配置" > "$LOG"').candidates, []);

// unsupported: a $() this extractor will not guess at
assert.deepEqual(collectShellFile("install.sh", 'die "出错: $(cmd 失败原因)"').candidates, []);
// (its skip reason is shell-unsupported)

// no Han anywhere in the call site's source (only a variable): not a candidate, and — since it has no Han — not a
// skip either, per the spec's "a unit with no Han character left in its key is not a candidate"; it is simply
// invisible to collectShellFile, like any other all-ASCII call site in the file
assert.deepEqual(collectShellFile("install.sh", 'die "$msg"'), { candidates: [], skipped: [] });
// requireHan:false (Task 4's rebuild self-check only) reports it as a candidate instead, key "{0}", args: ["$msg"]
assert.deepEqual(collectShellFile("install.sh", 'die "$msg"', { requireHan: false }).candidates.length, 1);
```

Write exact expected offsets by counting characters in the literal fixture strings above (do not guess; compute them).

- [ ] **Step 2: Run the tests to verify they fail**

Run: `cd i18n/tools && node --test test/extract-shell.test.mjs`
Expected: FAIL (module does not exist yet)

- [ ] **Step 3: Implement `collectShellFile` in `i18n/tools/src/extract/shell.mjs`**

Follow `collect.mjs`'s file-comment style: state the default-deny principle up top. A line-and-statement scanner (not a full shell parser) is sufficient and intended — anything it cannot confidently classify must become a `shell-unsupported` skip, never a guess (mirrors `collect.mjs`'s own stated philosophy). The real file's heredoc delimiters (`EOF`, `MIRRORS`, `JSON`, `UNIT`, `PLIST`, `ENV`, `COMPOSE`) are all unquoted today, so the real `shell-file-output` heredoc skips (the `docker-compose.yml` one, `cat > "$INSTALL_DIR/docker-compose.yml" <<COMPOSE`) come from the file-redirection rule, not from delimiter quoting — there is no real `<<'EOF'`-style quoted-delimiter heredoc to fixture-test. Handle quoted delimiters defensively anyway (treat any heredoc whose delimiter is quoted as never eligible for units, reason `shell-unsupported`, since its body is literal text, not shell syntax to restore placeholders into) in case upstream adds one later; "redirected to a file" means any `>`/`>>` target that is not `/dev/tty`/`/dev/stderr`/`&2`/absent.

- [ ] **Step 4: Run the fixture tests to verify they pass**

Run: `cd i18n/tools && node --test test/extract-shell.test.mjs`
Expected: PASS

- [ ] **Step 5: Real-tree completeness test**

In `extract-shell-real.test.mjs` (mirror `display-only-real.test.mjs`'s `before`/real-file-read style), against `fileURLToPath(new URL("../../../install.sh", import.meta.url))`:

```js
test("every Han character outside a comment is covered by exactly one candidate or one skip", () => {
  // for each line not starting with (trimmed) "#": every Han character's offset must fall inside exactly one
  // candidate's [start, end) or be part of exactly one skipped entry's reported text/line. Assert zero leftover.
});
test("the docker-compose.yml heredoc's Chinese lines are reported as shell-file-output, not candidates", () => { ... });
test("collectShellFile does not throw on the real file", () => { ... }); // (implied by the above, but explicit)
test("no real candidate's key is free of Han characters", () => {
  // every candidate.key from the real install.sh contains at least one Han character — the complement of the
  // completeness test above, pinning the "no Han left -> not a candidate" rule against real content, not just
  // the synthetic `die "$msg"` fixture.
});
test("every heredoc flag-column candidate's surrounding flag+padding text is untouched: rebuilding install.sh by replacing each candidate's span with itself reproduces the file byte-for-byte", () => {
  // this is the Review Focus check for column alignment, proven here rather than deferred to Task 4
});
```

- [ ] **Step 6: Run the real-tree test to verify it passes**

Run: `cd i18n/tools && node --test test/extract-shell-real.test.mjs`
Expected: PASS. If it fails on a real line this task's rules did not anticipate, either extend the rule (Step 3) with a fixture pinned from that real line (back to Step 1), or confirm it is correctly a skip — never relax the completeness assertion itself.

- [ ] **Step 7: Run the full i18n test suite**

Run: `cd i18n/tools && npm test`
Expected: all pass, no regressions.

- [ ] **Step 8: Commit**

```bash
git add i18n/tools/src/extract/shell.mjs i18n/tools/test/extract-shell.test.mjs i18n/tools/test/extract-shell-real.test.mjs
git commit -m "i18n: add the installer's shell extractor (collectShellFile)"
```

---

### Task 3: Shell emitter (`shellEmitter`)

**Files:**
- Create: `i18n/tools/src/shell-emit.mjs`
- Test: `i18n/tools/test/shell-emit.test.mjs`

**Interfaces:**
- Consumes: `ShellCandidate` (Task 2); `rewriteFile` from `i18n/tools/src/rewrite.mjs` (existing, unchanged — it is generic over any `{start, end, file, line}` candidate and an `emit(c) => string|null`).
- Produces (used by Task 4):
  ```js
  /** @param {"zh"|"en"|"ja"|"ko"} locale @param {import("./catalog.mjs").Catalog} catalog
   *  @param {{glossary?: import("./validate.mjs").Glossary}} [opts]
   *  @returns {((c: import("./extract/shell.mjs").ShellCandidate) => string | null) & {tally: import("./emit.mjs").Tally}} */
  export function shellEmitter(locale, catalog, opts) { ... }
  ```
  Same contract as `inlineEmitter` (emit.mjs): `locale === "zh"` always returns `null`; a missing/invalid translation returns `null` (Chinese stays) and is tallied; otherwise returns the escaped, placeholder-restored replacement text for the candidate's span, and is tallied as rewritten.

- [ ] **Step 1: Write the failing tests**

```js
// placeholder restoration is verbatim, never re-escaped: args[i] is inserted exactly as it was in the source
const c = { key: "镜像名（默认 {0}）", args: ["$IMAGE"], quote: "heredoc", printfFormat: false, position: "shell-heredoc" };
catalog with en translation "image name (default {0})" for that key ->
  shellEmitter("en", catalog)(c) === "image name (default $IMAGE)"

// double-quote escaping: a translation that (abnormally) contains a literal " or $ gets escaped, not left raw
key "..." translation containing a double quote -> emitted text has it as \"

// heredoc escaping: $ and backtick in a translation are escaped so they do not expand/substitute
quote: "heredoc", translation containing "$HOME" literally -> emitted as "\$HOME" (never actually expands)

// printfFormat: a literal % in the translation is doubled
printfFormat: true, quote: "single", translation "50% done" -> emitted text contains "50%%"

// missing translation: null, tallied as missing (mirrors inlineEmitter's shape() "missing" branch)
// invalid translation (fails validateTranslation for that lang): null, tallied as invalid
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `cd i18n/tools && node --test test/shell-emit.test.mjs`
Expected: FAIL (module does not exist)

- [ ] **Step 3: Implement `shellEmitter`**

Mirror `inlineEmitter`'s structure (emit.mjs): call `validateTranslation` the same way, same `missing`/`invalid` tally shape (reuse the `Tally` typedef from emit.mjs; `shellEmitter` needs no `crossed-tags`/`reorder-impure` reasons — always 0 for those). For an accepted translation, split on `/\{(\d+)\}/` (same regex as `emit.mjs`'s `templateLiteral`): odd pieces insert `c.args[Number(piece)]` verbatim; even pieces get escaped per `(c.quote, c.printfFormat)` before insertion. Escaping, by `quote`:
  - `"double"`: backslash, then `` ` ``, `"`, `$`.
  - `"single"`: only `'`, replaced with `'\''` (close, escaped literal quote, reopen).
  - `"heredoc"`: backslash, then `` ` ``, `$`.
  Then, when `printfFormat`, double every literal `%` in the (already quote-escaped) piece.

- [ ] **Step 4: Run the tests to verify they pass**

Run: `cd i18n/tools && node --test test/shell-emit.test.mjs`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add i18n/tools/src/shell-emit.mjs i18n/tools/test/shell-emit.test.mjs
git commit -m "i18n: add the installer's shell emitter (shellEmitter)"
```

---

### Task 4: Build driver and CLI command (`build-installer`)

**Files:**
- Create: `i18n/tools/src/build-installer.mjs`
- Modify: `i18n/tools/src/cli.mjs` (register the `build-installer` command)
- Test: `i18n/tools/test/build-installer.test.mjs`

**Interfaces:**
- Consumes: `collectShellFile` (Task 2), `shellEmitter` + `rewriteFile` (Task 3), `loadCatalog`/`loadGlossary` (existing).
- Produces:
  ```js
  /** @param {{installSh: string, out: string, catalogPath: string, glossaryPath?: string}} a
   *  @returns {Promise<{tally: Record<"en"|"ja"|"ko", import("./emit.mjs").Tally>, bytes: number}>} */
  export async function buildInstaller({ installSh, out, catalogPath, glossaryPath }) { ... }
  ```
  CLI: `build-installer --install-sh <file> --out <file> [--catalog <file>] [--glossary <file>]` (catalog/glossary default exactly like `build-locales`'s: `DEFAULT_CATALOG`/`DEFAULT_GLOSSARY`).

**The chooser** (bash 3.2-safe, prepended to the packed file; its own few strings are written in all four languages directly in its source, not through the catalog):
- Reads `LC_ALL`, then `LC_MESSAGES`, then `LANG` (first non-empty); a value starting `zh`/`ja`/`ko` selects that language; anything else or none selects `en`.
- `--lang=zh|en|ja|ko`, found anywhere in `"$@"`, selects that language outright and is removed from the arguments passed through; any other `--lang=` value is a usage error (prints the four valid values, exits 2) — this check runs before anything else, even with `-y`.
- Otherwise, with `-y`/`--yes` in `"$@"`, or `/dev/tty` unreadable: use the detected language, no prompt.
- Otherwise: print the question in all four languages at once, read one line from `/dev/tty` with the detected language as the default on empty input.
- Write the chosen language's heredoc body to a file made with `mktemp`, run it with `bash -c '. "$1" "$2" "${@:3}"' "$0" <chosen-copy> "$@"` or equivalent so `$0` inside the copy is the user's original `$0` (verify empirically; pin whichever form actually preserves `$0` under both bash 3.2 and a recent bash, in the Step 1 test), remove the temp file, and `exit` with the copy's exit code.

- [ ] **Step 1: Write the failing chooser tests**

In `build-installer.test.mjs`, a `describe("the chooser", ...)` section that writes a tiny *fake* packed file by hand (four trivial bodies, e.g. each just `echo "I am $LANG_TAG, args: $*"`) wrapping the real chooser source (import it as a string, or factor it into its own template file under `i18n/tools/src/` that `buildInstaller` also uses — the implementer's choice), and runs it with `execFile("bash", [path, ...args], {env})`:

```js
// detection
test("LC_ALL=ja_JP.UTF-8 selects ja with no --lang", ...);
test("LANG=en_US.UTF-8, no LC_ALL/LC_MESSAGES, selects en", ...);
test("LANG=fr_FR.UTF-8 (unmapped) selects en", ...);
test("no locale env at all selects en", ...);
// --lang
test("--lang=ko selects ko regardless of LC_ALL", ...);
test("--lang=xx exits 2 and lists zh/en/ja/ko, without running any copy", ...);
test("--lang=ko is removed from the arguments the chosen copy receives", ...);
// unattended
test("-y with no --lang and a readable tty still prompts? no: never prompts, uses detected language", ...);
test("stdin/tty unreadable (spawn with stdio fully piped, no tty) never hangs: resolves within a short timeout using the detected language", ...);
// passthrough
test("other arguments (e.g. --mode=binary) reach the chosen copy unchanged, in order", ...);
test("the chosen copy's exit code is the chooser's exit code", ...);
test("$0 inside the chosen copy is the chooser script's own path, not the temp file's", ...);
```

The live-prompt branch itself (a real `/dev/tty`, a person typing a choice or pressing Enter for the default) is **not** tested here: nothing in this repository fakes `/dev/tty` for `install.sh`'s own existing interactive prompts (`choose_mode`, `choose_tool_groups`) either — the same precedent applies to the chooser. Verify that branch by hand (`sudo ./install.sh` without `-y`/`--lang`, in a real terminal) once Task 4 lands, rather than building new pty test infrastructure for it.

- [ ] **Step 2: Run to verify they fail**

Run: `cd i18n/tools && node --test test/build-installer.test.mjs`
Expected: FAIL (nothing exists yet)

- [ ] **Step 3: Write the chooser source and the self-checks, then `buildInstaller`**

`buildInstaller`:
1. Read `installSh`. Load `catalog`/`glossary`.
2. For `zh`: the copy is `installSh`'s text, unchanged (asserted equal — a build bug if not, since `zh` never goes through `rewriteFile`).
3. For `en`/`ja`/`ko`: `const { candidates } = collectShellFile("install.sh", installSh); const emit = shellEmitter(locale, catalog, { glossary }); const copy = rewriteFile(installSh, candidates, emit);`
4. **Self-checks, each throwing (failing the whole build) on violation:**
   - `bash -n` (via `execFile`) on each of the four copies.
   - Re-running `collectShellFile(file, translatedSource, { requireHan: false })` on each non-zh copy finds the same number of candidates, in the same order, at the same `position`/`quote`/`printfFormat` as `collectShellFile(file, zhSource)` on the original (only `key`/`args` may differ, since the translated text has no Han left for the default Han-gate to recognize) — proves no escaping mistake shifted or merged spans.
   - The zh copy equals `installSh` byte-for-byte.
5. Pack: chooser source, then each copy as `COPY_ZH=$(cat <<'POJUN_I18N_ZH'\n...\nPOJUN_I18N_ZH\n)` (one heredoc variable per language). The delimiter is deterministic, not random — fixed per language (`POJUN_I18N_ZH`/`EN`/`JA`/`KO`) — so the same catalog always builds byte-identical output. Before emitting a copy, check it contains no line equal to its delimiter; on the rare collision, throw (fail the build) rather than silently picking a new delimiter, since a silently-chosen one could not be reproduced by re-running the build. The chooser's invocation is the last line.
6. Write the packed text to `out`. Return the per-language tally and the output's byte length.

Register in `cli.mjs`'s `COMMANDS`: `"build-installer": { usage: "build-installer --install-sh <file> --out <file> [--catalog <file>] [--glossary <file>]", required: ["install-sh", "out"], optional: ["catalog", "glossary"], run: buildInstallerCommand }`, mirroring `buildLocalesCommand`'s shape (resolve paths, default catalog/glossary, print a summary line per language with the tally, like `build-locales`'s console output).

- [ ] **Step 4: Run the chooser tests to verify they pass**

Run: `cd i18n/tools && node --test test/build-installer.test.mjs`
Expected: PASS

- [ ] **Step 5: Write and run the self-check and escaping-regression tests**

Add, same file:
```js
test("a catalog with an unescaped-looking but validator-accepted translation still produces a copy that passes bash -n", ...);
test("a hand-crafted catalog row whose stored translation (bypassing validate, simulating a future bug) breaks shell quoting makes the WHOLE build throw, not just that language", ...);
test("the flag-plus-padding substring of every usage() line is byte-identical across all four built copies", ...); // Review Focus
test("building twice from the same catalog produces byte-identical output (the heredoc delimiters are fixed, not random)", ...);
test("a catalog whose translation happens to contain a line equal to a copy's delimiter (e.g. literally 'POJUN_I18N_EN') makes the build throw, rather than silently picking another delimiter", ...);
```
Run: `cd i18n/tools && node --test test/build-installer.test.mjs`
Expected: PASS

- [ ] **Step 6: Real-tree smoke test**

```js
test("building from the real install.sh and the real catalog (translations may still be Chinese) produces a packed file that passes bash -n and, for every of zh/en/ja/ko, --lang=<L> --help exits 0 and prints the POJUN banner", ...);
```
(This exercises the mechanism before Task 8 seeds real translations — untranslated keys legitimately render Chinese in every language at this point, which is fine here.)

Run: `cd i18n/tools && node --test test/build-installer.test.mjs && npm test`
Expected: PASS, full suite green.

- [ ] **Step 7: Commit**

```bash
git add i18n/tools/src/build-installer.mjs i18n/tools/src/cli.mjs i18n/tools/test/build-installer.test.mjs
git commit -m "i18n: add the build-installer command (packed, language-selecting install.sh)"
```

---

### Task 5: Wire the shell extractor into `collect`, and fix catalog refs for installer keys

**Files:**
- Modify: `i18n/tools/src/cli.mjs` (`collect()`, `translate()`, `COMMANDS.collect`)
- Create: `i18n/tools/test/collect-cli.test.mjs`
- Modify: `i18n/tools/test/translate-cli.test.mjs`

**Interfaces:**
- Consumes: `collectShellFile` (Task 2).
- Produces: `collect --root <dir> --out <file> [--install-sh <file>]` (the same flag name `build-installer`, Task 4, uses for the same file) — when `--install-sh` is given, `collect.json`'s `candidates`/`skipped` include `collectShellFile("install.sh", <file's contents>)`'s results merged in (web candidates keep their existing unprefixed, root-relative `file`; installer candidates always carry `file: "install.sh"`). Omitting `--install-sh` reproduces today's behavior exactly (no installer scan) — existing tests for `collect()` must keep passing unchanged.

- [ ] **Step 1: Write the failing tests**

`collect-cli.test.mjs` (new; mirror `build-locales-cli.test.mjs`'s style of driving the CLI function directly, not spawning a subprocess, unless that existing file spawns — match whichever that file actually does):

```js
test("without --install-sh, collect() behaves exactly as before (no shell candidates)", ...);
test("with --install-sh pointing at a tiny fixture install.sh, collect.json's candidates include ones with file === 'install.sh'", ...);
test("an --install-sh fixture containing only a file-redirected heredoc contributes a shell-file-output skip and no candidate", ...);
```

In `translate-cli.test.mjs`, one new case in whatever existing describe block covers `registerAndPlan`/ref handling via the CLI:

```js
test("a collected candidate with file 'install.sh' registers a catalog row with refs ['install.sh'], not ['web/src/install.sh']", async () => {
  // build a collect.json with one web candidate and one file:"install.sh" candidate sharing collect's REF_PREFIX path,
  // run translate --dry-run (or the real command against a stub client, matching how this file already tests ref/catalog
  // effects), then assert catalog row refs for each
});
```

- [ ] **Step 2: Run to verify they fail**

Run: `cd i18n/tools && node --test test/collect-cli.test.mjs test/translate-cli.test.mjs`
Expected: FAIL on the new cases (the `--install-sh` flag is unknown; the installer ref still gets `web/src/` prefixed)

- [ ] **Step 3: Implement**

In `cli.mjs`:
- `COMMANDS.collect`: add `optional: ["install-sh"]`, update `usage` to `"collect --root <dir> --out <file> [--install-sh <file>]"`.
- `collect({ root, out, "install-sh": installerPath })` (bracket-renamed destructuring, matching how `reportCommand`/`translate` already access other hyphenated flags via `flags["..."]`  — either spelling is fine as long as it is `flags["install-sh"]` under the hood): after the existing `collectProject` call, when `installerPath !== undefined`, `readFile(resolve(installerPath), "utf8")`, call `collectShellFile("install.sh", source)`, concatenate its `candidates`/`skipped` onto the web ones before writing `collect.json`, and print one extra summary line (e.g. `installer: N candidate(s), M skipped`).
- `translate({ ... })`: replace
  ```js
  const common = { catalog, candidates: collected.candidates, release, refPrefix: REF_PREFIX, langs };
  ```
  with a small named constant and an explicit map, so the single shell-sourced file is never given the web prefix:
  ```js
  const INSTALLER_FILE = "install.sh"; // collectShellFile's fixed file value (cli.mjs collect()); the one path that must
  // never get REF_PREFIX, since it is already repository-root-relative.
  const candidates = collected.candidates.map((c) => (c.file === INSTALLER_FILE ? c : { ...c, file: REF_PREFIX + c.file }));
  const common = { catalog, candidates, release, langs };
  ```
  (both the `dry-run` and real-run branches already read `common` — no further change there.)

- [ ] **Step 4: Run to verify they pass**

Run: `cd i18n/tools && node --test test/collect-cli.test.mjs test/translate-cli.test.mjs && npm test`
Expected: PASS, full suite green.

- [ ] **Step 5: Commit**

```bash
git add i18n/tools/src/cli.mjs i18n/tools/test/collect-cli.test.mjs i18n/tools/test/translate-cli.test.mjs
git commit -m "i18n: collect install.sh's strings alongside the UI's, with correct catalog refs"
```

---

### Task 6: Wire into the workflows

**Files:**
- Modify: `.github/workflows/i18n-sync.yml`
- Modify: `.github/workflows/localized-release.yml`
- Modify: `i18n/scripts/gate-record.sh`
- Modify: `i18n/tools/test/workflows.test.mjs`
- Modify: `i18n/tools/test/sync-scripts.test.mjs`

**Interfaces:**
- Consumes: `build-installer` CLI (Task 4), `collect --install-sh` (Task 5).
- Produces: the sync job's `collect.json` now always includes `install.sh`; the gate job has two new steps feeding two new `gate.json` entries; the release's `install.sh` asset is the packed, language-selecting one.

- [ ] **Step 1: Write the failing workflow-structure tests**

In `workflows.test.mjs`, following its existing per-step assertion style:
```js
test("i18n-sync's Collect step passes --install-sh ../../install.sh", ...);
test("i18n-sync's gate job has an installer-build step after build-locales and before embedui-smoke, continue-on-error, running build-installer", ...);
test("i18n-sync's gate job has an installer-smoke step whose run checks bash -n and --lang=<L> --help for all four languages", ...);
test("i18n-sync's Record the gate results step passes OUTCOME_INSTALLER_BUILD and OUTCOME_INSTALLER_SMOKE", ...);
test("localized-release's frontend job builds the installer and uploads it as the 'installer' artifact", ...);
test("localized-release's release job downloads the 'installer' artifact into dist/install.sh instead of copying the repository's", ...);
```

In `sync-scripts.test.mjs`, two new cases in `describe("gate-record.sh", ...)`:
```js
test("installer build|OUTCOME_INSTALLER_BUILD and installer language smoke|OUTCOME_INSTALLER_SMOKE appear in gate.json, in order, after build-locales and before embedded dist smoke", ...);
test("a missing OUTCOME_INSTALLER_BUILD or OUTCOME_INSTALLER_SMOKE is a wiring bug (no gate.json written)", ...); // matches the existing "an outcome variable not passed at all" test's pattern
```

- [ ] **Step 2: Run to verify they fail**

Run: `cd i18n/tools && node --test test/workflows.test.mjs test/sync-scripts.test.mjs`
Expected: FAIL

- [ ] **Step 3: Implement the workflow and script changes**

`i18n-sync.yml`:
- "Collect the source strings" step: `node src/cli.mjs collect --root ../../web/src --out "$RUNNER_TEMP/collect.json" --install-sh ../../install.sh | tee ...`.
- Gate job, after "Build the locale exports" (id `build-locales`) and before "Embedded locale dist smoke test":
  ```yaml
  - name: Build the installer
    id: installer-build
    continue-on-error: true
    working-directory: i18n/tools
    run: node src/cli.mjs build-installer --install-sh ../../install.sh --out "$RUNNER_TEMP/installer/install.sh"
  - name: Installer language smoke test
    id: installer-smoke
    continue-on-error: true
    run: |
      set -euo pipefail
      f="$RUNNER_TEMP/installer/install.sh"
      bash -n "$f"
      bash install.sh --help > "$RUNNER_TEMP/help-plain.txt"   # the un-packed install.sh's own help, as the zh baseline
      for L in zh en ja ko; do bash "$f" --lang=$L --help > "$RUNNER_TEMP/help-$L.txt"; done
      diff -q "$RUNNER_TEMP/help-plain.txt" "$RUNNER_TEMP/help-zh.txt"
      if grep -qP '[\x{4e00}-\x{9fff}]' "$RUNNER_TEMP/help-en.txt"; then
        echo "::error::en help still has Han text"; exit 1
      fi
  ```
  (the implementer fills in the exact `$RUNNER_TEMP`/working-directory paths so `install.sh` and `$f` both resolve correctly from `i18n/tools`, and the OUTCOME env vars/gate-record.sh line names exactly as below).
- "Record the gate results" step: add `OUTCOME_INSTALLER_BUILD: ${{ steps.installer-build.outcome }}` and `OUTCOME_INSTALLER_SMOKE: ${{ steps.installer-smoke.outcome }}`.

`gate-record.sh`: add two lines to the `GATES` heredoc in the same relative position as the workflow steps above — after `build-locales zh,en,ja,ko|OUTCOME_BUILD_LOCALES` and before `embedded dist smoke (embedui)|OUTCOME_EMBEDUI_SMOKE`:
```
installer build|OUTCOME_INSTALLER_BUILD
installer language smoke|OUTCOME_INSTALLER_SMOKE
```

`localized-release.yml`, `frontend` job: after "Build the locale exports", add
```yaml
- name: Build the installer
  run: node i18n/tools/src/cli.mjs build-installer --install-sh install.sh --out dist-installer/install.sh
- uses: actions/upload-artifact@v4
  with:
    name: installer
    path: dist-installer/install.sh
```
`release` job: replace the "Stage install.sh" step (`cp install.sh dist/install.sh`) with
```yaml
- uses: actions/download-artifact@v4
  with:
    name: installer
    path: dist
```
(drop the now-stale "install.sh comes from the repository, so this job checks out too" comment's claim about install.sh specifically, if the implementer judges it misleading — the checkout itself stays, for CHANGELOG.md).

- [ ] **Step 4: Run to verify the tests pass**

Run: `cd i18n/tools && node --test test/workflows.test.mjs test/sync-scripts.test.mjs && npm test`
Expected: PASS, full suite green.

- [ ] **Step 5: Commit**

```bash
git add .github/workflows/i18n-sync.yml .github/workflows/localized-release.yml i18n/scripts/gate-record.sh \
  i18n/tools/test/workflows.test.mjs i18n/tools/test/sync-scripts.test.mjs
git commit -m "i18n: build and gate the packed installer in the sync and release workflows"
```

---

### Task 7: Docs

**Files:**
- Modify: `i18n/README.md`
- Modify: `.github/README.md`

**Interfaces:** none (documentation only).

- [ ] **Step 1: Update `i18n/README.md`**

Add, near the existing `collect`/`translate`/`build-locales` usage examples: a paragraph on the shell extractor (what it covers, what it skips and why, pointing at `extract/shell.mjs`'s file comment), the `collect --install-sh` flag, the `build-installer` command and its output, and a note on seeding: "`install.sh`'s ~240 existing message lines are a one-time backlog outside the ordinary per-tag sync; seed them once, locally, with `I18N_MAX_REQUESTS_PER_RUN` raised for that run (see Task 8 below / the PR that did this)."

- [ ] **Step 2: Update `.github/README.md`**

In the install section, add one line: the installer now asks for a language (zh/en/ja/ko) at the start, defaulting to the system's; `--lang=en` (etc.) skips the question.

- [ ] **Step 3: Commit**

```bash
git add i18n/README.md .github/README.md
git commit -m "i18n: document the installer's language support"
```

---

### Task 8: Seed the installer's translations (owner's decision: in this PR)

**Files:** none (operational; modifies `i18n/catalog.jsonl` only).

**Interfaces:** none new; uses `collect`, `translate` (Task 5's `--install-sh` flag; existing `translate`).

This task needs `I18N_LLM_API_KEY` (and, for the compat profile, `I18N_LLM_BASE_URL`/`I18N_MODEL`) already present in the environment the operator runs it in — the credential is never typed into this conversation or committed. This is a real run against the real provider: it must be triggered explicitly by the repository owner, not run automatically as part of implementing this plan.

- [ ] **Step 1: Collect**

Run (from `i18n/tools`, on a checkout with this plan's commits and the current `main`):
```bash
node src/cli.mjs collect --root ../../web/src --out /tmp/collect.json --install-sh ../../install.sh
```
Verify: the printed summary includes a nonzero installer candidate count.

- [ ] **Step 2: Dry run**

```bash
node src/cli.mjs translate --collect /tmp/collect.json --dry-run
```
Verify: the estimate's `keys to translate` includes the new installer keys (roughly 235-245 per language); note the request count.

- [ ] **Step 3: Real run, with the request cap raised for this one-off seed**

```bash
I18N_LLM_API_KEY=... [I18N_LLM_PROFILE=... I18N_LLM_BASE_URL=... I18N_MODEL=...] \
I18N_MAX_REQUESTS_PER_RUN=30 node src/cli.mjs translate --collect /tmp/collect.json --status-file /tmp/status.json
```
(30 covers Task 5's ~18-request estimate for the installer alone, plus headroom for anything the web UI also still needs at this point; raise further and re-run if the status file is not yet complete.)

- [ ] **Step 4: Verify completeness**

```bash
cat /tmp/status.json   # expect {"complete": true, ...}
```
If not complete, repeat Step 3 (the CLI resumes from where the catalog already stands — nothing already translated is re-requested).

- [ ] **Step 5: Build and smoke-test locally**

```bash
node src/cli.mjs build-installer --install-sh ../../install.sh --out /tmp/install.sh
bash -n /tmp/install.sh
for L in zh en ja ko; do bash /tmp/install.sh --lang=$L --help | head -5; done
```
Verify: `en`/`ja`/`ko` help text reads as actual English/Japanese/Korean, not Chinese.

- [ ] **Step 6: Commit**

```bash
git add i18n/catalog.jsonl
git commit -m "i18n: seed the installer's en/ja/ko translations"
```

---

## Final notes for the implementer

- Tasks 1-7 have no dependency on real network access or credentials and can be fully implemented and tested (including Task 4's real-tree smoke test, which works correctly with an untranslated catalog) before Task 8 ever runs.
- Task 8 is the one step in this plan that spends the owner's real API budget; do not run it speculatively or as a matter of course while implementing Tasks 1-7.

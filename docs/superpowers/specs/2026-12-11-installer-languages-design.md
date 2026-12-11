# Installer languages: design

Date: 2026-12-11. Status: draft for review.

## Intent

This fork exists so that English, Japanese and Korean speakers can use Pojun. The first thing such a user runs is the
one-line install:

```bash
curl -fsSL https://github.com/shidevil/Pojun-i18n/releases/latest/download/install.sh | sudo bash
```

That script is upstream's `install.sh`, and everything it prints is Chinese: progress lines, errors, the interactive
questions and `--help`. A user who cannot read Chinese is lost before the product starts. The web UI is already
localized (four languages, switcher bottom-right); the installer is the gap.

The installer must therefore speak the user's language, chosen at the start of the install, and stay current with
upstream without manual work: upstream changed `install.sh` in 49 commits over the last 60 days, so a translation made
once by hand would be stale within days.

## Goals

- **One file, same URL.** The release asset `install.sh` contains the installer in zh, en, ja and ko. The install
  command above does not change.
- **Language asked first (the owner's choice "A").**
  - With a terminal: the first thing the installer does is ask for the language, in all four languages at once
    (for example `Language / 语言 / 言語 / 언어`), with the detected language as the default (Enter accepts it).
  - Detection: the first set of `LC_ALL`, `LC_MESSAGES`, `LANG`; a value starting with `zh`, `ja` or `ko` selects that
    language; anything else, or nothing, selects `en`.
  - `--lang=zh|en|ja|ko` skips the question. Any other value fails with a message listing the four.
  - No question when the install is unattended: `-y`/`--yes` without `--lang`, or no readable `/dev/tty`. The detected
    language is used.
  - `-h`/`--help` without `--lang` prints help in the detected language without asking (my call: help should be
    immediate).
- **What is translated:** what the installer shows on the terminal:
  - the string arguments of `info`, `ok`, `warn`, `die`, `echo` and `printf` when their output goes to the terminal
    (stdout, stderr or `/dev/tty`), including the interactive questions (`printf … >/dev/tty` before `read … </dev/tty`);
  - the lines of the `--help` block (`usage()`: an unquoted heredoc printed with `cat`).
- **Same pipeline as the UI.** Each sync collects the installer's strings into the same `collect.json`, so they become
  ordinary catalog rows (`refs` `install.sh`), translated in the same `translate` run under the same caps, validator
  and glossary, reported in the same sync PR, and kept from pruning the same way.
- **The zh copy is byte-identical** to the (patched) `install.sh` of the release commit.

## Non-goals

- Comments, and text written into generated files (`config.json`, systemd units, the compose file, launchd plists).
- Strings the code compares or matches (`case` patterns, `grep` arguments, variables tested later).
- Changing the repository's `install.sh`. It stays upstream's file (plus the existing release patches); translations
  are applied only to the release asset, at build time.
- The web app's language. It already follows the browser (the `pojun_lang` cookie, then `Accept-Language`, then
  English); the installer choice does not set it.
- Other scripts (`start.sh`, `scripts/*`) and documents.
- The Docker image-name mismatch in `install.sh` (`ghcr.io/<owner>/pojun-i18n` versus the published
  `ghcr.io/<owner>/pojun-english`). It is a separate, small fix.
- **Republishing the already-published v0.4.133 release.** It stays exactly as it is — Chinese-only `install.sh`.
  Translated installs begin with whichever upstream tag is current when this feature merges; no new write-access
  workflow path is added to replace an already-published release's assets. (Owner's decision.)

## Anti-goals (a failure even if it "works")

- An installer whose behavior differs from upstream's in any language other than the text it prints.
- A translation that can break or change the script (an unescaped `"`, `$`, backtick, `\` or `'` for its quoting, or
  a literal `%` in a `printf` format) reaching a release.
- A release that cannot ship because some strings did not translate. Those strings stay Chinese in that copy and are
  listed in the sync PR, as the UI's untranslated keys are.
- A question that blocks an unattended install (`-y`, CI, no terminal).
- A truncated download that runs half a script.

## Constraints

- **bash 3.2.** macOS ships bash 3.2, and `install.sh` supports macOS. The chooser and the packed file must not use
  bash 4+ features (associative arrays, `${var,,}`, `mapfile`/`readarray`, `|&`, `;&`).
- **`curl | sudo bash`.** bash reads the script from stdin as it runs. Nothing may run until the whole file has been
  read: the chooser is a function called on the file's last line. Questions read `/dev/tty`, as upstream's do.
- **Argument size.** Linux limits a single argument to 128 KiB (`MAX_ARG_STRLEN`). A translated copy is about 95 KB
  and may grow, so the chooser must not pass a whole copy as one argument (`bash -c "$script"`). It writes the chosen
  copy to a temporary file and runs that.
- **`$0`.** Upstream's help prints `$0`. Running a temporary file would show its path; keep `$0` as the user's (for
  example run the copy with `bash -c '. "$1"' "$0" …`, which bash 3.2 supports). This is cosmetic but cheap.
- **Size.** Four copies make the asset about 400 KB instead of 95 KB.
- **Sync PRs must not touch `i18n/tools/` or `i18n/scripts/`** (operator guide). This feature lands through normal PRs.
- **The request cap.** The flat-rate setup caps each run at `I18N_MAX_REQUESTS_PER_RUN=20`. Seeding about 240 new
  installer keys in three languages at batch size 40 is about 18 requests before retries, on top of a release's UI
  keys. The existing cap behavior covers an overrun (a draft PR that lists what is untranslated; the rest is requested
  next run), but the operator guide must say how to seed it in one go (raise the cap for one run, or run `translate`
  locally).
- **Upstream's own tests** that source parts of `install.sh` (`scripts/install_listen_test.sh`) run on the repository
  copy and are not affected.

## Approaches considered

1. **Four complete copies in one file behind a chooser (chosen).** The build writes a translated copy of `install.sh`
   per language by replacing each extracted string with its translation, the way the web build makes one static
   export per language. One `install.sh` packs the four copies behind a short chooser that asks for the language and
   runs the chosen copy with the user's other arguments. Each copy is upstream's logic unchanged, except the messages; no
   extra download, so `--install-proxy` and mirrors are untouched. Cost: a file about four times larger.
2. **One script with a lookup table.** Every message becomes a call such as `info "$(_t 37 "$X")"` into a table of
   four languages. One copy of the logic and a small file, but it rewrites about 250 lines of upstream logic into
   function calls in a 2000-line script that changes weekly, where a quoting mistake breaks installs; bash 3.2 has no
   associative arrays for the table.
3. **A chooser that downloads `install-<lang>.sh` from the release.** Smallest download, but a second network fetch at
   the very start of every install, which must honor the proxy and mirror options and fail cleanly.

The owner chose 1, with the question behavior A (ask first, default from the system, `--lang` to skip).

## Design

### Extraction (part of `collect`)

A shell extractor runs inside `collect` over `install.sh` at the repository root and adds its candidates and skipped
sites to the same `collect.json`, with the file `install.sh` (so the catalog's `refs` read `install.sh`, not
`web/src/install.sh`).

- **Units.**
  - A quoted string literal (single or double quotes, possibly spanning lines) that is an argument of `info`, `ok`,
    `warn`, `die`, `echo` or `printf`, when the command's output goes to the terminal: no redirection, or only to
    `/dev/tty`, `/dev/stderr` or `>&2`. Output redirected anywhere else, or piped, is not terminal output.
  - Each line of an unquoted heredoc whose output goes to the terminal (in practice the `usage()` block). Leading
    indentation stays outside the key.
  - **(Builder's call, raised by the design review.)** A heredoc line that starts (after its leading whitespace) with
    an option flag or an environment-variable assignment followed by two or more spaces — the `--mode=binary|docker`,
    `--with-tools`, `-y, --yes`, `POJUN_MEM_HIGH=16G` column in `usage()` — is split: the flag/variable token and the
    padding up to the description are kept outside the key, byte for byte; only the description becomes the key. A
    line with no such prefix (a section label like `部署形态:`, a wrapped continuation line, an example line) follows
    the general rule above: the whole line, minus leading whitespace, is the key. This way the flag itself can never
    be mistranslated or dropped, and the description column stays aligned without any realignment step: the flag and
    its padding are copied unchanged, so the column position upstream chose is preserved regardless of language.
  - Every other line of code with Han characters is a skipped site with a reason (for example
    `shell-file-output` for heredocs and redirections into files, `shell-unsupported` for everything else), so the
    sync PR lists it like the UI's skipped strings. Comments are not sites.
- **Keys.** A unit's text becomes a key in the catalog's existing placeholder syntax, so the existing validator applies:
  - shell expansions (`$VAR`, `${…}`, `$(…)`, backticks), escapes (`\n`, `\t`, `\033[…m`, `\$`, `\"`, `\\`) and
    `printf` conversions (`%s`, `%d`, `%-10s`, …) become `{0}`, `{1}`, … in order of appearance;
  - leading and trailing whitespace and color codes stay outside the key;
  - a unit with no Han character left in its key is not a candidate.
  A unit whose text equals a UI key shares that row (same text, same translation).
- **Context for the model.** Installer candidates carry context saying they are terminal messages of the installer
  (and, for help lines, the option they describe), so the translation is short and literal.
- **Tokens that must survive.** File paths, commands, flags and URLs inside messages (`--mode=docker`,
  `docs/部署手册.md`, `systemctl …`) must come back unchanged. The validator's protected tokens cover code spans, URLs
  and paths; the builder confirms they also cover a path with a Chinese file name and command-line flags, and extends
  them if not.

### Translation

Unchanged. The installer keys are planned, requested, validated, written to the catalog and pruned exactly as UI keys
are, in the same run. A rejected or missing translation leaves the key untranslated for that language.

### Seeding (owner's decision: in this PR, not deferred to the next sync)

Translating upstream's existing ~240 installer message lines is a one-time backlog, separate from the ordinary sync
flow that only translates what a new upstream tag changed. Before this feature's PR merges, `translate` is run
locally against `install.sh`'s newly collected keys (en, ja, ko), with `I18N_MAX_REQUESTS_PER_RUN` raised for that one
run (see Constraints); the resulting catalog rows are committed as part of the PR. This is real, one-off API spend,
sized to ~240 keys × 3 languages at the existing batch size — a plan step, not only an operator-guide note. From then
on, the installer's keys ride the ordinary sync exactly like UI keys: only upstream's future edits to `install.sh`
need translating, well inside the per-run cap.

### Build (`install.sh` release asset)

A new tools command (name left to the builder; `build-installer` below) reads the release commit's `install.sh`, the
catalog and the glossary, and writes the packed `dist/install.sh`.

- **Per language (en, ja, ko).** Each extracted unit is replaced by its translation, with the placeholders put back as
  the original expansions, escapes and conversions, and the text escaped for the unit's quoting:
  - double quotes: `\`, `"`, `$` and backtick escaped;
  - single quotes: `'` written as `'\''`;
  - unquoted heredoc: `\`, `$` and backtick escaped;
  - `printf` format string: a literal `%` written as `%%`.
  A unit without a valid translation keeps its Chinese text.
- **zh** is the input, byte for byte.
- **Self-checks, each a build failure:** every copy passes `bash -n`; extracting a translated copy finds the same
  units, in the same order, at the same commands, as the input (only the text differs); the zh copy equals the input.
- **Packing.** The chooser comes first; each copy is embedded as a quoted heredoc (`<<'DELIM'`), and the build fails
  if a copy contains a line equal to its delimiter. The file's last line calls the chooser's function, so nothing runs
  before the whole file is read.
- **Chooser behavior** is the Goals section. It removes `--lang=…` before passing the arguments on (upstream's script
  rejects unknown options), runs the chosen copy from a temporary file created with `mktemp` with all other arguments
  unchanged, removes the file afterwards and exits with the copy's exit code. Its own few messages (the question, an
  invalid `--lang`) are in all four languages and are part of the build, not of the catalog.

### Where it runs

- **`i18n-sync` gate:** a new gate entry that builds the installer from the merged tree and catalog and runs a smoke
  test: `bash -n` on the packed file; `--lang=XX --help` for each language exits 0 and prints help; the zh help equals
  the help of the plain `install.sh`; the en help contains no Han characters except protected tokens and untranslated
  keys. Its outcome goes into `gate.json` and the PR body like the other gates.
- **`localized-release`:** the step that copies `install.sh` into `dist/` builds the packed installer instead. The
  release notes mention `--lang`.
- **Sync PR body:** installer rows appear among the new, changed and untranslated rows (their refs say `install.sh`);
  installer skipped sites appear in the skipped table under their reasons.
- **Docs:** the operator guide (`i18n/README.md`) describes the extractor, the build, the gate entry and the seeding of
  the first run; the English README's install section mentions the language question and `--lang`.

### Tests

- Extractor: fixtures for each unit kind; multi-line literals; redirections to the terminal versus files and pipes;
  heredocs printed versus written to files; expansions, escapes and `printf` conversions becoming placeholders;
  comments ignored; skipped reasons.
- Build: escaping per quoting context, placeholders restored, a missing translation falling back to Chinese, the
  self-checks failing on a broken copy, the delimiter check.
- Chooser: detection for representative `LC_ALL`/`LC_MESSAGES`/`LANG` values; `--lang` valid and invalid; `-y`
  without `--lang` never prompts; `--help` without `--lang`; arguments passed through unchanged; exit code passed
  through; no bash 4+ syntax in the chooser.
- Real tree: on the repository's real `install.sh`, extraction finds the known units (about 235 lines' worth) and the
  two known non-units are reported as skipped; a build with the real catalog passes its self-checks.

## Left to the builder

Module and command names, flags, skip-reason names, the exact question wording, the placement of tests, how installer
candidates carry their file and context through `collect.json`, and how the gate and release steps are split.

## Risks

- Upstream may write a message in a form the extractor does not handle (a literal nested inside `$(…)`, a message
  built in a variable first). Such text is reported as skipped and stays Chinese until a rule is added.
- Translated help lines are longer than the Chinese, so the help text's overall width grows, even though the option
  column itself stays aligned (the flag and its padding are copied unchanged — see the Units rule above).
- The one-off local seeding run (~240 keys × 3 languages) is real API spend against the flat-rate plan and must be
  run and committed before merging this PR.

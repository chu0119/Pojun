# Pojun i18n localization (EN / JA / KO) with automated upstream sync — design

Status: DRAFT for approval · Date: 2026-12-04 · Not committed (per CLAUDE.md, commit only on request)

## 1. Intent and why

`Pojun-English` is a clone of the Chinese upstream `chu0119/Pojun` (our `main` was byte-identical to upstream
`v0.4.130`, `7551fcb`, when this was written). The goal is **not a new feature**: it is to make the product usable in
English, Japanese and Korean **and to keep it that way without anyone merging or translating by hand**. Upstream
ships several releases a day and edits Chinese text inline everywhere, so the real deliverable is the *pipeline*:
when upstream releases, GitHub Actions detects every new or changed Chinese string, translates only those, runs the
full test gate, and opens one pull request. A human merges; the merge produces a localized release.

## 2. Goals, non-goals, anti-goals

**Goals**
- G1. EN/JA/KO web UI, selectable per user; Chinese (`zh`) remains available and unchanged.
- G2. Upstream sync is automatic: new upstream release → one PR with merged code + new translations + test results.
- G3. Only new/changed strings are translated; human-edited translations are never overwritten.
- G4. A bad or missing translation can degrade to Chinese text on screen, never to broken behavior.
- G5. Reports and notifications (fixed text) and runtime translation of user input / agent output — later phases (§8, §9).

**Non-goals**
- The agent keeps working in Chinese: prompts, tool descriptions, seeded prompts, intercept rules, and the `skills/`
  library (145 markdown files, ~1.3 MB) are **not translated and not modified** (user decision). Translated copies
  must never exist anywhere the agent can load them.
- `docs/` (internal design notes) and `CHANGELOG.md` stay Chinese. README gets a translated copy (my call, §12).
- No renaming of the Go module path (`github.com/chu0119/pojun`, 593 references) or other mass edits of upstream files.
- No new product features beyond language selection, and in later phases the runtime translation the user asked for.

**Anti-goals (would make this a failure even if it "works")**
- A translated string changes program logic (e.g. a Chinese string compared in code gets rewritten).
- A localized install silently updates itself to the Chinese upstream build (undoing the localization).
- Machine-translated text, or an upstream merge conflict, shipping to users without a human decision.
- Upstream tags landing in our repo and triggering our release workflow with untranslated code.

## 3. Decisions made by the user

1. Scope: web UI + reports + notifications. Agent behavior stays Chinese; users write in EN/JA/KO and it is translated
   to Chinese for the agent; agent output / report bodies are produced in Chinese and translated for the reader.
2. **The user sees and confirms the Chinese version of their input before a task starts** (original kept beside it;
   hosts, IPs, URLs, commands copied verbatim, never translated). This is a hard requirement of Phase 3.
3. A KV store keyed by the Chinese text is the core data structure.
4. Release flow "B": automatic up to a pull request; a human merges; the merge triggers the release.
5. Skills stay Chinese.
6. The §7.3 build-shape spike is approved (`npm ci` in `web/`, scratch-only code).
7. Translation-only fixes wait for the next upstream release (no way to cut an off-cadence version). Basis: upstream shipped
   11 releases in the 9 days to 2026-12-04 (gaps from ~1.5 h to ~4.5 days, typically under a day). Accepted on my
   recommendation after the user asked what is worth it. An emergency re-publish of the latest version's assets is
   deliberately *not* built now.

## 4. Facts about the repository (verified 2026-12-04)

- Frontend: Next.js 16 static export (`output: "export"`, `trailingSlash`), React Compiler on, no i18n library.
  ~5,300 lines / 126 files (excluding mock data) contain Chinese in code; ~3,500 distinct string fragments.
  Rough census: ~1,200 JSX-text lines, ~405 display attributes, ~563 `toast`/`confirm` calls, ~431 label/title/desc
  object properties, ~680 template literals with `${}` interpolation.
- **Chinese is also used as data.** `web/src/components/transcript.tsx:394` creates `{ label: "命令" }` and `:406`
  compares `x.label === "命令"`. Rewriting only the first would silently break the second. This is the reason for
  the default-deny transform (§7.2).
- Backend: ~5,300 distinct Chinese Go string literals (~285k chars): agent/ 2,033, server/ 1,831, db/ 630,
  report/ 194, traffic/ 164, notify/ 118. Most of agent/ and part of db/ are LLM-facing and out of scope.
- No locale concept exists in the backend. User preferences are client-side (cookie/localStorage via
  `web/src/lib/preferences/preferences-storage.ts`); static export has no Node server.
- Updater: `selfupdate.Repo` defaults to `chu0119/pojun` and is deliberately a **build-time** `-X` variable.
  `install.sh` (`REPO="chu0119/Pojun"`), `docker-compose.yml`, `.env.example`, `release.yml` (image names, notes) and
  README all point at upstream. `CompareVersions` accepts only plain `vX.Y.Z` (no suffixes).
- `release.yml` fires on **any** `v*` tag, builds via `build.sh` (frontend job → web-dist artifact → 4 binary targets →
  Release + Docker). `ci.yml` has backend (PG service, `go test -p 1`) and frontend jobs; the frontend job asserts the
  exported HTML contains no `POJUN` / `破军` outside `_next` (must hold for every locale).
- Upstream tags are stable (`v0.4.130` → `7551fcb`, the last of three same-second "release" commits).
- `gh` is not installed locally; `node_modules` is not installed in `web/`.

## 5. Approaches considered

### 5.1 How the app consumes translations (static UI)
| # | Approach | Trade-off | Verdict |
|---|----------|-----------|---------|
| A | Rewrite upstream source to `t("key")`, merge upstream each time | Conventional, readable. Upstream edits the same inline Chinese in 100+ files every release → constant conflicts; auto-resolving conflicts in a pentest tool is unacceptable | Rejected |
| B | **Leave upstream source untouched; a deterministic pre-build step rewrites allowed string positions to catalog lookups; Chinese text is the key** | Merges stay clean; new/changed text is found automatically by the same code that rewrites it. Unconventional (no `t()` in source), needs careful AST rules | **Chosen** |
| C | Replace text in the browser at runtime | Misses placeholders, toasts, interpolation; flicker; perf | Rejected |

### 5.2 Build shape of the static export (decided by a spike, §7.3)
Runtime lookup (one export, small, risk of wrong-language flash on load and of module-level label constants
evaluating before the locale is known) vs. one export per locale with translations inlined (no runtime library, no
flash, constants correct; ~4× embedded frontend size, server must pick the directory). **Leaning: per-locale export.**
The spike decides on measured numbers.

### 5.3 Release isolation
Upstream's `release.yml` must never run in our repo, and our releases must carry our updater/installer/image
settings. Options: (i) disable upstream's workflow in repo settings + add our own `localized-release.yml`;
(ii) edit upstream's workflow files (conflict surface on every sync); (iii) a sync-time patch script. **Leaning (i)**
plus (iii) for the few non-workflow files (§7.6). Builder confirms in the plan.

## 6. Phasing

- **Phase 1 (designed in full below):** sync/translate Action, UI catalog, extractor/transform, language switch,
  updater + release + installer repointing. Ships alone and proves the pipeline.
- **Phase 2 (outline §8):** fixed text in reports and notifications.
- **Phase 3 (outline §9):** runtime translation incl. the confirm-before-start step.

## 7. Phase 1 design

### 7.1 The catalog (the KV store)
- Location: `i18n/catalog.jsonl` — one entry per line, sorted by key, so PR diffs show exactly the changed rows.
- Entry: `{"k": "<normalized Chinese source>", "en": "...", "ja": "...", "ko": "...", "locked": false,
  "refs": ["web/src/.../update-card.tsx"], "since": "v0.4.131"}`.
- Key normalization: Unicode NFC, collapse runs of whitespace only where JSX itself collapses them; interpolations
  replaced by positional placeholders (`已更新到 {0}`), inline JSX elements by numbered tags (`共 <0>{0}</0> 条`).
- Changed upstream text = a new key = translated fresh (the nearest old entry is passed to the LLM as a consistency
  hint). Entries no longer referenced are marked `stale` and pruned after N releases (builder picks N).
- `locked: true` rows (human-edited in a PR) are never touched by the pipeline.
- Glossary: `i18n/glossary.yml` pins security terms (SQL injection, XSS, exploit, finding, scope, …) per language and
  is injected into every translation request.

### 7.2 Extractor / transform (single source of truth)
- One Node/TypeScript module (TypeScript compiler API) used in two modes: **collect** (list candidate strings) and
  **rewrite** (emit the build input). Using the same code for both prevents "extracted but not rewritten" drift.
- **Default-deny.** It rewrites only an explicit allowlist of display positions: JSX text; display attributes
  (`placeholder`, `title`, `aria-label`, `alt`, `label`, `description`); first arguments of known UI calls
  (`toast.*`, `confirm`, `Error` messages shown to users); and `label|title|desc|description|text|hint|emptyText`
  properties of object literals **only when the value is not compared anywhere in the same module/package**
  (a use-site check; the `transcript.tsx` case above is a golden test).
- Everything else containing Chinese stays Chinese and is listed in the PR as "skipped / needs a rule"
  (comparison operands, `case` labels, object keys, enum/option values, regex literals, `lib/mock/**`, tests, comments).
- Template literals → `{0}`-style placeholders; unsupported shapes are skipped and reported, not guessed.
- Runs on a **disposable copy** of `web/src` on CI (a pre-build step), not as a bundler plugin: the interaction of a
  custom plugin with Turbopack + React Compiler is unknown and the copy is trivially debuggable.
- `zh` is identity: the `zh` build must be byte-identical to a build of the pristine upstream (acceptance test).

### 7.3 Build shape spike (first task of the plan; requires user go-ahead)
Run `npm ci` in `web/`, then on 2–3 real files (`system/settings/_components/update-card.tsx`, a slice of
`function/tasks/page.tsx`, a status-label map in `lib/`) implement both shapes in a scratch directory and measure:
`web/out` size per locale, embedded-binary delta, wrong-language flash on a throttled load, correctness of
module-level constants, whether `next build` + React Compiler accept the transformed input. Output: a one-page
decision recorded in this document. Nothing from the spike enters the repo without going through the plan.

### 7.4 Language selection
- Locales: `zh` (passthrough), `en`, `ja`, `ko`. Default for first visit: browser `Accept-Language` match, falling back to `en`
  (my call — this is the English repo).
- Stored in a `pojun_lang` cookie (static export has no Node server; existing preferences already use cookies/localStorage).
  A switcher in the user menu/settings page; switching reloads. The login/setup pages (unauthenticated) honor the same cookie.
- If per-locale export wins in the spike: the Go static handler (`server/webui`) selects the locale directory from the
  cookie; otherwise a small runtime provider reads the cookie.

### 7.5 Sync pipeline (GitHub Actions)
`i18n-sync.yml` — scheduled (cron, interval chosen by builder; GitHub cron is best-effort) + `workflow_dispatch`:
1. `git ls-remote` upstream for the newest `v*` tag; compare with `i18n/UPSTREAM` (last synced tag). Nothing new → exit.
2. Fetch the upstream tag **into a private ref namespace** (`refs/upstream/*`), never into `refs/tags`, and never push
   upstream tags to `origin` (our release fires on any `v*` tag).
3. Branch `sync/upstream` is created from our `main` and upstream's tag is merged. **If the branch already exists and
   carries any commit not authored by the bot (a reviewer's catalog edit), it is never reset or force-pushed:** the newer
   upstream tag is merged on top of it instead. A catalog row changed by a human commit is automatically marked
   `locked` by the pipeline. **Conflict → open/refresh the PR labeled `needs-manual-merge`, do not translate, stop.**
   No LLM resolves conflicts.
4. Collect strings → diff against the catalog → send only missing keys to the LLM in batches (glossary + rules in
   the prompt) → validate in code (§7.7) → write the catalog.
5. Run the full gate **on the transformed tree** for each locale: `go build ./...`, `go vet`, `go test -p 1` (PG service),
   `tsc --noEmit`, web unit tests, `NEXT_EXPORT=1 next build`, plus the existing brand-neutral assertions.
6. Open **one** PR (or update the existing one in place to the newest upstream tag — upstream releases several times a
   day) whose body lists: new/changed translations, skipped strings, size delta, gate results, glossary hits.

`i18n-release.yml` — on push to `main` where `i18n/UPSTREAM` changed: create tag `vX.Y.Z` **equal to the upstream
version** and run our release job (§7.6). Auth: tags/PRs/pushes created with the default `GITHUB_TOKEN` do not trigger
other workflows, and pushing merged `.github/workflows/*` changes needs workflow permission → a GitHub App token or PAT
is required (user item, §10).
Version rule: our `vX.Y.Z` == upstream's. A translation-only fix with no upstream change cannot get a new valid
version (the updater rejects suffixes); it rides the next upstream release (risk R3).

### 7.6 Release isolation, updater, installer
- Our release build passes `-X github.com/chu0119/pojun/selfupdate.Repo=${GITHUB_REPOSITORY}` (today
  `shidevil/Pojun-English`, the `origin` remote) so one-click update stays inside our releases. The owner/repo is **derived
  from `github.repository` everywhere, never hard-coded**, so a repo move needs no code change; the GHCR image is
  `ghcr.io/<owner>/pojun-english` (lower-cased). **Acceptance: a built binary reports our repo in its update check.**
- Touchpoints in upstream-owned files (each a deliberate conflict surface; the sync step re-applies them with an idempotent,
  anchor-checked patch script that **fails loudly** if an anchor is missing — AGENTS.md records a past silent
  anchor-mismatch loss): `install.sh` (`REPO=`; the `killwxapkg` asset line), `docker-compose.yml` and `.env.example`
  (image default), `build.sh` or our release workflow (ldflags), README badges/install command, release notes text.
  Frontend touchpoints depend on §7.3 (layout `lang`, provider). Target: ≤ ~10 files, mostly one line each.
- Upstream's `release.yml` / `macos-install-smoke.yml` do not run in our repo (disabled in settings); our own
  `localized-release.yml` builds from the transformed tree and publishes binaries, `SHA256SUMS`, and the GHCR image
  `ghcr.io/shidevil/pojun-english`.

### 7.7 Validation in code (the LLM only translates)
Per entry and language: placeholder multiset equals the source's; protected tokens preserved verbatim (URLs, paths,
code spans, product names, CWE/ATT&CK IDs, `{0}`/`<0>` tags); `en` and `ko` contain no Han characters; `ja` is
allowed kanji, so it must contain kana unless the source is a pure proper noun; translation must differ from the source
unless on an allowlist; length ratio within bounds; glossary terms honored. Failures are retried once, then the entry is
left untranslated (renders Chinese) and listed in the PR. Per-run cost cap: the job stops and reports when exceeded.

### 7.8 Repository layout (new files)
`i18n/{catalog.jsonl, glossary.yml, UPSTREAM, README.md}`, `i18n/tools/` (extractor, translator, validator, patches,
with unit tests), `.github/workflows/{i18n-sync.yml, i18n-release.yml, localized-release.yml}`, the language switcher
component, and the spike record.

### 7.9 Acceptance criteria (Phase 1)
1. With an upstream release newer than `i18n/UPSTREAM`, the sync workflow opens exactly one PR containing the merge,
   catalog additions only for new/changed strings, and a green gate on all four locales.
2. The **transform is the identity for `zh`**: the transformed `web/src` for `zh` differs from pristine upstream only in the
   listed i18n touchpoint files (language switcher/provider wiring), and the `zh` build output differs from a pristine
   build only by that agreed diff. (Literal byte-identity is impossible once a switcher exists.)
3. Golden tests: the `transcript.tsx` label/compare case is not rewritten; skipped strings appear in the report.
4. Every non-`zh` page renders without Chinese except entries listed as untranslated.
5. Merge conflict ⇒ `needs-manual-merge` PR and no translation spend.
6. Merging the PR produces a release tagged identically to upstream, whose updater points at our repo and whose installer
   and compose files reference our repo/image.
7. A `locked` entry survives a sync unchanged.

## 8. Phase 2 outline — reports and notifications (fixed text)
- Backend gets a locale concept. Notifications go to external channels (webhooks etc.), so their language is an
  **instance- or channel-level setting**, not the browser's.
- Wrap the few real sinks (`writeErr`, notification send, report text builders) rather than every literal, so new upstream
  call sites are covered automatically; extract strings reaching those sinks with `go/ast` into the same catalog.
- Report boilerplate (headings, captions, cover page) from the catalog. The Word export embeds Chinese official-document
  fonts (GB/T 9704); JA/KO/EN need a per-language font set — embedding CJK fonts adds real binary size (measure).
- Frontend ladder for backend-provided text: catalog hit → (Phase 3) cached runtime translation → Chinese.

## 9. Phase 3 outline — runtime translation
- **Input:** text a user types (task goal, chat) is translated to Chinese, **shown to the user next to the original, and
  must be confirmed before the task starts** (user decision). Hosts, IPs, URLs, commands, paths are extracted first
  and copied verbatim. Applies at least to task creation and approvals; chat policy decided in the Phase 3 design.
- **Output:** agent text (chat replies, finding descriptions, report bodies, DB-captured playbooks) stays Chinese in storage
  and is translated on display/export, cached by content hash so each text is translated once.
- Uses the instance's configured LLM pool (no extra service); needs a per-user language setting, a cache table, and
  cost/latency controls. Skills are excluded.

## 10. What only the user can provide
- A GitHub App token or PAT (with `workflow` scope) stored as an Actions secret.
- An Anthropic API key as a repo secret, plus a per-run cost cap and the model to use.
- ~~Go-ahead for the §7.3 spike~~ — granted 2026-12-04.
- Confirmation that disabling upstream's `release.yml` in repo settings is acceptable (§5.3).

## 11. Risks
- R1. Allowlist too narrow → much text stays Chinese (visible, not breaking); too wide → logic regressions. Mitigated
  by default-deny, use-site check, golden tests, the PR skipped-list.
- R2. Inline-element JSX and JA/KO word order (`共 <b>{n}</b> 条`): handled via numbered-tag units; complex shapes skipped.
- R3. Version scheme blocks translation-only hotfixes (§7.5) — accepted (§3 item 7); a fix merged to `main` ships in the
  next upstream-aligned release.
- R4. Upstream changes workflow files or `build.sh` anchors → patch script fails loudly → `needs-manual-merge`.
- R5. GitHub cron is best-effort; releases may lag upstream by minutes.
- R6. Machine-translation quality in a security tool: glossary + human PR review (flow B) + `locked` overrides.
- R7. License: upstream is AGPL-3.0; a localized derivative stays AGPL-3.0 and keeps attribution.

## 12. Calls I made (please check)
Reviewer edits in the open PR are preserved (branch never force-reset) and auto-`locked`; `zh` acceptance is "identity
transform + agreed touchpoint diff"; repo owner derived from `github.repository`; translation model defaults to a Claude
Sonnet-class model with `I18N_MAX_USD_PER_RUN` as an env-configurable placeholder cap (you set the real number later);
Catalog is one JSONL file; zh passthrough is a fourth locale; default locale `en`; spike before committing to a build shape;
transform runs on a disposable copy, not as a bundler plugin; upstream workflows disabled rather than edited; README
translated but `docs/` and `CHANGELOG.md` not; `ja` validated by kana presence instead of "no Han characters".

## 13. Left to the builder
Cron interval, stale-entry retention N, translation batch size/model/retries, exact allowlist grammar for object-literal
properties, how to represent complex JSX units, catalog sharding if the file grows, PAT vs GitHub App mechanics, the exact
set and format of the patch script anchors.

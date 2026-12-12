# i18n

Localization data and tooling for the Pojun web UI.

`catalog.jsonl` is the translation catalog: one JSON object per line, sorted by key, where the key is the Chinese source text itself (Unicode NFC) and the row holds its `en`, `ja` and `ko` translations. `glossary.yml` is the single source of truth for security terms in the four languages, used when translating and when validating a translation. `UPSTREAM` records the last upstream release that was synced. `tools/` holds the Node tooling (pure ESM, no build step): key normalization, the catalog reader and writer, the translation validator, and the extractor that finds the Chinese strings in `web/src`.

## Running

Node 22.6 or newer.

```bash
cd i18n/tools
npm ci
npm test
```

`collect` walks a source tree and reports every string that contains Han characters, either as a translation candidate (it sits in a display position) or as skipped, with the reason:

```bash
cd i18n/tools
node src/cli.mjs collect --root ../../web/src --out /tmp/collect.json
```

Both options are required. Write the JSON outside the repository (about 1.7 MB); it is not a tracked file. It reads every `.ts` and `.tsx` file under `--root`, except `node_modules`, `.next`, `out` and `mock` directories, `*.test.*`, `*.d.ts` and `language-switcher.tsx` (the language picker, whose options are the native language names and are never translated). It writes `{"candidates": [...], "skipped": [...]}` to `--out` (the parent directory is created) and prints the census below, then what the display-only list did (`display-only overrides: N applied, M void` and one `  void: <file> <text> (<reason>)` line per void entry; see [Display-only overrides](#display-only-overrides)). File paths in the output are relative to `--root` with forward slashes, so the output is the same on every OS. A file that does not parse stops the run with a one-line error naming the file and line; there is no partial output.

`translate` registers the collected keys in `catalog.jsonl` and asks the model for the missing translations. The model only translates: every reply is checked by the validator in code, a rejected entry is asked again once with the error codes, and an entry that fails twice is reported and left empty.

```bash
cd i18n/tools
node src/cli.mjs translate --collect /tmp/collect.json --dry-run       # estimate only: no key, no request, catalog untouched
I18N_LLM_API_KEY=... I18N_MAX_USD_PER_RUN=5 node src/cli.mjs translate --collect /tmp/collect.json
```

`--collect` is required. `--catalog` and `--glossary` default to the files in `i18n/`, `--langs` to `en,ja,ko`, `--batch-size` to 40. A real run needs `I18N_LLM_API_KEY` (the API key of the LLM provider; the old name `ANTHROPIC_API_KEY` is no longer read) and `I18N_MAX_USD_PER_RUN` (a positive number of US dollars, no default), except a flat-rate run: the compat profile with no prices takes `I18N_MAX_REQUESTS_PER_RUN` instead and refuses `I18N_MAX_USD_PER_RUN` ([LLM provider](#llm-provider)). Which provider, model and prices are used is set by the variables in [LLM provider](#llm-provider); by default it is Anthropic's API with `claude-sonnet-5-5`, and a model with no price in `src/llm-client.mjs` is refused. `I18N_MAX_REQUESTS_PER_RUN` (a positive whole number; optional, except for a flat-rate run) also stops the run after that many requests, the translator's own retries included (not the SDK's hidden ones, see [Before you seed](#before-you-seed)); the run output then says `stopped by: the request cap`. The spend cap, when there is one, is checked before every request: the run stops when the money spent plus the dearest single request so far would pass it, so a run can end below the cap, and the first request may itself exceed a very small one. After every request (retries included) the run prints one progress line to stderr, for example `[en] request 12 (cap 90): en 468/3428 translated, 0 failed, last request 38s, elapsed 7m12s`, and saves the catalog; it saves it again when the run ends, including after a failure or a budget stop. So paid-for work is kept even when the run is interrupted (Ctrl-C loses at most the request in flight), and a rerun asks only for what is still missing. Each save writes `<catalog>.<pid>.tmp` next to the catalog and renames it over the catalog, so an interrupted save never leaves a truncated file (a kill in the middle of one can leave that temp file behind: git ignores it (`i18n/.gitignore`), so it is never committed, but it is debris; delete it). `--dry-run` prints the profile, the model, the number of requests and a token estimate worked out from character counts, plus a dollar estimate from the profile's prices (a flat-rate run has none and says `cost: not tracked (flat-rate plan)`); it is an estimate, not a measurement. It needs no key, but it checks the provider variables (except `I18N_MAX_REQUESTS_PER_RUN`, which only a real run parses, like the spend cap; with no prices it does refuse a set `I18N_MAX_USD_PER_RUN`).

After a real run that did not fail, the rows no collected string has used for 10 releases (`STALE_KEEP_RELEASES` in `tools/src/translate.mjs`) are pruned, and the run prints how many (`pruned: N …`); locked rows are never pruned. A release is the tag in `UPSTREAM`. "10 releases" is the patch-number distance within one `major.minor`, so skipped patch numbers count too, and a row that went stale under an older `major.minor` is pruned at the first run of a newer one. A pruned string that comes back is translated (and paid for) again. `--status-file <file>` (a real run only) writes `{"complete", "stoppedForBudget", "failed", "pruned"}`, even after a failure. `complete` is true only when the run did not fail, did not stop at a cap (`stoppedForBudget` is true after either cap), and no entry was rejected twice.

### LLM provider

The translator talks to one LLM through the Anthropic SDK, in one of two profiles. The key, the base URL and the model are environment secrets; everything else is a repository variable (Settings > Secrets and variables > Actions > Variables). For a local run, all of them are environment variables. A public repository's run logs print a step's variables in plain text but mask secrets, so the provider and the model a run uses are not published. An empty value is the same as unset.

| Setting | Kind | `anthropic` (default) | `compat` |
| --- | --- | --- | --- |
| `I18N_LLM_API_KEY` | environment secret (environment `i18n-sync`); an environment variable for a local run | required for a real run (Anthropic API key) | required for a real run (the provider's key, sent as a Bearer token) |
| `I18N_LLM_PROFILE` | variable | unset or `anthropic` | `compat` |
| `I18N_LLM_BASE_URL` | environment secret (environment `i18n-sync`) | refused when set | required: `https://…`, no user, password, query, fragment or spaces |
| `I18N_MODEL` | environment secret (environment `i18n-sync`) | optional, default `claude-sonnet-5-5`; must have a price in `src/llm-client.mjs` | required, the provider's model name |
| `I18N_PRICE_INPUT_PER_MTOK`, `I18N_PRICE_OUTPUT_PER_MTOK` | variables | refused when set (Anthropic list prices are built in) | both, or neither (flat-rate plan): US dollars per million tokens, positive, at most 4 decimals; exactly one is refused |
| `I18N_MAX_USD_PER_RUN` | variable | required for a real run | required with prices (for a real run), refused without |
| `I18N_MAX_REQUESTS_PER_RUN` | variable | optional, no limit when unset | required without prices (for a real run); optional with prices |

The anthropic profile sends exactly the request described in `src/llm-client.mjs` (cached system prompt, structured output). The compat profile sends the same prompts to `<I18N_LLM_BASE_URL>/v1/messages` without the prompt-cache marker and without structured output; instead the user prompt ends with an instruction to answer with only JSON matching the schema. Every reply is parsed and validated in code either way. With prices, cache tokens a compat endpoint reports are billed at the input price, so the cap never counts them as cheaper. With neither price the compat profile is flat-rate: nothing is counted in dollars, the run report gives the tokens (as the endpoint reports them, cache included) and the requests, and the request cap is the only bound on a run. Both profiles pin their host in code (`sdkOptions` in `src/llm-client.mjs`): the anthropic profile always sends to `https://api.anthropic.com`, the compat profile to `I18N_LLM_BASE_URL`, and both ignore the ambient `ANTHROPIC_BASE_URL`, `ANTHROPIC_API_KEY` and `ANTHROPIC_AUTH_TOKEN` (a shell set up for Claude Code with another provider cannot redirect the key). Base URL and prices are refused with the anthropic profile, so none of these variables can send the Anthropic key to another host or change what a request costs.

Anthropic:

```bash
I18N_LLM_API_KEY=... I18N_MAX_USD_PER_RUN=5 node src/cli.mjs translate --collect /tmp/collect.json
```

A third-party provider with a subscription-plan key, using the Anthropic-compatible base URL and model name from the provider's documentation (the values below are placeholders). No prices and no `I18N_MAX_USD_PER_RUN`: this is flat-rate mode, bounded by `I18N_MAX_REQUESTS_PER_RUN` (here 3, for the first small run):

```bash
I18N_LLM_PROFILE=compat \
I18N_LLM_BASE_URL=https://llm.example.com/anthropic \
I18N_MODEL=example-model \
I18N_LLM_API_KEY=... I18N_MAX_REQUESTS_PER_RUN=3 \
node src/cli.mjs translate --collect /tmp/collect.json --langs ja --batch-size 5
```

For the full seed, first run the dry run with the same variables and the languages and batch size you will use (`node src/cli.mjs translate --collect /tmp/collect.json --dry-run` for the workflow's all three languages and batches of 40), and read N from its line `requests: … (N total, batch size …, first attempts only)`. N counts first attempts only, and each batch may be retried once, so a run can make up to 2×N requests. Set `I18N_MAX_REQUESTS_PER_RUN` comfortably above that, for example 2×N plus a margin. A lower value stops the run early with a partial catalog (a draft PR); the rest is asked for by a later run.

With a standard pay-per-token key, set both prices and `I18N_MAX_USD_PER_RUN` as well (priced mode, like Anthropic): `I18N_PRICE_INPUT_PER_MTOK` and `I18N_PRICE_OUTPUT_PER_MTOK` from the provider's pricing page for the model you use, in US dollars: convert a price in another currency and round **up** (at most 4 decimals), so the cap errs on the safe side. Exactly one price is refused.

**Subscription plan (flat rate).** Dollar figures do not apply: the dry run and the run report give tokens and requests and say `cost: not tracked (flat-rate plan)`, and the dollar figures elsewhere in this README are for priced mode and Anthropic only. What is **unverified**: the plan's own quota and its time windows (how much a window allows, and how the endpoint answers once it is used up: an HTTP error stops the run like any failed request, with exit 1 and the halt issue, keeping what was translated), and whether scripted use of a subscription-plan key (a workflow, a script) is permitted at all: check the provider's terms before using one here. The SDK may retry a request up to 2 times by itself ([Hidden retries](#before-you-seed)), so one counted request can be up to 3 HTTP requests against the plan's quota.

For the workflow, set the same names as repository variables, except the three environment secrets `I18N_LLM_API_KEY`, `I18N_LLM_BASE_URL` and `I18N_MODEL` ([step 3](#3-the-environment-i18n-sync-and-its-secrets)). Check the values with a local `--dry-run` first (it does not parse `I18N_MAX_REQUESTS_PER_RUN`). The preflight checks the key and that at least one cap (`I18N_MAX_USD_PER_RUN` or `I18N_MAX_REQUESTS_PER_RUN`) is set and well-formed, not these variables nor which cap the profile needs: a wrong one fails the translate step with a configuration error (the CLI's exit 2), before any request, so the run is red, spends nothing and does **not** open the halt issue ([The halt marker](#the-halt-marker)). The translate step's log names the variable and says what to set; fix it and the next run goes on.

What is **unverified** for a compat provider until you try it:

- **Key type.** A provider may sell a subscription plan and standard pay-per-token API access, with separate keys. Whether scripted use of a subscription-plan key (a workflow, a script) is permitted depends on the provider's terms: check them before using one here. A pay-per-token key is billed at the provider's prices: set them (priced mode) so the spend cap counts them; with a subscription-plan key leave them unset (flat rate).
- **Structured output.** Whether the endpoint honors a JSON-only instruction as reliably as Anthropic's structured outputs is unverified. A reply that is not the expected JSON fails its batch (`bad-json`) and is retried once, so the cost of a mismatch is bounded by the caps.
- **Content filter and refusals.** These are UI strings of a penetration-testing product. Whether the provider's content filter refuses some of them, and how a refusal or a filtered reply comes back (an HTTP error stops the run; an empty or non-JSON reply fails the batch), is unverified.
- **Key and base URL.** A provider may give a subscription-plan key and a pay-per-token key different base URLs: use the one its documentation gives for your key.
- **Usage and billing.** The spend cap (priced mode) trusts the token counts in the response's `usage`, and the flat-rate report shows them as they come. A response without `usage` stops the run. Whether the provider's counts match its bill is unverified.

The first real run with a new provider is a small local batch, as in the example above: `--langs ja --batch-size 5`, `I18N_MAX_REQUESTS_PER_RUN` of about 3 and, in priced mode, a spend cap of a few cents. Look at the output and the catalog diff before the full seed.

## Build-time touchpoints

A locale build is made from a disposable copy of `web/` whose sources are rewritten. Besides the rewritten strings, `applyTouchpoints(webCopyDir, locale)` in `tools/src/touchpoints.mjs` makes the few edits the copy needs in `src/app/layout.tsx`: `lang="en"` becomes `lang="<locale>"`, and `<LanguageSwitcher />` is added right after `<Toaster />`, with its import (zh gets the switcher too). The new web files it relies on are `web/src/components/language-switcher.tsx` (a native `<select>` floating bottom-right, clear of the sidebar; choosing a language sets the `pojun_lang` cookie and reloads), `web/src/components/i18n-tagged.tsx` (`<Tagged>`, which renders the `{n}` / `<n>…</n>` text the rewriter emits) and `web/src/lib/i18n/parse-tagged.ts` (its parser).

Each anchor must occur exactly once; otherwise it throws `TouchpointAnchorError` naming the file, the anchor and the count, so an upstream change to `layout.tsx` stops the build instead of shipping a copy with no switcher. Running it twice is safe: it reads the state from the file and does not write when the edits are already there. `tools/test/touchpoints.test.mjs` also runs it on the real `web/src/app/layout.tsx`, so that drift is caught by `npm test`.

`applyBuildIdPin(webCopyDir, id)` adds `generateBuildId: async () => "<id>",` right after `reactCompiler: true,` in the copy's `next.config.mjs` (same anchor rules). The build passes `i18n-<locale>-<16 hex of sha256>` over the locale, the copy's `src/` after the rewrite, `package-lock.json` and the original config: the same input always gives the same id (Next's default id is random), and any change gives a new one, so `_next/static/<id>/` is never stale under the server's immutable cache.

`applyBrandName(webCopyDir, locale)` sets the sidebar brand. `APP_CONFIG.name` in the copy's `src/config/app-config.ts` is `name: "破军",`; the en, ja and ko builds show `Pojun` instead and zh keeps `破军` (the file is not even read for zh). The catalog cannot reach it (`name` is not a display prop), hence a touchpoint. The brand per locale is the fixed `BRAND` constant in `tools/src/touchpoints.mjs`: change it there, there is no config file or flag. It follows the same anchor rule as the layout: `name: "破军",` must occur exactly once, so an upstream change to that line stops the build with a `TouchpointAnchorError` (and `npm test` runs it on the real `web/src/config/app-config.ts`, so the sync PR fails first); it reads the state from the file, so running it twice is safe.

## Locale builds

```bash
cd i18n/tools
node src/cli.mjs build-locales --web ../../web --out /tmp/pojun-dist --locales zh,en,ja,ko
```

`--web`, `--out` and `--locales` are required; `--catalog` and `--glossary` default as for `translate`; `--keep-work` keeps the work dir. It needs `web/node_modules` (`cd web && npm ci`). It refuses to start when `--out` is `web/` or inside it (`web/out` included), when `web/` is inside `<out>/<locale>` of a requested locale, or when `web/` has a symlink outside `node_modules`, `.next` and `out`; `next build` gets the environment without `I18N_LLM_API_KEY`, `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `ANTHROPIC_BASE_URL`, `GITHUB_TOKEN` and `GH_TOKEN`. The real `web/` is never written: one temp work dir holds a copy whose `node_modules` is an APFS clone (macOS) or hard links (Linux), never a symlink, which Turbopack refuses. Per locale, in order: the copy is restored from a pristine snapshot, its `src/**/*.{ts,tsx}` are rewritten (not zh; the same files `collect` reads), the touchpoints and the build-id pin are applied, `NEXT_EXPORT=1 npx --no-install next build` runs in the copy (it type-checks too: a type error fails it), the export must pass the brand-neutral check of `ci.yml`, and it replaces `<out>/<locale>`. With two or more locales, every path under `_next/static/` that several locale dirs share must have identical bytes, because the server serves those paths for every locale without `Vary`. It prints, per locale, the rewrite tally (`rewritten`, `glossaryDeviations`, and the `unrewritten` sites by reason) and how many source files changed.

`npm run test:real` runs real builds (minutes; outputs under `$I18N_REAL_OUT`, default the OS temp dir): zh,en with the real catalog, and all four locales with a synthetic catalog that rewrites every candidate site.

## Installer build

`install.sh` carries its own user-facing strings, found by a second extractor (`extract/shell.mjs`) rather than the AST walk `collect` runs over `web/src`: bash has no practical JS parser, so this one is a line-and-statement scanner, default-deny like `collect.mjs` (anything it cannot confidently classify is reported as a skip, never silently dropped or guessed at). A unit is either a call-site (the first quoted argument of `info`/`ok`/`warn`/`die`/`echo`/`printf`, unless the statement redirects its output to a file) or a heredoc-body line (each Han-containing line of an unquoted-delimiter heredoc whose output is not redirected to a file; a quoted-delimiter or file-redirected heredoc is reported line-by-line as skips instead). A unit's key is built by scanning its text left to right for shell syntax (variable expansion, one-level command substitution, escapes, and for `printf` also `\n`/`\t`/conversions), turning each into a positional `{i}` placeholder; see `extract/shell.mjs`'s file comment for the exact placeholder priority and the skip reasons (`shell-file-output`, `shell-unsupported`).

`collect --install-sh <file>` is optional; when given, `collect` also runs this extractor over that file and folds its candidates and skips into the same `candidates`/`skipped` arrays written to `--out` (installer candidates carry `file: "install.sh"`, unprefixed, unlike the web candidates' ref-prefix from `translate`). It prints one extra summary line only when the flag is given: `installer: N candidate(s), M skipped`.

```bash
cd i18n/tools
node src/cli.mjs collect --root ../../web/src --out /tmp/collect.json --install-sh ../../install.sh
```

`build-installer` packs a language-selecting `install.sh`: zh verbatim, en/ja/ko rewritten from the catalog, each self-checked (`bash -n`, a structural re-extraction, and a byte-exact round-trip through the packed format, for all four locales), then all four packed behind a runtime chooser into one file. `--lang=zh|en|ja|ko` on the packed script overrides detection and skips any prompt (any other value exits 2). Otherwise the chooser reads the first of `LC_ALL`, `LC_MESSAGES` and `LANG` that is set (defaulting to `en` when none of them name zh/ja/ko) and offers that as the default of an interactive prompt (shown in all four languages, read from `/dev/tty` with a 60s timeout); `-y`/`--yes`, or no usable controlling terminal, skips the prompt and uses that detected default outright.

```bash
cd i18n/tools
node src/cli.mjs build-installer --install-sh ../../install.sh --out /tmp/install.sh
```

`--install-sh` and `--out` are required; `--catalog` and `--glossary` default as for `translate`. `--require-translations` (the release workflow passes it) fails the build, writing nothing, when en, ja or ko has no installer string translated at all. It prints the same per-language rewrite tally shape as `build-locales` (`rewritten`, `glossaryDeviations`, and the `unrewritten` sites by reason), then `wrote <out> (<bytes> bytes)`.

`install.sh`'s ~240 existing message lines are a one-time backlog outside the ordinary per-tag sync; seed them once, locally, following [Before you seed](#before-you-seed) (with `--install-sh ../../install.sh` added to its `collect` step), with `I18N_MAX_REQUESTS_PER_RUN` raised for that one run.

**Seed the installer's translations before this feature reaches `main`.** `i18n-sync` runs every 30 minutes and collects with `--install-sh`, so its very next run would find the whole backlog untranslated and try to absorb it into its ordinary `translate` step, under the workflow's request and spend caps: partial, draft PRs, and an installer smoke-test gate that stays red (the en, ja and ko help is still the Chinese copy) until someone seeds it properly. **Never cut a release tag before the installer is seeded either.** The release's `build-installer --require-translations` refuses to build an installer with no en, ja or ko string translated, so such a release fails instead of shipping a language chooser that runs the Chinese copy for every language; that guard is the backstop, not the plan.

## Upstream references

A few upstream files name the upstream repository: `install.sh` (the release it downloads, and the `killwxapkg` asset), `build.sh`, `docker-compose.yml`, `.env.example`, `README.md` and `hosttools/hosttools.go` (a run-time download). After every sync they are pointed at the fork:

```bash
cd i18n/tools
node src/cli.mjs apply-patches --root ../.. --repo shidevil/Pojun-English
node src/cli.mjs verify-refs --root ../..
```

The list is `PATCHES` in `tools/patches/index.mjs`. `--repo` is `owner/name` (letters, digits, `_`, `.`, `-` only, because it is written into a shell script and a Go string); the image becomes `ghcr.io/<owner lowercased>/pojun-english`, and `build.sh` gets `-X github.com/chu0119/pojun/selfupdate.Repo=${POJUN_UPDATE_REPO:-<repo>}` inside each `-ldflags` string, so a build can still override the default with `POJUN_UPDATE_REPO`. `README.md` keeps its link to `chu0119/pojun-skill`.

It is safe to run again: a patch whose result is already in the file is reported as `already applied` and nothing is written. Anything else that is not exactly the expected state (an anchor that moved or occurs a different number of times, a half-patched file such as one `-ldflags` line patched by hand or a new unpatched one) stops with a `PatchAnchorError` naming the file, the anchor and the counts found and expected. Every file is checked before the first one is written, so a failure leaves the tree as it was. An upstream change that moves an anchor is therefore a failing `npm test` too: `tools/test/patches.test.mjs` runs the patches on copies of the real files (starting from upstream text even when the repository's own copies are already patched).

`apply-patches` ends with the same check as `verify-refs`, so it exits 1 if a reference is left after patching (the patches stay applied). `verify-refs` lists every `file:line: text` that names `chu0119/`, in any letter case, in the six files; it accepts only `chu0119/pojun-skill` and the Go module path `github.com/chu0119/pojun/` (not as part of a URL). Exit codes: 2 for a usage mistake, including an invalid `--repo`; 1 for anything else.

## Upstream sync

```bash
cd i18n/tools
node src/cli.mjs sync --repo-dir ../.. --upstream-url https://github.com/chu0119/Pojun.git --bot-author "pojun-i18n-bot <bot@example.com>"
node src/cli.mjs lock-human-edits --repo-dir ../.. --base main --branch sync/upstream --bot-author "pojun-i18n-bot <bot@example.com>"
node src/cli.mjs report --tag v0.4.131 --catalog ../catalog.jsonl --base-catalog /tmp/base.jsonl --collect /tmp/collect.json --out /tmp/body.md --gate-file /tmp/gate.json --size-delta "+1.2 MB"
```

`sync` (`tools/src/sync.mjs`) lists the upstream's tags and takes the newest `vX.Y.Z`. If that is not newer than the last synced tag (the newest `UPSTREAM` on `main`, `sync/upstream` and `origin/sync/upstream`), it is a noop and changes nothing. Otherwise it fetches only that tag, with `--no-tags`, into `refs/upstream/<tag>` (never `refs/tags`: our release fires on any `v*` tag), checks out `sync/upstream` (the local branch, else `origin`'s, else a new one from `main`), merges `main` into it when the branch is behind, then merges the tag and records it in `UPSTREAM` in the same bot-authored commit. It prints one line of JSON: `{"status":"noop"}`, `{"status":"ready","tag":…,"branch":"sync/upstream"}` or `{"status":"conflict","tag":…}` (the merge was aborted and the tree is clean; no model resolves conflicts). All three exit 0. Anything else exits 1: a dirty tracked tree, a shallow clone, a missing or corrupt `UPSTREAM`, an upstream with no `vX.Y.Z` tag, a local `sync/upstream` that diverged from `origin`'s, or a merge that failed without a conflict (unrelated histories, for example). It never pushes, resets, forces or deletes, so a reviewer's commit on `sync/upstream` is never lost. Its merges and commits run with git hooks disabled (`-c core.hooksPath=/dev/null`), so a developer's global hooks can neither block nor alter a bot commit; if a commit still fails, the merge is aborted (or `UPSTREAM` restored) before the error, so the next run is not refused. Fetch `origin` with full history first (`fetch-depth: 0`); a local `--upstream-url` path is relative to `--repo-dir`.

`lock-human-edits` locks the catalog rows whose `en`, `ja` or `ko` text was changed on `--branch` since `--base` by a commit whose author e-mail is not the bot's (compared case-insensitively; the name does not matter). Merge commits are not examined, so an edit made while resolving a merge conflict is not seen. `--catalog` defaults to `<repo-dir>/i18n/catalog.jsonl`; keys no longer in it are skipped. It prints counts, not keys.

`report` writes the PR body: gate results (with a do-not-merge banner when one failed, or `gate: not run` without `--gate-file`, a JSON array of `{"name", "ok"}`), the keys that still render Chinese per language, skipped counts by reason, new keys used in more than one file, the size delta, and the new rows. Every value from a file or argument is shown in a code span, cut at 200 characters, with token-like secrets redacted. The body is budgeted in UTF-8 bytes: at most 60000 (`BODY_LIMIT`). `scripts/pr-publish.sh` refuses a body over 65000 bytes, GitHub's own limit is 65536 characters, and a CJK character is 3 bytes. Each list section has a byte budget (`SECTION_BYTES`) as well as a row cap, so one long list cannot push another out of the body. The new-rows table comes last and gets what is left. A list cut by either limit says how many rows it left out. The catalog section also counts the removed rows, which are the stale rows `translate` pruned. `--translation-complete false` opens the body with a banner saying that the translation is incomplete and the PR is a draft. Glossary hits (spec 7.5.6) are not listed yet.

## Workflows

- `.github/workflows/i18n-ci.yml` runs `npm test` here (after `npm ci` in `web/`, whose `react` the switcher tests load) on pull requests and pushes to `main` that touch `i18n/**`, `web/src/**`, the web config and lockfile, the six patched files or `.github/workflows/**`. Those paths are every real file the suite reads, so a sync PR that moves an anchor fails here; `test/workflows.test.mjs` checks the list.
- `.github/workflows/i18n-release.yml` runs when a push to `main` changes `i18n/UPSTREAM` (a merged sync PR). Its job declares the environment `i18n-sync`, which holds `I18N_BOT_TOKEN` (see the [Operator guide](#operator-guide)).
  - It reads the tag, which must be `vX.Y.Z`; anything else fails the job.
  - It releases only a version **change**. It skips, and stays green, when the push has no previous commit, when the previous commit had no `i18n/UPSTREAM`, or when the value is unchanged. It fails when the new value is not newer than the old one.
  - It refuses (fails) when `build.sh` at that commit lacks the apply-patches edits (`selfupdate.Repo=`). Otherwise the release would fail at the probe and burn the version.
  - It does nothing if the tag is already on `origin`. Otherwise it pushes an annotated tag of the same name at that commit.
  - It pushes with the `I18N_BOT_TOKEN` secret, because a tag pushed with the default token starts no workflow. The checkout needs no secret and persists nothing. The token is required only once the push is known to be a release, right before `ls-remote` and the push, and it reaches git as an auth header in the environment. So a push that is not a release stays green without it. It runs git and grep only, never repository code.

  Merging the branch that introduces `i18n/UPSTREAM` is deliberately **not** a release. The first localized release is the first sync PR that changes the file. That merge still runs this workflow, and its job names the environment `i18n-sync`. A job that names an environment that does not exist creates it, with no deployment-branch rule, so finish setup steps 2 to 7 of the [Operator guide](#operator-guide) before merging this branch.
- `.github/workflows/localized-release.yml` replaces upstream's `release.yml`, which stays in the tree but is disabled in this repository, like upstream's `ci.yml` and `macos-install-smoke.yml` (Operator guide, step 5). On a `v*` tag, a guard job refuses the tag unless it is `vX.Y.Z`, equals `i18n/UPSTREAM` at the tagged commit and that commit is on `main`. Then: `build-locales` for zh,en,ja,ko into `server/webui/dist`; the embedded-dist smoke test (`go test -tags embedui ./server/ -run TestWebuiEmbeddedDistSmoke`); `build.sh` with `POJUN_UPDATE_REPO` = this repository; a probe build with a run-unique `POJUN_UPDATE_REPO` that must appear in the probe binary and not in the release one (`-trimpath` hides `-ldflags` from `go version -m`); the KillWxapkg asset; the Release with notes naming this repository; and the image `ghcr.io/<owner, lower-cased>/pojun-english`. The probe fails until a sync has merged the patched `build.sh`. Every job is `contents: read` except `release` (`contents: write`) and `docker` (`packages: write`), and no checkout persists its credentials. No Actions cache is restored or saved (Go, npm, docker): the sync gate runs upstream code on `main`'s cache scope, so a release never builds from a cache.

  Retrying a failed release is in the [Operator guide](#retrying-a-failed-release).

`upstream-release-yml.sha256` is the `sha256sum` line of upstream's `release.yml`. When a sync changes that file, `i18n-ci` fails until someone has compared the change with `localized-release.yml` and updated the line (`sha256sum .github/workflows/release.yml > i18n/upstream-release-yml.sha256`).

- `.github/workflows/i18n-sync.yml` runs every 30 minutes and on demand, one run at a time. It merges the newest upstream release into `sync/upstream`, translates, runs the gates and opens or refreshes the sync PR. The merged tree holds code that upstream controls, which must never run where a secret or a write token exists, so the work is split into six jobs: `secret-scope`, `sync`, `gate`, `publish`, `conflict` and `halt-marker`.
  - **`secret-scope`** (no environment, no permissions, no checkout) fails the run when either sync secret is also visible as a repository or organization secret.
  - **`sync`** (environment `i18n-sync`; `contents: read`, plus `actions: read` and `issues: read` for the checks) runs only git, the CLI in `tools/` and the checks in `scripts/`, from `main`.
    - The preflight fails the run when a secret or variable below is missing or invalid, or when any of upstream's `release.yml`, `ci.yml` and `macos-install-smoke.yml` is not `disabled_manually`.
    - `scripts/check-environment.sh` fails the run unless the environment `i18n-sync` admits exactly one deployment branch, `main`. An API error also fails: the check never assumes.
    - `scripts/halt-check.sh` refuses every **scheduled** run while an issue labeled `i18n-sync-halted` is open (see `halt-marker`). A manual run (Actions > i18n-sync > Run workflow) is never refused. An API error also refuses.
    - Then: `sync`. When it reports `ready`, the job refuses a branch whose `i18n/tools` or `i18n/scripts` differ from `main`, because the next steps run those files with the API key.
    - Next, `scripts/workflow-guard.sh` refuses the merged tree when a file under `.github/workflows/` is not on the allowlist `upstream-workflows.txt` (read from `main`, never from the merged tree), or when the merge changed one of our four workflows or the allowlist. Such a file would run on the push of `sync/upstream` and on its PR before anyone reviewed it. The refusal fails the job before anything is pushed or translated, and the `conflict` job opens an issue naming the files.
    - Then `apply-patches` and `verify-refs` (a bot commit if anything changed), the `release.yml` fingerprint, `lock-human-edits`, `collect` (an empty scan fails), `translate` (which also prunes stale rows) and a bot commit of the catalog. The output `translation_complete` is `true` only when `translate` wrote `{"complete": true}` to its status file.
    - `I18N_LLM_API_KEY` is in the env of the translate step only, with the [LLM provider](#llm-provider) variables.
    - It hands over a `git bundle` of `origin/main..sync/upstream` with `collect.json`, both catalogs and `sync-result.json`, as the artifact `i18n-sync-handover` (kept 3 days). Its outputs record the branch tip and the sha256 of the bundle, both catalogs and `collect.json`.
  - **`gate`** (`contents: read`, no secret) checks the bundle out and runs the upstream code:
    - `go build`, `go vet` and `go test -p 1` with `ci.yml`'s PostgreSQL service;
    - in `web/`: `npm ci`, `tsc --noEmit` (after `next typegen`, which writes the git-ignored `next-env.d.ts` it needs) and `npm test`;
    - this directory's tests;
    - `build-locales` for zh,en,ja,ko into `server/webui/dist`;
    - the embedded-dist smoke test, and the self-update probe (`scripts/probe-selfupdate.sh`: two `build.sh` builds, so a broken embed or an unpatched `build.sh` shows on the PR instead of after a version is burned).

    Every gate runs even when an earlier one fails. `scripts/gate-record.sh` writes `gate.json`, where only a `success` outcome is ok (a skipped gate is not), plus the per-locale sizes. A red gate does not fail the job.
  - **`publish`** (environment `i18n-sync`) is the only job of this workflow with `I18N_BOT_TOKEN`. From a checkout of `main` it first runs `scripts/verify-handover.sh`, which fails unless the fetched tip and the four files match the sync job's outputs. The gate runs upstream code next to an artifact upload and may be able to replace the artifact, but it cannot write another job's outputs. Then it runs the `report` CLI on the handed-over data, then `scripts/pr-publish.sh`:
    - It checks the tag, `gate.json` and the body size (at most 65000 bytes) before anything changes.
    - It pushes the bundle's tip as a plain fast-forward. A rejected push fails loud: someone pushed to `sync/upstream` meanwhile, and the next run merges on top of their commit.
    - It creates the one PR `i18n: sync upstream <tag>` or edits it in place. The PR is a draft while any gate entry is not ok, or when the translation is incomplete (`translation_complete` is not `true`: the run stopped at the spend cap or the request cap, or some entries were rejected twice; the body's banner says so). It carries the label `release-workflow-changed` while the fingerprint differs.
    - The token reaches git only as an auth header in the environment, never in argv or a file.
  - **`halt-marker`** (no environment; the default token, `issues: write` only) runs after every run and keeps one issue in step with it, through `scripts/halt-marker.sh`:
    - When `publish` succeeded, it closes every open `i18n-sync-halted` issue.
    - When `translate` ran and nothing was published, it opens or refreshes in place the issue `i18n-sync halted: <tag>`. Money was spent, and the next run would start from the same `sync/upstream` tip and pay again. A configuration error of `translate` (its exit 2: a provider variable, the key or a cap is missing or invalid) is refused before any request and does not count as a run of `translate`: the run is red and no halt issue opens.
    - Otherwise (a noop, a conflict, a failure before translate) it does nothing. A red gate does not halt: publish still opens a draft PR.

    The halt neither decays nor depends on the run history, so neither refused nor cancelled runs can hide it. How to clear it: [Operator guide](#the-halt-marker).

    **Limits:** the halt guards against an accidental spend loop, not against a hostile upstream. A token from an upstream-controlled workflow run with `issues: write` can close the issue, and one with `actions: write` can dispatch a run that skips the check. Each run is still capped by `I18N_MAX_USD_PER_RUN`, or by `I18N_MAX_REQUESTS_PER_RUN` for a flat-rate plan.
  - **`conflict`** (the default token, `issues: write` only) runs `scripts/conflict-issue.sh`. It opens, or refreshes in place, the issue `i18n: upstream <tag> needs a manual merge` (label `needs-manual-merge`), whose commands merge the tag by hand without touching `i18n/UPSTREAM`. The next run then records the tag and goes on. A hand-edited `UPSTREAM` would make every later run a noop until the next upstream release.
    - When `workflow-guard.sh` refused the merged tree, the job opens instead the issue `i18n: upstream <tag> changes workflow files` (same label). It names the offending paths, with unusual characters shown as `?`, at most 20 per list, and says what to do. To allow a workflow, review it, add its file name to `upstream-workflows.txt` on `main`, and start a run by hand; then disable it once it appears in Actions, unless you accept that its future versions run unreviewed (step 5). To keep it from running, merge the tag by hand and delete the file in the merge. Until then every run fails (red) at the guard and refreshes the issue. Nothing is pushed or translated.
    - Both issues' hand-merge commands end with `(set -o pipefail; git show origin/main:i18n/scripts/workflow-guard.sh | bash) && git push origin sync/upstream`: `main`'s copy of `scripts/workflow-guard.sh` (a merged tag cannot replace it), and the push only if it passes, printing `Workflow files: all on …`. Run it from the repository root (the guard refuses anywhere else); it needs git and jq, and `origin/main` fetched. `pipefail` keeps a failing `git show` from looking like a pass. A hand merge is otherwise a way to push an unreviewed workflow, and a hostile upstream can pair a conflict with a new one.

  The repository settings these jobs rely on, and what to do when a run stops, are in the [Operator guide](#operator-guide).

## Operator guide

Everything a repository admin does by hand, in order. Steps 1 to 7 are one-time setup: do all of them before the first run, and do steps 2 to 7 **before merging this branch into `main`**. That merge starts `i18n-release.yml`, whose job names the environment `i18n-sync`: GitHub creates a missing environment with no deployment-branch rule. It also starts the 30-minute schedule of `i18n-sync.yml`. Several are checked by the workflows on every run (named below), which then fail with an `::error::` line saying what is missing. Where this guide names a GitHub setting it cannot confirm from GitHub's documentation, it says "check in the settings UI": the label there may differ.

### 1. Make the repository public

The sync job reads `origin` without credentials.

### 2. Repository variables

Repository variables (variables, not secrets):

- `I18N_UPSTREAM_URL`: the upstream as `https://github.com/<owner>/<name>.git`.
- A run cap:
  - `I18N_MAX_USD_PER_RUN`: the spend cap per run in US dollars, a positive number such as `5`. Required for Anthropic and for the compat profile with prices.
  - `I18N_MAX_REQUESTS_PER_RUN`: the request cap per run, a positive whole number. Required for a flat-rate plan (the compat profile with no prices), which refuses `I18N_MAX_USD_PER_RUN`; optional otherwise.

The preflight of every run fails when `I18N_UPSTREAM_URL` is missing or malformed, when neither cap is set, or when a set cap is malformed. Which cap the profile needs is checked by the translate step. The optional provider variables (`I18N_LLM_PROFILE` and the two prices) are in [LLM provider](#llm-provider), and so are the base URL and the model, which are environment secrets ([step 3](#3-the-environment-i18n-sync-and-its-secrets)); leave them all unset for Anthropic. They reach the translate step only (the two caps reach the preflight too), which refuses a wrong combination before any request: that run fails, spends nothing and opens no halt issue.

### 3. The environment `i18n-sync` and its secrets

Create the environment `i18n-sync` (Settings > Environments):

- Under Deployment branches and tags, choose Selected branches and tags, with exactly one rule: the branch `main`. `scripts/check-environment.sh` fails every run unless the environment admits exactly `main`.
- Add two **environment** secrets: `I18N_LLM_API_KEY` (the LLM provider's key, see [LLM provider](#llm-provider)) and `I18N_BOT_TOKEN` (step 4). For the compat profile, also add `I18N_LLM_BASE_URL` and `I18N_MODEL` here as environment secrets ([LLM provider](#llm-provider)); for Anthropic, leave them out. A secret named `ANTHROPIC_API_KEY` is no longer read: delete it.
- Do **not** also create a repository or organization secret named `I18N_LLM_API_KEY` or `I18N_BOT_TOKEN`. The job `secret-scope`, which declares no environment, fails the run when either is visible there. Keep the base URL and the model out of repository secrets too: `secret-scope` does not check them, and a repository secret reaches upstream-controlled runs (below).

Why: a push to `sync/upstream` and its PR run the workflow files on that branch, which upstream controls. Those runs are not on `main`, so they cannot enter the environment and never see the environment's secrets. A repository secret would reach them.

Other repository secrets are visible to those runs too. The ones this repository may have are `DOCKERHUB_USERNAME` / `DOCKERHUB_TOKEN`, which `localized-release.yml` uses to push the image to Docker Hub as well as GHCR. **Recommended: delete them** and publish to GHCR only, unless Docker Hub is required. If it is, keep them as repository secrets and accept that upstream-controlled runs can read them. Moving them into an environment does not work: the jobs `docker-cred-check` and `docker` declare no environment, so they would see empty values, and Docker Hub publishing would be skipped with only a warning.

### 4. The token `I18N_BOT_TOKEN`

The token pushes `sync/upstream` (which carries upstream's workflow files), pushes release tags, opens and edits the sync PR, and manages its labels. The sync PR is authored by the token's account, GitHub does not let the author of a PR approve it, and step 7 requires an approving human review. Which kind of token works depends on whose account it is. A fine-grained token is limited to resources owned by one user or organization and cannot contribute to a repository where its user is only a collaborator (confirm this in the token settings UI). Choose one:

- **A separate bot account** (added as a collaborator with write access), so that you can approve its PRs. On a repository owned by a personal account, this needs a **classic** personal access token with the scopes `repo` and `workflow`. `repo` is broad: it grants full access to every repository the bot account can reach, so give the bot account access to this repository only. `workflow` is needed to push changes to workflow files. Alternatively, move the repository into an organization, where a fine-grained token can be scoped to it.
- **The owner's own fine-grained token** for this repository, with Contents, Pull requests and Issues read/write, plus Workflows. The PRs are then yours, and you cannot approve them: let the human admin bypass the `main` ruleset for pull requests only (check the bypass options in the settings UI). Right before merging with the bypass, check that the PR's head commit is the one you reviewed: a push to `sync/upstream` can land between review and merge.

Never put GitHub Actions or the GitHub Actions app on a bypass list.

### 5. Disable upstream's three workflows

```bash
for wf in release.yml ci.yml macos-install-smoke.yml; do
  gh workflow disable "$wf" --repo <owner>/<name>                              # or Actions > <workflow> > Disable workflow
  gh api "repos/<owner>/<name>/actions/workflows/$wf" --jq .state             # must print disabled_manually
done
```

Upstream's `release.yml`, `ci.yml` and `macos-install-smoke.yml` stay in the tree (every sync brings them back). An enabled one runs on the push of `sync/upstream` and on the sync PR, with whatever `permissions:` upstream wrote into it, before anyone reviews the change (step 7, "Release and package poisoning"). `release.yml` would also race `localized-release.yml` on every `v*` tag and publish a second Release. A disabled workflow does not run, whatever its content, so upstream may keep editing them. After a sync brings an edited one, confirm in the Actions UI that it still shows as disabled. The sync preflight fails every run unless all three are `disabled_manually`.

The trade-off: upstream's own CI no longer runs, on sync PRs or on `main`. The sync `gate` job (Go build, vet and tests, the web checks, the locale exports, the embedded-dist smoke test and the self-update probe) and `i18n-ci.yml` (this directory's tests) cover the builds and tests that matter here.

`upstream-workflows.txt` names every file allowed under `.github/workflows/`: these three and our four (`i18n-ci.yml`, `i18n-release.yml`, `i18n-sync.yml`, `localized-release.yml`). The sync job reads it from `main`. A file that is not on it stops the sync before anything is pushed, and so does a merge that changes our four or the list; the issue `i18n: upstream <tag> changes workflow files` says what to do. Add a name only after reading that workflow. A workflow you add on `main` must be added to the list too, or every sync stops (`tools/test/workflows.test.mjs` checks that every file of the directory is on the list).

The allowlist trusts a name, not content. Unless you accept that every future upstream version of this file runs before review, disable it (`gh workflow disable <file>`) once it appears in Actions after its first run, and confirm it shows `disabled_manually`. The preflight checks only upstream's three workflows, so nothing else notices an allowlisted one left enabled.

A file under `.github/workflows/` that is not a workflow (a README, a helper script) or sits in a subdirectory can never be on the allowlist: the list takes only `name.yml` / `name.yaml`. Each upstream release that adds one needs a hand merge that deletes it (the workflow-change issue says how), and each later upstream edit of it then arrives as a modify/delete merge conflict: delete it again, and run the guard before pushing.

### 6. Settings > Actions > General

- **"Allow GitHub Actions to create and approve pull requests" left off.** Otherwise a workflow token could supply the approving review itself.
- Workflow permissions: "Read repository contents and packages permissions". This is recommended, but it is only a default, not a protection: an upstream workflow's own `permissions:` overrides it (only fork PRs are capped at read).

### 7. Rulesets on `main` and on the `v*` tags

**Required: keep upstream-controlled workflow runs away from `main`.** The workflow cannot do this itself, and no single setting is enough on its own. The workflow files on `sync/upstream` are upstream's, and they run on its pushes and its PR.

**The attack:** a workflow there that declares `contents: write` and `pull-requests: write` pushes a change to `i18n/scripts/` or `i18n/tools/` onto `sync/upstream`, then merges the open sync PR through the API. Its tools would then be on `main`. The tools guard compares with `main` and would see nothing, so the next sync would run them with `I18N_LLM_API_KEY`, and `publish` would run them with `I18N_BOT_TOKEN`.

**Release and package poisoning:** an enabled workflow that upstream controls, declaring `contents: write`, could create or overwrite a GitHub Release or create a `v*` tag; one declaring `packages: write` could push the GHCR image. Either would happen on the push of `sync/upstream` or on its PR, before any human review, and the in-app update and `install.sh` (which follow `releases/latest`) would deliver it. Three layers stop it:

- Upstream's three workflows are disabled (step 5), so their content never runs. A workflow you allowlist runs unless you disable it too (step 5).
- `workflow-guard.sh` refuses a merged tree with any other workflow file (new or renamed) before anything is pushed, and the same for a change to ours. The issues' hand-merge commands run it too.
- The `v*` tag ruleset below, with the recommended creation restriction, keeps a workflow token from creating a `v*` tag. It stops only `v*` tags: `install.sh` and the in-app update follow `releases/latest`, the newest published Release whatever its tag, and a `contents: write` token can create a Release on another tag or upload assets to an existing one. Layers 1 and 2, which keep such a workflow from running at all, are what stop Release poisoning. Restricting creation of all tags would need the same bypass entry.

What is **not** covered: a push to `sync/upstream` by someone with write access is not checked by the guard unless they run it (the sync job and the issues' commands do; the review checklist below covers the rest). Re-enabling one of upstream's workflows by hand undoes the first layer, and so does an allowlisted workflow left enabled: each later upstream version of it runs before review. Repository secrets (`DOCKERHUB_*`, step 3) stay readable by any enabled workflow on that branch. None of these layers stops a release that a human approves and merges: the review is the last check.

A ruleset (or branch protection) on **`main`** with all of the following (check the exact rule names in the settings UI):

- Direct pushes blocked: changes only through pull requests. This stops a direct write to `main`.
- **At least 1 approving review** from a human required. This stops a workflow token from merging the sync PR on its own.
- Stale approvals dismissed when new commits are pushed. This stops pushing a change after a human approved the PR. This is the rule to use; do not rely on "require approval of the most recent push" instead.
- Force pushes blocked, and deletion blocked.
- **No bypass** for GitHub Actions or the GitHub Actions app. Otherwise a workflow token could skip every rule.

A ruleset on the tags **`v*`** that blocks force pushes and deletion. This is the baseline, and it is enough for the pipeline to work. Deleting a tag to retry a release (below) then needs this rule lifted for the moment, or an admin bypass.

**Recommended hardening (confirm each setting in the settings UI):** also restrict tag **creation** on `v*`, with the account that pushes release tags on the ruleset's bypass list. That is the bot account of step 4, or you (the admin) when you use your own token. Then a workflow's `GITHUB_TOKEN` cannot create a release tag. This **requires** the bypass entry: without it the rule also blocks `i18n-release.yml`'s own tag push with `I18N_BOT_TOKEN`, and no localized release is cut. Which bypass actors are offered (a user, a role, a team) depends on the account type; check in the settings UI. If you cannot put the pushing account on the bypass list, keep the baseline (no creation restriction), which remains valid. Never put GitHub Actions on the list.

**Optional hardening: immutable releases** (Settings > General, where offered; confirm in the settings UI). A published release can then no longer be deleted, and its tag can no longer be moved or deleted. The cost: you give up the "delete the tag and re-tag" way of [retrying a failed release](#retrying-a-failed-release) once a release is published. `localized-release` publishes directly, not as a draft, so a release that fails after publishing (the `docker` job, for example) can only be fixed by the next version.

### 8. The first run

- **Cost.** Every key without a translation is requested. Run the dry run on `main` first; expect the first run to cost about its estimate (an estimate from character counts, not a measurement), and set `I18N_MAX_USD_PER_RUN` with that in mind. For a flat-rate plan the estimate has no dollar figure: set `I18N_MAX_REQUESTS_PER_RUN` from its request count ([LLM provider](#llm-provider)):

  ```bash
  cd i18n/tools
  node src/cli.mjs collect --root ../../web/src --out /tmp/collect.json
  node src/cli.mjs translate --collect /tmp/collect.json --dry-run
  ```

  The estimate depends on the profile, the model and the prices. The figure from the pre-release dry run on upstream `v0.4.130` (about 3,400 keys per language, 258 requests, about $6.26) is for Anthropic's `claude-sonnet-5-5` list prices only; for another provider or model, run the same dry run with its variables set (above, [LLM provider](#llm-provider)) and read your own estimate. A flat-rate plan has no dollar estimate.

  A run that stops at the cap still succeeds and publishes the partial catalog, as a **draft** PR whose banner says the translation is incomplete; the PR lists what still renders Chinese. The rest is requested by the run for the next upstream release, because a second run for the same tag is a noop. See [Before you seed](#before-you-seed) for keeping the first run small.
- **Start the first run by hand** and watch it. The 30-minute schedule starts as soon as `i18n-sync.yml` is on `main`, that is, when this branch is merged. If you are not ready for the first run then, disable it right after the merge (`gh workflow disable i18n-sync.yml --repo <owner>/<name>`). Until upstream publishes a newer tag every run is a noop anyway (below), and the cap bounds any run. When ready, enable it (`gh workflow enable …`) and start it at once (Actions > i18n-sync > Run workflow).
- **No localized release before upstream moves.** `i18n/UPSTREAM` says `v0.4.130`. Until upstream publishes a newer `vX.Y.Z` tag, every run is a noop: no PR, no spend. Merging the branch that introduces `i18n/UPSTREAM` is deliberately not a release. The first localized release comes from merging the first sync PR that changes `i18n/UPSTREAM`.
- **`macos-install-smoke` is disabled (step 5), so it stays quiet.** Enabled, it would go red on the first sync PR, and not because of this pipeline. It runs on pushes and PRs that touch `install.sh`, and the sync PR carries the patched `install.sh`, which downloads from this repository. It installs the version pinned in that workflow, `POJUN_SMOKE_VERSION` (`v0.4.66` today), which this repository never released, because our releases start after `v0.4.130`.
- **Check the first localized release by eye**, in en, ja and ko and on a zh page. The language switcher floats bottom-right on every page, zh included (R54). Check that it covers nothing:
  - the chat page's model-profile row below the message composer;
  - a toast at its default position (trigger one, a save for example);
  - a zh page, which shows the switcher too.

### Before you seed

The first translation of the whole catalog is the expensive run. Keep it small first, and look at the result before paying for the rest:

- **Start small.** The workflow has no input for languages or batch size, so it always requests every missing string in all three languages, up to the caps. To keep a workflow run small, set the repository variable `I18N_MAX_REQUESTS_PER_RUN` to a few requests (for example `3`) and, in priced mode, `I18N_MAX_USD_PER_RUN` to a few cents (for example `0.05`). For the seeding itself, run the CLI locally on a branch, one language and small batches first, then open a PR with the catalog:

  ```bash
  cd i18n/tools
  node src/cli.mjs collect --root ../../web/src --out /tmp/collect.json
  node src/cli.mjs translate --collect /tmp/collect.json --langs ja --batch-size 5 --dry-run
  I18N_LLM_API_KEY=... I18N_MAX_USD_PER_RUN=0.05 I18N_MAX_REQUESTS_PER_RUN=3 node src/cli.mjs translate --collect /tmp/collect.json --langs ja --batch-size 5
  ```

  With the compat profile, set its variables too ([LLM provider](#llm-provider)); for a flat-rate plan leave out `I18N_MAX_USD_PER_RUN`.

  The first request may cost more than a very small spend cap: the cap is checked before each request, against the dearest one so far.
- **Safety refusals.** These are UI strings of a penetration-testing product. When the model refuses a request, every string of that batch fails (`refused`). The one retry sends the same set again, so a refusal can fail the whole batch twice. A refused request's input tokens are still billed, and our cap counts them, but the dry-run estimate cannot foresee refusals. After the small run, count the `failed:` lines that end in `refused` in the output. If there are many, smaller batches (`--batch-size`) limit what one refusal takes down.
- **Hidden retries.** The Anthropic SDK (both profiles use it) retries a failed request up to 2 times by itself. That is its default (`maxRetries`, `node_modules/@anthropic-ai/sdk/client.js`), and `tools/src/llm-client.mjs` does not change it. The cap sees only the usage of the response that finally arrives, so an attempt that timed out or failed is not counted. Whether such an attempt is billed is **unverified**. If it is, up to two billed attempts per request escape the cap: the overrun is bounded, but the cap is not exact. `I18N_MAX_REQUESTS_PER_RUN` counts the translator's requests, not these attempts: one counted request can be up to 3 HTTP requests, which matters for a key with a request quota.

### Merging a sync PR

- **Use "Create a merge commit"**, never squash or rebase. `lock-human-edits` examines `origin/main..sync/upstream`, and only a merge commit makes `main` contain the branch's commits. After a squash or rebase that range never shrinks, and every later sync rescans the old human commits.
- After the merge you may delete `sync/upstream`: it holds nothing that is not on `main`. The next sync starts a new branch from `main`.
- **A wedge to know about:** a human commit on `sync/upstream` whose `i18n/catalog.jsonl` does not parse fails every sync run at `lock-human-edits` (`tools/src/sync.mjs`, `catalogAt`). A later commit that fixes the file does not help, because the broken commit stays in the range. It clears when the sync PR is merged (with a merge commit, once a later commit fixed the catalog), when the branch is rewritten without that commit (a force push), or when `sync/upstream` is deleted. Deleting it loses every commit on it that is not on `main`, the reviewers' commits included, and the open PR closes.

### The halt marker

An open issue labeled `i18n-sync-halted` (title `i18n-sync halted: <tag>`) means a run paid for translation but did not publish it. Every scheduled run is refused while it is open, because the next run would start from the same `sync/upstream` and pay again. A manual run (Actions > i18n-sync > Run workflow) is never refused.

To clear it, fix the cause (the issue links the run), then find out how far the halted run got:

```bash
git fetch origin sync/upstream && git show FETCH_HEAD:i18n/UPSTREAM    # the halted tag: publish had pushed
```

An older tag, or a fetch that fails because `sync/upstream` does not exist, means it had not pushed.

- **It had not pushed `sync/upstream`:**
  - If its `publish` job failed (before pushing), re-run that job. Nothing is translated again. This needs the run's artifacts, which are kept 3 days, and GitHub's 30-day re-run window.
  - If it stopped earlier (`translate` failed, for example), or that re-run is not possible, start a manual run. It merges and translates again, so it costs one more run, capped by `I18N_MAX_USD_PER_RUN` (or `I18N_MAX_REQUESTS_PER_RUN` for a flat-rate plan).

  The run that publishes closes the issue.
- **It had pushed `sync/upstream`** (the PR call failed after the push):
  - If the sync PR exists, close the issue by hand.
  - Otherwise, re-run the failed `publish` job (same limits as above). It creates the PR, and `halt-marker` (which re-runs with it) closes the issue.
  - If that re-run is not possible, a manual run does not help: the branch already carries the tag, so it is a noop. Open the PR by hand (`gh pr create --base main --head sync/upstream --title "i18n: sync upstream <tag>"`), then close the issue. You are its author, so you cannot approve it yourself (step 4). Its body has no gate record: read the halted run's `gate` job before merging. The run for the next upstream release finds this PR and rewrites its body.

Do not delete `sync/upstream` to force a fresh start while it carries a reviewer's commits: they would be lost. Upstream's commits and the bot's are made again by the next run, which translates again (one more run under the caps). Deleting it is safe right after its PR was merged ([Merging a sync PR](#merging-a-sync-pr)).

Re-running all jobs of a halted scheduled run is expected to be refused again. This is not verified: it depends on a re-run keeping the event `schedule`.

**Limits:** the halt guards against an accidental spend loop, not against a hostile upstream (see [Workflows](#workflows)).

### Locking or fixing a translation

A translation is a row of `i18n/catalog.jsonl`: one JSON object per line, sorted by `k`, the Chinese source text. To fix one, edit its `en`, `ja` or `ko` value in place, make sure **all three** languages are filled, keep the line otherwise as it is, and **set `"locked":true` in the same commit**, on whichever branch you edit (`sync/upstream` through the sync PR, or `main` through a normal PR). A locked row is never requested from the model (a language missing from it stays missing), never used as a hint for a changed string, never re-stamped or marked stale, and never pruned, so the fix survives every later sync. A locked row is also exempt from the length-ratio check when its site is rewritten at build time (you decided its length); every other check still applies.

`lock-human-edits` is only a backstop. It locks the rows whose text a commit by a non-bot author changed on `sync/upstream` since `main`, but it runs only in a sync run that merges a new upstream tag. A fix committed on the sync PR's branch and merged before upstream releases again is never seen by it, and a fix on `main` never is. It also skips merge commits, so do not fix translations inside a merge-conflict resolution. Commit as yourself, not with the bot's e-mail.

A fix that changes only translations ships with the next localized release. `i18n-release` tags only a change of `i18n/UPSTREAM`, so merging a catalog fix to `main` does not cut a release on its own; it waits for the next upstream release (a decision of the repository owner).

### Schedule limits

GitHub pauses scheduled workflows in a public repository after 60 days without repository activity, and a noop run commits nothing. If upstream is quiet for that long, re-enable `i18n-sync` in the Actions tab.

### Reviewing a sync PR

The PR `i18n: sync upstream <tag>` is the only way upstream code reaches `main`. Before approving:

- **Check that the PR does not change our pipeline:**

  ```bash
  gh pr diff <number> --name-only | grep -E '^(i18n/(scripts|tools)/|\.github/workflows/)'
  ```

  `i18n/scripts/` and `i18n/tools/` must not appear (the sync job refuses such a branch, but a later push to it would not be checked). Under `.github/workflows/`, only names on `i18n/upstream-workflows.txt` may appear, and that list itself must not. The sync job refuses anything else before it pushes, but a later push to the branch is not checked. A change to `i18n-sync.yml`, `i18n-release.yml`, `localized-release.yml` or `i18n-ci.yml` does not belong in a sync PR.
- **Read the gate list** at the top of the PR body. Every entry must be ok. When one is not, the body opens with the banner "gate failed — do not merge" and the PR stays a draft.
- **When a gate fails because of the pipeline itself** (a gate step or a test in this directory is wrong, not upstream's code), fix it on `main` through its own PR. A manual run does not re-check the open sync PR: `sync/upstream` already carries the tag, so it is a noop. Once the fix is on `main`, check that `git log origin/main..origin/sync/upstream --format='%an <%ae>'` lists only upstream's authors and the bot. Then delete `sync/upstream`, which closes the sync PR, and start a manual run: it starts again from `main`, translates again, runs the fixed gate and opens a new PR.
- **Read the fingerprint result:** the gate entry `upstream release.yml unchanged`, and the label `release-workflow-changed`. The entry not ok, or the label present, means upstream changed `release.yml`: compare the change with `localized-release.yml`, then update `i18n/upstream-release-yml.sha256` (see [Workflows](#workflows)).
- **Read the untranslated list.** Those keys still render Chinese in the release. A draft PR whose banner says the translation is incomplete stopped at the spend cap or the request cap, or had entries rejected twice.

### Re-running a publish that failed after its push

When `publish` fails after its push (the PR call failed), re-run the failed jobs while the artifacts last (3 days). The push is then up to date, and the PR is created or edited. Because the branch already carries the tag, a new scheduled run would be a noop and would not open the PR.

### Cost

Until a run pushes `sync/upstream`, every run starts from the same old tip and would pay for the same translation again. This happens when `translate` fails after it started requesting, or when `publish` keeps failing before its push (a missing label or Workflows permission, two open PRs, an oversized body). After the first such run, `halt-marker` opens the halt issue, and scheduled runs stop until a run publishes or a human closes it. A run that stops at the spend cap or the request cap still succeeds and publishes the partial catalog, as a draft PR; the PR lists what still renders Chinese. A configuration error of `translate` (its exit 2: a provider variable, the key or a cap missing or invalid) fails the run before any request, spends nothing and does **not** open the halt issue.

### Retrying a failed release

`i18n-release` will not tag the same version again, because `i18n/UPSTREAM` has not changed. Once the cause is fixed on `main`, there are two ways to retry:

- If the fix needs no new commit, re-run the failed `localized-release` run.
- Otherwise, delete the tag and any draft or partial GitHub Release for it (`gh release delete vX.Y.Z --yes`, `git push origin :refs/tags/vX.Y.Z`; the `v*` ruleset blocks the deletion, so lift it for the moment). Then push the tag again, annotated, at the fixed commit on `main`. Use the bot token or your own credentials; a push made with the workflow's default token starts no workflow. The guard requires the tagged commit to be on `main` and its `i18n/UPSTREAM` to equal the tag.

If the repository has immutable releases turned on (check in the settings UI), a published release's tag can no longer be deleted or moved. `localized-release` publishes the release directly, not as a draft, so a release that failed after it was published (the `docker` job, for example) cannot be retried this way: its fix ships with the next version. Delete and re-tag only when no release was published.

## Acceptance evidence (spec 7.9)

Recorded on 2026-12-05 (at `b28df23` plus the Task 17 changes; #1, #5, #7 and #4 again after fix round 1), on macOS with Node 22. `$S` is a scratch directory outside the repository; in the outputs, absolute paths are shortened to `$S` and `<work>` (the kept work dir). Each entry says what it proves and what it does not.

**#1, #5, #7: one sync cycle end to end** (`tools/test/e2e-rehearsal.test.mjs`, part of `npm test`). A fixture upstream gets `v0.4.130`, then `v0.4.131`, which edits one string and adds one, then a conflicting `v0.4.132`. Our `main` has one row locked by a human, and `sync/upstream` has a reviewer's unlocked edit of another row. The real `syncOnce`, `humanEditedKeys`, `collectProject` and `runTranslation` run on scratch repositories with a fake model that counts its calls.

```text
$ cd i18n/tools && node --test test/e2e-rehearsal.test.mjs
    ok 1 - fixture: main's catalog was seeded by the same pipeline; one row is locked by a human, one edited on sync/upstream
    ok 2 - §7.9 \#1 \#7: v0.4.131 -> ready; exactly 2 rows added (new + changed); untouched rows byte-identical; locked row unchanged
    ok 3 - idempotence: a second cycle is a noop, and translating the same state again asks nothing and writes the same bytes
    ok 4 - §7.9 \#5: a conflicting v0.4.132 -> conflict, clean tree, HEAD and catalog unchanged, zero client calls
# pass 4
# fail 0
```

It proves:

- exactly 3 requests (one per language, for the two new keys only);
- the catalog grows by exactly 2 rows; the edited string's old row only gains `"stale"`; the reviewer's edit on `sync/upstream` is kept and gains only `"locked":true` (`lock-human-edits`); every other row, the locked one included, is byte-identical;
- a second cycle is a noop with zero requests;
- a conflict is reported as `conflict`, and the merge is aborted cleanly: clean tree, same HEAD, no `MERGE_HEAD`, catalog unchanged;
- collect and translate run anyway on the tree after the conflict make zero requests, because the aborted merge brought in none of `v0.4.132`'s strings. A merge left half done would bring in its new string (3 requests in that mutant).

Limits:

- The steps between sync and the catalog commit are composed in the test, mirroring `cli.mjs` and the sync job. The CLI processes, `apply-patches`, the gate, publish and the PR are not part of it.
- That no translate step runs at all after a conflict rests on each step's `if:` in the workflow ("only when sync says `ready`"). `workflows.test.mjs` pins those conditions, but nothing executes them here; the test's own driver mirrors them.

**#2: the transform is the identity for `zh`.** The unit tests:

```text
$ cd i18n/tools && node --test --test-name-pattern="zh is the identity|zh from pristine|zh is the original language" test/rewrite.test.mjs test/build-locales.test.mjs test/touchpoints.test.mjs
    ok 1 - ja is built from rewritten sources, zh from pristine ones; ignored files (mock) stay Chinese
    ok 1 - zh is the identity: core.tsx and transcript.tsx come back byte for byte, with a full catalog
    ok 1 - zh is the original language but still gets lang=zh and the switcher
```

A real build, with zh built last so that the kept work copy is the zh one:

```text
$ cd i18n/tools && node src/cli.mjs build-locales --web ../../web --out $S/dist --locales en,ja,ko,zh --keep-work
en: rewritten 0, glossaryDeviations 0; unrewritten: missing 4497, invalid 0, crossed-tags 0, reorder-impure 0; files rewritten 0; output $S/dist/en
ja: rewritten 0, glossaryDeviations 0; unrewritten: missing 4497, invalid 0, crossed-tags 0, reorder-impure 0; files rewritten 0; output $S/dist/ja
ko: rewritten 0, glossaryDeviations 0; unrewritten: missing 4497, invalid 0, crossed-tags 0, reorder-impure 0; files rewritten 0; output $S/dist/ko
zh: source language, not rewritten; files rewritten 0; output $S/dist/zh
work dir kept: <work>
$ diff -rq <work>/pristine/src <work>/web/src
Files <work>/pristine/src/app/layout.tsx and <work>/web/src/app/layout.tsx differ
$ diff -u <work>/pristine/src/app/layout.tsx <work>/web/src/app/layout.tsx   # 3 added/changed lines:
+import { LanguageSwitcher } from "@/components/language-switcher";
-      lang="en"
+      lang="zh"
+            <LanguageSwitcher />
$ diff -u <work>/pristine/next.config.mjs <work>/web/next.config.mjs     # outside src: the build-id pin
+  generateBuildId: async () => "i18n-zh-ce5ff46e330f0e19",
$ git diff --stat 95cf0c3 HEAD -- web/src web/next.config.mjs              # 95cf0c3 = upstream "release: v0.4.130"
 web/src/components/i18n-tagged.tsx       | 38 ++++++++++++++++
 web/src/components/language-switcher.tsx | 61 +++++++++++++++++++++++++
 web/src/lib/i18n/parse-tagged.ts         | 78 ++++++++++++++++++++++++++++++++
 3 files changed, 177 insertions(+)
```

So the zh source differs from pristine upstream only by three new files and the `layout.tsx` touchpoints, plus the build-id pin in `next.config.mjs`.

Limit: the zh build *output* was not compared with an output built from pristine upstream. The switcher changes the chunks and the build id, so a byte comparison says nothing. "Differs only by the agreed diff" is shown for the sources, not the export.

**#3: golden `transcript.tsx`; skipped strings in the report:**

```text
$ cd i18n/tools && node --test --test-name-pattern="transcript" test/extract-props.test.mjs test/rewrite.test.mjs
    ok 1 - fixture is the verbatim slice that holds both the `label` prop and the `===` comparison
    ok 2 - no 命令 candidate, and the label prop is one compared-value skip (the === operand is the other, from T4)
    ok 3 - the complete skipped list: nothing is dropped, nothing is reported twice
    ok 4 - it is the comparison that blocks: with the comparison changed, the very same prop is a candidate
    ok 1 - zh is the identity: core.tsx and transcript.tsx come back byte for byte, with a full catalog
    ok 2 - transcript.tsx is unchanged for every locale when only its guarded / skipped strings have rows
    ok 3 - transcript.tsx with a row for its one candidate (the line-6 template): only that template changes, 命令 stays
$ node --test --test-name-pattern="skipped counts by reason" test/report.test.mjs
    ok 1 - lists gate results, failed entries, skipped counts by reason, multi-ref keys, size, counts and new rows
```

**#4: no Chinese in a non-zh export except untranslated entries.** `scripts/han-audit.mjs` finds, per locale, every distinct entry that looks Chinese. An entry has a kind:

- `html-text`: an HTML text node;
- `attr`: an HTML attribute value;
- `js`: a JS string literal or template, read with the TypeScript parser, so comments and regex literals are not counted.

There are three outputs. The default is a count per locale with up to 10 entries. `--list` prints every entry, one per line. `--json` prints the same data as JSON. `tools/test/han-audit.test.mjs` pins what is and is not counted. The audit uses the TypeScript parser of `tools/`: run `npm ci` in `i18n/tools` first (without it, the audit stops with a one-line error saying so).

The audit ran on a build made with the same `build-locales` command as #2, using the **empty catalog (before the seeding task); expect most strings untranslated — the audit is re-run after seeding**:

```text
$ node i18n/scripts/han-audit.mjs $S/dist
en: 41 html files, 92 js files; 5070 entries: html-text 5, attr 0, js 5065
  html-text	"你要找的页面不存在或已被移动。"
  html-text	"回到工作台"
  html-text	"正在检查登录状态…"
  html-text	"正在进入工作台…"
  html-text	"页面不存在"
  js	"\n\n另有 {0} 个 Agent 已用 (Agent × 本配置) 覆盖或关闭，不受本次改动影响：{1}。"
  ...
ja: 41 html files, 92 js files; 5070 entries: html-text 5, attr 0, js 5065
  (the same ten)
ko: 41 html files, 92 js files; 5070 entries: html-text 5, attr 0, js 5065
  (the same ten)
$ node i18n/scripts/han-audit.mjs $S/dist --list | grep -E '^[a-z]+: '     # then one line per entry: kind, tab, text as JSON
en: 5070 entries
ja: 5070 entries
ko: 5070 entries
```

This proves only that the audit runs on a real export and lists every entry. With an empty catalog every string is untranslated, so it says nothing yet about #4.

To accept #4 after seeding, compare the `--json` output of every non-zh locale with two references. The first is `collect.json`, from the sync run's `i18n-sync-handover` artifact or from a local `node src/cli.mjs collect`: its `candidates` and `skipped` lists. The second is the catalog. The PR body is not a reference: it carries only skipped counts by reason, and its untranslated list is capped. An entry is accounted for when it is a candidate key with no translation in the catalog (untranslated), or a skipped text. Every other entry needs a judgment call:

- fragments: pieces of a JSX or template key that the compiled code keeps as separate strings (substrings of a key);
- mock and demo data, which `collect` does not read (`mock` directories) but the build ships.

Compare a second time with runs of whitespace collapsed on both sides, since a key and the compiled string can differ in whitespace. As an example of what to expect, this was measured on the **empty catalog at v0.4.130** (every string untranslated): of the 5065 `js` entries, 3486 matched a candidate or skipped text exactly, 199 more after collapsing whitespace, and 1380 matched neither (about 650 fragments and 730 mock or demo strings). After seeding, the untranslated part shrinks; the fragments and mock data stay. The comparison is manual.

Limits of the audit:

- Most of the UI is rendered on the client from the JS chunks, so the `js` entries matter most. A `js` entry is not necessarily displayed: the extractor's skipped strings and other data strings are there too.
- For `ja`, a kanji-only Japanese label counts as Chinese.
- Not audited:
  - RSC payloads (`.txt`);
  - HTML character references, which are not decoded (React does not encode Han);
  - text rendered at run time from data.

**#6: the release points at this repository.** The check is the probe (R64), not `go version -m`: `build.sh` builds with `-trimpath`, and `go version -m` shows `build -trimpath=true` and no `-ldflags`. It ran on a scratch export of the repository (`git archive HEAD`), with the `$S/dist` export above as `server/webui/dist`. Go ran in the `golang:1.26-alpine` container through a `go` wrapper on `PATH` (`GOPROXY=off`, modules from a local cache), and `build.sh` and `probe-selfupdate.sh` ran in the host's bash.

```text
$ node src/cli.mjs verify-refs --root $S/repo            # before: exit 1
error: 18 upstream reference(s) found:
install.sh:26: REPO="chu0119/Pojun"
...
$ node src/cli.mjs apply-patches --root $S/repo --repo shidevil/Pojun-English      # exit 0
applied: install.sh: REPO="chu0119/Pojun"
applied: install.sh: chu0119/Pojun|killwxapkg_linux_{arch}|killwxapkg
applied: docker-compose.yml: ghcr.io/chu0119/pojun
applied: .env.example: ghcr.io/chu0119/pojun
applied: build.sh: -ldflags "-s -w -buildid= -X main.version=${POJUN_BUILD_VERSION}"
applied: README.md: ghcr.io/chu0119/pojun
applied: README.md: chu0119/Pojun
applied: hosttools/hosttools.go: chu0119/Pojun
no upstream references in 6 files
$ node src/cli.mjs verify-refs --root $S/repo            # after: exit 0
no upstream references in 6 files
$ cd $S/repo && PROBE=t17-probe/patched-<pid> POJUN_BUILD_VERSION=v0.4.130 POJUN_SKIP_FRONTEND=1 POJUN_SKIP_NPM_CI=1 POJUN_COMPRESS=0 POJUN_PACKAGE=0 bash i18n/scripts/probe-selfupdate.sh probe-patched
POJUN_UPDATE_REPO reaches the binary (1 hit(s)); a build without it does not carry the probe value.
$ grep -a -c -F shidevil/Pojun-English probe-patched/control/pojun-linux-amd64/pojun     # the default without an override
3
```

The negative control is the same probe on the export before `apply-patches`. It exits 1 with `::error::POJUN_UPDATE_REPO did not reach the probe binary: build.sh is not patched (apply-patches)?`.

Limits:

- Only linux/amd64 was built, in a container rather than on the CI runner.
- The self-update was not exercised at run time; the probe proves that the value is compiled in.
- "Tagged identically to upstream" rests on the `i18n-release` / `localized-release` guards and their tests, not on a real release: that needs the first real run.

## Census (upstream v0.4.130, web/src)

Output of the command above on the upstream tree, 214 files scanned. (The two localization files added under `web/src` make it 216; they have no candidates.)

Candidates: 4497, of which 3428 are distinct keys.

| Position | Candidates |
| --- | ---: |
| jsx-text | 2228 |
| expr | 685 |
| template | 563 |
| attr | 409 |
| prop | 382 |
| ui-call | 230 |

Skipped: 1202 sites, 915 distinct texts.

| Reason | Sites | Meaning |
| --- | ---: | --- |
| unsupported-shape | 1151 | Not in a display position, or a shape the extractor does not handle |
| compared-value | 30 | Code compares or looks up this exact text, so translating it would break the comparison |
| inline-elements | 13 | A sentence with inline elements that the extractor cannot take as one unit |
| regex | 8 | Han characters inside a regular expression |

Distinct fragments = distinct candidate keys + distinct skipped texts = 3428 + 915 = 4343. Of these, 906 (20.9%) are skipped as `inline-elements` or `unsupported-shape`.

The remaining skipped fragments are positions that need per-site rules: variable initializers, array literals, returns, props that are not on the allowlist, and Han fallbacks inside interpolation arguments. The sync PR shows their counts by reason; the sites themselves are the `skipped` list of `collect.json`.

### Display-only overrides

The `compared-value` guard blocks an object-literal prop when its exact text is compared anywhere in the project, even in an unrelated file. `lib/chat-mentions.ts` compares 资产 as a mention token (`@[资产#12 …]`), so a sidebar entry titled 资产 would stay Chinese in every locale. A display-only override is a reviewed exception for one prop text in one file. The list is `DISPLAY_ONLY` in `tools/src/extract/display-only.mjs`: a fixed list in code (no config file, flag, wildcard or variable), each entry `{file, text, comparedIn, why}`.

An entry applies only while the scan finds the text compared in exactly the files of `comparedIn` (set equality; the entry's own file may not be one of them). If a new file starts comparing the text, a listed file stops, or the site's own file compares it, the entry is void for that run and the site is blocked as before. Only object-literal props are unblocked; the Error-message guard (plain, template or concatenation) is unchanged. `collect` prints how many entries applied and one line per void entry with its reason: `compared-in-changed` (the compared-file set differs from `comparedIn`) or `site-not-found` (the set matches, but the file has no prop with that text, for example because upstream moved it). A void entry means that label is Chinese again in the en, ja and ko builds until someone reviews it. On a tree that is not Pojun's every entry is void; that is expected. `tools/test/display-only-real.test.mjs` runs the list against the real `web/src` in `npm test`: all entries apply and none is void.

The census above was taken before the list existed. With the list, the same tree has 4515 candidates and 12 `compared-value` sites (8 protocol tokens in `lib/chat-mentions.ts`, 2 in `components/transcript.tsx`, 2 Error messages in `components/approval-execution-focus.tsx`).

To add an entry:

1. Read the file and confirm that every use of the label is display only: rendered, never compared and never sent to the backend.
2. Take the compared-file set of the text from the scan (`ComparedValues.filesOf(text)`) and copy it, sorted, into `comparedIn`.
3. Add the entry with a one-sentence `why`, then update the counts in `display-only-real.test.mjs`. A new candidate key needs a catalog row (`translate`).

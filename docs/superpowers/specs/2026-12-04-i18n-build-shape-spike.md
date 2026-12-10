# i18n build-shape spike — per-locale export vs runtime lookup

Date: 2026-12-04 · Branch `i18n/phase1` · Answers design spec §5.2 / §7.3 · Status: **recommendation, awaiting user decision**

## 1. What was measured and how

- **Baseline:** pristine `web/` after `npm ci` (Next 16.4.6, Turbopack, `reactCompiler: true`), `NEXT_EXPORT=1 next build` with cwd `web/`.
- **Scratch copies** (outside the repo) of `web/`, each with the same throw-away page `/spike/` that renders `UpdateCard`, five `statusMeta()` labels and the tasks-page slice. Three copies were built:
  `zh` (untouched control), `perlocale` (`ja` literals inlined), `runtime` (`t("中文", [args])` lookups).
  A fourth, `runtime-b`, is the hydration-safe variant of `runtime` (see 4.2).
- **Transformed input:** all of `update-card.tsx` (81 sites), the tasks-page slice (`deleteDetails`/`deleteSummary`/`CLEANUP_KIND_LABEL`/`cleanupProgress`, lines 225-258, plus `STATUS_OPTIONS`, lines 329-337; 20 sites) and every label in `lib/status.ts` (45).
  One hand-written site table in runtime form (`t("zh key", [args])`) plus one zh to ja catalog (137 entries). The per-locale input is that same source with every `t()` call mechanically expanded to its ja literal (template literals for arguments). So both shapes share one translation table, as the real pipeline would.
  The backend-message comparison `message.includes("已有一个更新")` was left in Chinese on purpose (comparison operand, default-deny rule).
- **Browser:** installed Google Chrome 158 driven by `playwright-core`, static server over `out/`, cookie `pojun_lang=ja`, `/api/**` mocked.
  First paint = JavaScript disabled (what the browser paints before any script runs). Throttled load = every `.js` response delayed 1.5 s, DOM sampled every 50 ms.
- Machine: Apple silicon, 18 cores, 48 GB. All build times are wall-clock on it, cold `.next`.

## 2. Numbers

### 2.1 Baseline (pristine `web/`)

| Item | Value |
|---|---|
| `npm ci` | 22 min 40 s wall, but only 14 s user + 25 s sys CPU: `@next/swc-darwin-arm64` came from `cdn.npmmirror.com` (101 of 691 `resolved` URLs in `package-lock.json` point there) and took 1,002 s. Network, not tooling. |
| `npx tsc --noEmit` | 8.4 s. **Exits 2 on a fresh checkout** (`TS2307: Cannot find module '@/assets/logo.png'`) because git-ignored `next-env.d.ts` does not exist until the first `next build`; passes afterwards. The documented order "tsc, then build" only works if `next-env.d.ts` already exists (run the build first or create it). |
| `NEXT_EXPORT=1 next build` | 30.5 s wall (61.8 s user, 13.3 s sys), 42 pages |
| `du -sk out` | **10,972 KB**, **343 files**, 9,102,737 bytes (`du` counts blocks; use bytes for comparisons) |
| `git status --short` after install + build | empty (only `node_modules`, `.next`, `out`, `next-env.d.ts` appeared, all ignored) |

### 2.2 Per shape (spike page added to each; 3 files transformed)

| | `zh` control | per-locale (`ja`) | runtime (a) | runtime-b |
|---|---|---|---|---|
| `next build` + React Compiler | ok, 30.9 s | **ok, 25.6 s** | **ok, 24.5 s** | ok, 23.5 s |
| `du -sk out` / files | 11,160 KB / 349 | 11,164 KB / 349 | 11,256 KB / 353 | 11,256 KB |
| bytes in `out` | 9,215,694 | 9,222,550 (+6,856) | 9,322,700 (+107,006) | n/a |
| JS bytes (`_next/static/chunks`) | 5,734,339 | +6,027 | +104,160 (see below) | +104,188 |

**Where the runtime +104,160 JS bytes come from (verified).** The 137-entry catalog is 12,170 B, but Turbopack inlined it into **8 route chunks**: all 8 contain the same catalog block, each is referenced by exactly one page (`dashboard`, `function/findings`, `function/findings/detail`, `function/tasks`, `function/tasks/detail`, `system/notify`, `system/settings`, `spike`; the pages that import `statusMeta`/`update-card`). 8 x 12,170 = 97,360 B; the remaining ≈ 6.8 KB is the `i18n.ts` module (also copied per chunk) plus the `t("…", […])` wrappers and argument arrays of 160 call sites. The copies are visible with `grep -l 'プロキシは利用できません' out/_next/static/chunks/*.js` (8 files).

**Does the duplication scale?** Re-built the runtime variant with the catalog padded to 4,385 synthetic entries (407,234 B, same average key/value size as the real scan): JS delta is **+404,538 B** and the catalog sits in **one** chunk shared by the same 8 pages (embedded harness: **+412,816 B**). So at full size Turbopack does not duplicate it; the small spike catalog was inlined 8 times, the full one is not. Caveats: synthetic content; only 160 real call sites and one catalog (not 3 locales in one module); the ≈ 6.8 KB wrapper/module residual was not measured at 6,453 sites. If the whole residual scaled linearly with call sites it would be ≈ 0.27 MB (an upper bound: the i18n module copies do not scale).

React Compiler really compiled the transformed files in every variant: the emitted chunk that holds `UpdateCard` and the spike page contains `react.memo_cache_sentinel` (10 to 11 occurrences in all four builds).
`tsc` inside `next build` passed for all variants.

### 2.3 Projection to the whole app (an estimate; the spike transformed 3 files)

AST scan of `web/src` (comments excluded, tests excluded): 126 of 219 files contain CJK literals; **6,453 literal sites outside `lib/mock`** (another 798 in `lib/mock`); **4,385 unique literal pieces**, 139,655 bytes of UTF-8 keys.

- **Per-locale `out`:** in the baseline, 81.1 % of chunk bytes (4.82 MB of 5.94 MB) sit in chunks that contain CJK, so they will differ per locale. Per locale ≈ html 1.10 MB + RSC `.txt` 1.75 MB + CJK chunks 4.82 MB = **7.67 MB unique**; shared across locales ≈ 1.43 MB (non-CJK chunks + fonts).
  - 4 locales, files deduplicated where identical: ≈ 1.43 + 4 × 7.67 = **32.1 MB**; plain 4 x baseline: 36.4 MB bytes (4 x `du` = 43,888 KB).
- **Runtime catalog:** 4,385 entries; at the spike's measured ratio (value 1.66 x key bytes, about 89 B JSON per entry) ≈ **0.4 MB raw (≈ 0.15 MB gzip) per locale**, confirmed by the padded rebuild above (+0.40 MB JS, +0.41 MB embedded for one catalog); ≈ 1.2 MB raw if `ja`, `ko`, `en` are all bundled synchronously (3 catalogs in one build **not** built; linear extrapolation). Plus `t()` wrapper overhead, unmeasured at scale, up to ≈ 0.27 MB. Total `out` ≈ baseline + 1.3 to 1.6 MB.

### 2.4 Embedded-binary delta

`go build -tags embedui ./cmd/pojun` **was not run**: `go.mod` requires Go ≥ 1.26.11 and this machine has 1.22.4, 1.23.3 and 1.25.0 (and `GOFLAGS=-mod=mod` is set globally, which could rewrite `go.mod`). I did not download a toolchain. Instead a minimal module with `//go:embed all:dist` + `http.FileServerFS` (Go 1.25.0, `-ldflags "-s -w -buildid="`, same embed mechanism) measured the embedded part. Nothing was created under `server/webui/`.

| `dist/` content | binary bytes | delta vs 1 locale |
|---|---|---|
| none (harness only) | 5,391,394 | |
| `zh` build, 1 dir | 13,717,154 | 0 (embeds 8.33 MB for 9.22 MB of files: the linker already dedupes identical files inside one export) |
| runtime build, 1 dir (137-entry catalog, inlined in 8 chunks) | 13,832,786 | **+115,632** |
| runtime build, 1 dir, catalog padded to 4,385 entries (one shared chunk) | 14,129,970 | **+412,816** |
| `zh` + real `ja` (2 dirs) | 16,230,738 | +2,513,584 (understated: only 3 files differ, the rest dedupes) |
| `zh` + `ja` + `en` + `ko`, where `en` and `ko` are `ja` plus the **same** 1-byte mutation (`\n`) per file | 24,593,346 | +10,876,192. **Misleading as a 4-locale figure**: `en` and `ko` were byte-identical to each other, so the linker stored them once; this row is really `zh` + `ja` + one extra unique dir (+8.36 MB over the 2-dir row, about one dir of 8.33 MB). |
| same, but `en` and `ko` mutated **differently** (`/*en*/`, `/*ko*/` appended per file) | 32,882,370 | **+19,165,216** (`ja` still dedupes against `zh`; `en` and `ko` are each ≈ +8.3 MB) |
| `zh`, `ja`, `en`, `ko` all mutated differently (nothing shared anywhere) | 38,711,106 | **+24,993,952** = 3 x 8.33 MB; true no-dedupe worst case for 3 extra locales |
| 4 identical copies of `zh` | 13,844,034 | +126,880 (**do not measure with identical copies**: the linker stores identical content once) |

Full-transform projection: per-locale unique 7.67 MB raw, about 0.9 x after the linker's internal dedupe ≈ 6.9 MB per locale, so **+3 locales ≈ +21 MB embedded (range +20 to +25 MB; the measured no-dedupe worst case is +24,993,952 B and the measured partly-deduped case +19,165,216 B)** on top of the ≈ 8.2 MB the frontend takes today. The real `pojun` base size is UNMEASURED (toolchain).
Compressed (the updater downloads a zip): UNMEASURED reliably; gzip-9 of synthetic copies is distorted because the linker places near-identical files next to each other. Estimate: compression ratio 27 % (measured on one locale) gives ≈ **+1.8 MB per extra locale, ≈ +5.5 MB zip for 3**. Runtime shape: ≈ +0.4 to 0.5 MB gzip for 3 bundled catalogs (catalog gzip ratio 0.38 measured on the spike catalog; wrapper overhead not included).

### 2.5 Build time and CI

- Per build 24.5 to 30.9 s wall here (about 75 CPU-seconds). Per-locale shape = **4 builds ≈ 100 to 125 s wall sequentially here, ≈ 5 CPU-minutes**. A 4-vCPU CI runner is UNMEASURED; scaling by CPU-seconds suggests roughly 3 to 6 minutes for the four builds. Runtime shape = 1 build.
- The extractor/transform pass itself (real TS-compiler-API version) is UNMEASURED; the spike used a regex/Python stand-in.

### 2.6 `node_modules` in the temp copy (the planned "copy `web/`, symlink `node_modules`" step)

`next.config.mjs` pins `turbopack.root` to the config's directory, and Turbopack refuses files outside that root.

| Method | Result | Time (56,257 files, 851 MB) |
|---|---|---|
| **symlink** to `web/node_modules` | **FAILS at once**: `Error: Could not find the Next.js package (next/package.json) / Resolved from: <copy>/src/app / Filesystem root used for resolution: <copy>` and the note "files outside of the workspace root are not compiled" | n/a |
| `cp -Rc` (APFS clone) | builds fine | 23.9 s |
| `cp -Rl` (hard links) | builds fine; identical chunk names to the clone build; build did not modify any file in the shared `node_modules` | 34.3 s |
| `rsync -a --link-dest` | not built (same inode semantics as `cp -Rl`) | 38.5 s |
| `cp -R` (full copy) | not built | 47.4 s |

CI is Linux and none of this was run there. Options to verify in Tasks 9-12: `cp -al` (hard links), `cp -a --reflink=auto`, or `npm ci` inside the copy (npm cache hit). Cheaper idea, untested: build all locales **sequentially in one copy** (swap `src/`, delete `.next` and `out` between builds), so the copy is paid once, not four times.

### 2.7 Determinism (matters for the "zh build is byte-identical to pristine" acceptance test and for dedupe)

- Two builds of the **same** zh input differ in 242 files (all `.html` and RSC `.txt`) plus the random `_next/static/<buildId>/` directory. `generateBuildId` is not set. Content-hashed chunks are identical run to run and across the clone and hard-link copies.
- zh vs ja: **zero** same-path files under `_next/static` with different content (9 of 92 chunks got new names, in both directions, because 3 files changed). So `Cache-Control: immutable` stays correct across locales, and unchanged chunks have the same URL in every locale dir.
- Consequence: pin `generateBuildId` (or normalise it) before the zh-identity acceptance test is written; it also lets unchanged html and `.txt` dedupe across locales.

## 3. Behaviour

### 3.1 Wrong-language flash and hydration (cookie `pojun_lang=ja`)

| | first paint (no JS) | throttled load (+1.5 s per `.js`) | console / page errors |
|---|---|---|---|
| per-locale `ja` | Japanese (all of page, status labels, card) | Japanese from t = 79 ms, no change | none |
| `zh` control | Chinese (expected) | n/a | none |
| runtime (a): locale read synchronously from `document.cookie` at module init, catalogs bundled | **Chinese** (prerender has no cookie) | **Chinese until about 1.6 s** (first Japanese sample at 1,610 ms, when the JS arrives), then Japanese. Unthrottled: Chinese for about 60 ms. | **`Minified React error #418` (hydration text mismatch) on every non-default-locale load.** React discards the server HTML and re-renders on the client; the end state is correct Japanese, including module-level constants. |
| runtime-b: first client render = default `zh` (matches HTML), cookie applied after mount, tree remounted | **Chinese** | Chinese until JS arrives, then mostly Japanese | none, but see 3.2 |

The flash is structural: a static export has exactly one prerendered HTML, so every runtime shape paints the build-time language first. Only per-locale removes it. Chrome only; Firefox/Safari not tested; the throttle is an artificial JS delay, not a CPU/network profile.

### 3.2 Module-level constants (`lib/status.ts`, `PROXY_SOURCE_LABEL`, `CLEANUP_KIND_LABEL`, `STATUS_OPTIONS`)

- **per-locale:** correct, trivially (`未着手 実行中 重大 誤検知 配信済み` in HTML and after hydration).
- **runtime (a):** correct on the client only because the cookie is read at import; the prerendered HTML is Chinese, hence the #418 above.
- **runtime-b (hydration-safe): wrong.** After the switch the status badges still read `待领 运行中 严重 误报 已送达`, and the update card shows a mixed line `...（取得元：装机代理）` (Japanese sentence, Chinese `PROXY_SOURCE_LABEL`). Cause: those objects are built at import, before the locale is known.
- **React Compiler adds a second trap in (b):** it memoises `<li>{statusMeta("intent","open").label}</li>` and `<p>{deleteSummary(sample)}</p>` behind `react.memo_cache_sentinel` (visible in the emitted chunk), so even render-time calls stay Chinese when the locale changes after the first render. A hydration-safe runtime shape therefore needs `t` to come from a hook/context (so the compiler sees a dependency) **and** every module-level site hoisted into a function.
- Size of that rewrite: **682 of 6,453 literal sites (10.6 %) in 50 files are outside any function.** In runtime form the transformer must find and make each of them lazy; in per-locale form it does nothing special.

### 3.3 Server work per shape

**Per-locale** (`server/webui_embed.go`, `server/webui_handler.go`):
1. `webuiHandler()` is a single `sync.Once` handler over `webui/dist`; it becomes one handler per `dist/<locale>/`, chosen per request from the `pojun_lang` cookie (valid values only), else `Accept-Language`, else `en`. Startup hashes all files of every locale (`buildWebuiIndex`; cost UNMEASURED, expect tens of ms).
2. `BuildWeb` is a package-level variable that every `newWebuiHandler` overwrites (`/api/version` returns it; `update-card` compares it before/after an update). With four handlers it must be defined once (for example a digest of the four digests) or made locale-aware. `<meta name="pojun-build">` and `/_pojun_build.txt` stay per-locale digests and must pick the handler by the same cookie, otherwise `BuildGuard` shows "stale" or reload-loops.
3. `Vary: Cookie` (currently `Vary: Accept`) on documents, on `__next.*.txt` payloads (classified as assets, `no-cache` + ETag, but locale-specific) and on `/_pojun_build.txt`. `assetETag`/`docETag` already differ per locale because they hash the per-locale build id.
4. `_next/static/**` is content-addressed and identical across locales, so serve it from the union of locale dirs (selected locale first). Otherwise a cookie change between the document and its chunks gives 404s for the few locale-specific chunks.
5. `POJUN_WEBUI_DIST_DIR` dev stub must accept locale sub-directories; `build.sh` currently `rsync`s one `web/out` into `server/webui/dist`.
6. Pin `generateBuildId` (2.7). Release/CI: four builds, four dist dirs, larger zip (2.4).

**Runtime lookup:** none on the server. All cost is in the client: catalog delivery (bundled: +0.4 MB raw per locale in every user's JS, plus unmeasured wrapper overhead of up to ≈ 0.27 MB; lazily fetched: async, longer flash or a blank gate), the hook/context + lazy-constants transform (3.2), and the unavoidable first-paint flash.

## 4. Recommendation

**Per-locale export**, matching the spec's lean, because it is the only shape that is correct without extra machinery: no flash, no hydration mismatch, module-level constants right, no runtime library, no change to how upstream code is written, and the transformer stays a pure string substitution.

What it costs, in decreasing order of importance for the decision:
- **Embedded frontend about 4x: ≈ +21 MB in the binary** (8.2 MB today to ≈ 29 MB), roughly +5.5 MB in the release zip (estimate), and `du`/disk 4x for `web/out` copies.
- Four `next build`s per release (≈ 2 min here, a few minutes on CI; UNMEASURED there).
- A real but bounded server change (3.3, items 1 to 5).

If binary size or download size is the overriding constraint, the fallback is runtime lookup **variant (b)**, not (a). It adds ≈ +0.4 MB per bundled catalog (measured with a synthetic full-size catalog; plus wrapper overhead of up to ≈ 0.27 MB, unmeasured at scale), but it needs the hook/context rewrite plus hoisting of 682 module-level sites, still shows the wrong language until the JS loads (about 1.5 s on a slow load), and has the React Compiler memoisation hazard. (a) is not recommended: it works only through a hydration error.

Things that apply to both shapes: JSX text broken by inline elements must be split into separate runs (`t("也可用") <code/> t("环境变量提供。")`), which fixes word order for ja/ko; the real transform needs rich-text/placeholder support. `npm ci` output depends on `cdn.npmmirror.com` URLs in the lockfile (slow or blocked on some CI networks).

## 5. Not measured

Real `go build -tags embedui ./cmd/pojun` (toolchain mismatch); release zip size; CI runner timings; Linux `node_modules` copy; startup cost of four handlers; Firefox/Safari; real `ko`/`en` catalogs (only `ja`, written for the spike, quality not reviewed); a full-app transform (all numbers beyond the 3 files are projections from the literal scan).

DECISION: pending user confirmation (recommended: per-locale)

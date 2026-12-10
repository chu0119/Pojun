# 前端静态产物的 HTTP 契约

内嵌前端（`server/webui/dist`，由 `web/out` 复制而来）由
`server/webui_handler.go` 提供。本文件是该 handler 的行为契约：改它之前先看
这里，改完同步更新这里与 `server/webui_handler_test.go`。

## 1. 命名空间

一个请求路径只属于一个命名空间，判定集中在 `classifyWebuiPath`：

| 路径 | 命名空间 | 行为 |
|---|---|---|
| `/`、`/login/`、`/system/agents/chain`（无扩展名） | 文档 | 命中导出的 HTML；未命中回 404 页 |
| `*.html` | 文档 | 精确命中；不做 301（避免 `/x/index.html` → `./x/`） |
| `/_next/*`、`/__next.*` | 资产 | 必须精确命中 |
| 其它带扩展名的路径（`.js` `.css` `.txt` `.ico` `.woff2` `.map` …） | 资产 | 必须精确命中 |
| `/_pojun_build.txt` | 身份 | 虚拟文件，见 §3 |

**为什么**：文档可以"回落到一个页面"，资产不能。历史上任何未命中路径（包括
`_next/static` 下已不存在的 chunk、`dashboard/index.txt` 这类 RSC 载荷）都被
回成 200 的根 HTML，导致 404 语义丢失、`text/javascript` 变成 `text/html`，
并可能被浏览器缓存一年。

## 2. 缓存与状态码

| 情形 | 状态 | Cache-Control | 其它 |
|---|---|---|---|
| `_next/static/**` 真实文件 | 200 | `public, max-age=31536000, immutable` | `ETag`；Next 对文件名内容寻址 |
| 其它资产命中 | 200 | `no-cache` | `ETag`，支持 Range/304 |
| 资产未命中 | **404** | `no-store` | `text/plain`，**绝不回 HTML** |
| 文档命中 | 200 | `no-cache` | `Vary: Accept`、`ETag`、注入 build meta |
| 文档未命中 | **404** | `no-store` | 返回导出的 `404.html` 本体 |
| `/_pojun_build.txt` | 200 | `no-cache` | `text/plain`，`ETag`，`If-None-Match` → 304 |
| 非 GET/HEAD | **405** | `no-store` | `Allow: GET, HEAD` |

所有响应都带 `X-Content-Type-Options: nosniff`、`X-Frame-Options: DENY`、
`Referrer-Policy: no-referrer`（此前只有 `/api` 有，文档却声称全站生效）。

Content-Type 由扩展名表显式给出（`text/javascript`、`text/css`、`font/woff2`
等），不走 `mime.TypeByExtension`：Windows 会读注册表，同一个二进制在不同宿主
上会给 `.js` 不同的 MIME。

## 3. 构建身份

- 来源：对内嵌 `dist` 的全量文件按 `relpath \0 content \0`（路径排序）做
  sha256，取前 16 位十六进制。**同一份产物恒等，改一个字节即变**。
- 暴露面：
  - 每个导出的 HTML 在 `<head>` 之后注入
    `<meta name="pojun-build" content="<16 hex>">`；
  - `GET /_pojun_build.txt` → 纯文本 16 位（无产品名，未鉴权可读，用于验收与
    存活页面自检）；
  - `GET /api/version`（鉴权）→ `{"service","version","web_build"}`。
- 客户端只接受 `^[0-9a-f]{16}$`；不合法视为"无法判定"并停用所有基于代次的
  自动行为（防止旧服务端把 HTML 当 build.txt 返回时造成永久误报）。
- 多语言构建（`dist/<locale>/`）下的逐语言身份与 `BuildWeb` 的组合算法见 §7。

## 4. 与前端的关系

`web/src/lib/build-policy.ts` 与两个 guard（`components/runtime/`）按本契约工作：
页面启动时读 meta 作为自身代次，在 mount / bfcache `pageshow` / `focus` /
可见时每 60s 取 `/_pojun_build.txt` 比对。只对"链页 + 无未保存草稿 + 页面刚
打开 15s 内"自动重载一次（30s 冷却 + 抖动），其余情况出常驻横幅由用户点。

## 5. 行为变化（升级须知）

| 路径 | 旧行为 | 新行为 |
|---|---|---|
| `/_next/static/chunks/<不存在>.js` | 200 `text/html` + 一年 immutable | 404 `text/plain` + `no-store` |
| 任意未知深链（`/no-such-route/`） | 200 首页 | 404 页（`404.html` 本体，状态码 404） |
| `dashboard/index.txt` 等 RSC 载荷缺失 | 200 HTML | 404 `text/plain` |
| `GET /api`（精确） | 301 → `/api/` | 直接进 API（401/404） |
| `/404/`、`/_not-found/` | 200 | 200（导出的页面本体仍在，与 Next 行为一致） |

### 回退开关

`POJUN_WEBUI_SHELL_FALLBACK=1`：**只**让文档命名空间的未命中回落到外壳
（200 + `no-cache`），资产命名空间保持 404。用于严格 404 引起未预期深链问题时
应急，保留一个发布周期后删除。它不会把"缺失 chunk 回 200 HTML"带回来。

## 6. 验收矩阵

```bash
B=localhost:8787
curl -sI  $B/_next/static/chunks/nonexistent.js   # 404, text/plain, no-store, 无 immutable
curl -sI  $B/_next/static/chunks/<当前存在的>.js    # 200, text/javascript, immutable
curl -sI  $B/                                     # 200, text/html, no-cache, 含 meta pojun-build
curl -sI  $B/no-such-route/                       # 404, text/html(404 页), no-store
curl -sI  $B/api                                  # 401（不再是 301/200 HTML）
curl -s   $B/_pojun_build.txt                     # 16 位 hex；带 If-None-Match → 304
curl -s   -H "Authorization: Bearer <token>" $B/api/version   # version + web_build 一致
```

把这个矩阵写成脚本（或 CI 步骤）即可在每次换装后一条命令验收；本仓库不内置该脚本。

## 7. 多语言构建（本分支）

多语言产物为每种语言各导出一份，放在 `dist/<locale>/`（`zh`、`en`、`ja`、`ko`）下，一个二进制内嵌全部。
入口是 `newWebuiLocaleHandler`（`server/webui_locale.go`）：按请求选一个语言，再交给该语言目录的
`webuiHandler`。§1–§3 的语义在每个语言目录内部原样成立；本节只写多出来的部分。

- **布局判定**：`<loc>/index.html`（`<loc>` ∈ zh|en|ja|ko）是真实文件，**且** `<loc>/_next` 是目录，该语言才算存在。
  一个都不存在时直接返回 `newWebuiHandler(root)`：行为、响应头、`BuildWeb` 与旧版逐字节一致，不加任何头。
  仅有名为 `en` 的路由目录而无 `en/index.html` 不会触发多语言模式；导出了 `/en/` 这条路由（有 `en/index.html`）的
  旧布局也不会，因为真实路由目录没有 `_next`（`_next` 是一份完整导出才有的）。存在 ≥1 个时只有存在的语言可被路由
  （开发用的残缺 dist 可以只有 `en`、`ja`）。
- **选择顺序**：
  1. Cookie `pojun_lang`，值必须与某个存在的语言完全相同（区分大小写；同名多个只看第一个）。
  2. 否则 `Accept-Language`：按 q 降序（缺省 1；同 q 保持头部顺序；`q=0` 表示不可接受，丢弃；畸形项与 `*` 忽略），
     取主子标签小写映射（`zh-CN`/`zh-Hant`/`zh_TW` → zh，`en*` → en，`ja*` → ja，`ko*` → ko），第一个存在的语言胜出。
  3. 否则 `en`；`en` 不存在则取 zh、en、ja、ko 顺序里第一个存在的语言。
- **Vary**：该 handler 的每个响应（文档、资产含 `__next.*.txt`、`/_pojun_build.txt`、404、405、304）都带
  `Vary: Cookie, Accept-Language`，文档保留子 handler 设置的 `Accept`（即 `Accept, Cookie, Accept-Language`）。
  **例外**：清理后的请求路径在 `_next/static/` 之下的响应（200、206、304、HEAD、跨语言回落及其 404、405）完全不带
  `Vary`——该前缀内容寻址，同一路径即同一字节（语言构建工具在构建期断言这一点），带 `Cookie` 会让浏览器/CDN 在任何
  cookie 变化时重取一年 immutable 的 chunk。判定用清理后的路径，`/x/_next/static/y.js` 与 `/_next/other/…` 不在例外内。
  子 handler 用 `Set` 写 `Vary`，会覆盖先前设置的值，所以由一层很薄的 `ResponseWriter` 在 WriteHeader/首次 Write
  时合并，`http.ServeContent` 的 Range/HEAD/304 行为不受影响。旧布局不加任何东西。
- **`_next/static/` 取并集**：该前缀内容寻址，同名即同字节。选定语言目录里没有、别的语言有时，由 zh、en、ja、ko
  顺序里第一个有它的语言的 handler 返回（头部仍是一年 immutable，且无 `Vary`）；都没有则是选定语言自己的 404。只有这个前缀如此：
  文档与其它资产（含 `__next.*.txt`、`_next/` 下非 static 的文件）绝不跨语言。URL 里写语言名（如 `/ja/index.html`）
  只会在选定语言目录内解析，得到 404，不会暴露别的语言目录。
- **构建身份**：
  - 每个语言的 `<meta name="pojun-build">` 与 `/_pojun_build.txt` 仍是该语言目录按 §3 算出的 16 位摘要，
    页面与它轮询的文件属于同一个语言，不会互相误报。
  - `BuildWeb` 是整棵树的**部署摘要**：按 zh、en、ja、ko 顺序、只含存在的语言，对
    `loc + "\x00" + <该语言摘要> + "\x00"` 依次做 sha256，取前 16 位十六进制。任一语言的任一文件变化都会改变它，
    与构造顺序无关。它**不等于**任何一个语言的 meta 或 `_pojun_build.txt`，只用于标识"装的是哪一份产物"。
  - `/api/version` 的 `web_build` **按请求**取值（`webBuildFor`）：多语言模式下是本请求按上面同一套顺序
    （cookie → Accept-Language → 默认）解析出的那个语言的摘要；旧布局下就是 `BuildWeb`。**为什么**：前端
    `main-content.tsx` 把 `web_build` 与本页 `<meta name="pojun-build">` 直接比较，不一致就显示"页面已过期"；浏览器
    发 `fetch` 时带的 cookie 与 Accept-Language 和取页面时相同，所以三者（页面 meta、`/_pojun_build.txt`、
    `web_build`）对同一请求头恒等，§6 的"`web_build` 一致"仍成立。`/api/version` 不需要 `Vary`：API 中间件对
    `/api` 下所有响应都发 `Cache-Control: no-store`。"最近一次构造的 handler"决定行为（开发桩每次调用
    `webuiHandler()` 都重建；旧布局构造会清掉多语言指针）。
- **开发桩**：`POJUN_WEBUI_DIST_DIR` + `POJUN_DEV=1` 同样经过 `newWebuiLocaleHandler`，指向一个带语言子目录的 dist 即可，
  无需额外配置。

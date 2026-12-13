# 破军 UI 设计规范（A · 战情指挥台）

> 版本：2026-12-12 · v0.13 换血基线
> 适用范围：`web/` 全部页面。新页面/改版必须按本规范执行；与本文件冲突的旧模板样式逐步淘汰。
> 选型背景：四方向 Design Lab 对比后锁定「A · 战情指挥台」——暗色仪器盘、信号橙、等宽数字、
> 低圆角、信息密度优先。产品是长时间作战台，不是营销站。

## 1. 视觉基调

- **材质**：石墨底（dark `#0a0d0f`）+ 暖白字（`#e9e5da`）；light 为暖纸白（`#f0eee8`）。
  1px 细线分隔，压低阴影；不使用大面积渐变、玻璃模糊、霓虹辉光。
- **强调色**：信号橙 `#e0a03a`（dark）/ `#844d14`（light），只用于主操作、当前域、关键数字。
  light 取更深的值是为了让「橙字 + 15% 橙底」的标签也达到 WCAG AA（≥4.5:1）。
- **状态色**：绿=正常/完成、琥珀=等待/风险、红=严重/失败、蓝=运行/信息。状态永远带文字，
  不允许只靠颜色区分。
- **圆角**：全局 `--radius: 5px`；按钮/输入 3–5px；标签 2–3px；弹层 9px。禁止 12px 以上的大圆角。
- **密度**：表格行高约 44–52px；正文 12–14px；元数据 10–11px；中文行高 ≥1.55。

## 2. Token

语义变量沿用 shadcn 命名（`--background/--foreground/--card/--primary/--muted/--border/--ring/
--success/--warning/--info/--destructive/--sidebar-*`），定义在 `src/app/globals.css` 的
`:root` 与 `.dark`。页面**不要**再直接写 `text-blue-500`、`bg-emerald-500` 这类调色板；
统一使用 `text-status-*` 语义或在 `src/lib/status.ts` 里映射。

控制台外壳额外变量：

| 变量 | 值 | 用途 |
|---|---|---|
| `--console-rail` | `4.375rem`（70px） | 左侧作战域 rail 宽 |
| `--console-topbar` | `3rem`（48px） | 顶部命令栏高 |
| `--statusbar-h` | `2rem` | 系统状态条高；页面 sticky 头部据此下移 |

## 3. 布局与导航

- 一级信息架构固定 5 个作战域：**态势 / 目标 / 战果 / 行动 / 系统**（`sidebarItems` 唯一来源）。
- 桌面：左侧 70px rail（图标 + 10px 域标签），顶部命令栏（面包屑 + 域内子导航 + 全局搜索 + 通知 +
  主题 + 账户）。
- 移动（≤900px）：隐藏 rail，改用底部 5 域导航；顶部只留「域 › 当前页」、搜索、通知、账户。
- 页面容器：`p-4`（移动）/`md:p-5`，页面间距 `gap-5`。不要再由页面自己加 `mx-4 lg:mx-6` 的
  外层边距。
- 全宽页（任务详情、漏洞详情）保留自己的 sticky 头部，`top: var(--statusbar-h)`；不要叠加
  全局命令栏，也不要再使用 `SidebarTrigger`。

## 4. 页头与指标

- 页面统一使用 `StatHero`（有指标）或 `PageHeader`（无指标）。
- `StatHero`：眉标（10px 等宽大写、0.14em 字距）+ 标题 20–22px + 说明 12px；右侧指标条为
  1px 分隔的平铺块，数字等宽 22px。不使用渐变背景与光斑。
- 指标条只放「一眼要看」的 3–4 个数；重复的明细下沉到面板，避免同页多套统计卡。

## 5. 面板与表格

- 面板 = `Card`：`rounded-lg` + 1px `border` + `bg-card`，无阴影。
- 表格：表头 10.5px、`text-muted-foreground`、0.06em 字距；单元格 `px-3 py-2.5`；hover 用
  `bg-muted/40`。宽表必须 `table-fixed`，固定宽列 + `truncate` + `title`，禁止文字溢出到
  sticky 操作列。
- 列优先级：ID/名称 → 状态 → 目标进度 → 漏洞 → Worker → 时间 → 操作；宽度不足时按断点隐藏
  描述/目标/Token 等次列，不用横向滚动硬塞。
- 漏洞分布使用 4 连排小方块（严重实心红、高危软红、中危琥珀、低危灰），零值用 `·`；
  不使用「1/2/1/0」纯文字。

## 6. 状态与语义

`src/lib/status.ts` 是唯一状态映射：

- rose = 严重（实心红底白字）
- red = 高危 / 失败
- amber = 等待 / 暂停 / 风险
- blue = 运行中 / 信息
- green = 已完成 / 已确认
- slate/neutral = 未开始 / 中性 / 历史状态
- violet → 品牌橙（agent/预算耗尽等「注意力」状态）

新增状态域时先在该文件增加映射，页面只使用 `<StatusBadge domain=… value=…>`。

## 7. 文案与语言

- 全站中文；英文只用于眉标、ID、协议名、模型名。
- 不出现模板残留：`Search dashboards…`、`No results found.` 等一律中文。
- 动作动词统一：新建/编辑/删除/暂停/恢复/归档/导出/同步；危险动作必须二次确认。
- 认证页继续遵守防指纹约定：不出现产品名与 `/logo.svg`。

## 8. 可访问性与响应式

- 正文对比度 ≥4.5:1（已把 muted 文本按此调校）；焦点环可见；`prefers-reduced-motion` 生效。
- 1440 / 1024 / 390 三档 `document.scrollWidth <= clientWidth`。
- 交互元素可键盘触达；表格行可 Tab/Enter 打开；移动端点击区域 ≥40px。
- 列表/聊天/日志不使用大面积 backdrop-filter；仅命令栏与浮层可用。

## 9. 代码落点

| 内容 | 位置 |
|---|---|
| 品牌 token / 基础变量 | `src/app/globals.css` |
| 控制台外壳样式 | `src/styles/console.css` |
| 外壳组件 | `src/components/console/*`（Shell/Rail/Topbar/MobileNav/UserMenu） |
| 导航唯一来源 | `src/navigation/sidebar/sidebar-items.ts` |
| 页头/指标 | `src/components/stat-hero.tsx`、`src/components/page-header.tsx` |
| 状态语义 | `src/lib/status.ts`、`src/components/status-badge.tsx` |
| 设计预览（临时） | `src/app/(design)/design-lab`、`src/design-lab/*` |

## 10. 迁移状态

- ✅ 全局 token、Card/Table/StatusBadge/PageHeader/StatHero、控制台新外壳、5 域导航、移动底栏。
- ✅ 试点/核心流：态势、任务列表、任务详情、专家、漏洞发现列表/详情、对话、登录/初始化。
- ✅ 侦察/证据/后渗透与系统页：统一全局皮肤与眉标；C2 / WebShell / 载荷实验室沿用各自态势面板。
- ✅ 锁定品牌：8 套主题 preset、生成脚本与 Design Lab 预览已删除（备份在 E: 工作目录），不再随静态导出发布。
- ✅ Batch 4（2026-12-12）：521 处硬编码调色板按语义映射为 `text/bg/border-{success,warning,info,primary,destructive}`
  （`primary` 浅色加深到 `#844d14`，状态色按 15% 底色上的 AA 对比度取值）；中性 slate/neutral 收敛到
  `muted/muted-foreground/border`；图表画布与节点改用品牌 token；流量/命令/LLM 记录/日志页在
  ≥lg 改为「页高固定、表体内部滚动」，消除桌面端整页滚动；移动端保留自然滚动。
  表体滚动容器需加 `[&_[data-slot=table-container]]:overflow-x-visible`，否则 Table 包装层的
  `overflow-x-auto` 会成为最近滚动祖先，表头 sticky 失效（探针实测 -382px）。
- ⏳ 待办：设置页分组导航；更新 README 截图。

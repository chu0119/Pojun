// 前端 i18n（v0.4.138）：自研 locale context + JSON 字典。
//
// 与 next-intl/react-i18next 相比选择自研的原因：静态导出（output: "export"）
// 没有 Node 运行时与 middleware，next-intl 的 [locale] 路由方案无法工作；
// react-i18next 的 provider/缓存层与现有 preferences 管道重复。
// 本模块与 preferences 管道同构：cookie 持久化 + boot 脚本 pre-paint 应用。
//
// 回退链：当前 locale → en → zh-CN → 键名本身。缺键永不报错。
// 字典单一事实源 = 仓库根 i18n/locales/*.json（Go go:embed 同源），
// 由 scripts/sync-i18n.mjs 同步到这里，CI 用 scripts/i18n-check.mjs 把关。
import zhCN from "./dictionaries/zh-CN.json";
import en from "./dictionaries/en.json";
import ru from "./dictionaries/ru.json";
import ja from "./dictionaries/ja.json";
import ko from "./dictionaries/ko.json";

export const BASE_PATH_SENTINEL = "__PJ_BASE__";

export type LocaleKey = "zh-CN" | "en" | "ru" | "ja" | "ko";

export const LOCALE_OPTIONS: { label: string; value: LocaleKey }[] = [
  { label: "中文", value: "zh-CN" },
  { label: "English", value: "en" },
  { label: "Русский", value: "ru" },
  { label: "日本語", value: "ja" },
  { label: "한국어", value: "ko" },
];

const DICTS: Record<LocaleKey, Record<string, string>> = {
  "zh-CN": zhCN,
  en,
  ru,
  ja,
  ko,
};

export const LOCALE_DEFAULT: LocaleKey = "zh-CN";

export function normalizeLocale(v: string | null | undefined): LocaleKey {
  const low = (v ?? "").trim().toLowerCase().replace(/_/g, "-");
  if (!low || low === "zh" || low.startsWith("zh-")) return "zh-CN";
  if (low.startsWith("en")) return "en";
  if (low.startsWith("ru")) return "ru";
  if (low.startsWith("ja")) return "ja";
  if (low.startsWith("ko")) return "ko";
  return LOCALE_DEFAULT;
}

// translate 查字典：locale → en → zh-CN → 键名本身；支持 {name} 插值。
export function translate(
  locale: LocaleKey,
  key: string,
  params?: Record<string, unknown>,
): string {
  const msg = DICTS[locale]?.[key] ?? DICTS.en?.[key] ?? DICTS["zh-CN"]?.[key] ?? key;
  if (!params) return msg;
  return msg.replace(/\{(\w+)\}/g, (m, name) =>
    params[name] === undefined ? m : String(params[name]),
  );
}

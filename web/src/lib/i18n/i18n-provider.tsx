"use client";

import * as React from "react";

import { LOCALE_DEFAULT, type LocaleKey, translate } from "./core";

// LocaleContext：全局唯一的 locale 读取点。值的来源链 = locale-state hook
// （cookie）+ 登录后 GET /api/settings ui_locale 对账（服务端事实源）。
const LocaleContext = React.createContext<LocaleKey>(LOCALE_DEFAULT);

export function LocaleProvider({
  locale,
  children,
}: {
  locale: LocaleKey;
  children: React.ReactNode;
}) {
  return <LocaleContext.Provider value={locale}>{children}</LocaleContext.Provider>;
}

// useT 返回当前 locale 与翻译函数。t(key, params) 缺键回退 en → zh-CN → 键名。
export function useLocale(): LocaleKey {
  return React.useContext(LocaleContext);
}

export function useT() {
  const locale = React.useContext(LocaleContext);
  const t = React.useCallback(
    (key: string, params?: Record<string, unknown>) => translate(locale, key, params),
    [locale],
  );
  return { locale, t };
}

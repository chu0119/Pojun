"use client";

import { useEffect, useState } from "react";

// Language picker for the localized builds. Each build is one static export per language; the server picks the build
// from the `pojun_lang` cookie, so switching is: set the cookie, reload. The names are in their own language and are
// deliberately not translated (the localization extractor skips this file).
//
// The server-rendered HTML and the first client render must be identical or React reports a hydration mismatch, so the
// first render is always zh and the real language (the <html lang> this build was exported with) is read after mount.
//
// It floats bottom-right: the left edge is the sidebar (whose footer is the account menu), dialogs are z-50 (so z-40
// keeps this under them), and the build-guard banner takes the bottom centre.

const LANGUAGES = [
  { code: "zh", name: "中文" },
  { code: "en", name: "English" },
  { code: "ja", name: "日本語" },
  { code: "ko", name: "한국어" },
] as const;

type Language = (typeof LANGUAGES)[number]["code"];

/** The supported language for an <html lang> value; zh for anything else. */
export function toLanguage(lang: string): Language {
  return LANGUAGES.find((l) => l.code === lang)?.code ?? "zh";
}

/** The cookie the server reads to choose the build: whole site, one year, never sent cross-site. */
export function languageCookie(lang: Language): string {
  return `pojun_lang=${lang}; path=/; max-age=31536000; SameSite=Lax`;
}

export function LanguageSwitcher() {
  const [lang, setLang] = useState<Language>("zh");

  useEffect(() => {
    setLang(toLanguage(document.documentElement.lang));
  }, []);

  return (
    <select
      aria-label="Language"
      value={lang}
      onChange={(event) => {
        const next = toLanguage(event.target.value);
        setLang(next);
        // biome-ignore lint/suspicious/noDocumentCookie: This project still uses document.cookie for broad browser support.
        document.cookie = languageCookie(next);
        location.reload();
      }}
      className="fixed right-3 bottom-3 z-40 h-7 rounded-md border border-input bg-background px-1.5 text-muted-foreground text-xs opacity-70 shadow-xs outline-none focus-within:opacity-100 hover:text-foreground hover:opacity-100 focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50"
    >
      {LANGUAGES.map(({ code, name }) => (
        <option key={code} value={code}>
          {name}
        </option>
      ))}
    </select>
  );
}

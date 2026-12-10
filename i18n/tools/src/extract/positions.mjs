// Allowlist of display positions (design §7.2). Default-deny: a Han string is a translation candidate only
// when it sits in one of these positions; everything else is reported as skipped. Widening the allowlist is
// a one-line change here, plus the test that pins it.

/** JSX attribute names whose plain-string value is display text (any element, including components). */
export const DISPLAY_ATTRS = new Set(["placeholder", "title", "aria-label", "alt", "label", "description"]);

const STRING_ONLY = new Set();

/**
 * Calls whose FIRST argument is display text, keyed by the callee's source text (`toast.error`). A plain
 * string / no-substitution template there is a candidate. The value names the properties read when the first
 * argument is instead an object literal (`confirm({ title })`); it is empty when only the string form counts.
 * @type {ReadonlyMap<string, ReadonlySet<string>>}
 */
export const UI_CALLS = new Map([
  ["toast", STRING_ONLY],
  ["toast.error", STRING_ONLY],
  ["toast.success", STRING_ONLY],
  ["toast.info", STRING_ONLY],
  ["toast.warning", STRING_ONLY],
  ["toast.message", STRING_ONLY],
  ["toast.loading", STRING_ONLY],
  ["confirm", new Set(["title", "description", "confirmText", "cancelText"])],
  ["Error", STRING_ONLY], // `Error("…")` and `new Error("…")`: messages shown to users (design §7.2)
]);

/**
 * UI_CALLS callees whose string flows into an object that code may inspect later (`e.message === "…"`),
 * not straight to the screen. T5's project-wide compared-value guard applies to candidates with these callees.
 * @type {ReadonlySet<string>}
 */
export const GUARDED_CALLEES = new Set(["Error"]);

/** Object-literal property names whose plain-string value is display text (`name` is deliberately absent: it is usually data). */
export const PROP_KEYS = new Set(["label", "title", "desc", "description", "text", "hint", "emptyText", "placeholder"]);

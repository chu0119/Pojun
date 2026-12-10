// Reviewed display-only overrides for the compared-value guard (Task 22, ruling R93).
//
// The use-site guard (usesites.mjs, design §7.2) blocks an object-literal prop when its exact text is compared ANYWHERE
// in the project. That is deliberately coarse, and it over-blocks a display label that merely shares its text with
// something compared elsewhere: the mention protocol in lib/chat-mentions.ts compares 资产 and 服务, so the sidebar
// entry and the assets-page tabs of the same name stayed Chinese in the en/ja/ko builds.
//
// DISPLAY_ONLY is a fixed list, in code, of prop sites a reviewer read and found to be display-only. Like PATCHES
// (patches/index.mjs) it has no config file, no CLI flag, no wildcard and no environment variable. An entry is
// default-deny: it applies only while the scan finds the text compared in EXACTLY the files it was reviewed against
// (`comparedIn`). Any difference (a new file compares the text, a listed file stops, the site's own file compares it)
// makes the entry VOID for that run, and the site is blocked as before: a new comparison somewhere may be a real one.
//
// How to add an entry: read the file and confirm every use of the label is display; take the compared-file set of the text
// from the scan (`ComparedValues.filesOf`); add the entry here, then update the counts pinned in test/display-only-real.test.mjs
// (it re-checks every entry against the real web/src) and add the text to the catalog.

const HAN = /\p{Script=Han}/u;

/**
 * @typedef {object} DisplayOnlyEntry
 * @property {string} file path relative to the collect root, forward slashes: the `file` the extractor reports
 * @property {string} text the Han string, NFC (as normalizeKey makes it)
 * @property {readonly string[]} comparedIn the exact, sorted list of files in which the scan finds `text` compared
 * @property {string} why one sentence: why the label is display-only
 */

const MENTION = "lib/chat-mentions.ts"; // compares 漏洞 资产 企业 接口 应用 域名 子域名 服务 as `@[资产#12 …]` protocol tokens
const TRANSCRIPT = "components/transcript.tsx"; // parses a backend summary with /工具\s+(\S+)\s+请求/

const SIDEBAR = "navigation/sidebar/sidebar-items.ts";
const ASSETS_PAGE = "app/(main)/function/assets/page.tsx";
const SYNC_PAGE = "app/(main)/function/sync/page.tsx";
const TASK_TABS = "app/(main)/function/tasks/detail/_tabs";

/** @type {DisplayOnlyEntry[]} */
const ENTRIES = [
  { file: SIDEBAR, text: "资产", comparedIn: [MENTION], why: "The title of a sidebar entry, only displayed (menu label, tooltip, search)." },
  { file: SIDEBAR, text: "工具", comparedIn: [TRANSCRIPT], why: "The title of a sidebar entry, only displayed (menu label, tooltip, search)." },
  ...["企业", "子域名", "应用", "服务", "接口"].map((text) => ({
    file: ASSETS_PAGE,
    text,
    comparedIn: [MENTION],
    why: "A tab title of the assets page, only rendered as {t.label}.",
  })),
  ...["子域名", "服务"].map((text) => ({
    file: SYNC_PAGE,
    text,
    comparedIn: [MENTION],
    why: "A label of the sync page's asset-type picker, only rendered as {t.label}.",
  })),
  ...["子域名", "应用", "服务", "接口"].map((text) => ({
    file: `${TASK_TABS}/assets-tab.tsx`,
    text,
    comparedIn: [MENTION],
    why: "A kind label of the task assets tab, only rendered as {item.label}.",
  })),
  ...["子域名", "服务"].map((text) => ({
    file: `${TASK_TABS}/coverage-graph-tab.tsx`,
    text,
    comparedIn: [MENTION],
    why: "A node-kind label of the coverage graph, only displayed (detail title, graph node text).",
  })),
  { file: `${TASK_TABS}/broadcast-tab.tsx`, text: "漏洞", comparedIn: [MENTION], why: "A broadcast kind label, only rendered as {meta.label}." },
  { file: "components/exploration-graph.tsx", text: "漏洞", comparedIn: [MENTION], why: "A node-kind label of the exploration graph, only rendered as {meta.label}." },
  { file: "components/chain/chain-inspector.tsx", text: "工具", comparedIn: [TRANSCRIPT], why: "The label of a link to the tools page, only rendered as {link.label}." },
];

/** Freeze an entry and its comparedIn: nothing may edit the reviewed list at run time. */
const frozen = (entry) => Object.freeze({ ...entry, comparedIn: Object.freeze([...entry.comparedIn]) });

/** @type {readonly Readonly<DisplayOnlyEntry>[]} the reviewed list; see the header for what an entry means */
export const DISPLAY_ONLY = Object.freeze(ENTRIES.map(frozen));

/**
 * Throw an Error naming the entry when the list is malformed: a non-empty string `file`, `text` and `why`; `text` with Han
 * and NFC; `comparedIn` a non-empty array of unique strings in code-unit order that does not contain `file` (an override for
 * a file that compares the value itself is meaningless); no two entries with the same (file, text).
 * @param {unknown} list
 */
export function validateDisplayOnly(list) {
  if (!Array.isArray(list)) throw new Error("display-only list must be an array");
  const seen = new Map();
  list.forEach((entry, index) => {
    const fail = (problem) => {
      const label = entry !== null && typeof entry === "object" && !Array.isArray(entry) ? `${JSON.stringify(entry.file)} ${JSON.stringify(entry.text)}` : JSON.stringify(entry);
      throw new Error(`display-only entry ${index} (${label}): ${problem}`);
    };
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) fail("must be an object");
    for (const field of ["file", "text", "why"]) {
      if (typeof entry[field] !== "string" || entry[field] === "") fail(`${field} must be a non-empty string`);
    }
    if (!HAN.test(entry.text)) fail("text must contain Han");
    if (entry.text.normalize("NFC") !== entry.text) fail("text must be NFC-normalized");
    const { comparedIn, file } = entry;
    if (!Array.isArray(comparedIn) || comparedIn.length === 0) fail("comparedIn must be a non-empty array");
    if (!comparedIn.every((f) => typeof f === "string")) fail("comparedIn must hold strings");
    if (new Set(comparedIn).size !== comparedIn.length) fail("comparedIn must not repeat a file");
    if (!comparedIn.every((f, i) => i === 0 || comparedIn[i - 1] <= f)) fail("comparedIn must be sorted");
    if (comparedIn.includes(file)) fail("comparedIn must not contain the entry's own file");
    const key = JSON.stringify([file, entry.text]);
    if (seen.has(key)) fail(`duplicates entry ${seen.get(key)}`);
    seen.set(key, index);
  });
}

/**
 * Resolve the list against the scan of THIS run. An entry whose `comparedIn` is not exactly `compared.filesOf(text)` is
 * void (`compared-in-changed`); the others are handed to collectFile per file, which marks what it finds. Validates the list.
 *
 * The state of an entry that matches is `{ entry, seen, applied }`: collectFile sets `seen` when the file has a prop site
 * with the text (the guard is asked about it), and `applied` when that site, unblocked, ended up as a candidate (a prop
 * inside a unit or template is demoted to a skip: blocked for another reason, so the entry is neither applied nor void).
 * @param {readonly DisplayOnlyEntry[]} list
 * @param {import("./usesites.mjs").ComparedValues} compared
 */
export function planOverrides(list, compared) {
  validateDisplayOnly(list);
  const states = list.map((entry) => {
    const found = compared.filesOf(entry.text);
    const matches = found.length === entry.comparedIn.length && found.every((f, i) => f === entry.comparedIn[i]);
    return { entry, matches, seen: false, applied: false };
  });
  /** @type {Map<string, Map<string, (typeof states)[number]>>} file -> text -> state, active entries only */
  const byFile = new Map();
  for (const state of states) {
    if (!state.matches) continue;
    const texts = byFile.get(state.entry.file) ?? byFile.set(state.entry.file, new Map()).get(state.entry.file);
    texts.set(state.entry.text, state);
  }
  return {
    /** The active entries of `file` by text, for collectFile; undefined when it has none. */
    forFile: (file) => byFile.get(file),
    /** Call after every file was collected. `voided` is in list order. */
    report() {
      const voided = [];
      for (const { entry, matches, seen } of states) {
        const reason = !matches ? "compared-in-changed" : !seen ? "site-not-found" : null;
        if (reason) voided.push({ file: entry.file, text: entry.text, reason });
      }
      return { applied: states.filter((s) => s.applied).length, voided };
    },
  };
}

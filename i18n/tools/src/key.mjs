// Catalog key helpers: normalization, placeholder / protected-token extraction, release comparison.

/**
 * Catalog key = Unicode NFC only. Callers collapse JSX whitespace themselves; this never trims.
 * @param {string} text
 * @returns {string}
 */
export function normalizeKey(text) {
  return text.normalize("NFC");
}

/**
 * Positional placeholders and numbered JSX tags, in order of appearance (duplicates kept).
 * @param {string} text
 * @returns {string[]}
 */
export function placeholders(text) {
  return text.match(/\{\d+\}|<\/?\d+>/g) ?? [];
}

/** @typedef {{major: number, minor: number, patch: number}} Version */

/**
 * Parse `vX.Y.Z` or `X.Y.Z`. Anything else (including `0.3.95-dev`) throws: a release string we
 * cannot order must never be silently treated as old or new.
 * @param {string} release
 * @returns {Version}
 */
export function parseVersion(release) {
  const m = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(release);
  if (!m) throw new Error(`invalid version ${JSON.stringify(release)}: expected vX.Y.Z or X.Y.Z`);
  return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]) };
}

/**
 * Numeric X.Y.Z comparison. Negative if a < b, 0 if equal, positive if a > b.
 * @param {string} a
 * @param {string} b
 * @returns {number}
 */
export function compareVersions(a, b) {
  const x = parseVersion(a);
  const y = parseVersion(b);
  return x.major - y.major || x.minor - y.minor || x.patch - y.patch;
}

// ---- protected tokens -------------------------------------------------------------------------
// Text a translation must reproduce verbatim. Each kind is collected as {index, text} candidates;
// candidates that start inside an earlier accepted one are dropped, so e.g. a path inside a URL or a
// code span is reported once, as part of the larger token.

const CODE_SPAN = /`[^`\n]+`/g;
const CWE = /\bCWE-\d+\b/g;
const MITRE = /\bT\d{4}(?:\.\d{3})?\b/g;
const PRODUCT = /\b(?:POJUN|Pojun)\b/g;
const FLAG = /(?<![\w-])-{1,2}[A-Za-z][\w-]*(?:=[A-Za-z0-9._:/%-]+)?/g;
const ENV_ASSIGN = /\b[A-Z][A-Z0-9_]{2,}=[A-Za-z0-9._:/%-]+/g;

// URL characters are printable ASCII minus whitespace, ) " ' ` < >. ASCII-only is deliberate: Chinese
// text is routinely glued to a URL without a space ("访问https://a.com查看"), and every CJK character
// and CJK punctuation mark (，。、) ends the URL. Tradeoff: a URL with a raw non-ASCII tail
// (".../wiki/渗透测试") is cut at the first such character.
const URL_RE = /https?:\/\/[^\x00-\x20\x7f-￿)"'`<>]+/gi;

/** @param {string} raw */
function urlToken(raw) {
  const token = raw.replace(/[.,;:!?]+$/, "");
  return /^https?:\/\/$/i.test(token) ? null : token; // "https://," is a scheme mention, not a URL
}

// Path: a maximal run of [A-Za-z0-9_.~@%+/-] containing "/" is classified as follows.
//   rooted    "/..." or "~/...": at least 2 non-empty segments ("~" counts as one) and an ASCII letter.
//   relative  at least 2 non-empty segments whose last one ends in ".ext" (ext starts with a letter).
// Everything else is NOT a path: "1/2", "2026/12/04", "/12/04", "and/or", "TCP/UDP", "I/O", "HTTP/1.1"
// (ext starts with a digit), "192.168.1.0/24", a lone "/api". Known harmless false positive: "Next.js/React.js".
const PATH_RUN = /[A-Za-z0-9_.~@%+/-]+/g;
const EXTENSION = /\.[A-Za-z][A-Za-z0-9]{0,9}$/;

/** @param {string} run */
function pathToken(run) {
  if (!run.includes("/")) return null;
  const token = run.replace(/\.+$/, ""); // sentence-final period
  const rooted = token.startsWith("/");
  const segments = (rooted ? token.slice(1) : token).split("/");
  if (segments.at(-1) === "") segments.pop(); // one trailing slash ("/var/log/") is fine
  if (segments.length < 2 || segments.some((s) => s === "")) return null;
  const isRooted = (rooted || segments[0] === "~") && /[A-Za-z]/.test(token);
  return isRooted || EXTENSION.test(segments.at(-1)) ? token : null;
}

/**
 * @param {RegExp} re
 * @param {string} text
 * @param {(raw: string) => string | null} [accept]
 */
function* candidates(re, text, accept = (raw) => raw) {
  for (const m of text.matchAll(re)) {
    const token = accept(m[0]);
    if (token) yield { index: m.index, text: token };
  }
}

/**
 * URLs, `code` spans (backticks included), file paths, CWE-n, MITRE T#### / T####.###, and the product
 * names POJUN / Pojun; in order of first appearance, de-duplicated.
 * @param {string} text
 * @returns {string[]}
 */
export function protectedTokens(text) {
  const found = [
    ...candidates(CODE_SPAN, text),
    ...candidates(URL_RE, text, urlToken),
    ...candidates(PATH_RUN, text, pathToken),
    ...candidates(CWE, text),
    ...candidates(MITRE, text),
    ...candidates(PRODUCT, text),
    ...candidates(FLAG, text),
    ...candidates(ENV_ASSIGN, text),
  ].sort((a, b) => a.index - b.index || b.text.length - a.text.length);

  const tokens = [];
  let end = 0;
  for (const { index, text: token } of found) {
    if (index < end) continue;
    end = index + token.length;
    tokens.push(token);
  }
  return [...new Set(tokens)];
}

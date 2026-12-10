// The translation catalog: i18n/catalog.jsonl, one JSON object per line, sorted by key.
// See docs/superpowers/specs/2026-12-04-i18n-localization-design.md section 7.1.

import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { parseVersion } from "./key.mjs";

/** @typedef {"en"|"ja"|"ko"} Lang */
/** @typedef {{k:string,en?:string,ja?:string,ko?:string,locked:boolean,refs:string[],since:string,stale?:string}} Entry */

/** @type {Lang[]} */
const LANGS = ["en", "ja", "ko"];
// Serialization order; also the set of allowed fields.
const FIELDS = ["k", "en", "ja", "ko", "locked", "refs", "since", "stale"];

// Plain UTF-16 code-unit order: deterministic everywhere, unlike localeCompare, and the same as Array#sort.
const byCodeUnit = (/** @type {string} */ a, /** @type {string} */ b) => (a < b ? -1 : a > b ? 1 : 0);

/** Copy of a row with fields in canonical order and absent optional fields omitted. */
function canonical(/** @type {Entry} */ row) {
  /** @type {any} */
  const out = {};
  for (const f of FIELDS) {
    if (row[f] !== undefined) out[f] = f === "refs" ? [...row.refs] : row[f];
  }
  return /** @type {Entry} */ (out);
}

/** Parse and validate one JSONL line; every failure names the line. */
function parseRow(/** @type {string} */ json, /** @type {number} */ lineNo) {
  const fail = (/** @type {string} */ msg) => new Error(`catalog line ${lineNo}: ${msg}`);
  let obj;
  try {
    obj = JSON.parse(json);
  } catch (err) {
    throw fail(`invalid JSON (${/** @type {Error} */ (err).message})`);
  }
  if (obj === null || typeof obj !== "object" || Array.isArray(obj)) throw fail("expected a JSON object");
  for (const key of Object.keys(obj)) {
    if (!FIELDS.includes(key)) throw fail(`unknown field "${key}"`); // dropping it on save would lose data
  }
  if (typeof obj.k !== "string") throw fail('"k" must be a string');
  if (typeof obj.locked !== "boolean") throw fail('"locked" must be a boolean');
  if (!Array.isArray(obj.refs) || !obj.refs.every((/** @type {unknown} */ r) => typeof r === "string")) {
    throw fail('"refs" must be an array of strings');
  }
  if (typeof obj.since !== "string") throw fail('"since" must be a string');
  for (const f of [...LANGS, "stale"]) {
    if (obj[f] !== undefined && typeof obj[f] !== "string") throw fail(`"${f}" must be a string`);
  }
  return canonical(obj);
}

export class Catalog {
  /** @type {Map<string, Entry>} */
  #rows = new Map();

  /**
   * @param {string} text contents of a catalog.jsonl (blank lines and CRLF are tolerated)
   * @returns {Catalog}
   */
  static fromJsonl(text) {
    const catalog = new Catalog();
    text.split("\n").forEach((line, i) => {
      if (line.trim() === "") return;
      const row = parseRow(line, i + 1);
      if (catalog.#rows.has(row.k)) throw new Error(`catalog line ${i + 1}: duplicate key ${JSON.stringify(row.k)}`);
      catalog.#rows.set(row.k, row);
    });
    return catalog;
  }

  /**
   * A copy: changing it does not change the catalog (locked rows are only ever written via lock()).
   * @param {string} k
   * @returns {Entry | undefined}
   */
  get(k) {
    const row = this.#rows.get(k);
    return row && canonical(row);
  }

  /**
   * Copies of every row (locked and stale included), sorted by key. The translator reads these to decide what
   * to request and which stale rows can serve as hints; there is no other way to enumerate the catalog.
   * @returns {Entry[]}
   */
  rows() {
    return [...this.#rows.values()].sort((a, b) => byCodeUnit(a.k, b.k)).map(canonical);
  }

  /**
   * Set one language of an existing row. Silently a no-op on a locked row. Rows are created by touch().
   * @param {string} k
   * @param {Lang} lang
   * @param {string} text
   */
  set(k, lang, text) {
    if (!LANGS.includes(lang)) throw new Error(`unknown language ${JSON.stringify(lang)}`);
    if (typeof text !== "string") throw new TypeError("translation text must be a string");
    const row = this.#rows.get(k);
    if (!row) throw new Error(`no catalog row for key ${JSON.stringify(k)} (rows are created by touch)`);
    if (row.locked) return;
    row[lang] = text;
  }

  /**
   * Keys (input order, de-duplicated) that are absent or lack a non-empty translation for any of `langs`.
   * Locked rows are never reported.
   * @param {string[]} keys
   * @param {Lang[]} langs
   * @returns {string[]}
   */
  missing(keys, langs) {
    const out = new Set();
    for (const k of keys) {
      const row = this.#rows.get(k);
      if (row?.locked) continue;
      if (!row || langs.some((l) => !(row[l]?.length > 0))) out.add(k);
    }
    return [...out];
  }

  /**
   * Record one extraction run. Keys in `seen` get a row (new rows: since=release, unlocked, untranslated),
   * their refs replaced by the given list (sorted, de-duplicated) and any stale mark cleared. Rows not in
   * `seen` are marked stale=release unless already stale (the earliest stale release is kept).
   * Locked rows are skipped entirely (spec 7.1 / 7.9 #7: they survive a sync unchanged): no refs refresh,
   * no stale mark set or cleared. They are never pruned, so nothing needs them marked.
   * @param {Map<string, string[]>} seen key -> files referencing it
   * @param {string} release e.g. "v0.4.131"
   */
  touch(seen, release) {
    parseVersion(release); // a release we cannot order would poison pruneStale later
    for (const [k, refs] of seen) {
      let row = this.#rows.get(k);
      if (row?.locked) continue;
      if (!row) {
        row = { k, locked: false, refs: [], since: release };
        this.#rows.set(k, row);
      }
      row.refs = [...new Set(refs)].sort(); // default sort = UTF-16 code-unit order
      delete row.stale;
    }
    for (const row of this.#rows.values()) {
      if (!row.locked && !seen.has(row.k) && row.stale === undefined) row.stale = release;
    }
  }

  /**
   * Mark rows locked (human-edited). Throws, changing nothing, if any key has no row.
   * @param {string[]} keys
   */
  lock(keys) {
    for (const k of keys) {
      if (!this.#rows.has(k)) throw new Error(`cannot lock: no catalog row for key ${JSON.stringify(k)}`);
    }
    for (const k of keys) /** @type {Entry} */ (this.#rows.get(k)).locked = true;
  }

  /**
   * Drop rows that have been stale for at least `keepReleases` releases. Distance is the patch-number
   * difference when major.minor match; a row stale since an older major.minor is always dropped; a row
   * stale since a newer one than `currentRelease` is kept. Locked and non-stale rows are never dropped.
   * @param {string} currentRelease
   * @param {number} keepReleases non-negative integer
   */
  pruneStale(currentRelease, keepReleases) {
    const current = parseVersion(currentRelease);
    if (!Number.isInteger(keepReleases) || keepReleases < 0) {
      throw new RangeError(`keepReleases must be a non-negative integer, got ${String(keepReleases)}`);
    }
    for (const [k, row] of this.#rows) {
      if (row.locked || row.stale === undefined) continue;
      const stale = parseVersion(row.stale);
      const line = stale.major - current.major || stale.minor - current.minor;
      if (line < 0 || (line === 0 && current.patch - stale.patch >= keepReleases)) this.#rows.delete(k);
    }
  }

  /**
   * Canonical text: rows sorted by `k`, fixed field order, one object per line, trailing newline;
   * the empty catalog is the empty string.
   * @returns {string}
   */
  toJsonl() {
    return [...this.#rows.values()]
      .sort((a, b) => byCodeUnit(a.k, b.k))
      .map((row) => JSON.stringify(canonical(row)) + "\n")
      .join("");
  }
}

/**
 * @param {string | URL} path
 * @returns {Promise<Catalog>}
 */
export async function loadCatalog(path) {
  return Catalog.fromJsonl(await readFile(path, "utf8"));
}

/**
 * Atomic: the text goes to `<path>.<pid>.tmp` in the same directory, is flushed to disk, then renamed over `path`, so
 * a kill or a full disk leaves either the old file or the new one, never a torn catalog. On failure the temp file is
 * removed and the old file is untouched. (No directory fsync: AGENTS.md.)
 * @param {string | URL} path
 * @param {Catalog} catalog
 * @returns {Promise<void>}
 */
export async function saveCatalog(path, catalog) {
  const target = path instanceof URL ? fileURLToPath(path) : path;
  const tmp = `${target}.${process.pid}.tmp`;
  try {
    await writeFile(tmp, catalog.toJsonl(), { encoding: "utf8", flush: true });
    await rename(tmp, target);
  } catch (err) {
    await rm(tmp, { force: true }).catch(() => {}); // the write's error is the one to report
    throw err;
  }
}

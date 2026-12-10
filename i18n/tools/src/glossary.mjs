// The security-term glossary: i18n/glossary.yml. See docs/superpowers/specs/2026-12-04-i18n-localization-design.md
// sections 7.1 and 7.7.

import { readFile } from "node:fs/promises";
import { parse } from "yaml";

/** @typedef {{terms: {zh: string, en: string, ja: string, ko: string}[]}} Glossary */

const FIELDS = ["zh", "en", "ja", "ko"];

/**
 * Read and check the glossary. Throws, naming the file, on anything malformed: this file pins what
 * a security term means in three languages, so a half-read glossary must never be used silently.
 * @param {string} path
 * @returns {Promise<Glossary>}
 */
export async function loadGlossary(path) {
  let text;
  try {
    text = await readFile(path, "utf8");
  } catch (err) {
    throw new Error(`glossary ${path}: cannot read: ${err.message}`, { cause: err });
  }

  let doc;
  try {
    doc = parse(text);
  } catch (err) {
    throw new Error(`glossary ${path}: invalid YAML: ${err.message}`, { cause: err });
  }

  const list = doc?.terms;
  if (!Array.isArray(list)) throw new Error(`glossary ${path}: expected a "terms" list at the top level`);

  const firstSeen = new Map(); // zh -> index of its first entry
  const terms = list.map((entry, i) => {
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
      throw new Error(`glossary ${path}: terms[${i}] must be a mapping with ${FIELDS.join(", ")}`);
    }
    const named = typeof entry.zh === "string" && entry.zh !== "";
    const label = named ? `terms[${i}] (${JSON.stringify(entry.zh)})` : `terms[${i}]`;
    for (const field of FIELDS) {
      const value = entry[field];
      if (typeof value !== "string" || value.trim() === "") {
        throw new Error(`glossary ${path}: ${label}: "${field}" must be a non-empty string`);
      }
    }
    if (firstSeen.has(entry.zh)) {
      const first = firstSeen.get(entry.zh);
      throw new Error(`glossary ${path}: duplicate zh ${JSON.stringify(entry.zh)} at terms[${i}] (first at terms[${first}])`);
    }
    firstSeen.set(entry.zh, i);
    return { zh: entry.zh, en: entry.en, ja: entry.ja, ko: entry.ko };
  });
  return { terms };
}

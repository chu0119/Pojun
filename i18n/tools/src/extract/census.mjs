// Census of a collect run: the counts the CLI prints and the README records. Pure functions over
// {candidates, skipped}; the definition of "distinct fragments" is the one every earlier census used, so numbers
// stay comparable from one task to the next.

// The two reasons that mean the extractor could not decide a position at all, as opposed to a position that is
// data on purpose (compared-value, case-label, object-key, enum-value, regex).
const UNDECIDED = new Set(["inline-elements", "unsupported-shape"]);

/**
 * distinctFragments = |distinct candidate keys| + |distinct skipped texts|: a text that is both a key and a skipped
 * text counts in both terms (a sum, not a union). inlineOrUnsupported = distinct skipped texts with at least one
 * inline-elements or unsupported-shape skip; its share is that over distinctFragments (0 when there are none).
 * byPosition / byReason hold only what occurs, by descending count then name.
 * @param {{candidates: {key: string, position: string}[], skipped: {text: string, reason: string}[]}} collected
 */
export function summarize({ candidates, skipped }) {
  const keys = new Set(candidates.map((c) => c.key));
  const texts = new Set(skipped.map((s) => s.text));
  const undecided = new Set(skipped.filter((s) => UNDECIDED.has(s.reason)).map((s) => s.text));
  const distinctFragments = keys.size + texts.size;
  return {
    candidates: candidates.length,
    byPosition: tally(candidates.map((c) => c.position)),
    distinctKeys: keys.size,
    skipped: skipped.length,
    byReason: tally(skipped.map((s) => s.reason)),
    distinctSkippedTexts: texts.size,
    distinctFragments,
    inlineOrUnsupported: undecided.size,
    inlineOrUnsupportedShare: distinctFragments === 0 ? 0 : undecided.size / distinctFragments,
  };
}

/** @returns {Record<string, number>} occurrences of each value, in descending count then name order */
function tally(values) {
  const counts = new Map();
  for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1);
  const rows = [...counts].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));
  return Object.fromEntries(rows);
}

/** The summary as the lines the CLI prints (no trailing newline). */
export function formatSummary(s) {
  const rows = (counts) => Object.entries(counts).map(([name, n]) => `  ${name}: ${n}`);
  const percent = (s.inlineOrUnsupportedShare * 100).toFixed(1);
  return [
    `candidates: ${s.candidates}`,
    ...rows(s.byPosition),
    `distinct keys: ${s.distinctKeys}`,
    `skipped: ${s.skipped}`,
    ...rows(s.byReason),
    `distinct skipped texts: ${s.distinctSkippedTexts}`,
    `distinct fragments: ${s.distinctFragments}`,
    `inline-elements or unsupported-shape: ${s.inlineOrUnsupported} of ${s.distinctFragments} distinct fragments (${percent}%)`,
  ].join("\n");
}

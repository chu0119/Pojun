import { test, describe, before } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { collectProject } from "../src/extract/collect.mjs";
import { comparedValues } from "../src/extract/usesites.mjs";
import { DISPLAY_ONLY } from "../src/extract/display-only.mjs";

// The reviewed list against the REAL web/src (the vendored upstream tree this branch carries). These are the checks a
// sync PR must keep green: an entry that no longer matches the real scan is a void entry, and a void entry is a
// display label that went back to Chinese in the en/ja/ko builds. The same test runs on main and, in the sync gate, on
// main merged with a newer upstream release, so every number here must hold on both trees. The candidate totals change
// with almost every release, so they are only compared with each other (exactly 18 more with the list). The
// compared-value counts (30, 12) and their three files are still absolute: they change only when upstream starts or
// stops comparing one of these strings; a sync that does fails here until the test is made to hold on both trees.

const WEB_SRC = fileURLToPath(new URL("../../../web/src", import.meta.url));

describe("DISPLAY_ONLY on the real web/src (Task 22)", () => {
  let without; // the scan with no overrides: how the guard behaved before the list
  let withList;
  let scan; // the project's compared values, from the same files

  before(async () => {
    without = await collectProject(WEB_SRC, { displayOnly: [] });
    withList = await collectProject(WEB_SRC);
    const sources = new Map();
    for (const name of withList.files) sources.set(name, await readFile(join(WEB_SRC, name), "utf8"));
    scan = comparedValues(sources);
  });

  const comparedValueSites = (r) => r.skipped.filter((s) => s.reason === "compared-value");

  test("all 18 entries apply and none is void", () => {
    assert.equal(DISPLAY_ONLY.length, 18);
    assert.deepEqual(withList.overrides, { applied: 18, voided: [] });
    assert.deepEqual(without.overrides, { applied: 0, voided: [] });
  });

  test("for every entry the real scan finds the text compared in exactly the files the entry names", () => {
    for (const e of DISPLAY_ONLY) assert.deepEqual(scan.filesOf(e.text), e.comparedIn, `${e.file} ${e.text}`);
  });

  test("compared-value sites drop from 30 to 12; the 12 left are the protocol tokens, the transcript parser and the Error messages", () => {
    assert.equal(comparedValueSites(without).length, 30);
    const left = comparedValueSites(withList);
    assert.equal(left.length, 12);
    assert.deepEqual([...new Set(left.map((s) => s.file))].sort(), ["components/approval-execution-focus.tsx", "components/transcript.tsx", "lib/chat-mentions.ts"]);
    // and exactly the 18 unblocked sites are the ones that left the list: nothing else changed in `skipped`
    const key = (s) => `${s.file}:${s.line}:${s.text}:${s.reason}`;
    const kept = new Set(withList.skipped.map(key));
    const gone = without.skipped.filter((s) => !kept.has(key(s)));
    assert.equal(gone.length, 18);
    assert.ok(gone.every((s) => s.reason === "compared-value"));
    assert.equal(withList.skipped.length, without.skipped.length - 18);
  });

  test("candidates grow by exactly 18, every one a prop, in the entries' files, with the entry's text", () => {
    assert.equal(withList.candidates.length, without.candidates.length + 18);
    const had = new Set(without.candidates.map((c) => `${c.file}:${c.start}`));
    const added = withList.candidates.filter((c) => !had.has(`${c.file}:${c.start}`));
    assert.deepEqual(
      added.map((c) => [c.file, c.key, c.position]).sort(),
      DISPLAY_ONLY.map((e) => [e.file, e.text, "prop"]).sort(),
    );
  });

  test("the protocol-token file and the transcript parser's file are untouched: nothing in them is unblocked", () => {
    const inFile = (r, file) => r.candidates.filter((c) => c.file === file).length;
    for (const file of ["lib/chat-mentions.ts", "components/transcript.tsx", "components/approval-execution-focus.tsx"]) {
      assert.equal(inFile(withList, file), inFile(without, file), file);
    }
  });
});

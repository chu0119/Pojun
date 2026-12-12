import { test, describe, before } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { collectShellFile } from "../src/extract/shell.mjs";

const INSTALL_SH = fileURLToPath(new URL("../../../install.sh", import.meta.url));
const HAN = /\p{Script=Han}/u;

describe("collectShellFile on the real install.sh (Task 2)", () => {
  let source;
  let result;

  before(async () => {
    source = await readFile(INSTALL_SH, "utf8");
    result = collectShellFile("install.sh", source);
  });

  test("collectShellFile does not throw on the real file", () => {
    assert.ok(result.candidates.length > 0);
  });

  test("every Han character outside a comment is covered by exactly one candidate or one skip", () => {
    const lines = source.split("\n");
    const lineStarts = [];
    let offset = 0;
    for (const l of lines) {
      lineStarts.push(offset);
      offset += l.length + 1;
    }
    const skippedLineNumbers = new Set(result.skipped.map((s) => s.line));
    const uncovered = [];
    for (let i = 0; i < lines.length; i++) {
      const lineText = lines[i];
      if (/^\s*#/.test(lineText)) continue; // comments are never reported
      for (let k = 0; k < lineText.length; k++) {
        if (!HAN.test(lineText[k])) continue;
        const abs = lineStarts[i] + k;
        const insideCandidate = result.candidates.some((c) => c.start <= abs && abs < c.end);
        const onSkippedLine = skippedLineNumbers.has(i + 1);
        if (!insideCandidate && !onSkippedLine) uncovered.push({ line: i + 1, char: lineText[k] });
      }
    }
    assert.deepEqual(uncovered, []);
  });

  test("the docker-compose.yml heredoc's Chinese lines are reported as shell-file-output, not candidates", () => {
    const composeSkips = result.skipped.filter((s) => s.text.includes("POSTGRES_PASSWORD"));
    assert.ok(composeSkips.length > 0);
    for (const s of composeSkips) assert.equal(s.reason, "shell-file-output");
    for (const c of result.candidates) assert.ok(!c.key.includes("POSTGRES_PASSWORD"));
  });

  test("no real double-quoted or heredoc candidate's key keeps a raw `$`: every expansion is a placeholder (or the unit is a skip)", () => {
    // A raw `$` in such a key would be escaped by the emitter and printed literally in every translated copy (the
    // `${mem_mb:-?}` / `${base%%...}` / `$0` shapes): see makeCandidate in extract/shell.mjs.
    const raw = result.candidates.filter((c) => c.quote !== "single" && c.key.includes("$"));
    assert.deepEqual(raw.map((c) => `${c.line}: ${c.key}`), []);
  });

  test("no real candidate's key is free of Han characters", () => {
    for (const c of result.candidates) assert.ok(HAN.test(c.key), `${c.file}:${c.line} ${JSON.stringify(c.key)}`);
  });

  test("every candidate's span is untouched by its neighbors: replacing each span with itself rebuilds install.sh byte-for-byte", () => {
    const sorted = [...result.candidates].sort((a, b) => a.start - b.start);
    let rebuilt = "";
    let pos = 0;
    for (const c of sorted) {
      assert.ok(c.start >= pos, `candidate at line ${c.line} overlaps the previous one`);
      rebuilt += source.slice(pos, c.start) + source.slice(c.start, c.end);
      pos = c.end;
    }
    rebuilt += source.slice(pos);
    assert.equal(rebuilt, source);
  });
});

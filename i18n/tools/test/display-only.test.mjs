import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { collectSources, collectProject } from "../src/extract/collect.mjs";
import { comparedValues, isCompared, isComparedMessage } from "../src/extract/usesites.mjs";
import { DISPLAY_ONLY, validateDisplayOnly } from "../src/extract/display-only.mjs";

// Task 22 (ruling R93): a reviewed, default-deny list that lets a display label through the compared-value guard when
// the project scan finds the text compared in EXACTLY the files the entry was reviewed against.

// `files` is a plain {name: source} object; the extractor takes a Map and keeps its iteration order. `list` is the
// display-only list; every test passes one, so none of them depends on the real DISPLAY_ONLY.
const run = (files, list) => collectSources(new Map(Object.entries(files)), { displayOnly: list });
const skipsIn = (r, file) => r.skipped.filter((s) => s.file === file).map((s) => [s.text, s.reason]);
const propKeys = (r, file) => r.candidates.filter((c) => c.file === file && c.position === "prop").map((c) => c.key);
const entry = (over = {}) => ({ file: "a.tsx", text: "服务", comparedIn: ["b.ts"], why: "a tab title; only ever rendered", ...over });

// a.tsx shows 服务 as a tab label next to a decoy 其他 nothing compares. b.ts compares 服务 (a regex: a protocol token).
const A = 'export const TABS = [{ key: "service", label: "服务" }, { key: "other", label: "其他" }];\n';
const B = "export const RE = /@\\[(服务)#/;\n";
const FILES = { "a.tsx": A, "b.ts": B };
// c.tsx has the very same display prop: an entry for a.tsx must never unblock it.
const C = 'export const OTHER_TABS = [{ label: "服务" }];\n';

describe("an entry unblocks its prop site when the compared-file set is exactly the reviewed one", () => {
  test("without an entry the prop is one compared-value skip and no candidate (the decoy is a candidate: the scan is on)", () => {
    const r = run(FILES, []);
    assert.deepEqual(propKeys(r, "a.tsx"), ["其他"]);
    assert.deepEqual(skipsIn(r, "a.tsx"), [["服务", "compared-value"]]);
    assert.deepEqual(r.overrides, { applied: 0, voided: [] });
  });

  test("with the entry it is an ordinary prop candidate, no skip, applied 1; the rest of the result is unchanged", () => {
    const without = run(FILES, []);
    const r = run(FILES, [entry()]);
    assert.deepEqual(propKeys(r, "a.tsx"), ["服务", "其他"]);
    assert.deepEqual(skipsIn(r, "a.tsx"), []);
    assert.deepEqual(r.overrides, { applied: 1, voided: [] });
    const [c] = r.candidates;
    assert.equal(c.position, "prop");
    assert.equal(c.line, 1);
    assert.equal(A.slice(c.start, c.end), '"服务"'); // the span a rewrite replaces
    assert.deepEqual(r.candidates.slice(1), without.candidates); // only the one candidate is new
    assert.deepEqual(r.skipped, without.skipped.filter((s) => !(s.file === "a.tsx" && s.text === "服务")));
  });

  test("it is for the entry's own file only: the same prop in another file stays a compared-value skip", () => {
    const r = run({ ...FILES, "c.tsx": C }, [entry()]);
    assert.deepEqual(propKeys(r, "c.tsx"), []);
    assert.deepEqual(skipsIn(r, "c.tsx"), [["服务", "compared-value"]]);
    assert.equal(r.overrides.applied, 1);
  });

  test("a prop with another text in the entry's file is not unblocked (the entry is for one text)", () => {
    const files = { ...FILES, "a.tsx": 'export const T = [{ label: "服务" }, { label: "漏洞" }];\n', "b.ts": "export const RE = /@\\[(服务|漏洞)#/;\n" };
    const r = run(files, [entry()]);
    assert.deepEqual(propKeys(r, "a.tsx"), ["服务"]);
    assert.deepEqual(skipsIn(r, "a.tsx"), [["漏洞", "compared-value"]]);
  });

  test("two entries for the same file and text-set are independent: each counts once, in list order", () => {
    const files = { "a.tsx": 'export const T = [{ label: "服务" }, { label: "漏洞" }];\n', "b.ts": "export const RE = /@\\[(服务|漏洞)#/;\n" };
    const r = run(files, [entry(), entry({ text: "漏洞" })]);
    assert.deepEqual(propKeys(r, "a.tsx"), ["服务", "漏洞"]);
    assert.deepEqual(r.overrides, { applied: 2, voided: [] });
  });

  test("one entry covers every prop site with that text in that file, and counts once", () => {
    const a = 'export const T = [{ label: "服务" }, { title: "服务" }, { label: "其他" }];\nexport const U = { description: "服务" };\n';
    const r = run({ ...FILES, "a.tsx": a }, [entry()]);
    assert.deepEqual(propKeys(r, "a.tsx"), ["服务", "服务", "其他", "服务"]);
    assert.deepEqual(skipsIn(r, "a.tsx"), []);
    assert.deepEqual(r.overrides, { applied: 1, voided: [] }); // one entry, three sites
  });

  test("the site's text is matched after NFC, as the guard does: a compatibility ideograph in the source is the entry's text", () => {
    const a = 'export const T = [{ label: "\u{2F800}" }];\n'; // NFC: U+4E3D
    const files = { "a.tsx": a, "b.ts": "export const RE = /@\\[(\u4e3d)#/;\n" };
    const e = entry({ text: "\u4e3d" });
    assert.deepEqual(propKeys(run(files, []), "a.tsx"), []);
    const r = run(files, [e]);
    assert.deepEqual(propKeys(r, "a.tsx"), ["\u4e3d"]);
    assert.deepEqual(r.overrides, { applied: 1, voided: [] });
  });

  test("a prop value reached through a conditional is the same prop site (it keeps its expr position)", () => {
    const a = 'export const T = (on: boolean) => ({ label: on ? "服务" : "其他" });\n';
    const r = run({ ...FILES, "a.tsx": a }, [entry()]);
    assert.deepEqual(r.candidates.filter((c) => c.file === "a.tsx").map((c) => [c.key, c.position]), [["服务", "expr"], ["其他", "expr"]]);
    assert.deepEqual(skipsIn(r, "a.tsx"), []);
    assert.deepEqual(r.overrides, { applied: 1, voided: [] });
  });
});

describe("an entry is void when the scan's file set is not exactly comparedIn (default-deny)", () => {
  test("a third file starts comparing the text: void compared-in-changed, the site is skipped as today", () => {
    const files = { ...FILES, "c.ts": 'export const is = (s: string) => s === "服务";\n' };
    const r = run(files, [entry()]);
    assert.deepEqual(propKeys(r, "a.tsx"), ["其他"]);
    assert.deepEqual(skipsIn(r, "a.tsx"), [["服务", "compared-value"]]);
    assert.deepEqual(r.overrides, { applied: 0, voided: [{ file: "a.tsx", text: "服务", reason: "compared-in-changed" }] });
  });

  test("the listed file stops comparing it and nothing else does: void (the text is no longer compared, so the site is a plain candidate)", () => {
    const r = run({ ...FILES, "b.ts": "export const RE = /@\\[(别的)#/;\n" }, [entry()]);
    assert.deepEqual(propKeys(r, "a.tsx"), ["服务", "其他"]);
    assert.deepEqual(r.overrides, { applied: 0, voided: [{ file: "a.tsx", text: "服务", reason: "compared-in-changed" }] });
  });

  test("the comparison moved to another file: void, and the site is skipped (it is compared, but not where it was reviewed)", () => {
    const r = run({ "a.tsx": A, "b.ts": "export const RE = /@\\[(别的)#/;\n", "c.ts": "export const RE2 = /@\\[(服务)#/;\n" }, [entry()]);
    assert.deepEqual(skipsIn(r, "a.tsx"), [["服务", "compared-value"]]);
    assert.deepEqual(r.overrides, { applied: 0, voided: [{ file: "a.tsx", text: "服务", reason: "compared-in-changed" }] });
  });

  test("the site's own file also compares the text: void (an override for a file that compares the value itself is meaningless)", () => {
    const a = `${A}export const is = (s: string) => s === "服务";\n`;
    const r = run({ ...FILES, "a.tsx": a }, [entry()]);
    assert.deepEqual(propKeys(r, "a.tsx"), ["其他"]);
    assert.deepEqual(r.skipped.filter((s) => s.file === "a.tsx").map((s) => [s.text, s.reason]), [["服务", "compared-value"], ["服务", "compared-value"]]);
    assert.deepEqual(r.overrides, { applied: 0, voided: [{ file: "a.tsx", text: "服务", reason: "compared-in-changed" }] });
  });

  test("a second comparing file joining a two-file entry, and one leaving it, are both void", () => {
    const two = entry({ comparedIn: ["b.ts", "c.ts"] });
    const c = "export const RE2 = /@\\[(服务)#/;\n";
    assert.deepEqual(run({ ...FILES, "c.ts": c }, [two]).overrides, { applied: 1, voided: [] });
    assert.equal(run({ ...FILES, "c.ts": c, "d.ts": c }, [two]).overrides.applied, 0); // d.ts joined
    assert.equal(run(FILES, [two]).overrides.applied, 0); // c.ts left
  });

  test("void entries are listed in list order, next to the ones that applied", () => {
    const list = [entry({ text: "漏洞", comparedIn: ["zz.ts"] }), entry(), entry({ file: "gone.tsx" })];
    const r = run(FILES, list);
    assert.deepEqual(r.overrides, {
      applied: 1,
      voided: [
        { file: "a.tsx", text: "漏洞", reason: "compared-in-changed" },
        { file: "gone.tsx", text: "服务", reason: "site-not-found" },
      ],
    });
  });
});

describe("site-not-found: the reviewed prop site is not there any more", () => {
  const SITE_NOT_FOUND = [{ file: "a.tsx", text: "服务", reason: "site-not-found" }];

  test("the text is not in the file at all, or the file is not in the project", () => {
    assert.deepEqual(run({ ...FILES, "a.tsx": 'export const T = [{ label: "其他" }];\n' }, [entry()]).overrides, { applied: 0, voided: SITE_NOT_FOUND });
    assert.deepEqual(run({ "b.ts": B }, [entry()]).overrides, { applied: 0, voided: SITE_NOT_FOUND });
  });

  test("the text is there, but not as a prop: a toast, JSX text, an attribute and a prop named outside the allowlist", () => {
    const sources = [
      'export const f = () => toast("服务");\n',
      "export const P = () => <p>服务</p>;\n",
      'export const P = () => <b title="服务" />;\n',
      'export const T = [{ name: "服务" }];\n',
    ];
    for (const a of sources) assert.deepEqual(run({ ...FILES, "a.tsx": a }, [entry()]).overrides, { applied: 0, voided: SITE_NOT_FOUND }, a);
  });

  test("a site that another reason blocks is neither applied nor void: a prop inside a JSX unit is demoted, not unblocked", () => {
    const a = 'export const P = () => <p>请选择{[{ label: "服务" }].length}项</p>;\n';
    const r = run({ ...FILES, "a.tsx": a }, [entry()]);
    assert.deepEqual(propKeys(r, "a.tsx"), []);
    assert.deepEqual(skipsIn(r, "a.tsx"), [["服务", "inline-elements"]]);
    assert.deepEqual(r.overrides, { applied: 0, voided: [] });
  });
});

describe("the entry unblocks the object-literal prop guard only", () => {
  // `服务` in b.ts is a regex Han run, so it is a substring needle too: every Error below is guarded without the entry.
  const a = [
    'export const TABS = [{ label: "服务" }];',
    'export const e1 = () => new Error("服务");',
    "export const e2 = (id: string) => new Error(`服务：${id}`);",
    'export const e3 = (id: string) => new Error("服务：" + id);',
    "export const P = () => <p>服务</p>;",
    'export const Q = () => <b title="服务" />;',
    "",
  ].join("\n");
  const files = { ...FILES, "a.tsx": a };

  test("Error messages (plain, template, chain), JSX text and attributes behave exactly as without the entry", () => {
    const without = run(files, []);
    const r = run(files, [entry()]);
    const err = (res) => skipsIn(res, "a.tsx").filter(([, reason]) => reason === "compared-value");
    assert.equal(err(without).length, 4, "the prop and the three Error shapes are compared-value without the entry");
    assert.equal(err(r).length, 3, "only the prop is unblocked");
    assert.deepEqual(
      r.skipped.map((s) => [s.file, s.line, s.text, s.reason]),
      without.skipped.filter((s) => !(s.file === "a.tsx" && s.line === 1)).map((s) => [s.file, s.line, s.text, s.reason]),
    );
    // the one new candidate is the prop on line 1; JSX text and the attribute are candidates in both runs
    assert.deepEqual(r.candidates.filter((c) => !without.candidates.some((w) => w.start === c.start && w.file === c.file)).map((c) => [c.line, c.position]), [[1, "prop"]]);
    assert.deepEqual(r.overrides, { applied: 1, voided: [] });
  });
});

const made = [];
after(() => Promise.all(made.map((dir) => rm(dir, { recursive: true, force: true }))));

describe("validateDisplayOnly: every rule throws an Error that names the entry", () => {
  // Every message starts by naming the entry (its index in the list, and file and text where they are strings).
  const bad = (over, pattern) => names([entry(over)], pattern);
  const names = (list, pattern) =>
    assert.throws(
      () => validateDisplayOnly(list),
      (e) => e instanceof Error && /^display-only (?:entry \d+ \(|list )/.test(e.message) && pattern.test(e.message),
    );

  test("a valid list passes", () => {
    assert.doesNotThrow(() => validateDisplayOnly([entry(), entry({ text: "漏洞" }), entry({ file: "x/y.ts", comparedIn: ["a.ts", "b.ts"] })]));
    assert.doesNotThrow(() => validateDisplayOnly([]));
  });

  test("the list itself must be an array", () => {
    for (const list of [undefined, null, {}, "x"]) names(list, /display-only list must be an array/);
  });

  test("file, text and why: non-empty strings", () => {
    for (const field of ["file", "text", "why"]) {
      for (const value of ["", undefined, 5, null]) bad({ [field]: value }, new RegExp(`${field} must be a non-empty string`));
    }
  });

  test("an entry that is not an object", () => {
    for (const e of [null, "x", 5, []]) names([e], /display-only entry 0 .*must be an object/);
  });

  test("text must contain Han", () => bad({ text: "service" }, /text must contain Han/));

  test("text must be NFC (the form the scan and the catalog use)", () => {
    const nfd = "\u{2F800}"; // a CJK compatibility ideograph: NFC turns it into U+4E3D
    assert.notEqual(nfd.normalize("NFC"), nfd);
    bad({ text: nfd }, /text must be NFC-normalized/);
  });

  test("comparedIn: a non-empty array", () => {
    for (const value of [undefined, "b.ts", [], {}]) bad({ comparedIn: value }, /comparedIn must be a non-empty array/);
  });

  test("comparedIn: strings only", () => bad({ comparedIn: ["b.ts", 5] }, /comparedIn must hold strings/));

  test("comparedIn: sorted (code-unit order, as the files are)", () => {
    bad({ comparedIn: ["c.ts", "b.ts"] }, /comparedIn must be sorted/);
    assert.doesNotThrow(() => validateDisplayOnly([entry({ comparedIn: ["B.ts", "a.ts"] })])); // "B" < "a" in code units
    bad({ comparedIn: ["a.ts", "B.ts"] }, /comparedIn must be sorted/);
  });

  test("comparedIn: unique", () => bad({ comparedIn: ["b.ts", "b.ts"] }, /comparedIn must not repeat a file/));

  test("comparedIn must not contain the entry's own file", () => bad({ comparedIn: ["a.tsx", "b.ts"] }, /comparedIn must not contain the entry's own file/));

  test("no two entries with the same (file, text); a different file or a different text is fine", () => {
    names([entry(), entry({ comparedIn: ["c.ts"] })], /display-only entry 1 \("a\.tsx" "服务"\): duplicates entry 0/);
    assert.doesNotThrow(() => validateDisplayOnly([entry(), entry({ file: "z.tsx" }), entry({ text: "漏洞" })]));
  });

  test("the message names the entry by index, file and text", () => {
    names([entry(), entry({ why: "" })], /^display-only entry 1 \("a\.tsx" "服务"\): why must be a non-empty string$/);
  });

  test("a bad list is refused where it is used: collectSources and collectProject throw", async () => {
    assert.throws(() => run(FILES, [entry({ why: "" })]), /why must be a non-empty string/);
    const root = await mkdtemp(join(tmpdir(), "pojun-i18n-do-"));
    made.push(root);
    await writeFile(join(root, "a.ts"), "export const x = 1;\n");
    await assert.rejects(collectProject(root, { displayOnly: [entry({ why: "" })] }), /why must be a non-empty string/);
  });

  test("DISPLAY_ONLY itself is valid and frozen, entries and comparedIn included", () => {
    assert.doesNotThrow(() => validateDisplayOnly(DISPLAY_ONLY));
    assert.ok(Object.isFrozen(DISPLAY_ONLY));
    for (const e of DISPLAY_ONLY) assert.ok(Object.isFrozen(e) && Object.isFrozen(e.comparedIn), `${e.file} ${e.text}`);
    assert.equal(DISPLAY_ONLY.length, 18);
  });
});

describe("ComparedValues.filesOf and the unchanged scan API", () => {
  const sources = new Map([
    ["z.ts", 'export const a = (s: string) => s === "甲" || s.includes("乙");\n'],
    ["b.ts", 'export const RE = /@\\[(甲|丙)#/;\nexport const m = (o: any) => o["丁"];\n'],
    ["a.ts", 'export const x = "戊";\nexport const is = (s: string) => s !== "甲";\n'], // 戊 is only a plain string: not compared
  ]);
  const scan = comparedValues(sources);

  test("filesOf: the files that compare a value, sorted and without repeats; [] for an uncompared value", () => {
    assert.deepEqual(scan.filesOf("甲"), ["a.ts", "b.ts", "z.ts"]);
    assert.deepEqual(scan.filesOf("乙"), ["z.ts"]); // a substring-method argument compares it too
    assert.deepEqual(scan.filesOf("丙"), ["b.ts"]); // a regex run
    assert.deepEqual(scan.filesOf("丁"), ["b.ts"]); // a key
    assert.deepEqual(scan.filesOf("戊"), []);
    assert.deepEqual(scan.filesOf("没有"), []);
  });

  test("filesOf agrees with has() for every value, and returns a copy", () => {
    for (const value of scan) assert.ok(scan.filesOf(value).length > 0, value);
    for (const value of ["戊", "没有"]) assert.equal(scan.has(value), scan.filesOf(value).length > 0);
    const got = scan.filesOf("甲");
    got.push("x.ts");
    assert.deepEqual(scan.filesOf("甲"), ["a.ts", "b.ts", "z.ts"]);
  });

  test("filesOf normalizes to NFC like isCompared does", () => {
    const one = comparedValues(new Map([["a.ts", 'export const f = (s: string) => s === "丽";\n']]));
    assert.deepEqual(one.filesOf("\u{2F800}"), ["a.ts"]);
    assert.equal(isCompared("\u{2F800}", one), true);
  });

  test("the scan itself is unchanged: the same values in the same first-seen order, the same substrings, isCompared and isComparedMessage", () => {
    assert.deepEqual([...scan], ["甲", "乙", "丙", "丁"]); // z.ts, then b.ts, then a.ts: files in Map order, each in source order
    assert.deepEqual([...scan.substrings], ["乙", "甲", "丙"]);
    assert.equal(scan.has("甲") && scan.has("乙") && !scan.has("戊"), true);
    assert.equal(isCompared("丙", scan), true);
    assert.equal(isCompared("戊", scan), false);
    assert.equal(isComparedMessage("请求失败：乙不存在", scan), true); // contains the substring needle 乙
    assert.equal(isComparedMessage("请求失败：丁不存在", scan), false); // 丁 is compared exactly, never as a substring
  });
});

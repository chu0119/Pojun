import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import { link, mkdir, mkdtemp, readdir, rm, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Catalog, loadCatalog, saveCatalog } from "../src/catalog.mjs";

// One JSONL row as a string; defaults are a minimal valid row.
const row = (k, extra = {}) => JSON.stringify({ k, locked: false, refs: [], since: "v0.4.100", ...extra });
const catalogOf = (...rows) => Catalog.fromJsonl(rows.join("\n") + "\n");
const seenOf = (...keys) => new Map(keys.map((k) => [k, []]));
const keysOf = (c) => c.toJsonl().split("\n").filter(Boolean).map((l) => JSON.parse(l).k);

describe("toJsonl / fromJsonl", () => {
  test("an empty catalog serializes to the empty string (no stray newline)", () => {
    assert.equal(new Catalog().toJsonl(), "");
    assert.equal(Catalog.fromJsonl("").toJsonl(), "");
  });

  test("rows are sorted by key, fields are in fixed order, optional fields omitted, trailing newline", () => {
    const c = new Catalog();
    c.touch(new Map([["乙", ["b.tsx"]], ["a", ["x.tsx", "a.tsx"]]]), "v0.4.131");
    // Translations are set out of language order on purpose: output order must still be en, ja, ko.
    c.set("a", "ko", "에이");
    c.set("a", "en", "A");
    c.set("a", "ja", "エー");
    assert.equal(
      c.toJsonl(),
      '{"k":"a","en":"A","ja":"エー","ko":"에이","locked":false,"refs":["a.tsx","x.tsx"],"since":"v0.4.131"}\n' +
        '{"k":"乙","locked":false,"refs":["b.tsx"],"since":"v0.4.131"}\n',
    );
  });

  test("sorting is by UTF-16 code unit: not locale order, not code-point order", () => {
    const c = new Catalog();
    c.touch(seenOf("a", "B", "Ａ", "\u{1F600}"), "v0.4.131");
    // "B" (0x42) before "a" (0x61): localeCompare would put "a" first.
    // U+1F600 is the surrogate pair D83D DE00, so it sorts before U+FF21: code-point order would put U+FF21 first.
    assert.deepEqual(keysOf(c), ["B", "a", "\u{1F600}", "Ａ"]);
  });

  test("fromJsonl(toJsonl(x)).toJsonl() === toJsonl(x), including stale and locked rows", () => {
    const text =
      row("b", { en: "B", locked: true, refs: ["z.tsx"], since: "v0.4.120", stale: "v0.4.128" }) + "\n" +
      row("a", { en: "A", ja: "エー", ko: "에이" }) + "\n";
    const once = Catalog.fromJsonl(text).toJsonl();
    assert.equal(Catalog.fromJsonl(once).toJsonl(), once);
    assert.deepEqual(keysOf(Catalog.fromJsonl(once)), ["a", "b"]);
  });

  test("non-canonical input (field order, row order, CRLF, blank lines, no final newline) is canonicalized", () => {
    const messy =
      '{"since":"v0.4.1","refs":[],"locked":false,"en":"B","k":"b"}\r\n\r\n' +
      '{"stale":"v0.4.5","since":"v0.4.1","refs":["r.tsx"],"locked":true,"k":"a"}';
    assert.equal(
      Catalog.fromJsonl(messy).toJsonl(),
      '{"k":"a","locked":true,"refs":["r.tsx"],"since":"v0.4.1","stale":"v0.4.5"}\n' +
        '{"k":"b","en":"B","locked":false,"refs":[],"since":"v0.4.1"}\n',
    );
  });

  test("rejects malformed input loudly, naming the line", () => {
    assert.throws(() => Catalog.fromJsonl(row("a") + "\n{not json}\n"), /line 2/);
    assert.throws(() => Catalog.fromJsonl(row("a") + "\n" + row("a") + "\n"), /line 2.*duplicate/i);
    assert.throws(() => Catalog.fromJsonl(row("a", { extra: 1 }) + "\n"), /line 1.*extra/);
    assert.throws(() => Catalog.fromJsonl('{"k":"a","refs":[],"since":"v0.4.1"}\n'), /line 1.*locked/);
    assert.throws(() => Catalog.fromJsonl(row("a", { refs: "x.tsx" }) + "\n"), /line 1.*refs/);
    assert.throws(() => Catalog.fromJsonl(row("a", { en: 5 }) + "\n"), /line 1.*en/);
    assert.throws(() => Catalog.fromJsonl("[]\n"), /line 1/);
  });
});

describe("get / set", () => {
  test("get returns undefined for an unknown key", () => {
    assert.equal(new Catalog().get("nope"), undefined);
  });

  test("get returns a copy: mutating it does not change the catalog", () => {
    const c = catalogOf(row("a", { en: "A" }));
    const e = c.get("a");
    e.en = "hacked";
    e.locked = true;
    assert.equal(c.get("a").en, "A");
    assert.equal(c.get("a").locked, false);
  });

  test("set writes one language and keeps the others", () => {
    const c = catalogOf(row("a", { en: "A" }));
    c.set("a", "ja", "エー");
    assert.deepEqual(
      { en: c.get("a").en, ja: c.get("a").ja, ko: c.get("a").ko },
      { en: "A", ja: "エー", ko: undefined },
    );
  });

  test("set on a locked row changes nothing (existing text and absent languages alike)", () => {
    const c = catalogOf(row("a", { en: "Human EN", locked: true }));
    c.set("a", "en", "Machine EN");
    c.set("a", "ja", "機械");
    assert.equal(c.get("a").en, "Human EN");
    assert.equal(c.get("a").ja, undefined);
  });

  test("set throws for an unknown key (rows are created by touch), an unknown language, or non-string text", () => {
    const c = catalogOf(row("a"));
    assert.throws(() => c.set("missing", "en", "x"), /missing/);
    assert.throws(() => c.set("a", "fr", "x"), /fr/);
    assert.throws(() => c.set("a", "en", 5), /string/);
  });
});

describe("touch", () => {
  test("creates rows with since=release, unlocked, no translations; refs sorted and de-duplicated", () => {
    const c = new Catalog();
    c.touch(new Map([["k", ["b.tsx", "a.tsx", "b.tsx"]]]), "v0.4.131");
    assert.deepEqual(c.get("k"), { k: "k", locked: false, refs: ["a.tsx", "b.tsx"], since: "v0.4.131" });
  });

  test("an existing row keeps since and translations; refs are replaced", () => {
    const c = catalogOf(row("k", { en: "K", refs: ["old.tsx"], since: "v0.4.100" }));
    c.touch(new Map([["k", ["new.tsx"]]]), "v0.4.131");
    assert.deepEqual(c.get("k"), { k: "k", en: "K", locked: false, refs: ["new.tsx"], since: "v0.4.100" });
  });

  test("a key that is no longer seen is marked stale with the release it was first missed in", () => {
    const c = catalogOf(row("gone"), row("kept"));
    c.touch(seenOf("kept"), "v0.4.131");
    assert.equal(c.get("gone").stale, "v0.4.131");
    assert.equal(c.get("kept").stale, undefined);
    // Missed again in a later release: the earliest stale release is kept (pruning ages from it).
    c.touch(seenOf("kept"), "v0.4.135");
    assert.equal(c.get("gone").stale, "v0.4.131");
  });

  test("a stale row that is seen again is un-staled and the field disappears from the output", () => {
    const c = catalogOf(row("back", { stale: "v0.4.120" }));
    c.touch(seenOf("back"), "v0.4.131");
    assert.equal(c.get("back").stale, undefined);
    assert.ok(!c.toJsonl().includes("stale"));
  });

  // Spec 7.1 / 7.9 #7: a locked row survives a sync completely unchanged, so touch() must not refresh its
  // refs nor set or clear its stale mark (locked rows are never pruned, so nothing needs them marked).
  test("a locked row is byte-identical after touch: absent from seen, seen with different refs, or stale and seen", () => {
    const c = catalogOf(
      row("unseen-locked", { en: "Human A", locked: true, refs: ["gone.tsx"], since: "v0.4.100" }),
      row("seen-locked", { en: "Human B", locked: true, refs: ["old.tsx"], since: "v0.4.100" }),
      row("stale-locked", { en: "Human C", locked: true, refs: ["x.tsx"], since: "v0.4.100", stale: "v0.4.120" }),
    );
    const before = c.toJsonl();
    c.touch(new Map([["seen-locked", ["new.tsx", "other.tsx"]], ["stale-locked", ["y.tsx"]]]), "v0.4.131");
    assert.equal(c.toJsonl(), before);
  });

  test("touch still updates unlocked rows next to locked ones", () => {
    const c = catalogOf(row("locked", { locked: true }), row("plain", { refs: ["old.tsx"] }), row("plain-unseen"));
    c.touch(new Map([["locked", ["f.tsx"]], ["plain", ["new.tsx"]]]), "v0.4.131");
    assert.deepEqual(c.get("locked").refs, []);
    assert.deepEqual(c.get("plain").refs, ["new.tsx"]);
    assert.equal(c.get("plain-unseen").stale, "v0.4.131");
  });

  test("a malformed release is rejected before anything changes", () => {
    const c = catalogOf(row("a"));
    const before = c.toJsonl();
    assert.throws(() => c.touch(seenOf("b"), "latest"), /version/i);
    assert.equal(c.toJsonl(), before);
  });
});

describe("lock", () => {
  test("marks the given rows locked; locking twice is harmless", () => {
    const c = catalogOf(row("a"), row("b"));
    c.lock(["a"]);
    c.lock(["a"]);
    assert.equal(c.get("a").locked, true);
    assert.equal(c.get("b").locked, false);
  });

  test("an unknown key throws and locks nothing", () => {
    const c = catalogOf(row("a"));
    assert.throws(() => c.lock(["a", "missing"]), /missing/);
    assert.equal(c.get("a").locked, false);
  });
});

describe("missing", () => {
  const c = catalogOf(
    row("full", { en: "E", ja: "J", ko: "K" }),
    row("en-only", { en: "E" }),
    row("blank", { en: "E", ja: "" }),
    row("locked-empty", { locked: true }),
  );

  test("lists absent keys and keys lacking any requested language, in input order", () => {
    assert.deepEqual(c.missing(["new", "full", "en-only", "blank"], ["en", "ja"]), ["new", "en-only", "blank"]);
  });

  test("only the requested languages count", () => {
    assert.deepEqual(c.missing(["full", "en-only"], ["en"]), []);
    assert.deepEqual(c.missing(["full", "en-only"], ["ko"]), ["en-only"]);
  });

  test("an empty-string translation counts as missing", () => {
    assert.deepEqual(c.missing(["blank"], ["ja"]), ["blank"]);
  });

  test("locked rows are never reported, even with no translations", () => {
    assert.deepEqual(c.missing(["locked-empty"], ["en", "ja", "ko"]), []);
  });

  test("duplicate input keys are reported once", () => {
    assert.deepEqual(c.missing(["new", "new", "en-only", "new"], ["ja"]), ["new", "en-only"]);
  });
});

describe("pruneStale", () => {
  const c = () =>
    catalogOf(
      row("distance-5", { stale: "v0.4.135" }),
      row("distance-4", { stale: "v0.4.136" }),
      row("distance-10", { stale: "v0.4.130" }),
      row("older-minor", { stale: "v0.3.99" }),
      row("locked-older-minor", { stale: "v0.3.1", locked: true }),
      row("not-stale"),
      row("stale-in-the-future", { stale: "v0.4.150" }),
    );

  test('pruneStale("v0.4.140", 5) drops rows stale >= 5 patch releases or any older minor; keeps the rest', () => {
    const x = c();
    x.pruneStale("v0.4.140", 5);
    assert.deepEqual(keysOf(x), ["distance-4", "locked-older-minor", "not-stale", "stale-in-the-future"]);
  });

  test("a row stale in a newer minor than the current release is not dropped", () => {
    const x = catalogOf(row("a", { stale: "v0.5.0" }));
    x.pruneStale("v0.4.140", 5);
    assert.deepEqual(keysOf(x), ["a"]);
  });

  test("a row stale in an older minor is dropped at any distance", () => {
    const x = catalogOf(row("a", { stale: "v0.4.140" }));
    x.pruneStale("v0.5.0", 5);
    assert.deepEqual(keysOf(x), []);
  });

  test("keepReleases is a distance threshold: 0 drops even rows stale in the current release", () => {
    const x = catalogOf(row("a", { stale: "v0.4.140" }));
    x.pruneStale("v0.4.140", 1);
    assert.deepEqual(keysOf(x), ["a"]);
    x.pruneStale("v0.4.140", 0);
    assert.deepEqual(keysOf(x), []);
  });

  test("a bad keepReleases or release throws instead of silently pruning nothing", () => {
    const x = c();
    for (const bad of [-1, 1.5, NaN, undefined, "5"]) {
      assert.throws(() => x.pruneStale("v0.4.140", bad), /keepReleases/);
    }
    assert.throws(() => x.pruneStale("latest", 5), /version/i);
  });
});

describe("rows", () => {
  test("lists every row sorted by key, including locked and stale ones", () => {
    const c = catalogOf(row("乙", { stale: "v0.4.100" }), row("a", { locked: true, en: "A" }), row("甲", { ja: "こう" }));
    assert.deepEqual(
      c.rows().map((r) => r.k),
      ["a", "乙", "甲"],
    );
    // The planner needs these fields to decide what to request and what may serve as a hint.
    assert.deepEqual(c.rows()[0], { k: "a", en: "A", locked: true, refs: [], since: "v0.4.100" });
    assert.equal(c.rows()[1].stale, "v0.4.100");
  });

  test("returns copies: changing one changes neither the catalog nor a later listing", () => {
    const c = catalogOf(row("a", { en: "A", refs: ["x.tsx"] }));
    const [r] = c.rows();
    r.en = "changed";
    r.refs.push("y.tsx");
    r.locked = true;
    assert.deepEqual(c.get("a"), { k: "a", en: "A", locked: false, refs: ["x.tsx"], since: "v0.4.100" });
    assert.deepEqual(c.rows()[0].refs, ["x.tsx"]);
  });

  test("an empty catalog has no rows", () => {
    assert.deepEqual(new Catalog().rows(), []);
  });
});

describe("loadCatalog / saveCatalog", () => {
  let dir;
  const tmp = async () => (dir ??= await mkdtemp(join(tmpdir(), "i18n-catalog-test-")));
  after(async () => {
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  test("save then load round-trips, and the file holds exactly toJsonl()", async () => {
    const p = join(await tmp(), "roundtrip.jsonl");
    const c = new Catalog();
    c.touch(new Map([["乙", ["b.tsx"]], ["a", []]]), "v0.4.131");
    c.set("a", "en", "A");
    await saveCatalog(p, c);
    assert.equal(await readFile(p, "utf8"), c.toJsonl());
    assert.equal((await loadCatalog(p)).toJsonl(), c.toJsonl());
  });

  test("an empty file loads as an empty catalog", async () => {
    const p = join(await tmp(), "empty.jsonl");
    await writeFile(p, "");
    assert.equal((await loadCatalog(p)).toJsonl(), "");
  });

  test("a missing file rejects (no silent empty catalog)", async () => {
    await assert.rejects(loadCatalog(join(await tmp(), "absent.jsonl")), { code: "ENOENT" });
  });

  test("the committed i18n/catalog.jsonl loads and is already in canonical form", async () => {
    const p = fileURLToPath(new URL("../../catalog.jsonl", import.meta.url));
    assert.equal((await loadCatalog(p)).toJsonl(), await readFile(p, "utf8"));
  });
});

describe("saveCatalog is atomic: the file is either the old catalog or the new one, never a torn write", () => {
  let dir;
  const fresh = async (name) => {
    dir ??= await mkdtemp(join(tmpdir(), "i18n-catalog-atomic-"));
    const sub = join(dir, name);
    await mkdir(sub);
    return sub;
  };
  after(async () => {
    if (dir) await rm(dir, { recursive: true, force: true });
  });
  const catalogWith = (text) => {
    const c = new Catalog();
    c.touch(new Map([["保存", ["a.tsx"]]]), "v0.4.131");
    c.set("保存", "en", text);
    return c;
  };
  const OLD = `${JSON.stringify({ k: "旧", en: "Old", locked: false, refs: [], since: "v0.4.100" })}\n`;

  test("the new catalog replaces the file (a new file, renamed over it), so the old bytes are never written over in place", async () => {
    const sub = await fresh("replace");
    const p = join(sub, "catalog.jsonl");
    await writeFile(p, OLD);
    await link(p, join(sub, "old-alias")); // a second name for the old file's bytes
    await saveCatalog(p, catalogWith("Save"));
    assert.equal(await readFile(p, "utf8"), catalogWith("Save").toJsonl());
    // Written in place, the alias would show the new text (or, killed midway, a torn one).
    assert.equal(await readFile(join(sub, "old-alias"), "utf8"), OLD);
    assert.deepEqual((await readdir(sub)).sort(), ["catalog.jsonl", "old-alias"]);
  });

  test("two saves in a row leave just the catalog, holding the second; a file: URL works too", async () => {
    const sub = await fresh("twice");
    const p = join(sub, "catalog.jsonl");
    await saveCatalog(p, catalogWith("Save"));
    await saveCatalog(pathToFileURL(p), catalogWith("Store"));
    assert.equal(await readFile(p, "utf8"), catalogWith("Store").toJsonl());
    assert.deepEqual(await readdir(sub), ["catalog.jsonl"]);
  });

  test("a write that fails leaves the old file byte-identical, and the error is thrown", async () => {
    const sub = await fresh("write-fails");
    const p = join(sub, "catalog.jsonl");
    await writeFile(p, OLD);
    // Occupy the temp file's name with a directory, so writing the new catalog fails.
    await mkdir(`${p}.${process.pid}.tmp`);
    await assert.rejects(saveCatalog(p, catalogWith("Save")));
    assert.equal(await readFile(p, "utf8"), OLD);
  });

  test("a rename that fails removes the temp file and throws", async () => {
    const sub = await fresh("rename-fails");
    const p = join(sub, "catalog.jsonl");
    await mkdir(p); // the target is a directory: renaming a file over it fails
    await writeFile(join(p, "keep"), "x"); // non-empty, on every platform
    await assert.rejects(saveCatalog(p, catalogWith("Save")));
    assert.deepEqual(await readdir(sub), ["catalog.jsonl"]);
    assert.deepEqual(await readdir(p), ["keep"]);
  });
});

describe("the temp file a killed save can leave behind is ignored by git", () => {
  // The user's commit recipe is `git add -A`: a leftover <catalog>.<pid>.tmp (a whole catalog, ~550 KB) must not be
  // committed. --no-index: judge by the ignore rules alone, so the tracked catalog is checked against them too.
  const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));
  const ignored = async (path) => {
    try {
      await promisify(execFile)("git", ["check-ignore", "--no-index", "-q", path], { cwd: repoRoot });
      return true;
    } catch (err) {
      if (err.code === 1) return false; // not ignored
      throw err;
    }
  };

  test("i18n/catalog.jsonl.<pid>.tmp is ignored; the catalog itself and other i18n files are not", async () => {
    assert.equal(await ignored("i18n/catalog.jsonl.12345.tmp"), true);
    assert.equal(await ignored("i18n/catalog.jsonl"), false);
    assert.equal(await ignored("i18n/glossary.yml"), false);
    assert.equal(await ignored("i18n/UPSTREAM"), false);
  });
});

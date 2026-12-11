import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { normalizeKey, placeholders, protectedTokens, compareVersions, parseVersion } from "../src/key.mjs";

describe("normalizeKey", () => {
  test("composes to NFC (decomposed e + U+0301 becomes U+00E9)", () => {
    // Written with escapes so an editor cannot silently pre-normalize the fixture.
    assert.equal(normalizeKey("é"), "é");
    assert.equal(normalizeKey("Å"), "Å"); // ANGSTROM SIGN -> A WITH RING ABOVE
  });

  test("leaves already-NFC text and Chinese untouched", () => {
    assert.equal(normalizeKey("é"), "é");
    assert.equal(normalizeKey("已更新到 {0}"), "已更新到 {0}");
  });

  test("does not trim or collapse whitespace (callers do that)", () => {
    assert.equal(normalizeKey("  a  b\n"), "  a  b\n");
  });
});

describe("placeholders", () => {
  test("returns {n} and <n>/</n> tags in order of appearance", () => {
    assert.deepEqual(placeholders("共 <0>{0}</0> 条"), ["<0>", "{0}", "</0>"]);
  });

  test("keeps source order and duplicates (it is a multiset source, not sorted)", () => {
    assert.deepEqual(placeholders("{1} then {0} then {1}"), ["{1}", "{0}", "{1}"]);
  });

  test("ignores look-alikes: {name}, {}, <b>, </a>, < 0 >", () => {
    assert.deepEqual(placeholders("{name} {} <b>x</b> </a> < 0 >"), []);
  });

  test("returns [] when there are none", () => {
    assert.deepEqual(placeholders("没有占位符"), []);
  });
});

describe("compareVersions / parseVersion", () => {
  test("accepts vX.Y.Z and X.Y.Z interchangeably", () => {
    assert.equal(compareVersions("v0.4.130", "0.4.130"), 0);
  });

  test("compares numerically, not lexicographically", () => {
    assert.ok(compareVersions("v0.4.9", "v0.4.10") < 0);
    assert.ok(compareVersions("v0.4.130", "v0.4.99") > 0);
  });

  test("orders by major, then minor, then patch", () => {
    assert.ok(compareVersions("v0.3.99", "v0.4.0") < 0);
    assert.ok(compareVersions("v1.0.0", "v0.99.99") > 0);
    assert.ok(compareVersions("v0.4.140", "v0.4.130") > 0);
  });

  test("parseVersion returns numeric parts", () => {
    assert.deepEqual(parseVersion("v0.4.130"), { major: 0, minor: 4, patch: 130 });
  });

  test("throws on anything that is not a plain three-part version (fail loud)", () => {
    for (const bad of ["v0.4", "latest", "", "0.3.95-dev", "v1.2.3.4", "va.b.c"]) {
      assert.throws(() => parseVersion(bad), /version/i, `parseVersion(${JSON.stringify(bad)})`);
      assert.throws(() => compareVersions(bad, "v0.4.130"), /version/i);
    }
  });
});

describe("protectedTokens: URLs", () => {
  test("extracts a URL and stops before CJK punctuation", () => {
    assert.deepEqual(protectedTokens("访问 https://example.com/a/b?x=1，然后"), ["https://example.com/a/b?x=1"]);
  });

  test("stops before ASCII ) and trims trailing . , ; : ! ?", () => {
    assert.deepEqual(protectedTokens("(详见 https://example.com/docs.)"), ["https://example.com/docs"]);
    assert.deepEqual(protectedTokens("见 http://10.0.0.1:8080/x;"), ["http://10.0.0.1:8080/x"]);
    assert.deepEqual(protectedTokens("是 https://a.com/x?!"), ["https://a.com/x"]);
  });

  test("stops at Han text glued to the URL (ASCII-only URL rule)", () => {
    assert.deepEqual(protectedTokens("请访问https://a.com/x查看"), ["https://a.com/x"]);
  });

  test("known tradeoff of the ASCII-only rule: a non-ASCII URL tail is cut off", () => {
    assert.deepEqual(protectedTokens("https://zh.wikipedia.org/wiki/渗透测试"), ["https://zh.wikipedia.org/wiki/"]);
  });

  test("stops at JSX tag brackets and quotes", () => {
    assert.deepEqual(protectedTokens("<0>https://a.com/x</0>"), ["https://a.com/x"]);
    assert.deepEqual(protectedTokens('href="https://a.com/x" 打开'), ["https://a.com/x"]);
  });

  test("a bare scheme is not a URL", () => {
    assert.deepEqual(protectedTokens("以 https:// 或 http:// 开头"), []);
    assert.deepEqual(protectedTokens("以 https://, 开头"), []);
    assert.deepEqual(protectedTokens("http 协议"), []);
  });
});

describe("protectedTokens: code spans", () => {
  test("keeps the backticks and the whole span", () => {
    assert.deepEqual(protectedTokens("运行 `nmap -sV {0}` 扫描"), ["`nmap -sV {0}`"]);
    assert.deepEqual(protectedTokens("`a` 和 `b`"), ["`a`", "`b`"]);
  });

  test("an unbalanced backtick or empty span is not a span", () => {
    assert.deepEqual(protectedTokens("运行 `nmap"), []);
    assert.deepEqual(protectedTokens("空 `` 串"), []);
  });

  test("a span never crosses a line break (a stray backtick must not swallow the next line)", () => {
    assert.deepEqual(protectedTokens("运行 `nmap\n-sV` 扫描"), ["-sV"]);
    assert.deepEqual(protectedTokens("一个 ` 孤立\n`ok`"), ["`ok`"]);
  });
});

describe("protectedTokens: file paths", () => {
  // Rule: a run of [A-Za-z0-9_.~@%+/-] is a path when it is either
  //   (A) rooted ("/" or "~/") with >= 2 non-empty segments and at least one ASCII letter, or
  //   (B) relative with >= 2 non-empty segments whose last segment ends in ".ext" (ext starts with a letter).
  // So ratios, dates, "and/or", "HTTP/1.1" and CIDR blocks are NOT paths.
  test("rooted paths with at least two segments", () => {
    assert.deepEqual(protectedTokens("读取 /etc/passwd 文件"), ["/etc/passwd"]);
    assert.deepEqual(protectedTokens("日志在 /var/log/nginx/access.log。"), ["/var/log/nginx/access.log"]);
    assert.deepEqual(protectedTokens("请求 GET /api/v1/tasks 失败"), ["/api/v1/tasks"]);
    assert.deepEqual(protectedTokens("密钥 ~/.ssh/id_rsa"), ["~/.ssh/id_rsa"]);
    assert.deepEqual(protectedTokens("目录 /var/log/ 下"), ["/var/log/"]);
  });

  test("relative a/b.ext paths", () => {
    assert.deepEqual(protectedTokens("编辑 src/app/page.tsx 后保存"), ["src/app/page.tsx"]);
    assert.deepEqual(protectedTokens("运行 ./build.sh"), ["./build.sh"]);
    assert.deepEqual(protectedTokens("配置 .github/workflows/ci.yml"), [".github/workflows/ci.yml"]);
  });

  test("a trailing sentence period is not part of the path", () => {
    assert.deepEqual(protectedTokens("see /etc/passwd."), ["/etc/passwd"]);
  });

  test("not paths: ratios, dates, alternations, versions, CIDR", () => {
    for (const s of ["进度 1/2", "日期 2026/12/04", "and/or", "TCP/UDP", "I/O", "HTTP/1.1", "网段 192.168.1.0/24", "版本 1.0/2.0", "请求/响应"]) {
      assert.deepEqual(protectedTokens(s), [], s);
    }
  });

  test("not paths: a single rooted segment, a rooted all-digit path", () => {
    assert.deepEqual(protectedTokens("路由 /api"), []);
    assert.deepEqual(protectedTokens("格式 /12/04"), []);
  });
});

describe("protectedTokens: shell flags and env assignments", () => {
  test("inline CLI flags inside Chinese text", () => {
    assert.deepEqual(protectedTokens("未知参数: $arg（用 --help 查看帮助）"), ["--help"]);
    assert.deepEqual(protectedTokens("支持 -y 和 --yes"), ["-y", "--yes"]);
  });

  test("flag with a value, next to a path", () => {
    assert.deepEqual(
      protectedTokens("容器/WSL 环境（无 systemd）请用 --mode=docker；确要在无 systemd 机器跑，见 docs/部署手册.md 手工章节。"),
      ["--mode=docker"],
    );
  });

  test("env-var assignments and flags on one line", () => {
    assert.deepEqual(protectedTokens("例: sudo POJUN_MEM_MAX=24G POJUN_CPU_QUOTA=600% ./install.sh --mode=binary"), [
      "POJUN_MEM_MAX=24G",
      "POJUN_CPU_QUOTA=600%",
      "./install.sh",
      "--mode=binary",
    ]);
  });

  test("no flag present: nothing to protect", () => {
    assert.deepEqual(protectedTokens("非交互，全部用默认值"), []);
  });
});

describe("protectedTokens: CWE ids", () => {
  test("matches CWE-<digits> next to Han text", () => {
    assert.deepEqual(protectedTokens("见CWE-89、CWE-79漏洞"), ["CWE-89", "CWE-79"]);
  });

  test("rejects CWE without a number, without a hyphen, or glued to letters", () => {
    for (const s of ["CWE-", "CWE79", "XCWE-79", "CWE-79x"]) {
      assert.deepEqual(protectedTokens(s), [], s);
    }
  });
});

describe("protectedTokens: MITRE ATT&CK ids", () => {
  test("matches T#### and T####.###", () => {
    assert.deepEqual(protectedTokens("技术T1059.001 与 T1059"), ["T1059.001", "T1059"]);
  });

  test("rejects too few/many digits and ids glued to letters or digits", () => {
    for (const s of ["T105", "T12345", "STT1059", "2026-12-04T1234", "TLS1234"]) {
      assert.deepEqual(protectedTokens(s), [], s);
    }
  });

  test("a malformed sub-technique falls back to the technique id", () => {
    assert.deepEqual(protectedTokens("T1059.00"), ["T1059"]);
  });
});

describe("protectedTokens: product names", () => {
  test("matches POJUN and Pojun as whole words", () => {
    assert.deepEqual(protectedTokens("欢迎使用 Pojun 平台，POJUN。"), ["Pojun", "POJUN"]);
  });

  test("rejects other casings and longer words", () => {
    for (const s of ["pojun", "Pojunx", "PojunAI", "my_Pojun"]) {
      assert.deepEqual(protectedTokens(s), [], s);
    }
  });
});

describe("protectedTokens: ordering, de-duplication, overlap", () => {
  test("order of first appearance, duplicates removed", () => {
    assert.deepEqual(protectedTokens("Pojun 扫描 T1059 CWE-79 Pojun `x` T1059"), ["Pojun", "T1059", "CWE-79", "`x`"]);
  });

  test("a path inside a code span or URL is not reported separately", () => {
    assert.deepEqual(protectedTokens("读 `/etc/passwd`"), ["`/etc/passwd`"]);
    assert.deepEqual(protectedTokens("https://a.com/x/y.php"), ["https://a.com/x/y.php"]);
  });

  test("the longer token wins when two kinds start at the same place", () => {
    assert.deepEqual(protectedTokens("Pojun/config.yml"), ["Pojun/config.yml"]);
  });

  test("returns [] for plain text", () => {
    assert.deepEqual(protectedTokens("普通的中文句子"), []);
  });
});

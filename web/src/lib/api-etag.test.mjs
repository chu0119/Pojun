import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";

// api.ts 用 "@/..." 别名且省略扩展名；测试里挂一个最小解析 hook 以便直接驱动 http()。
const srcRoot = new URL("../", import.meta.url).href;
const hook = `
export async function resolve(spec, ctx, next) {
  if (spec.startsWith("@/")) {
    const base = ${JSON.stringify(srcRoot)} + spec.slice(2);
    for (const ext of [".ts", ".tsx", "/index.ts"]) {
      try { return await next(base + ext, ctx); } catch {}
    }
  }
  return next(spec, ctx);
}`;
register(`data:text/javascript,${encodeURIComponent(hook)}`);

globalThis.window = undefined;
const { http } = await import("./api.ts");

function jsonResponse(status, body, headers = {}) {
  return new Response(body === null ? null : JSON.stringify(body), { status, headers });
}

test("304 命中本地 ETag 缓存时返回缓存 JSON", async () => {
  const calls = [];
  globalThis.fetch = async (_url, init) => {
    calls.push(init.headers["If-None-Match"]);
    return calls.length === 1
      ? jsonResponse(200, { a: 1 }, { etag: 'W/"x"' })
      : new Response(null, { status: 304 });
  };
  assert.deepEqual(await http("/etag-hit"), { a: 1 });
  assert.deepEqual(await http("/etag-hit"), { a: 1 });
  assert.equal(calls[1], 'W/"x"');
});

test("无本地缓存体却收到 304 时去掉条件头重发", async () => {
  const seen = [];
  globalThis.fetch = async (_url, init) => {
    seen.push(init.headers["If-None-Match"]);
    return init.headers["If-None-Match"]
      ? new Response(null, { status: 304 })
      : jsonResponse(200, { ok: true }, { etag: 'W/"y"' });
  };
  const out = await http("/etag-miss", { headers: { "If-None-Match": 'W/"stale"' } });
  assert.deepEqual(out, { ok: true });
  assert.equal(seen.length, 2);
  assert.equal(seen[1], undefined);
});

test("非 2xx 仍然抛错", async () => {
  globalThis.fetch = async () => jsonResponse(500, { error: "boom" });
  await assert.rejects(http("/etag-err"), { message: "boom", status: 500 });
});

// TEST ONLY: loaded into a CLI child process with NODE_OPTIONS=--import=<this file> (translate-cli.test.mjs), never
// by production code. It replaces globalThis.fetch so that EVERY request the child makes, whatever host it was meant
// for, goes to $I18N_TEST_FETCH_TARGET (default: a closed local port), with the path and query kept and the URL it
// was meant for in the header x-test-original-url. Nothing can leave the machine, and a test can still see which
// host the code chose. The production code has no option or variable that can redirect a request; this shim is the
// seam instead.

const target = process.env.I18N_TEST_FETCH_TARGET || "http://127.0.0.1:1";
const realFetch = globalThis.fetch;

globalThis.fetch = (input, init = {}) => {
  const original = new URL(input instanceof Request ? input.url : String(input));
  const url = new URL(`${original.pathname}${original.search}`, target);
  const headers = new Headers(init.headers ?? (input instanceof Request ? input.headers : undefined));
  headers.set("x-test-original-url", original.href);
  return realFetch(url, { ...init, headers });
};

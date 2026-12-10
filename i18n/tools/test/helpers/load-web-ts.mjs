// Test helper: run the real TypeScript sources of web/src under node, without a bundler.
//
// Each file is transpiled on load (ts.transpileModule: CommonJS, react-jsx) and evaluated with a `require` that
//   - maps the web alias `@/x` to web/src/x(.ts|.tsx), loading it through this same loader, and
//   - resolves everything else (react, react/jsx-runtime, react-dom/server) from web/node_modules, so the component
//     under test and the test itself share one React instance.
// Nothing here is part of the shipped tools; it exists so a test can render a real web component to markup.

import { createRequire } from "node:module";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const WEB = fileURLToPath(new URL("../../../../web/", import.meta.url));

/** `require` rooted in web/, for react and react-dom (the test file imports those through it too). */
export const webRequire = createRequire(join(WEB, "package.json"));

/** @type {Map<string, any>} */
const loaded = new Map();

/**
 * Load web/src/<path> (a path relative to web/src, extension included) and return its exports.
 * @param {string} path e.g. "components/i18n-tagged.tsx"
 */
export function loadWebModule(path) {
  return evaluate(join(WEB, "src", path));
}

/**
 * Evaluate source text that is not a file of web/src (for example a rewritten copy of one) with the same `require`.
 * @param {string} text TypeScript / TSX source
 * @param {string} [fileName] decides how it is parsed; must end in .tsx for JSX
 */
export function loadWebSource(text, fileName = "virtual.tsx") {
  return run(fileName, text, { exports: {} });
}

/**
 * Load web/src/<path> afresh, outside the cache, with some modules replaced and some free names supplied. For tests
 * that drive a component by hand: `modules` maps an import specifier to the module to hand out instead (for example a
 * stub of "react"), `globals` maps names the file uses as free variables (document, location) to stand-ins, which are
 * passed in as parameters, so nothing is installed on globalThis.
 * @param {string} path e.g. "components/language-switcher.tsx"
 * @param {{modules?: Record<string, any>, globals?: Record<string, any>}} [stubs]
 */
export function loadWebModuleWith(path, { modules = {}, globals = {} } = {}) {
  const file = join(WEB, "src", path);
  return run(file, readFileSync(file, "utf8"), { exports: {} }, { modules, globals });
}

function evaluate(file) {
  const cached = loaded.get(file);
  if (cached) return cached.exports;
  const module = { exports: {} };
  loaded.set(file, module);
  return run(file, readFileSync(file, "utf8"), module);
}

function run(file, text, module, { modules = {}, globals = {} } = {}) {
  const { outputText } = ts.transpileModule(text, {
    fileName: file,
    reportDiagnostics: false,
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true },
  });
  const requireFrom = (specifier) => {
    if (Object.hasOwn(modules, specifier)) return modules[specifier];
    return specifier.startsWith("@/") ? evaluate(resolveAlias(specifier.slice(2))) : webRequire(specifier);
  };
  new Function("require", "module", "exports", ...Object.keys(globals), outputText)(requireFrom, module, module.exports, ...Object.values(globals));
  return module.exports;
}

function resolveAlias(path) {
  const base = join(WEB, "src", path);
  const found = ["", ".ts", ".tsx"].map((ext) => base + ext).find((candidate) => existsSync(candidate) && /\.tsx?$/.test(candidate));
  if (!found) throw new Error(`cannot resolve @/${path} under web/src`);
  return found;
}

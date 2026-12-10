// LLM access for the translator: one HTTP request per complete() call, and the exact price of that call.
// Written against the Claude API skill (TypeScript SDK, `messages.create`). Everything that policy depends on is
// here: the model, its prices, and the request shape. translate.mjs owns retries and the spend caps.
//
// Two profiles, one SDK (@anthropic-ai/sdk):
//  - `anthropic` (the default): Anthropic's API, the request below, exactly the request this file sent before
//    profiles existed. The SDK is built with `apiKey` and the host pinned in code (`baseURL: ANTHROPIC_API_URL`), so
//    an ambient ANTHROPIC_BASE_URL (Claude Code users may have one pointing at another provider) cannot redirect the
//    key; with that variable unset, the request on the wire is the same as before.
//  - `compat`: a third-party endpoint that speaks the Messages API (for example
//    https://llm.example.com/anthropic). The SDK is built with `baseURL`, `authToken` (sent as a Bearer token)
//    and `apiKey: null`: a credential passed in code stops the SDK reading ANTHROPIC_API_KEY / ANTHROPIC_AUTH_TOKEN,
//    and an explicit baseURL stops it reading ANTHROPIC_BASE_URL. Both profiles therefore pin their host in code and
//    ignore the ambient ANTHROPIC_* URL and credential variables.
//    The request carries no `output_config` and no `cache_control` (whether such endpoints accept them is unknown);
//    instead the user prompt ends with an instruction to answer with only JSON matching the stringified schema.
//    translate.mjs parses and validates every reply in code either way. Prices come from the operator (decimal USD
//    per million tokens); cache tokens, if reported, are billed at the input rate, so the cap never under-counts.
//    With neither price set the profile is flat-rate (a subscription plan): every request costs 0,
//    its tokens are still reported, and the CLI bounds the run with the request cap instead of the spend cap.
//
// What the anthropic request does, and why (Claude Sonnet 5.5):
//  - `system` is one text block with `cache_control: ephemeral`. It holds the rules and the whole glossary and is
//    identical on every request, so the second request on reads it at $0.10 per MTok instead of $2.
//  - `output_config.format` is a JSON schema (structured outputs), so a reply is parseable JSON unless the
//    model refuses or hits max_tokens; code still validates every translation.
//  - `output_config.effort: "low"`: translating a short UI string is not hard, thinking tokens are billed as
//    output, and at low effort the model skips thinking on most simple requests. Thinking is left on its
//    default (adaptive): Sonnet 5.5 rejects `thinking: {type: "disabled"}`, and also temperature / top_p /
//    top_k and a forced tool_choice, so none of those are sent.
//  - Server-side refusal fallbacks (beta) are NOT used: a fallback model is billed at its own rates and the
//    spend cap needs one known price per request. A refusal comes back as `stopReason: "refusal"` instead.

/**
 * @typedef {{system: string, user: string, schema?: object}} Prompt
 * @typedef {{text: string, usd: number, tokens?: {input: number, output: number}, stopReason?: string}} Completion
 *   `tokens.input` counts every input token the response reported, cache writes and reads included
 * @typedef {{complete(p: Prompt): Promise<Completion>}} LlmClient
 * @typedef {{input: number, output: number, cacheWrite: number, cacheRead: number, unitsPerUsd: number, flatRate?: true}} Rates
 *   per million tokens, in units of 1/unitsPerUsd US dollar, all integers: a cost is one integer sum divided once.
 *   `flatRate`: no prices (compat only), every rate 0, nothing is counted in dollars
 */

/** Sonnet 5.5 is the model the brief names; the skill's own default would be claude-opus-5-5. */
export const DEFAULT_MODEL = "claude-sonnet-5-5";
export const PROFILES = ["anthropic", "compat"];
/** The anthropic profile's host, pinned: never taken from the environment. */
export const ANTHROPIC_API_URL = "https://api.anthropic.com";

// Enough for a batch of 40 strings in the longest language, with room for thinking tokens, which count against
// max_tokens. 16000 is the skill's default for requests that are not streamed.
const MAX_TOKENS = 16000;
const EFFORT = "low";
const MAX_ERROR_LENGTH = 500;
const COMPAT_UNITS_PER_USD = 10_000; // operator prices have at most four fractional digits
const MAX_PRICE_USD = 900;
const JSON_ONLY = "Answer with ONLY a JSON object that matches this JSON schema: no prose, no markdown, no code fence.\nJSON schema: ";

/**
 * Prices in tenths of a US dollar per million tokens, so every cost is an integer sum divided once by 1e7 and
 * comes out exact (the nearest double to the decimal). Source: Claude API skill, model table and "Migrating to
 * Claude Sonnet 5.5": $2 input, $10 output, $2.50 for a 5-minute cache write, $0.10 for a cache read.
 * A model is added only with all four rates read from that source; an absent model is refused, never guessed.
 */
const PRICES = {
  "claude-sonnet-5-5": { input: 20, output: 100, cacheWrite: 25, cacheRead: 1 },
};

/**
 * @param {string} model
 * @returns {{input: number, output: number, cacheWrite: number, cacheRead: number}} tenths of a USD per MTok
 */
export function priceFor(model) {
  if (!Object.hasOwn(PRICES, model)) {
    throw new Error(
      `no known price for model ${JSON.stringify(model)}; add its four rates to PRICES in llm-client.mjs (from the Claude API pricing) before using it`,
    );
  }
  return { ...PRICES[model] };
}

/**
 * A decimal US-dollar price per million tokens ("0.6", "12.3456") as an integer number of ten-thousandths of a dollar,
 * parsed from the digits (never through a float). Positive, at most four fractional digits, nothing else.
 * @param {string} raw
 * @returns {number}
 */
export function parseUsdPerMtok(raw) {
  const m = typeof raw === "string" ? /^(\d+)(?:\.(\d{1,4}))?$/.exec(raw) : null;
  const units = m ? Number(m[1]) * COMPAT_UNITS_PER_USD + Number((m[2] ?? "").padEnd(4, "0")) : NaN;
  if (!Number.isSafeInteger(units) || units <= 0) {
    throw new Error("a price must be a positive decimal number of US dollars per million tokens with at most four fractional digits, for example 0.6");
  }
  // Keeps every cost sum an exact integer (below 2^53) up to about a billion tokens.
  if (units > MAX_PRICE_USD * COMPAT_UNITS_PER_USD) throw new Error(`a price above ${MAX_PRICE_USD} US dollars per million tokens is refused`);
  return units;
}

/**
 * An https base URL with a host and nothing that could hide where the key goes: no userinfo, query, fragment,
 * whitespace, control character or backslash (a URL parser trims spaces and reads `\` as `/`). Checked on the raw
 * string, then parsed. The value is never echoed in the error (a userinfo URL carries a password).
 * @param {string} raw
 * @returns {string} raw, unchanged
 */
export function checkBaseUrl(raw) {
  const refuse = (why) => {
    throw new Error(`the base URL ${why}: expected https://host[/path] with no user, password, query or fragment`);
  };
  if (typeof raw !== "string" || raw === "") refuse("is empty");
  if (/[\s\x00-\x1f\x7f\\@?#]/.test(raw)) refuse("contains whitespace, a control character, a backslash, @, ? or #");
  // The literal form, not only what a parser makes of it: "https:a.example" and "https:///a.example" parse as https.
  if (!/^https:\/\/[^/]/.test(raw)) refuse("does not start with https:// and a host");
  let url;
  try {
    url = new URL(raw);
  } catch {
    refuse("is not a URL");
  }
  if (url.protocol !== "https:") refuse("is not https");
  if (url.username !== "" || url.password !== "" || url.search !== "" || url.hash !== "" || url.hostname === "") refuse("is not a plain https URL");
  return raw;
}

/**
 * The rates a client bills at. anthropic: the PRICES row of the model (prices refused). compat: the operator's
 * `{input, output}` decimal strings, cache writes and reads at the input rate; or, with neither price, flat-rate (a
 * subscription plan): every rate 0 and `flatRate: true`, so each request costs exactly 0 and only
 * its tokens are reported. Exactly one price is refused.
 * @param {{profile?: string, model: string, prices?: {input?: string, output?: string}}} a
 * @returns {Rates}
 */
export function ratesFor({ profile = "anthropic", model, prices }) {
  if (profile === "anthropic") {
    if (prices !== undefined) throw new Error("prices are for the compat profile; the anthropic profile bills at Anthropic's list prices (PRICES)");
    return { ...priceFor(model), unitsPerUsd: 10 };
  }
  if (profile === "compat") {
    const given = [prices?.input, prices?.output].filter((p) => p !== undefined).length;
    if (given === 0) return { input: 0, output: 0, cacheWrite: 0, cacheRead: 0, unitsPerUsd: 1, flatRate: true };
    if (given === 1) {
      throw new Error("the compat profile needs I18N_PRICE_INPUT_PER_MTOK and I18N_PRICE_OUTPUT_PER_MTOK together: set both, or neither (flat-rate plan)");
    }
    const input = parseUsdPerMtok(prices.input);
    return { input, output: parseUsdPerMtok(prices.output), cacheWrite: input, cacheRead: input, unitsPerUsd: COMPAT_UNITS_PER_USD };
  }
  throw new Error(`unknown LLM profile: the profile must be "anthropic" or "compat"`);
}

/**
 * USD for a token count. `input` is uncached input only; cache writes and reads are counted separately, as the
 * API reports them. `rates` is a model name (an anthropic PRICES row) or the result of ratesFor.
 * @param {string | Rates} rates
 * @param {{input: number, output: number, cacheWrite?: number, cacheRead?: number}} tokens
 * @returns {number}
 */
export function tokensToUsd(rates, { input, output, cacheWrite = 0, cacheRead = 0 }) {
  const r = typeof rates === "string" ? ratesFor({ model: rates }) : rates;
  return (input * r.input + output * r.output + cacheWrite * r.cacheWrite + cacheRead * r.cacheRead) / (r.unitsPerUsd * 1e6);
}

/** An error message safe to show: the API key (or anything shaped like an Anthropic key) removed, length bounded. */
function scrub(message, apiKey) {
  return String(message)
    .split(apiKey)
    .join("[redacted]")
    .replace(/sk-ant-[\w-]+/g, "[redacted]")
    .slice(0, MAX_ERROR_LENGTH);
}

/**
 * The SDK constructor options; both pin the host. anthropic: `apiKey` and `baseURL: ANTHROPIC_API_URL`. compat:
 * `authToken` (the SDK sends it as a Bearer token), `apiKey: null` and the configured `baseURL`. With a credential
 * and a base URL given, the SDK reads neither ANTHROPIC_API_KEY, ANTHROPIC_AUTH_TOKEN nor ANTHROPIC_BASE_URL
 * (@anthropic-ai/sdk 1.17.0, client.js).
 * @param {{profile: "anthropic" | "compat", apiKey: string, baseUrl?: string}} a
 */
export function sdkOptions({ profile, apiKey, baseUrl }) {
  return profile === "compat" ? { apiKey: null, authToken: apiKey, baseURL: baseUrl } : { apiKey, baseURL: ANTHROPIC_API_URL };
}

/**
 * @param {{profile?: "anthropic" | "compat", apiKey: string, model?: string, baseUrl?: string,
 *   prices?: {input?: string, output?: string}, sdk?: {messages: {create: (body: object) => Promise<any>}},
 *   fetch?: typeof fetch}} a
 *   anthropic: `model` defaults to $I18N_MODEL, else claude-sonnet-5-5; `baseUrl` and `prices` are refused.
 *   compat: `model` and `baseUrl` (https, see checkBaseUrl) are required; `prices` (decimal USD per MTok) both or
 *   neither (flat-rate: usd 0 per request, see ratesFor).
 *   `sdk` is for tests: any object with `messages.create`; without it the real SDK client is built on first use.
 *   `fetch` is for tests too: handed to the real SDK (only when given).
 * @returns {LlmClient & {model: string, profile: string}}
 */
export function createLlmClient({ profile = "anthropic", apiKey, model, baseUrl, prices, sdk, fetch } = {}) {
  if (!PROFILES.includes(profile)) throw new Error(`unknown LLM profile: the profile must be "anthropic" or "compat"`);
  if (typeof apiKey !== "string" || apiKey === "") throw new TypeError("apiKey is required");
  const compat = profile === "compat";
  if (compat) {
    if (typeof model !== "string" || model === "") throw new Error("the compat profile needs a model name");
    checkBaseUrl(baseUrl);
  } else {
    if (baseUrl !== undefined) throw new Error("a base URL is for the compat profile; the anthropic profile always talks to Anthropic's API");
    model ??= process.env.I18N_MODEL || DEFAULT_MODEL;
  }
  const rates = ratesFor({ profile, model, prices }); // an unpriced model fails now, before anything can be spent
  const options = sdkOptions({ profile, apiKey, baseUrl });
  if (fetch !== undefined) options.fetch = fetch;
  let client = sdk;

  return {
    model,
    profile,
    async complete({ system, user, schema }) {
      client ??= new (await import("@anthropic-ai/sdk")).default(options);
      const body = compat
        ? {
            model,
            max_tokens: MAX_TOKENS,
            system,
            messages: [{ role: "user", content: schema ? `${user}\n\n${JSON_ONLY}${JSON.stringify(schema)}` : user }],
          }
        : {
            model,
            max_tokens: MAX_TOKENS,
            system: [{ type: "text", text: system, cache_control: { type: "ephemeral" } }],
            messages: [{ role: "user", content: user }],
            output_config: { effort: EFFORT, ...(schema && { format: { type: "json_schema", schema } }) },
          };
      let response;
      try {
        response = await client.messages.create(body);
      } catch (err) {
        // A fresh error with a scrubbed message, no `cause`: the original can carry request headers.
        const status = err?.status ? ` (HTTP ${err.status})` : "";
        throw new Error(`LLM API request failed (${profile})${status}: ${scrub(err?.message ?? err, apiKey)}`);
      }

      const u = response?.usage;
      if (typeof u?.input_tokens !== "number" || typeof u?.output_tokens !== "number") {
        throw new Error(`LLM API response (${profile}) has no usage: the cost of the request is unknown`);
      }
      const counts = {
        input: u.input_tokens,
        output: u.output_tokens, // includes thinking tokens
        cacheWrite: u.cache_creation_input_tokens ?? 0,
        cacheRead: u.cache_read_input_tokens ?? 0,
      };
      const usd = tokensToUsd(rates, counts); // exactly 0 for a flat-rate profile
      // By block type, never by position: a thinking block can come first.
      const text = (response.content ?? [])
        .filter((b) => b.type === "text")
        .map((b) => b.text)
        .join("");
      const tokens = { input: counts.input + counts.cacheWrite + counts.cacheRead, output: counts.output };
      return { text, usd, tokens, stopReason: response.stop_reason };
    },
  };
}

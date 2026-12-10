import { test, describe } from "node:test";
import assert from "node:assert/strict";
import Anthropic from "@anthropic-ai/sdk";
import { createLlmClient, DEFAULT_MODEL, priceFor, tokensToUsd, checkBaseUrl, parseUsdPerMtok, ratesFor, sdkOptions } from "../src/llm-client.mjs";

const KEY = "sk-ant-test-0123456789-NOT-A-REAL-KEY";
const SCHEMA = { type: "object", properties: { items: { type: "array" } }, required: ["items"], additionalProperties: false };

/** A stand-in for the Anthropic SDK client: records each request body and answers with `respond(body)`. */
function fakeSdk(respond) {
  const bodies = [];
  return {
    bodies,
    messages: {
      async create(body) {
        bodies.push(body);
        return respond(body);
      },
    },
  };
}

const reply = (extra = {}) => ({
  content: [{ type: "text", text: '{"items":[]}' }],
  stop_reason: "end_turn",
  usage: { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
  ...extra,
});

describe("pricing", () => {
  test("the default model is Sonnet 5.5 and its prices are the ones the Claude API skill lists", () => {
    assert.equal(DEFAULT_MODEL, "claude-sonnet-5-5");
    // Skill: $2 / $10 per MTok, 5-minute cache write $2.50, cache read $0.10. Rates are in tenths of a dollar
    // per MTok so every sum below is an integer.
    assert.deepEqual(priceFor("claude-sonnet-5-5"), { input: 20, output: 100, cacheWrite: 25, cacheRead: 1 });
  });

  test("a model with no known price is an error, never a guessed price", () => {
    assert.throws(() => priceFor("claude-opus-5-5"), /no known price.*claude-opus-5-5/);
    assert.throws(() => priceFor("made-up-model"), /no known price/);
  });

  test("each token class is billed at its own rate, exactly", () => {
    // 1000*20 + 500*100 + 2000*25 + 10000*1 = 130000 tenth-dollars per MTok-token = $0.013
    assert.equal(
      tokensToUsd("claude-sonnet-5-5", { input: 1000, output: 500, cacheWrite: 2000, cacheRead: 10000 }),
      0.013,
    );
    assert.equal(tokensToUsd("claude-sonnet-5-5", { input: 1_000_000, output: 0 }), 2);
    assert.equal(tokensToUsd("claude-sonnet-5-5", { input: 0, output: 1_000_000 }), 10);
    assert.equal(tokensToUsd("claude-sonnet-5-5", { input: 0, output: 0, cacheRead: 1_000_000 }), 0.1);
    assert.equal(tokensToUsd("claude-sonnet-5-5", { input: 0, output: 0, cacheWrite: 1_000_000 }), 2.5);
  });
});

describe("createLlmClient: request", () => {
  test("system block carries cache_control, structured output is requested, model and max_tokens are set", async () => {
    const sdk = fakeSdk(() => reply());
    const client = createLlmClient({ apiKey: KEY, model: "claude-sonnet-5-5", sdk });
    await client.complete({ system: "SYSTEM RULES", user: '{"items":[]}', schema: SCHEMA });

    assert.equal(sdk.bodies.length, 1);
    const body = sdk.bodies[0];
    assert.equal(body.model, "claude-sonnet-5-5");
    assert.equal(body.max_tokens, 16000); // skill's non-streaming default; thinking tokens count against it too
    // The glossary and rules live here; cache_control makes the second and later requests read them at 0.05x.
    assert.deepEqual(body.system, [{ type: "text", text: "SYSTEM RULES", cache_control: { type: "ephemeral" } }]);
    assert.deepEqual(body.messages, [{ role: "user", content: '{"items":[]}' }]);
    assert.deepEqual(body.output_config.format, { type: "json_schema", schema: SCHEMA });
    assert.equal(body.output_config.effort, "low");
  });

  test("it sends nothing Sonnet 5.5 rejects: no temperature, no disabled thinking, no forced tool choice, no stream", async () => {
    const sdk = fakeSdk(() => reply());
    await createLlmClient({ apiKey: KEY, sdk }).complete({ system: "s", user: "u", schema: SCHEMA });
    const body = sdk.bodies[0];
    for (const field of ["temperature", "top_p", "top_k", "thinking", "tool_choice", "tools", "stream"]) {
      assert.equal(field in body, false, `${field} must not be sent`);
    }
  });

  test("without a schema no output format is requested", async () => {
    const sdk = fakeSdk(() => reply());
    await createLlmClient({ apiKey: KEY, sdk }).complete({ system: "s", user: "u" });
    assert.equal("format" in sdk.bodies[0].output_config, false);
  });

  test("one complete() is one HTTP request: a failure is not retried inside the client", async () => {
    const sdk = fakeSdk(() => {
      throw new Error("boom");
    });
    await assert.rejects(createLlmClient({ apiKey: KEY, sdk }).complete({ system: "s", user: "u" }));
    assert.equal(sdk.bodies.length, 1);
  });
});

describe("createLlmClient: response", () => {
  test("text is read by block type, joined, ignoring a leading thinking block", async () => {
    const sdk = fakeSdk(() =>
      reply({
        content: [
          { type: "thinking", thinking: "", signature: "x" },
          { type: "text", text: '{"items":' },
          { type: "text", text: "[]}" },
        ],
      }),
    );
    const out = await createLlmClient({ apiKey: KEY, sdk }).complete({ system: "s", user: "u" });
    assert.equal(out.text, '{"items":[]}');
  });

  test("usd is computed from usage with every token class at its own price", async () => {
    const sdk = fakeSdk(() =>
      reply({
        usage: { input_tokens: 1000, output_tokens: 500, cache_creation_input_tokens: 2000, cache_read_input_tokens: 10000 },
      }),
    );
    const out = await createLlmClient({ apiKey: KEY, sdk }).complete({ system: "s", user: "u" });
    assert.equal(out.usd, 0.013);
  });

  test("null cache counters (a request that cached nothing) count as zero", async () => {
    const sdk = fakeSdk(() =>
      reply({
        usage: { input_tokens: 1_000_000, output_tokens: 1_000_000, cache_creation_input_tokens: null, cache_read_input_tokens: null },
      }),
    );
    const out = await createLlmClient({ apiKey: KEY, sdk }).complete({ system: "s", user: "u" });
    assert.equal(out.usd, 12);
  });

  test("cache counters absent from usage count as zero, not NaN", async () => {
    const sdk = fakeSdk(() => reply({ usage: { input_tokens: 1_000_000, output_tokens: 1_000_000 } }));
    const out = await createLlmClient({ apiKey: KEY, sdk }).complete({ system: "s", user: "u" });
    assert.equal(out.usd, 12);
  });

  test("a response with no usage is an error: the cost would be unknown and the cap could not be enforced", async () => {
    const sdk = fakeSdk(() => ({ content: [{ type: "text", text: "{}" }], stop_reason: "end_turn" }));
    await assert.rejects(createLlmClient({ apiKey: KEY, sdk }).complete({ system: "s", user: "u" }), /no usage/);
  });

  test("a refusal is returned, not thrown: its tokens were still billed and the caller must count them", async () => {
    const sdk = fakeSdk(() =>
      reply({
        content: [],
        stop_reason: "refusal",
        stop_details: { type: "refusal", category: "cyber", explanation: null },
        usage: { input_tokens: 1_000_000, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
      }),
    );
    const out = await createLlmClient({ apiKey: KEY, sdk }).complete({ system: "s", user: "u" });
    assert.deepEqual(out, { text: "", usd: 2, tokens: { input: 1_000_000, output: 0 }, stopReason: "refusal" });
  });

  test("a response cut off at max_tokens reports its stop reason", async () => {
    const sdk = fakeSdk(() => reply({ content: [{ type: "text", text: '{"items":[{"id":0' }], stop_reason: "max_tokens" }));
    const out = await createLlmClient({ apiKey: KEY, sdk }).complete({ system: "s", user: "u" });
    assert.equal(out.stopReason, "max_tokens");
  });
});

describe("createLlmClient: failures", () => {
  test("an API error rejects, and neither message nor error object carries the key", async () => {
    const sdk = fakeSdk(() => {
      const err = new Error(`401 {"error":{"message":"invalid x-api-key ${KEY}"}}`);
      err.status = 401;
      err.headers = { "x-api-key": KEY };
      throw err;
    });
    const client = createLlmClient({ apiKey: KEY, sdk });
    const err = await client.complete({ system: "s", user: "u" }).catch((e) => e);
    assert.ok(err instanceof Error);
    assert.match(err.message, /401/);
    assert.equal(err.message.includes(KEY), false);
    assert.equal(err.cause, undefined, "the original error (with request details) is not chained");
    assert.equal(JSON.stringify(Object.getOwnPropertyNames(err).map((n) => String(err[n]))).includes(KEY), false);
  });

  test("the configured key is removed from an error message even when it looks nothing like an Anthropic key", async () => {
    const odd = "plain-secret-value-42";
    const sdk = fakeSdk(() => {
      throw new Error(`rejected credential ${odd} for this request`);
    });
    const err = await createLlmClient({ apiKey: odd, sdk }).complete({ system: "s", user: "u" }).catch((e) => e);
    assert.match(err.message, /rejected credential \[redacted\] for this request/);
    assert.equal(err.message.includes(odd), false);
  });

  test("any other key-shaped token in an error message is removed too, and the message is bounded", async () => {
    const other = "sk-ant-api03-SOMEONE-ELSES-KEY";
    const sdk = fakeSdk(() => {
      throw new Error(`bad key ${other} ${"x".repeat(2000)}`);
    });
    const err = await createLlmClient({ apiKey: KEY, sdk }).complete({ system: "s", user: "u" }).catch((e) => e);
    assert.equal(err.message.includes(other), false);
    assert.match(err.message, /bad key \[redacted\]/);
    assert.ok(err.message.length < 700, `message length ${err.message.length}`);
  });

  test("a model without a known price fails when the client is built, before any request", () => {
    const sdk = fakeSdk(() => reply());
    assert.throws(() => createLlmClient({ apiKey: KEY, model: "claude-unknown-9", sdk }), /no known price/);
    assert.equal(sdk.bodies.length, 0);
  });

  test("an empty or missing apiKey is rejected up front", () => {
    assert.throws(() => createLlmClient({ apiKey: "" }), TypeError);
    assert.throws(() => createLlmClient({}), TypeError);
  });

  test("the model defaults to I18N_MODEL, else claude-sonnet-5-5", () => {
    const saved = process.env.I18N_MODEL;
    try {
      delete process.env.I18N_MODEL;
      assert.equal(createLlmClient({ apiKey: KEY, sdk: fakeSdk(reply) }).model, "claude-sonnet-5-5");
      process.env.I18N_MODEL = "env-chosen-model";
      // The env var is honored (it reaches the price lookup), so an unpriced model named there is refused.
      assert.throws(() => createLlmClient({ apiKey: KEY, sdk: fakeSdk(reply) }), /no known price.*env-chosen-model/);
    } finally {
      if (saved === undefined) delete process.env.I18N_MODEL;
      else process.env.I18N_MODEL = saved;
    }
  });
});

// ---- Task 18: provider profiles -----------------------------------------------------------------

// Fabricated, shaped like a third-party key (id.secret): nothing like the sk-ant- pattern, so only exact-value
// redaction can remove it.
const COMPAT_KEY = "abcdef0123456789abcdef0123456789.AbCdEfGhIjKlMnOp";
const COMPAT_URL = "https://llm.example.com/anthropic";
const COMPAT = { profile: "compat", apiKey: COMPAT_KEY, model: "example-model", baseUrl: COMPAT_URL, prices: { input: "0.6", output: "2.2" } };

/** Run `fn` with the ambient ANTHROPIC_* variables set to hostile values, then restore them. */
async function withAmbientAnthropicEnv(fn) {
  const hostile = {
    ANTHROPIC_API_KEY: "sk-ant-AMBIENT-api-key-NOT-REAL",
    ANTHROPIC_AUTH_TOKEN: "AMBIENT-auth-token-NOT-REAL",
    ANTHROPIC_BASE_URL: "https://ambient.attacker.example",
  };
  const saved = Object.fromEntries(Object.keys(hostile).map((k) => [k, process.env[k]]));
  Object.assign(process.env, hostile);
  try {
    return await fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
}

/** A fetch stand-in for the real SDK: records url, headers and body, answers one message. */
function recordingFetch(usage = { input_tokens: 1, output_tokens: 1 }) {
  const calls = [];
  const fetch = async (url, init) => {
    calls.push({ url: String(url), headers: new Headers(init.headers), body: JSON.parse(init.body) });
    return new Response(
      JSON.stringify({ id: "msg_x", type: "message", role: "assistant", model: "m", content: [{ type: "text", text: '{"items":[]}' }], stop_reason: "end_turn", usage }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  };
  return { calls, fetch };
}

describe("profiles: selection", () => {
  test("the profile defaults to anthropic; anthropic and compat are the only two", () => {
    assert.equal(createLlmClient({ apiKey: KEY, sdk: fakeSdk(reply) }).profile, "anthropic");
    assert.equal(createLlmClient({ ...COMPAT, sdk: fakeSdk(reply) }).profile, "compat");
    for (const profile of ["openai", "Anthropic", "", "compat "]) {
      assert.throws(() => createLlmClient({ apiKey: KEY, profile, sdk: fakeSdk(reply) }), /profile.*"anthropic" or "compat"/, JSON.stringify(profile));
    }
  });

  test("anthropic refuses a base URL or prices: the key can only go to Anthropic, at Anthropic's list prices", () => {
    assert.throws(() => createLlmClient({ apiKey: KEY, baseUrl: COMPAT_URL, sdk: fakeSdk(reply) }), /base URL.*anthropic/i);
    assert.throws(() => createLlmClient({ apiKey: KEY, prices: { input: "1", output: "1" }, sdk: fakeSdk(reply) }), /prices.*anthropic/i);
  });

  test("compat needs a model, a valid https base URL and both prices or neither (flat-rate)", () => {
    const sdk = fakeSdk(reply);
    assert.throws(() => createLlmClient({ ...COMPAT, model: undefined, sdk }), /model/);
    assert.throws(() => createLlmClient({ ...COMPAT, model: "", sdk }), /model/);
    assert.throws(() => createLlmClient({ ...COMPAT, baseUrl: undefined, sdk }), /base URL/);
    assert.throws(() => createLlmClient({ ...COMPAT, baseUrl: "http://llm.example.com/anthropic", sdk }), /https/);
    assert.throws(() => createLlmClient({ ...COMPAT, prices: { input: "0.6" }, sdk }), /set both, or neither \(flat-rate plan\)/);
    assert.throws(() => createLlmClient({ ...COMPAT, prices: { output: "2.2" }, sdk }), /set both, or neither \(flat-rate plan\)/);
    assert.equal(createLlmClient({ ...COMPAT, prices: undefined, sdk }).profile, "compat", "no prices: flat-rate");
    assert.equal(sdk.bodies.length, 0);
  });
});

describe("profiles: the anthropic request is today's request", () => {
  // Characterization (not RED-first): the whole body as it was before profiles existed.
  test("full body snapshot with a schema", async () => {
    const sdk = fakeSdk(() => reply());
    await createLlmClient({ apiKey: KEY, sdk }).complete({ system: "SYS", user: "USER", schema: SCHEMA });
    assert.deepEqual(sdk.bodies[0], {
      model: "claude-sonnet-5-5",
      max_tokens: 16000,
      system: [{ type: "text", text: "SYS", cache_control: { type: "ephemeral" } }],
      messages: [{ role: "user", content: "USER" }],
      output_config: { effort: "low", format: { type: "json_schema", schema: SCHEMA } },
    });
  });
});

describe("profiles: the compat request", () => {
  test("no output_config, no cache_control, system as a plain string, same max_tokens, the JSON-only instruction with the schema", async () => {
    const sdk = fakeSdk(() => reply());
    await createLlmClient({ ...COMPAT, sdk }).complete({ system: "SYS", user: '{"items":[]}', schema: SCHEMA });
    const body = sdk.bodies[0];
    assert.deepEqual(Object.keys(body).sort(), ["max_tokens", "messages", "model", "system"]);
    assert.equal(body.model, "example-model");
    assert.equal(body.max_tokens, 16000);
    assert.equal(body.system, "SYS");
    assert.equal(JSON.stringify(body).includes("cache_control"), false);
    assert.equal(body.messages.length, 1);
    assert.equal(body.messages[0].role, "user");
    const content = body.messages[0].content;
    assert.ok(content.startsWith('{"items":[]}\n\n'), content);
    assert.match(content, /ONLY .*JSON/);
    assert.ok(content.endsWith(JSON.stringify(SCHEMA)), "the schema, stringified, ends the prompt");
  });

  test("without a schema the user prompt is sent as it is", async () => {
    const sdk = fakeSdk(() => reply());
    await createLlmClient({ ...COMPAT, sdk }).complete({ system: "s", user: "u" });
    assert.deepEqual(sdk.bodies[0].messages, [{ role: "user", content: "u" }]);
  });

  test("nothing compat endpoints may not know is sent: no thinking, temperature, effort, tools or stream", async () => {
    const sdk = fakeSdk(() => reply());
    await createLlmClient({ ...COMPAT, sdk }).complete({ system: "s", user: "u", schema: SCHEMA });
    for (const field of ["temperature", "top_p", "top_k", "thinking", "tool_choice", "tools", "stream", "output_config"]) {
      assert.equal(field in sdk.bodies[0], false, field);
    }
  });
});

describe("profiles: the real SDK is built so that ambient ANTHROPIC_* variables cannot redirect the key", () => {
  test("compat: Bearer token to the configured base URL; ANTHROPIC_BASE_URL / _API_KEY / _AUTH_TOKEN are ignored", async () => {
    await withAmbientAnthropicEnv(async () => {
      const { calls, fetch } = recordingFetch();
      await createLlmClient({ ...COMPAT, fetch }).complete({ system: "s", user: "u", schema: SCHEMA });
      assert.equal(calls.length, 1);
      assert.equal(calls[0].url, `${COMPAT_URL}/v1/messages`);
      assert.equal(calls[0].headers.get("authorization"), `Bearer ${COMPAT_KEY}`);
      assert.equal(calls[0].headers.get("x-api-key"), null);
      assert.equal(JSON.stringify([...calls[0].headers]).includes("AMBIENT"), false);
      assert.equal("output_config" in calls[0].body, false);
    });
  });

  test("the constructor options pin the host in code: anthropic {apiKey, baseURL: api.anthropic.com}; compat {apiKey: null, authToken, baseURL}", () => {
    assert.deepEqual(sdkOptions({ profile: "anthropic", apiKey: KEY }), { apiKey: KEY, baseURL: "https://api.anthropic.com" });
    assert.deepEqual(sdkOptions({ profile: "compat", apiKey: COMPAT_KEY, baseUrl: COMPAT_URL }), { apiKey: null, authToken: COMPAT_KEY, baseURL: COMPAT_URL });
  });

  test("the installed SDK, built from the compat options with hostile ambient variables, holds only our token and URL", async () => {
    await withAmbientAnthropicEnv(() => {
      const sdk = new Anthropic(sdkOptions({ profile: "compat", apiKey: COMPAT_KEY, baseUrl: COMPAT_URL }));
      assert.equal(sdk.apiKey, null);
      assert.equal(sdk.authToken, COMPAT_KEY);
      assert.equal(sdk.baseURL, COMPAT_URL);
    });
  });

  test("anthropic: an ambient ANTHROPIC_BASE_URL (and _API_KEY / _AUTH_TOKEN) cannot redirect the key: the request goes to api.anthropic.com", async () => {
    await withAmbientAnthropicEnv(async () => {
      const { calls, fetch } = recordingFetch();
      await createLlmClient({ apiKey: KEY, fetch }).complete({ system: "s", user: "u", schema: SCHEMA });
      assert.equal(calls.length, 1);
      assert.equal(calls[0].url, "https://api.anthropic.com/v1/messages");
      assert.equal(calls[0].headers.get("authorization"), `Bearer ${KEY}`);
      assert.equal(JSON.stringify([...calls[0].headers]).includes("AMBIENT"), false);
    });
  });

  // Characterization: pinning the host changes nothing on the wire when no ambient variable is set.
  test("anthropic: with ANTHROPIC_BASE_URL unset, {apiKey, baseURL} sends the same URL, headers and body as {apiKey}", async () => {
    const saved = process.env.ANTHROPIC_BASE_URL;
    delete process.env.ANTHROPIC_BASE_URL;
    try {
      const send = async (options) => {
        const { calls, fetch } = recordingFetch();
        await new Anthropic({ ...options, fetch }).messages.create({ model: "claude-sonnet-5-5", max_tokens: 1, messages: [{ role: "user", content: "u" }] });
        const headers = [...calls[0].headers].filter(([k]) => !/^x-stainless-(retry-count|timeout)$|idempotency/.test(k));
        return { url: calls[0].url, headers, body: calls[0].body };
      };
      assert.deepEqual(await send(sdkOptions({ profile: "anthropic", apiKey: KEY })), await send({ apiKey: KEY }));
    } finally {
      if (saved !== undefined) process.env.ANTHROPIC_BASE_URL = saved;
    }
  });

  test("compat: a trailing slash on the base URL does not double the path separator", async () => {
    const { calls, fetch } = recordingFetch();
    await createLlmClient({ ...COMPAT, baseUrl: `${COMPAT_URL}/`, fetch }).complete({ system: "s", user: "u" });
    assert.equal(calls[0].url, `${COMPAT_URL}/v1/messages`);
  });
});

describe("profiles: compat cost", () => {
  test("decimal prices are billed exactly: one integer sum, one division", async () => {
    // 1234567 * 0.6 + 7654321 * 2.2 per million = 17.5802464 USD exactly.
    const sdk = fakeSdk(() => reply({ usage: { input_tokens: 1234567, output_tokens: 7654321 } }));
    assert.equal((await createLlmClient({ ...COMPAT, sdk }).complete({ system: "s", user: "u" })).usd, 17.5802464);
    // A fraction of a cent: 0.6 + 2.2 micro-dollars. Float arithmetic on the decimals gives 2.8000000000000003e-6.
    const tiny = fakeSdk(() => reply({ usage: { input_tokens: 1, output_tokens: 1 } }));
    assert.equal((await createLlmClient({ ...COMPAT, sdk: tiny }).complete({ system: "s", user: "u" })).usd, 0.0000028);
  });

  test("four fractional digits are honored: 0.0001 per MTok", () => {
    const rates = ratesFor({ profile: "compat", model: "m", prices: { input: "0.0001", output: "12.3456" } });
    assert.equal(tokensToUsd(rates, { input: 1_000_000, output: 0 }), 0.0001);
    assert.equal(tokensToUsd(rates, { input: 0, output: 1_000_000 }), 12.3456);
  });

  test("absent cache counters are 0; reported cache tokens are billed at the input rate (never cheaper than uncached)", async () => {
    const none = fakeSdk(() => reply({ usage: { input_tokens: 1_000_000, output_tokens: 0 } }));
    assert.equal((await createLlmClient({ ...COMPAT, sdk: none }).complete({ system: "s", user: "u" })).usd, 0.6);
    const cached = fakeSdk(() =>
      reply({ usage: { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 1_000_000, cache_read_input_tokens: 1_000_000 } }),
    );
    assert.equal((await createLlmClient({ ...COMPAT, sdk: cached }).complete({ system: "s", user: "u" })).usd, 1.2);
  });

  test("a compat response without usage fails loud", async () => {
    const sdk = fakeSdk(() => ({ content: [{ type: "text", text: "{}" }], stop_reason: "end_turn" }));
    await assert.rejects(createLlmClient({ ...COMPAT, sdk }).complete({ system: "s", user: "u" }), /no usage/);
  });
});

// ---- Task 19: flat-rate compat (a subscription plan): no prices, no dollar accounting --------------

describe("profiles: compat flat-rate (no prices)", () => {
  const FLAT = { ...COMPAT, prices: undefined };

  test("ratesFor: no prices is the flat-rate marker with every rate 0, so any token count costs exactly 0", () => {
    const rates = ratesFor({ profile: "compat", model: "example-model" });
    assert.equal(rates.flatRate, true);
    assert.deepEqual([rates.input, rates.output, rates.cacheWrite, rates.cacheRead], [0, 0, 0, 0]);
    assert.equal(tokensToUsd(rates, { input: 123_456_789, output: 987_654_321, cacheWrite: 5, cacheRead: 7 }), 0);
    assert.equal(ratesFor({ profile: "compat", model: "m", prices: { input: "0.6", output: "2.2" } }).flatRate, undefined, "priced rates carry no marker");
    assert.equal(ratesFor({ model: "claude-sonnet-5-5" }).flatRate, undefined);
  });

  test("ratesFor: exactly one price is refused, naming both variables (both, or neither)", () => {
    for (const prices of [{ input: "0.6" }, { output: "2.2" }]) {
      assert.throws(
        () => ratesFor({ profile: "compat", model: "m", prices }),
        /I18N_PRICE_INPUT_PER_MTOK.*I18N_PRICE_OUTPUT_PER_MTOK.*set both, or neither \(flat-rate plan\)/,
        JSON.stringify(prices),
      );
    }
  });

  test("a flat-rate request costs usd 0 however many tokens it used, and still reports its tokens (cache folded into input)", async () => {
    const sdk = fakeSdk(() =>
      reply({ usage: { input_tokens: 1234567, output_tokens: 7654321, cache_creation_input_tokens: 100, cache_read_input_tokens: 20 } }),
    );
    const out = await createLlmClient({ ...FLAT, sdk }).complete({ system: "s", user: "u", schema: SCHEMA });
    assert.equal(out.usd, 0);
    assert.deepEqual(out.tokens, { input: 1234567 + 100 + 20, output: 7654321 });
    assert.equal("output_config" in sdk.bodies[0], false, "the request is the compat request");
  });

  test("a flat-rate response without usage still fails loud (the tokens would be unknown)", async () => {
    const sdk = fakeSdk(() => ({ content: [{ type: "text", text: "{}" }], stop_reason: "end_turn" }));
    await assert.rejects(createLlmClient({ ...FLAT, sdk }).complete({ system: "s", user: "u" }), /no usage/);
  });

  test("priced and anthropic completions report their tokens too, next to the usd they always did", async () => {
    const usage = { input_tokens: 1_000_000, output_tokens: 10, cache_creation_input_tokens: null };
    const priced = await createLlmClient({ ...COMPAT, sdk: fakeSdk(() => reply({ usage })) }).complete({ system: "s", user: "u" });
    assert.deepEqual([priced.usd, priced.tokens], [0.600022, { input: 1_000_000, output: 10 }]);
    const anth = await createLlmClient({ apiKey: KEY, sdk: fakeSdk(() => reply({ usage })) }).complete({ system: "s", user: "u" });
    assert.deepEqual([anth.usd, anth.tokens], [2.0001, { input: 1_000_000, output: 10 }]);
  });
});

describe("profiles: errors are provider-neutral and scrubbed", () => {
  test("compat: the message names the profile and never carries the third-party key", async () => {
    const sdk = fakeSdk(() => {
      const err = new Error(`401 {"error":"token ${COMPAT_KEY} expired"} Authorization: Bearer ${COMPAT_KEY}`);
      err.status = 401;
      throw err;
    });
    const err = await createLlmClient({ ...COMPAT, sdk }).complete({ system: "s", user: "u" }).catch((e) => e);
    assert.match(err.message, /^LLM API request failed \(compat\) \(HTTP 401\): /);
    assert.equal(err.message.includes(COMPAT_KEY), false);
    assert.equal(err.message.includes("abcdef0123456789abcdef0123456789"), false);
    assert.equal(err.cause, undefined);
  });

  test("anthropic: the same neutral wording, naming its profile", async () => {
    const sdk = fakeSdk(() => {
      throw new Error("boom");
    });
    const err = await createLlmClient({ apiKey: KEY, sdk }).complete({ system: "s", user: "u" }).catch((e) => e);
    assert.match(err.message, /^LLM API request failed \(anthropic\): boom$/);
  });
});

describe("checkBaseUrl and parseUsdPerMtok", () => {
  test("accepts plain https URLs", () => {
    for (const ok of [COMPAT_URL, `${COMPAT_URL}/`, "https://example.com", "https://example.com:8443/v"]) assert.equal(checkBaseUrl(ok), ok);
  });

  test("refuses http, userinfo, query, fragment, whitespace, backslashes and garbage, without echoing the value", () => {
    for (const bad of [
      "http://llm.example.com/anthropic",
      "https://user:pass@llm.example.com/anthropic",
      "https://user@llm.example.com",
      "https://@llm.example.com",
      "https://llm.example.com/anthropic?x=1",
      "https://llm.example.com/anthropic?",
      "https://llm.example.com/anthropic#frag",
      " https://llm.example.com",
      "https://llm.example.com ",
      "https://llm.example.com\n",
      "https://llm.example.com\t/x",
      "https://evil.example\\@llm.example.com",
      "ftp://llm.example.com",
      "llm.example.com/anthropic",
      "https://",
      "https:a.example",
      "https:///a.example",
      "",
    ]) {
      let message = "";
      assert.throws(() => checkBaseUrl(bad), (e) => ((message = e.message), true), JSON.stringify(bad));
      if (bad.length > 8) assert.equal(message.includes(bad.trim()), false, `echoed ${JSON.stringify(bad)}`);
    }
  });

  test("prices: positive decimals with at most four fractional digits, as integer ten-thousandths of a dollar", () => {
    assert.equal(parseUsdPerMtok("0.6"), 6000);
    assert.equal(parseUsdPerMtok("2.2"), 22000);
    assert.equal(parseUsdPerMtok("12.3456"), 123456);
    assert.equal(parseUsdPerMtok("3"), 30000);
    assert.equal(parseUsdPerMtok("0.0001"), 1);
    assert.equal(parseUsdPerMtok("900"), 9_000_000);
    for (const bad of ["0", "0.0000", "-1", "1.23456", "1e3", " 1", "1 ", "1.", ".5", "abc", "", "1,5", "Infinity", "0x10", "99999999999999999999", "900.0001"]) {
      assert.throws(() => parseUsdPerMtok(bad), /price/, JSON.stringify(bad));
    }
  });
});

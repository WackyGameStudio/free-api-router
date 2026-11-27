import assert from "node:assert/strict";
import test from "node:test";
import { parseRouterConfig } from "../src/config.ts";
import { completion, harness, json, provider } from "./helpers.ts";

const ok = (content = "{}") => () => json(200, completion(content));
const story = (providers: string[], extra: Record<string, unknown> = {}) => ({
  id: "story",
  label: "World Story Studio",
  providers,
  models: {},
  validateOutput: false,
  jsonMode: true,
  builtIn: false,
  ...extra,
});

test("a profile reuses the providers' keys in its own order with model and timeout overrides", async () => {
  const h = harness([provider("a"), provider("b"), provider("c")], { a: ok(), b: ok(), c: ok() }, {
    profiles: [story(["c", "a"], { models: { c: "c-long-context" }, timeoutMs: 120_000 })],
  });
  const result = await h.run("story text", "story");
  assert.equal(result.ok && result.provider.id, "c");
  assert.equal(h.calls[0]!.body.model, "c-long-context");
  assert.equal(h.calls[0]!.headers.authorization, "Bearer key-c-0123456789");
  assert.deepEqual(h.router.candidates("story").map(item => [item.id, item.model, item.timeoutMs]), [
    ["c", "c-long-context", 120_000],
    ["a", "a-model", 120_000],
  ]);
  // "auto" and provider pins are unchanged.
  assert.deepEqual(h.router.candidates("auto").map(item => item.id), ["a", "b", "c"]);
  assert.deepEqual(h.router.candidates("b").map(item => item.model), ["b-model"]);
});

test("a profile shares quotas and cooldowns with auto", async () => {
  let cCalls = 0;
  const h = harness([provider("a"), provider("c")], {
    a: ok(),
    c: () => (++cCalls === 1 ? json(429, { error: { message: "slow down" } }, { "retry-after": "30" }) : json(200, completion("{}"))),
  }, { profiles: [story(["c", "a"])] });
  const first = await h.run("x", "story");
  assert.equal(first.ok && first.provider.id, "a");
  const second = await h.run("x", "story");
  assert.equal(second.ok && second.provider.id, "a", "c is still cooling down");
  assert.equal(cCalls, 1);
});

test("providers whose tokens-per-minute limit is below the prompt are skipped without a call", async () => {
  const h = harness([provider("small", { limits: { tpm: 1_000 } }), provider("big")], { small: ok(), big: ok() });
  const result = await h.run("가".repeat(8_000));
  assert.equal(result.ok && result.provider.id, "big");
  assert.deepEqual(result.attempts.map(attempt => attempt.result), ["skipped:too_large", "ok"]);
  assert.deepEqual(h.calls.map(call => call.host.split(".")[0]), ["big"]);
  // Small requests still use it.
  const small = await h.run("hello");
  assert.equal(small.ok && small.provider.id, "small");

  const only = harness([provider("small", { limits: { tpm: 1_000 } })], { small: ok() });
  const refused = await only.run("가".repeat(8_000));
  assert.equal(refused.ok, false);
  assert.equal(!refused.ok && refused.status, 413);
  assert.equal(!refused.ok && refused.code, "request_too_large");
  assert.equal(only.calls.length, 0);
});

test("profile translation-shape checks are off unless the profile turns them on", async () => {
  const batch = "[[p1]]\nHello\n[[source_end]]";
  const h = harness([provider("a"), provider("b")], { a: ok("no markers"), b: ok("[[p1]]\n안녕") }, { profiles: [story(["a", "b"])] });
  const result = await h.run(batch, "story");
  assert.equal(result.ok && result.provider.id, "a");
  assert.equal(result.ok && result.shapeMismatch, false);
});

test("config adds a built-in story profile and validates explicit ones", () => {
  const providers = [
    { id: "groq", preset: "groq", apiKey: "k", model: "openai/gpt-oss-120b" },
    { id: "nvidia", preset: "nvidia", apiKey: "k", model: "nvidia/riva-translate-4b-instruct-v2" },
    { id: "gemini", preset: "gemini", apiKey: "k", model: "gemini-3.5-flash-lite" },
    { id: "cloudflare", preset: "cloudflare", accountId: "0123456789abcdef0123456789abcdef", apiKey: "k", model: "@cf/google/gemma-4-26b-a4b-it" },
  ];
  const builtIn = parseRouterConfig({ version: 1, providers });
  assert.deepEqual(builtIn.errors, []);
  const [profile] = builtIn.config.profiles;
  assert.equal(profile!.id, "story");
  assert.equal(profile!.builtIn, true);
  assert.deepEqual(profile!.providers, ["gemini", "cloudflare", "groq", "nvidia"]);
  assert.equal(profile!.validateOutput, false);
  assert.equal(profile!.jsonMode, true);

  const explicit = parseRouterConfig({
    version: 1,
    providers,
    profiles: [{ id: "story", providers: ["gemini", "ghost", "cloudflare"], models: { gemini: "gemini-3.6-flash" }, timeoutMs: 90_000 }],
  });
  assert.deepEqual(explicit.errors, []);
  assert.ok(explicit.warnings.some(warning => warning.includes("ghost")));
  assert.deepEqual(explicit.config.profiles.map(item => [item.id, item.providers, item.models, item.timeoutMs, item.builtIn]), [
    ["story", ["gemini", "cloudflare"], { gemini: "gemini-3.6-flash" }, 90_000, false],
  ]);

  const bad = parseRouterConfig({ version: 1, providers, profiles: [{ id: "groq", providers: [] }, { id: "auto", providers: [] }, { id: "x", providers: "gemini" }] });
  assert.equal(bad.errors.length, 3);
});

const jsonRequest = (model: string) => ({ model, stream: false, params: {}, responseFormat: "json_object" as const, messages: [{ role: "user" as const, content: "JSON please" }] });

test("a JSON profile forwards response_format json_object; auto and plain requests do not", async () => {
  const h = harness([provider("a")], { a: ok() }, { profiles: [story(["a"], { jsonMode: true })] });
  await h.router.route(jsonRequest("story"), new AbortController().signal, "t");
  await h.router.route(jsonRequest("auto"), new AbortController().signal, "t");
  await h.run("plain", "story");
  assert.deepEqual(h.calls.map(call => call.body.response_format), [{ type: "json_object" }, undefined, undefined]);

  const off = harness([provider("a")], { a: ok() }, { profiles: [story(["a"], { jsonMode: false })] });
  await off.router.route(jsonRequest("story"), new AbortController().signal, "t");
  assert.equal(off.calls[0]!.body.response_format, undefined);
});

test("a provider that rejects JSON mode is asked again without it and remembered", async () => {
  const h = harness([provider("a")], {
    a: (_url, body) => (body.response_format ? json(400, { error: { message: "response_format is not supported" } }) : json(200, completion("{\"ok\":true}"))),
  }, { profiles: [story(["a"], { jsonMode: true })] });
  const first = await h.router.route(jsonRequest("story"), new AbortController().signal, "t");
  assert.equal(first.ok && first.completion.content, "{\"ok\":true}");
  assert.deepEqual(first.attempts.map(attempt => attempt.result), ["ok"]);
  assert.deepEqual(h.calls.map(call => Boolean(call.body.response_format)), [true, false]);
  assert.ok(h.logs.some(line => line.includes("json_mode_unsupported")));
  await h.router.route(jsonRequest("story"), new AbortController().signal, "t");
  assert.deepEqual(h.calls.map(call => Boolean(call.body.response_format)), [true, false, false], "not asked with JSON mode again");
});

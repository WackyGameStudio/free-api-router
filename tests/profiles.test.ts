import assert from "node:assert/strict";
import test from "node:test";
import { parseRouterConfig, upgradeRawConfig } from "../src/config.ts";
import { completion, harness, json, profile, provider } from "./helpers.ts";

const ok = (content = "{}") => () => json(200, completion(content));
const story = (providers: string[], extra: Parameters<typeof profile>[3] = {}) =>
  profile("world-story-studio", "story", [], { providers, providersListed: true, ...extra });

test("a profile reuses the providers' keys in its own order with model and timeout overrides", async () => {
  const h = harness([provider("a"), provider("b"), provider("c")], { a: ok(), b: ok(), c: ok() }, {
    profiles: [story(["c", "a"], { models: { c: "c-long-context" }, timeoutMs: 120_000 })],
  });
  const result = await h.run("story text", "story");
  assert.equal(result.ok && result.provider.id, "c");
  assert.equal(result.profile, "story");
  assert.equal(h.calls[0]!.body.model, "c-long-context");
  assert.equal(h.calls[0]!.headers.authorization, "Bearer key-c-0123456789");
  assert.deepEqual(h.router.candidates("story").map(item => [item.id, item.model, item.timeoutMs]), [
    ["c", "c-long-context", 120_000],
    ["a", "a-model", 120_000],
  ]);
  // "auto" and provider pins use the default profile.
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

test("a profile checks the translation batch shape only when its outputCheck asks for it", async () => {
  const batch = "[[p1]]\nHello\n[[source_end]]";
  const handlers = { a: ok("no markers"), b: ok("[[p1]]\n안녕") };
  const h = harness([provider("a"), provider("b")], handlers, { profiles: [story(["a", "b"])] });
  const result = await h.run(batch, "story");
  assert.equal(result.ok && result.provider.id, "a");
  assert.equal(result.ok && result.shapeMismatch, false);

  const checked = harness([provider("a"), provider("b")], handlers, { profiles: [story(["a", "b"], { outputCheck: "translation-batch" })] });
  const retried = await checked.run(batch, "story");
  assert.equal(retried.ok && retried.provider.id, "b");
});

const providers = [
  { id: "groq", preset: "groq", apiKey: "k", model: "openai/gpt-oss-120b" },
  { id: "nvidia", preset: "nvidia", apiKey: "k", model: "nvidia/riva-translate-4b-instruct-v2" },
  { id: "gemini", preset: "gemini", apiKey: "k", model: "gemini-3.5-flash-lite" },
  { id: "cloudflare", preset: "cloudflare", accountId: "0123456789abcdef0123456789abcdef", apiKey: "k", model: "@cf/google/gemma-4-26b-a4b-it" },
];

test("a version 1 file gets the Immersive Translate default and the story profile implicitly", () => {
  const legacy = parseRouterConfig({ version: 1, providers });
  assert.deepEqual(legacy.errors, []);
  assert.equal(legacy.config.configVersion, 1);
  assert.deepEqual(legacy.config.profiles.map(item => [item.id, item.template, item.implicit]), [
    ["immersive-translate", "immersive-translate", true],
    ["story", "world-story-studio", true],
  ]);
  const [translate, storyProfile] = legacy.config.profiles;
  assert.equal(legacy.config.defaultProfile, translate);
  assert.deepEqual(translate!.providers, ["groq", "nvidia", "gemini", "cloudflare"], "config order");
  assert.equal(translate!.outputCheck, "translation-batch");
  assert.equal(translate!.jsonMode, false);
  assert.deepEqual(storyProfile!.providers, ["gemini", "cloudflare", "groq", "nvidia"], "long-context presets first");
  assert.equal(storyProfile!.outputCheck, "none");
  assert.equal(storyProfile!.jsonMode, true);
  assert.deepEqual([storyProfile!.timeoutMs, storyProfile!.requestDeadlineMs], [120_000, 300_000]);
  assert.equal(legacy.config.extensionOrigins, true);

  assert.equal(parseRouterConfig({ providers, validateOutput: false }).config.defaultProfile.outputCheck, "none", "old top-level switch");

  const explicit = parseRouterConfig({
    version: 1,
    providers,
    profiles: [{ id: "story", providers: ["gemini", "ghost", "cloudflare"], models: { gemini: "gemini-3.6-flash" }, timeoutMs: 90_000, validateOutput: true }],
  });
  assert.deepEqual(explicit.errors, []);
  assert.ok(explicit.warnings.some(warning => warning.includes("ghost")));
  assert.deepEqual(
    explicit.config.profiles.map(item => [item.id, item.template, item.providers, item.models, item.timeoutMs, item.outputCheck, item.implicit]),
    [
      ["immersive-translate", "immersive-translate", ["groq", "nvidia", "gemini", "cloudflare"], {}, undefined, "translation-batch", true],
      ["story", "world-story-studio", ["gemini", "cloudflare"], { gemini: "gemini-3.6-flash" }, 90_000, "translation-batch", false],
    ],
  );

  const bad = parseRouterConfig({ version: 1, providers, profiles: [{ id: "groq", providers: [] }, { id: "auto", providers: [] }, { id: "x", providers: "gemini" }] });
  assert.equal(bad.errors.length, 3);
});

test("a version 2 file has only the profiles it lists, and names the default one", () => {
  const listed = parseRouterConfig({
    version: 2,
    providers,
    defaultProfile: "Translate",
    profiles: [
      { id: "translate", template: "immersive-translate" },
      { id: "chat", providers: ["cloudflare", "gemini"], jsonMode: false },
    ],
  });
  assert.deepEqual(listed.errors, []);
  assert.equal(listed.config.configVersion, 2);
  assert.deepEqual(listed.config.profiles.map(item => [item.id, item.template, item.providersListed, item.jsonMode]), [
    ["translate", "immersive-translate", false, false],
    ["chat", "generic", true, false],
  ]);
  assert.equal(listed.config.defaultProfile.id, "translate");
  assert.equal(listed.config.extensionOrigins, true);

  const bare = parseRouterConfig({ version: 2, providers, profiles: [{ id: "story" }] });
  assert.deepEqual(bare.errors, []);
  assert.deepEqual(bare.config.profiles.map(item => [item.id, item.template]), [["story", "world-story-studio"]], "template inferred from the id");
  const fallback = bare.config.defaultProfile;
  assert.deepEqual([fallback.id, fallback.template, fallback.implicit, fallback.jsonMode, fallback.outputCheck], ["auto", "generic", true, true, "none"]);
  assert.deepEqual(fallback.providers, ["groq", "nvidia", "gemini", "cloudflare"]);
  assert.equal(bare.config.extensionOrigins, false, "no browser-extension client");

  const empty = parseRouterConfig({ version: 2, providers });
  assert.deepEqual(empty.config.profiles, [], "nothing is added implicitly");

  const bad = parseRouterConfig({
    version: 2,
    providers,
    defaultProfile: "missing",
    profiles: [{ id: "a", template: "nope" }, { id: "b", outputCheck: "strict" }],
  });
  assert.equal(bad.errors.length, 3, bad.errors.join("\n"));
  assert.ok(parseRouterConfig({ version: 3 }).errors.some(error => error.includes("version")));
  assert.ok(parseRouterConfig({ version: 2, validateOutput: true }).warnings.some(warning => warning.includes("outputCheck")));
});

test("upgrading a version 1 file writes out the profiles it implied", () => {
  const legacy = {
    version: 1,
    validateOutput: false,
    providers,
    profiles: [{ id: "story", label: "World Story Studio", providers: ["gemini"], jsonMode: true, validateOutput: false }],
  };
  const upgraded = upgradeRawConfig(legacy);
  assert.deepEqual(upgraded, {
    version: 2,
    providers,
    defaultProfile: "immersive-translate",
    profiles: [
      { id: "immersive-translate", template: "immersive-translate", outputCheck: "none" },
      { id: "story", label: "World Story Studio", providers: ["gemini"], jsonMode: true, template: "world-story-studio", outputCheck: "none" },
    ],
  });
  assert.equal(upgradeRawConfig(upgraded), upgraded, "version 2 is left alone");

  const routes = (raw: Record<string, unknown>) => {
    const { config, errors } = parseRouterConfig(raw);
    assert.deepEqual(errors, []);
    return {
      default: config.defaultProfile.id,
      profiles: config.profiles.map(item => [item.id, item.template, item.providers, item.outputCheck, item.jsonMode, item.timeoutMs, item.requestDeadlineMs]),
    };
  };
  assert.deepEqual(routes(upgraded), routes(legacy));
  assert.deepEqual(routes(upgradeRawConfig({ version: 1, providers })), routes({ version: 1, providers }));
});

const jsonRequest = (model: string) => ({ model, stream: false, params: {}, responseFormat: "json_object" as const, messages: [{ role: "user" as const, content: "JSON please" }] });

test("JSON mode is a per-profile switch", async () => {
  const h = harness([provider("a")], { a: ok() }, { profiles: [story(["a"])] });
  await h.router.route(jsonRequest("story"), new AbortController().signal, "t");
  await h.router.route(jsonRequest("auto"), new AbortController().signal, "t");
  await h.run("plain", "story");
  assert.deepEqual(h.calls.map(call => call.body.response_format), [{ type: "json_object" }, undefined, undefined], "the Immersive Translate default does not ask for JSON");

  const off = harness([provider("a")], { a: ok() }, { profiles: [story(["a"], { jsonMode: false })] });
  await off.router.route(jsonRequest("story"), new AbortController().signal, "t");
  assert.equal(off.calls[0]!.body.response_format, undefined);

  const generic = harness([provider("a")], { a: ok() }, { profiles: [], defaultProfile: profile("generic", "auto", [provider("a")], { implicit: true }) });
  await generic.router.route(jsonRequest("auto"), new AbortController().signal, "t");
  assert.deepEqual(generic.calls[0]!.body.response_format, { type: "json_object" }, "a generic route asks for JSON by default");
});

test("a provider that rejects JSON mode is asked again without it and remembered", async () => {
  const h = harness([provider("a")], {
    a: (_url, body) => (body.response_format ? json(400, { error: { message: "response_format is not supported" } }) : json(200, completion("{\"ok\":true}"))),
  }, { profiles: [story(["a"])] });
  const first = await h.router.route(jsonRequest("story"), new AbortController().signal, "t");
  assert.equal(first.ok && first.completion.content, "{\"ok\":true}");
  assert.deepEqual(first.attempts.map(attempt => attempt.result), ["ok"]);
  assert.deepEqual(h.calls.map(call => Boolean(call.body.response_format)), [true, false]);
  assert.ok(h.logs.some(line => line.includes("json_mode_unsupported")));
  await h.router.route(jsonRequest("story"), new AbortController().signal, "t");
  assert.deepEqual(h.calls.map(call => Boolean(call.body.response_format)), [true, false, false], "not asked with JSON mode again");
});

test("an unknown model name uses the default profile and is logged once; a pinned provider keeps its overrides", async () => {
  const both = [provider("a"), provider("b")];
  const fallback = profile("immersive-translate", "translate", both, { models: { b: "b-tuned" } });
  const h = harness(both, { a: ok(), b: ok() }, { profiles: [fallback], defaultProfile: fallback });
  const first = await h.run("x", "gpt-4o-mini");
  const second = await h.run("x", "gpt-4o-mini");
  assert.equal(first.profile, "translate");
  assert.equal(second.ok && second.provider.id, "a");
  assert.equal(h.logs.filter(line => line.includes("unknown_model")).length, 1);
  assert.deepEqual(h.router.profileFor("story"), { profile: fallback, unknown: true });
  assert.deepEqual(h.router.profileFor("auto"), { profile: fallback, unknown: false });

  const pinned = await h.run("x", "b");
  assert.equal(pinned.ok && pinned.provider.model, "b-tuned");
  assert.equal(h.logs.filter(line => line.includes("unknown_model")).length, 1, "a provider id is not unknown");
});

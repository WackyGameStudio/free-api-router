import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { loadRouterConfig, parseRouterConfig } from "../src/config.ts";

test("resolves presets, env keys, Cloudflare account and limit overrides", () => {
  const { config, errors, warnings } = parseRouterConfig(
    {
      version: 1,
      authToken: "a".repeat(40),
      providers: [
        { id: "groq", preset: "groq", apiKeyEnv: "GROQ_KEY", model: "openai/gpt-oss-120b", limits: { rpd: 1000, rpm: null }, extraBody: { reasoning_effort: "low" } },
        { id: "cf", preset: "cloudflare", accountId: "0123456789abcdef0123456789abcdef", apiKey: "cf-token", model: "@cf/qwen/qwen3-30b-a3b-fp8" },
        { id: "mine", baseUrl: "https://llm.example.test/v1/chat/completions/", apiKey: "k", model: "m" },
        { id: "nokey", preset: "openrouter", apiKeyEnv: "MISSING_KEY", model: "z-ai/glm-4.7-flash:free" },
      ],
    },
    { GROQ_KEY: "gsk_secret" },
  );
  assert.deepEqual(errors, []);
  assert.equal(config.port, 48_735);
  const [groq, cf, mine, nokey] = config.providers;
  assert.equal(groq!.apiKey, "gsk_secret");
  assert.equal(groq!.apiKeySource, "env:GROQ_KEY");
  assert.deepEqual(groq!.limits, { rpd: 1000 });
  assert.deepEqual(groq!.extraBody, { reasoning_effort: "low" });
  assert.equal(cf!.baseUrl, "https://api.cloudflare.com/client/v4/accounts/0123456789abcdef0123456789abcdef/ai/v1");
  assert.equal(cf!.reset, "utc");
  assert.equal(mine!.preset, "custom");
  assert.equal(mine!.baseUrl, "https://llm.example.test/v1");
  assert.equal(nokey!.configDisabledReason, "missing_api_key");
  assert.deepEqual(nokey!.limits, { rpm: 20, rpd: 50 });
  assert.ok(warnings.some(warning => warning.includes("nokey")));
});

test("reports invalid provider entries", () => {
  const { errors } = parseRouterConfig({
    providers: [
      { id: "a", preset: "groq", apiKey: "k", model: "m" },
      { id: "A", preset: "groq", apiKey: "k", model: "m" },
      { id: "auto", preset: "groq", apiKey: "k", model: "m" },
      { id: "b", preset: "nope", apiKey: "k", model: "m" },
      { id: "c", preset: "cloudflare", apiKey: "k", model: "m" },
      { id: "d", preset: "groq", apiKey: "k", model: "m", limits: { rph: 3 } },
      { id: "e", preset: "groq", apiKey: "k", model: "m", extraBody: { stream: true } },
      { id: "f", preset: "groq", apiKey: "k", model: "m", headers: { Authorization: "x" } },
      { id: "g", preset: "groq", apiKey: "k" },
    ],
  });
  assert.equal(errors.length, 8, errors.join("\n"));
});

test("config.example.json is valid once the Cloudflare account ID is filled in", async () => {
  const example = JSON.parse(await readFile(new URL("../config.example.json", import.meta.url), "utf8")) as {
    providers: Array<Record<string, unknown>>;
  };
  assert.equal(parseRouterConfig(example).errors.length, 1, "placeholder account ID is rejected");
  for (const entry of example.providers) if (entry.preset === "cloudflare") entry.accountId = "0123456789abcdef0123456789abcdef";
  const env = { GROQ_API_KEY: "g", CLOUDFLARE_API_TOKEN: "c", GEMINI_API_KEY: "m", OPENROUTER_API_KEY: "o", COHERE_API_KEY: "h" };
  const { config, errors, warnings } = parseRouterConfig(example, env);
  assert.deepEqual(errors, []);
  assert.deepEqual(warnings, []);
  assert.deepEqual(config.providers.map(provider => provider.id), ["groq", "cloudflare", "gemini", "openrouter", "cohere"]);
});

test("warns about ports whose Origin the extension rewrites", () => {
  const { warnings } = parseRouterConfig({ port: 11_434, providers: [] });
  assert.ok(warnings.some(warning => warning.includes("11434")));
});

test("creates a config with a token, adds a missing token, refuses broken JSON", async () => {
  const directory = await mkdtemp(join(tmpdir(), "far-config-"));
  try {
    const env = { FAR_DATA_DIR: directory };
    const created = await loadRouterConfig(env);
    assert.equal(created.created, true);
    assert.ok(created.config.authToken.length >= 32);
    assert.equal(created.config.statePath, join(directory, "state.json"));
    const again = await loadRouterConfig(env);
    assert.equal(again.config.authToken, created.config.authToken);

    const path = join(directory, "config.json");
    await writeFile(path, JSON.stringify({ version: 1, providers: [] }));
    const added = await loadRouterConfig(env);
    assert.equal(added.tokenAdded, true);
    assert.equal(JSON.parse(await readFile(path, "utf8")).authToken, added.config.authToken);

    await writeFile(path, "{ not json");
    await assert.rejects(loadRouterConfig(env), /left untouched/);
    assert.equal(await readFile(path, "utf8"), "{ not json");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("port warnings come from the profiles whose clients cannot use the port", () => {
  assert.ok(parseRouterConfig({ version: 2, port: 11_434, profiles: [{ id: "it", template: "immersive-translate" }] }).warnings.some(warning => warning.includes("11434")));
  assert.ok(!parseRouterConfig({ version: 2, port: 11_434, profiles: [{ id: "story" }] }).warnings.some(warning => warning.includes("11434")));
});

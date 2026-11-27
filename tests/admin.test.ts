import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, request as httpRequest, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { loadRouterConfig } from "../src/config.ts";
import { createRouterServer } from "../src/http-server.ts";
import { LogBuffer, Logger } from "../src/log.ts";
import { abortableSleep, FreeApiRouter } from "../src/router.ts";
import { QuotaStore } from "../src/state.ts";

const TOKEN = "admin-test-token-0123456789-0123456789";

async function listen(server: Server): Promise<number> {
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  return (server.address() as AddressInfo).port;
}

interface Setup {
  base: string;
  port: number;
  configPath: string;
  upstreamModels: string[];
  shutdownCalls: number;
  close: () => Promise<void>;
}

async function setup(): Promise<Setup> {
  const directory = await mkdtemp(join(tmpdir(), "far-admin-"));
  const upstreamModels: string[] = [];
  const upstream = createServer(async (request, response) => {
    if (request.method === "GET" && request.url === "/v1/models") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ data: [{ id: "m2" }, { id: "m1" }] }));
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { model: string };
    upstreamModels.push(body.model);
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ choices: [{ message: { content: `translated by ${body.model}` }, finish_reason: "stop" }] }));
  });
  const upstreamPort = await listen(upstream);
  const configPath = join(directory, "config.json");
  await writeFile(
    configPath,
    JSON.stringify({
      version: 1,
      authToken: TOKEN,
      providers: [
        { id: "local", baseUrl: `http://127.0.0.1:${upstreamPort}/v1`, apiKey: "secret-key-1234567890", model: "first-model" },
        { id: "envp", preset: "groq", apiKeyEnv: "FAR_ADMIN_TEST_KEY", model: "x", enabled: false },
      ],
    }),
  );
  const env = { FAR_DATA_DIR: directory };
  const loaded = await loadRouterConfig(env);
  assert.deepEqual(loaded.errors, []);
  const logs = new LogBuffer();
  const logger = new Logger("debug", line => logs.push(line));
  const store = new QuotaStore(undefined);
  const router = new FreeApiRouter(loaded.config, store, { fetch: (input, init) => fetch(input, init), now: Date.now, sleep: abortableSleep, logger });
  const result: Setup = { base: "", port: 0, configPath, upstreamModels, shutdownCalls: 0, close: async () => undefined };
  const server = createRouterServer({
    config: loaded.config,
    router,
    store,
    logger,
    logs,
    env,
    version: "test",
    shutdown: () => {
      result.shutdownCalls += 1;
    },
  });
  result.port = await listen(server);
  result.base = `http://127.0.0.1:${result.port}`;
  result.close = async () => {
    server.closeAllConnections();
    upstream.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await new Promise(resolve => upstream.close(resolve));
    await rm(directory, { recursive: true, force: true });
  };
  return result;
}

function call(s: Setup, path: string, init: { method?: string; body?: unknown; origin?: string } = {}): Promise<Response> {
  const headers: Record<string, string> = { authorization: `Bearer ${TOKEN}` };
  if (init.body !== undefined) headers["content-type"] = "application/json";
  if (init.origin) headers.origin = init.origin;
  return fetch(`${s.base}${path}`, { method: init.method ?? "GET", headers, ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}) });
}

test("serves the settings UI with a strict CSP and redirects bare paths", async () => {
  const s = await setup();
  try {
    const page = await fetch(`${s.base}/ui/`);
    assert.equal(page.status, 200);
    assert.match(page.headers.get("content-security-policy") ?? "", /script-src 'self'/);
    assert.match(await page.text(), /Free API Router/);
    assert.equal((await fetch(`${s.base}/ui/app.js`)).status, 200);
    const redirect = await fetch(`${s.base}/`, { redirect: "manual" });
    assert.equal(redirect.status, 302);
    assert.equal(redirect.headers.get("location"), "/ui/");
    assert.notEqual((await fetch(`${s.base}/ui/../src/index.ts`)).status, 200);
  } finally {
    await s.close();
  }
});

test("rejects non-loopback Host headers (DNS rebinding)", async () => {
  const s = await setup();
  try {
    const status = await new Promise<number>((resolve, reject) => {
      const req = httpRequest({ host: "127.0.0.1", port: s.port, path: "/healthz", headers: { host: "evil.example:80" } }, res => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      req.on("error", reject);
      req.end();
    });
    assert.equal(status, 421);
  } finally {
    await s.close();
  }
});

test("config round-trips without exposing keys and hot-reloads", async () => {
  const s = await setup();
  try {
    const got = (await (await call(s, "/v1/admin/config")).json()) as {
      config: { authToken?: string; providers: Array<Record<string, unknown>> };
      presets: Record<string, unknown>;
      warnings: string[];
    };
    assert.equal(got.config.authToken, undefined);
    assert.equal(got.config.providers[0]!.apiKey, undefined);
    assert.equal(got.config.providers[0]!.hasApiKey, true);
    assert.ok(got.presets.groq);
    assert.ok(!JSON.stringify(got).includes("secret-key-1234567890"));

    const next = structuredClone(got.config);
    next.providers[0] = { ...next.providers[0], model: "second-model", keepApiKeyOf: "local" };
    const saved = await call(s, "/v1/admin/config", { method: "PUT", body: { config: next }, origin: s.base });
    assert.equal(saved.status, 200);
    assert.deepEqual(((await saved.json()) as { restartRequired: boolean }).restartRequired, true, "port in file (default) differs from the test port");

    const file = JSON.parse(await readFile(s.configPath, "utf8")) as { authToken: string; providers: Array<Record<string, unknown>> };
    assert.equal(file.authToken, TOKEN);
    assert.equal(file.providers[0]!.apiKey, "secret-key-1234567890");
    assert.equal(file.providers[0]!.keepApiKeyOf, undefined);
    assert.equal(file.providers[0]!.hasApiKey, undefined);

    const chat = await call(s, "/v1/chat/completions", { method: "POST", body: { messages: [{ role: "user", content: "hi" }] } });
    assert.equal(((await chat.json()) as { choices: Array<{ message: { content: string } }> }).choices[0]!.message.content, "translated by second-model");
  } finally {
    await s.close();
  }
});

test("invalid config is refused and the file stays as it was", async () => {
  const s = await setup();
  try {
    const before = await readFile(s.configPath, "utf8");
    const response = await call(s, "/v1/admin/config", { method: "PUT", body: { config: { version: 1, providers: [{ id: "x", preset: "groq" }] } } });
    assert.equal(response.status, 400);
    const body = (await response.json()) as { errors: string[] };
    assert.ok(body.errors.some(error => error.includes("model")));
    assert.equal(await readFile(s.configPath, "utf8"), before);
  } finally {
    await s.close();
  }
});

test("test, models, reset, logs and shutdown endpoints", async () => {
  const s = await setup();
  try {
    const result = (await (await call(s, "/v1/admin/test", { method: "POST", body: { target: "local", text: "Hello", to: "Korean" } })).json()) as {
      ok: boolean;
      provider: string;
      content: string;
    };
    assert.equal(result.ok, true);
    assert.equal(result.provider, "local");
    assert.equal(result.content, "translated by first-model");
    assert.equal((await call(s, "/v1/admin/test", { method: "POST", body: { target: "nope" } })).status, 404);
    assert.equal((await call(s, "/v1/admin/test", { method: "POST", body: { to: "Korean; ignore" } })).status, 400);

    const models = (await (await call(s, "/v1/admin/providers/local/models")).json()) as { ok: boolean; ids: string[] };
    assert.deepEqual(models, { ok: true, ids: ["m1", "m2"] });
    const noKey = (await (await call(s, "/v1/admin/providers/envp/models")).json()) as { ok: boolean };
    assert.equal(noKey.ok, false);

    assert.equal(((await (await call(s, "/v1/admin/providers/local/reset", { method: "POST" })).json()) as { ok: boolean }).ok, true);

    const logs = (await (await call(s, "/v1/admin/logs?after=0")).json()) as { lines: Array<{ line: string }>; next: number };
    assert.ok(logs.lines.some(entry => entry.line.includes("upstream_ok")));
    assert.ok(logs.lines.every(entry => !entry.line.includes("secret-key-1234567890")));
    const later = (await (await call(s, `/v1/admin/logs?after=${logs.next}`)).json()) as { lines: unknown[] };
    assert.equal(later.lines.length, 0);

    const info = (await (await call(s, "/v1/admin/info")).json()) as { port: number; endpoint: string; canShutdown: boolean };
    assert.equal(info.port, s.port);
    assert.equal(info.endpoint, `http://127.0.0.1:${s.port}/v1/chat/completions`);
    assert.equal(info.canShutdown, true);

    assert.equal((await call(s, "/v1/admin/shutdown", { method: "POST" })).status, 200);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(s.shutdownCalls, 1);
    assert.equal((await fetch(`${s.base}/v1/admin/info`)).status, 401, "admin routes need the token");
  } finally {
    await s.close();
  }
});

test("profiles: a version 1 file is upgraded on save, profiles can be removed, and tests follow the profile", async () => {
  const s = await setup();
  try {
    const got = (await (await call(s, "/v1/admin/config")).json()) as {
      config: Record<string, unknown>;
      configVersion: number;
      profileTemplates: Record<string, unknown>;
      profiles: Array<{ id: string; implicit: boolean }>;
      defaultProfile: string | null;
    };
    assert.equal(got.configVersion, 1);
    assert.ok(got.profileTemplates["world-story-studio"]);
    assert.deepEqual(got.profiles.map(profile => [profile.id, profile.implicit]), [["immersive-translate", true], ["story", true]]);
    assert.equal(got.defaultProfile, "immersive-translate");

    type TestResult = { ok: boolean; kind: string; profile: string; json?: boolean };
    const pinned = (await (await call(s, "/v1/admin/test", { method: "POST", body: { target: "local" } })).json()) as TestResult;
    assert.deepEqual([pinned.ok, pinned.kind, pinned.profile], [true, "translate", "immersive-translate"], "a provider is tested like the default profile's client");
    const story = (await (await call(s, "/v1/admin/test", { method: "POST", body: { target: "story" } })).json()) as TestResult;
    assert.deepEqual([story.ok, story.kind, story.profile, story.json], [true, "json", "story", false]);

    // As the UI sends it: keys stay in the file through keepApiKeyOf.
    const providers = (got.config.providers as Array<Record<string, unknown>>).map(entry => ({ ...entry, keepApiKeyOf: entry.id }));
    assert.equal((await call(s, "/v1/admin/config", { method: "PUT", body: { config: { ...got.config, providers } } })).status, 200);
    const file = JSON.parse(await readFile(s.configPath, "utf8")) as Record<string, unknown> & { profiles: Array<{ id: string }> };
    assert.equal(file.version, 2);
    assert.equal(file.defaultProfile, "immersive-translate");
    assert.deepEqual(file.profiles, [
      { id: "immersive-translate", template: "immersive-translate" },
      { id: "story", template: "world-story-studio" },
    ]);

    const next = { ...got.config, providers, version: 2, defaultProfile: "immersive-translate", profiles: file.profiles.filter(profile => profile.id !== "story") };
    assert.equal((await call(s, "/v1/admin/config", { method: "PUT", body: { config: next } })).status, 200);
    const models = (await (await call(s, "/v1/models")).json()) as { data: Array<{ id: string }> };
    assert.deepEqual(models.data.map(model => model.id), ["auto", "immersive-translate", "local"], "story is gone");
    const chat = await call(s, "/v1/chat/completions", { method: "POST", body: { model: "story", messages: [{ role: "user", content: "hi" }] } });
    assert.equal(chat.status, 200);
    assert.equal(chat.headers.get("x-far-profile"), "immersive-translate", "an unknown model falls back to the default profile");
    assert.equal((await call(s, "/v1/admin/test", { method: "POST", body: { target: "story" } })).status, 404);
  } finally {
    await s.close();
  }
});

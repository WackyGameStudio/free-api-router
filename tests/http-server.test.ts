import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { createRouterServer } from "../src/http-server.ts";
import { Logger } from "../src/log.ts";
import { abortableSleep, FreeApiRouter } from "../src/router.ts";
import { QuotaStore } from "../src/state.ts";
import type { RouterConfig } from "../src/config.ts";
import { completion, provider, routerConfig } from "./helpers.ts";

const EXTENSION = "chrome-extension://bpoadfkcbjbfhfodiogcnhhhpibjhbnh";

async function listen(server: Server): Promise<string> {
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function body(request: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  return JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
}

interface Setup {
  url: string;
  token: string;
  upstreamRequests: Array<{ path: string; authorization: string | undefined; body: Record<string, unknown> }>;
  close: () => Promise<void>;
}

async function setup(mode: "ok" | "limited", overrides: Partial<RouterConfig> = {}): Promise<Setup> {
  const upstreamRequests: Setup["upstreamRequests"] = [];
  const upstream = createServer(async (request, response) => {
    upstreamRequests.push({ path: request.url ?? "", authorization: request.headers.authorization, body: await body(request) });
    if (mode === "limited") {
      response.writeHead(429, { "content-type": "application/json", "retry-after": "90" });
      response.end('{"error":{"message":"rate limited"}}');
      return;
    }
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify(completion("[[p1]]\n안녕\n[[p2]]\n세계")));
  });
  const upstreamUrl = await listen(upstream);
  const config = routerConfig([provider("local", { baseUrl: `${upstreamUrl}/v1`, model: "upstream-model" })], overrides);
  const store = new QuotaStore(undefined);
  const logger = new Logger("error", () => undefined);
  const router = new FreeApiRouter(config, store, { fetch: (input, init) => fetch(input, init), now: Date.now, sleep: abortableSleep, logger });
  const server = createRouterServer({ config, router, store, logger, version: "test" });
  const url = await listen(server);
  return {
    url,
    token: config.authToken,
    upstreamRequests,
    close: async () => {
      server.closeAllConnections();
      upstream.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
      await new Promise(resolve => upstream.close(resolve));
    },
  };
}

const chatBody = JSON.stringify({
  model: "auto",
  temperature: 0,
  messages: [
    { role: "system", content: "translate" },
    { role: "user", content: "[[p1]]\nHello\n[[p2]]\nWorld\n[[source_end]]" },
  ],
});

test("serves OpenAI-compatible completions to the extension", async () => {
  const s = await setup("ok");
  try {
    const health = await fetch(`${s.url}/healthz`);
    assert.equal(health.status, 200);

    const unauthorized = await fetch(`${s.url}/v1/models`);
    assert.equal(unauthorized.status, 401);

    const evil = await fetch(`${s.url}/v1/models`, { headers: { origin: "https://evil.example", authorization: `Bearer ${s.token}` } });
    assert.equal(evil.status, 403);

    const models = await fetch(`${s.url}/v1/models`, { headers: { origin: EXTENSION, authorization: `Bearer ${s.token}` } });
    assert.equal(models.headers.get("access-control-allow-origin"), EXTENSION);
    assert.deepEqual(((await models.json()) as { data: Array<{ id: string }> }).data.map(model => model.id), ["auto", "immersive-translate", "local"]);

    const response = await fetch(`${s.url}/v1/chat/completions`, {
      method: "POST",
      headers: { origin: EXTENSION, authorization: `Bearer ${s.token}`, "content-type": "application/json" },
      body: chatBody,
    });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("x-far-provider"), "local");
    assert.equal(response.headers.get("x-far-profile"), "immersive-translate");
    const result = (await response.json()) as { model: string; choices: Array<{ message: { content: string } }> };
    assert.equal(result.model, "local:upstream-model");
    assert.equal(result.choices[0]!.message.content, "[[p1]]\n안녕\n[[p2]]\n세계");

    const [upstream] = s.upstreamRequests;
    assert.equal(upstream!.path, "/v1/chat/completions");
    assert.equal(upstream!.authorization, "Bearer key-local-0123456789");
    assert.equal(upstream!.body.model, "upstream-model");
    assert.equal(upstream!.body.stream, false);

    const alias = await fetch(`${s.url}/chat/completions`, {
      method: "POST",
      headers: { authorization: `Bearer ${s.token}` },
      body: chatBody,
    });
    assert.equal(alias.status, 200);

    const status = (await (await fetch(`${s.url}/v1/status`, { headers: { authorization: `Bearer ${s.token}` } })).json()) as {
      providers: Array<{ api_key: string; state: { day: { requests: number } } }>;
    };
    assert.equal(status.providers[0]!.api_key, "inline");
    assert.equal(status.providers[0]!.state.day.requests, 2);
    assert.ok(!JSON.stringify(status).includes("key-local-0123456789"));
  } finally {
    await s.close();
  }
});

test("streams the answer as SSE when asked", async () => {
  const s = await setup("ok");
  try {
    const response = await fetch(`${s.url}/v1/chat/completions`, {
      method: "POST",
      headers: { authorization: `Bearer ${s.token}` },
      body: JSON.stringify({ ...JSON.parse(chatBody), stream: true }),
    });
    assert.equal(response.headers.get("content-type"), "text/event-stream; charset=utf-8");
    const events = (await response.text()).split("\n\n").filter(Boolean).map(event => event.replace(/^data: /, ""));
    assert.equal(events.length, 3);
    assert.equal(events[2], "[DONE]");
    const first = JSON.parse(events[0]!) as { choices: Array<{ delta: { content: string }; finish_reason: unknown }> };
    assert.equal(first.choices[0]!.delta.content, "[[p1]]\n안녕\n[[p2]]\n세계");
    assert.equal(first.choices[0]!.finish_reason, null);
    assert.equal((JSON.parse(events[1]!) as { choices: Array<{ finish_reason: string }> }).choices[0]!.finish_reason, "stop");
  } finally {
    await s.close();
  }
});

test("passes rate limits on as 429 with Retry-After and rejects bad bodies", async () => {
  const s = await setup("limited");
  try {
    const response = await fetch(`${s.url}/v1/chat/completions`, {
      method: "POST",
      headers: { authorization: `Bearer ${s.token}` },
      body: chatBody,
    });
    assert.equal(response.status, 429);
    const retryAfter = Number(response.headers.get("retry-after"));
    assert.ok(retryAfter >= 89 && retryAfter <= 90, String(retryAfter));
    const error = (await response.json()) as { error: { code: string; message: string } };
    assert.equal(error.error.code, "all_providers_unavailable");

    const invalid = await fetch(`${s.url}/v1/chat/completions`, { method: "POST", headers: { authorization: `Bearer ${s.token}` }, body: "{" });
    assert.equal(invalid.status, 400);
    const empty = await fetch(`${s.url}/v1/chat/completions`, {
      method: "POST",
      headers: { authorization: `Bearer ${s.token}` },
      body: JSON.stringify({ messages: [] }),
    });
    assert.equal(empty.status, 400);
  } finally {
    await s.close();
  }
});

test("browser-extension origins need a profile whose client is an extension", async () => {
  const s = await setup("ok", { configVersion: 2, profiles: [], extensionOrigins: false, allowedOrigins: ["chrome-extension://abcdefghijklmnopabcdefghijklmnop"] });
  try {
    const headers = (origin: string) => ({ origin, authorization: `Bearer ${s.token}` });
    assert.equal((await fetch(`${s.url}/v1/models`, { headers: headers(EXTENSION) })).status, 403);
    assert.equal((await fetch(`${s.url}/v1/models`, { headers: headers("chrome-extension://abcdefghijklmnopabcdefghijklmnop") })).status, 200, "listed explicitly");
    assert.equal((await fetch(`${s.url}/v1/models`, { headers: { authorization: `Bearer ${s.token}` } })).status, 200, "no Origin: desktop and CLI clients");
    assert.equal((await fetch(`${s.url}/v1/models`, { headers: headers(new URL(s.url).origin) })).status, 200, "the settings UI");
  } finally {
    await s.close();
  }
});

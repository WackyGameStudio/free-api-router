import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { parseRouterConfig, upgradeRawConfig, writeJsonAtomic, type RouterConfig } from "./config.ts";
import { readJson, sendError, sendJson } from "./http-util.ts";
import { snippet, type LogBuffer } from "./log.ts";
import { PRESETS } from "./presets.ts";
import { PROFILE_TEMPLATES, template, type TestKind } from "./profiles.ts";
import type { FreeApiRouter } from "./router.ts";
import type { QuotaStore } from "./state.ts";
import { RequestValidationError, type FetchLike, type IncomingChatRequest } from "./upstream.ts";

export interface AdminContext {
  config: () => RouterConfig;
  /** Swaps in a validated config without restarting the server. */
  applyConfig: (config: RouterConfig) => void;
  router: FreeApiRouter;
  store: QuotaStore;
  logs: LogBuffer | undefined;
  fetch: FetchLike;
  env: NodeJS.ProcessEnv;
  version: string;
  shutdown: (() => void) | undefined;
}

type RawConfig = Record<string, unknown>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function readRaw(path: string): Promise<RawConfig> {
  const parsed: unknown = JSON.parse(await readFile(path, "utf8"));
  if (!isRecord(parsed)) throw new Error("config.json is not a JSON object");
  return parsed;
}

/** The file contents for the editor, without the local token and with API keys replaced by `hasApiKey`. */
export function maskConfig(raw: RawConfig): RawConfig {
  const masked: RawConfig = structuredClone(raw);
  delete masked.authToken;
  if (Array.isArray(masked.providers)) {
    masked.providers = masked.providers.map(entry => {
      if (!isRecord(entry)) return entry;
      const copy = { ...entry };
      copy.hasApiKey = typeof copy.apiKey === "string" && copy.apiKey.trim() !== "";
      delete copy.apiKey;
      return copy;
    });
  }
  return masked;
}

/**
 * Builds the next file contents from an editor submission. The token always comes from the current file.
 * A provider without `apiKey` but with `keepApiKeyOf: "<old id>"` keeps the stored key of that entry,
 * so keys never have to travel back to the browser.
 */
export function mergeConfigUpdate(current: RawConfig, update: unknown): RawConfig {
  if (!isRecord(update)) throw new RequestValidationError("config must be a JSON object");
  const next: RawConfig = { ...update };
  delete next.authToken;
  if (current.authToken !== undefined) next.authToken = current.authToken;
  const previous = Array.isArray(current.providers) ? current.providers.filter(isRecord) : [];
  if (Array.isArray(next.providers)) {
    next.providers = next.providers.map(entry => {
      if (!isRecord(entry)) return entry;
      const copy = { ...entry };
      const keepFrom = copy.keepApiKeyOf;
      delete copy.keepApiKeyOf;
      delete copy.hasApiKey;
      if (copy.apiKey === undefined && typeof keepFrom === "string") {
        const old = previous.find(item => item.id === keepFrom);
        if (old && typeof old.apiKey === "string") copy.apiKey = old.apiKey;
      }
      if (copy.apiKey === "") delete copy.apiKey;
      return copy;
    });
  }
  return next;
}

const LANGUAGE = /^[\p{L}\p{M} ()-]{1,40}$/u;
const DEFAULT_TEST_TEXT: Record<TestKind, string> = {
  chat: "Hello! This is a connection test for the router. Reply in one short sentence.",
  translate: "Hello! This is a connection test for the translation router.",
  json: "Hello! This is a connection test for the router.",
};

/** The request a profile's client would send, small enough to cost one request of quota. */
function testRequest(kind: TestKind, model: string, text: string, to: string): IncomingChatRequest {
  if (kind === "translate") {
    return {
      model,
      stream: false,
      params: { temperature: 0, max_tokens: 1_024 },
      messages: [
        { role: "system", content: `You are a professional translator. Translate the user's text into ${to}. Output only the translation.` },
        { role: "user", content: text },
      ],
    };
  }
  if (kind === "json") {
    return {
      model,
      stream: false,
      params: { temperature: 0, max_tokens: 512 },
      responseFormat: "json_object",
      messages: [
        { role: "system", content: "Reply with one JSON object and nothing else." },
        { role: "user", content: `Return a JSON object with "ok": true and "echo" set to this text:\n\n${text}` },
      ],
    };
  }
  return { model, stream: false, params: { temperature: 0, max_tokens: 512 }, messages: [{ role: "user", content: text }] };
}

function isJsonObject(content: string): boolean {
  try {
    return isRecord(JSON.parse(content.trim()));
  } catch {
    return false;
  }
}

async function runTest(request: IncomingMessage, response: ServerResponse, ctx: AdminContext): Promise<void> {
  const body = await readJson(request);
  const source = isRecord(body) ? body : {};
  const target = typeof source.target === "string" && source.target.trim() ? source.target.trim() : "auto";
  const config = ctx.config();
  const wanted = target.toLowerCase();
  const known =
    wanted === "auto" ||
    config.providers.some(provider => provider.id.toLowerCase() === wanted) ||
    config.profiles.some(profile => profile.id.toLowerCase() === wanted);
  if (!known) {
    sendError(response, 404, "unknown_target", `No provider or profile with id ${target}`);
    return;
  }
  // A provider or "auto" is tested the way the default profile's client would call it.
  const { profile } = ctx.router.profileFor(target);
  const kind = template(profile.template).test;
  const text = typeof source.text === "string" && source.text.trim() ? source.text.trim() : DEFAULT_TEST_TEXT[kind];
  const to = typeof source.to === "string" && source.to.trim() ? source.to.trim() : "Korean";
  if (text.length > 2_000) throw new RequestValidationError("test text is limited to 2000 characters");
  if (kind === "translate" && !LANGUAGE.test(to)) throw new RequestValidationError("target language must be a plain language name");
  const controller = new AbortController();
  response.on("close", () => {
    if (!response.writableEnded) controller.abort(new Error("client disconnected"));
  });
  const startedAt = Date.now();
  const result = await ctx.router.route(testRequest(kind, target, text, to), controller.signal, `test-${randomUUID().slice(0, 4)}`);
  const ms = Date.now() - startedAt;
  if (result.ok) {
    sendJson(response, 200, {
      ok: true,
      profile: result.profile,
      kind,
      provider: result.provider.id,
      model: result.provider.model,
      content: result.completion.content,
      ...(kind === "json" ? { json: isJsonObject(result.completion.content) } : {}),
      finishReason: result.completion.finishReason,
      usage: result.completion.usage ?? null,
      attempts: result.attempts,
      ms,
    });
    return;
  }
  sendJson(response, 200, {
    ok: false,
    profile: result.profile,
    kind,
    status: result.status,
    code: result.code,
    message: result.message,
    retryAfterMs: result.retryAfterMs ?? null,
    attempts: result.attempts,
    ms,
  });
}

async function listModels(response: ServerResponse, ctx: AdminContext, id: string): Promise<void> {
  const provider = ctx.config().providers.find(item => item.id === id);
  if (!provider) {
    sendError(response, 404, "unknown_provider", `No provider with id ${id}`);
    return;
  }
  if (!provider.apiKey) {
    sendJson(response, 200, { ok: false, message: "API key is not set" });
    return;
  }
  try {
    const upstream = await ctx.fetch(`${provider.baseUrl}/models`, {
      method: "GET",
      headers: { accept: "application/json", ...provider.headers, authorization: `Bearer ${provider.apiKey}` },
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
    });
    const text = await upstream.text();
    if (!upstream.ok) {
      sendJson(response, 200, { ok: false, status: upstream.status, message: snippet(text) || `HTTP ${upstream.status}` });
      return;
    }
    const json = JSON.parse(text) as { data?: unknown; models?: unknown; result?: unknown };
    const list = [json.data, json.models, json.result].find(Array.isArray) ?? [];
    const ids = [
      ...new Set(
        (list as unknown[])
          .map(item => (isRecord(item) ? (item.id ?? item.name) : item))
          .filter((value): value is string => typeof value === "string")
          .map(value => value.replace(/^models\//, "")),
      ),
    ].sort();
    sendJson(response, 200, { ok: true, ids: ids.slice(0, 1_000) });
  } catch (error) {
    sendJson(response, 200, { ok: false, message: error instanceof Error ? error.message : String(error) });
  }
}

/** Token-protected endpoints behind the settings UI. Returns false when the path is not an admin route. */
export async function handleAdmin(request: IncomingMessage, response: ServerResponse, path: string, ctx: AdminContext): Promise<boolean> {
  const method = request.method ?? "GET";
  const config = ctx.config();
  const port = request.socket.localPort ?? config.port;

  if (method === "GET" && path === "/v1/admin/info") {
    sendJson(response, 200, {
      version: ctx.version,
      node: process.version,
      pid: process.pid,
      port,
      endpoint: `http://127.0.0.1:${port}/v1/chat/completions`,
      configPath: config.configPath,
      statePath: config.statePath,
      canShutdown: ctx.shutdown !== undefined,
    });
    return true;
  }
  if (method === "GET" && path === "/v1/admin/config") {
    const raw = await readRaw(config.configPath);
    const parsed = parseRouterConfig(raw, ctx.env);
    // profiles: the effective routes, including those a version 1 file gets implicitly.
    const fallback = parsed.config.defaultProfile;
    sendJson(response, 200, {
      path: config.configPath,
      config: maskConfig(raw),
      configVersion: parsed.config.configVersion,
      presets: PRESETS,
      profileTemplates: PROFILE_TEMPLATES,
      profiles: parsed.config.profiles,
      defaultProfile: parsed.config.profiles.includes(fallback) ? fallback.id : null,
      errors: parsed.errors,
      warnings: parsed.warnings,
      port,
    });
    return true;
  }
  if (method === "PUT" && path === "/v1/admin/config") {
    const body = await readJson(request);
    const current = await readRaw(config.configPath);
    // Saving from the UI always writes version 2, where every profile is explicit and can be removed.
    const next = upgradeRawConfig(mergeConfigUpdate(current, isRecord(body) ? body.config : undefined));
    const parsed = parseRouterConfig(next, ctx.env);
    if (parsed.errors.length) {
      sendError(response, 400, "invalid_config", "The config was not saved.", {}, { errors: parsed.errors, warnings: parsed.warnings });
      return true;
    }
    await writeJsonAtomic(config.configPath, next);
    ctx.applyConfig({ ...parsed.config, authToken: config.authToken, configPath: config.configPath, statePath: config.statePath });
    sendJson(response, 200, { ok: true, warnings: parsed.warnings, restartRequired: parsed.config.port !== port });
    return true;
  }
  if (method === "POST" && path === "/v1/admin/test") {
    await runTest(request, response, ctx);
    return true;
  }
  const provider = /^\/v1\/admin\/providers\/([A-Za-z0-9._-]{1,64})\/(models|reset)$/.exec(path);
  if (provider) {
    const [, id, action] = provider;
    if (action === "models" && method === "GET") {
      await listModels(response, ctx, id!);
      return true;
    }
    if (action === "reset" && method === "POST") {
      sendJson(response, 200, { ok: ctx.store.resetProvider(id!) || config.providers.some(item => item.id === id) });
      return true;
    }
  }
  if (method === "GET" && path === "/v1/admin/logs") {
    const after = Number(new URL(request.url ?? "/", "http://127.0.0.1").searchParams.get("after") ?? 0);
    sendJson(response, 200, ctx.logs ? ctx.logs.since(Number.isFinite(after) ? after : 0) : { lines: [], next: 0 });
    return true;
  }
  if (method === "POST" && path === "/v1/admin/shutdown") {
    if (!ctx.shutdown) {
      sendError(response, 409, "not_supported", "This server cannot shut itself down");
      return true;
    }
    const shutdown = ctx.shutdown;
    response.once("finish", () => setImmediate(shutdown));
    sendJson(response, 200, { ok: true });
    return true;
  }
  return false;
}

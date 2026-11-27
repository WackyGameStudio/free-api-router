import { randomUUID, timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { handleAdmin } from "./admin.ts";
import type { ProviderConfig, RouterConfig } from "./config.ts";
import { readJson, sendError, sendJson } from "./http-util.ts";
import type { LogBuffer, Logger } from "./log.ts";
import type { FreeApiRouter, RouteResult } from "./router.ts";
import type { QuotaStore } from "./state.ts";
import { parseChatRequest, RequestValidationError, type FetchLike } from "./upstream.ts";

export interface ServerDeps {
  /** Replaced on hot reload; always read through `deps.config`. */
  config: RouterConfig;
  router: FreeApiRouter;
  store: QuotaStore;
  logger: Logger;
  version: string;
  logs?: LogBuffer;
  fetch?: FetchLike;
  env?: NodeJS.ProcessEnv;
  /** Enables POST /v1/admin/shutdown (used by the desktop app for a clean exit). */
  shutdown?: () => void;
}

const EXTENSION_ORIGIN = /^(?:chrome-extension:\/\/[a-p]{32}|moz-extension:\/\/[0-9a-f-]{36})$/;
/** Only loopback Host headers are served, which blocks DNS-rebinding pages from reaching the API. */
const LOOPBACK_HOST = /^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d{1,5})?$/i;

const UI_DIRECTORY = new URL("../ui/", import.meta.url);
const UI_FILES: Record<string, { file: string; type: string }> = {
  "/ui/": { file: "index.html", type: "text/html; charset=utf-8" },
  "/ui/index.html": { file: "index.html", type: "text/html; charset=utf-8" },
  "/ui/app.js": { file: "app.js", type: "text/javascript; charset=utf-8" },
  "/ui/app.css": { file: "app.css", type: "text/css; charset=utf-8" },
  "/ui/icon.svg": { file: "icon.svg", type: "image/svg+xml" },
};
const UI_HEADERS = {
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
  "Content-Security-Policy":
    "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
};

/**
 * No Origin (non-browser clients), the settings UI on this host, browser extensions while a profile's client is one
 * (Immersive Translate), and the exact origins listed in allowedOrigins.
 */
function originAllowed(origin: string | undefined, host: string, config: RouterConfig): boolean {
  if (origin === undefined) return true;
  return (config.extensionOrigins && EXTENSION_ORIGIN.test(origin)) || origin === `http://${host}` || config.allowedOrigins.includes(origin);
}

function tokenMatches(header: string | undefined, expected: string): boolean {
  if (!expected || !header?.startsWith("Bearer ")) return false;
  const provided = Buffer.from(header.slice(7).trim(), "utf8");
  const wanted = Buffer.from(expected, "utf8");
  return provided.length === wanted.length && timingSafeEqual(provided, wanted);
}

function publicProvider(provider: ProviderConfig): Record<string, unknown> {
  return {
    id: provider.id,
    preset: provider.preset,
    model: provider.model,
    enabled: provider.enabled,
    api_key: provider.apiKeySource,
    host: new URL(provider.baseUrl).host,
    limits: provider.limits,
    reset: provider.reset,
    concurrency: provider.concurrency,
  };
}

function writeCompletion(response: ServerResponse, result: Extract<RouteResult, { ok: true }>, stream: boolean, traceId: string): void {
  const id = `chatcmpl-far-${randomUUID()}`;
  const created = Math.floor(Date.now() / 1_000);
  const model = `${result.provider.id}:${result.provider.model}`;
  const headers = {
    "X-FAR-Provider": result.provider.id,
    "X-FAR-Profile": result.profile,
    "X-FAR-Trace-ID": traceId,
    ...(result.shapeMismatch ? { "X-FAR-Warning": "output-shape-mismatch" } : {}),
  };
  const { content, finishReason, usage } = result.completion;
  if (!stream) {
    sendJson(
      response,
      200,
      {
        id,
        object: "chat.completion",
        created,
        model,
        choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: finishReason }],
        ...(usage ? { usage } : {}),
      },
      headers,
    );
    return;
  }
  // The upstream call is not streamed; the full answer goes out as one delta so SSE clients still work.
  response.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-store",
    Connection: "keep-alive",
    "X-Content-Type-Options": "nosniff",
    ...headers,
  });
  const base = { id, object: "chat.completion.chunk", created, model };
  response.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { role: "assistant", content }, finish_reason: null }] })}\n\n`);
  response.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: {}, finish_reason: finishReason }] })}\n\n`);
  response.end("data: [DONE]\n\n");
}

async function serveUi(response: ServerResponse, rawPath: string): Promise<boolean> {
  if (rawPath === "/" || rawPath === "/ui" || rawPath === "/favicon.ico") {
    response.writeHead(302, { Location: rawPath === "/favicon.ico" ? "/ui/icon.svg" : "/ui/", "Cache-Control": "no-store" });
    response.end();
    return true;
  }
  const entry = UI_FILES[rawPath];
  if (!entry) return false;
  try {
    const content = await readFile(new URL(entry.file, UI_DIRECTORY));
    response.writeHead(200, { "Content-Type": entry.type, "Content-Length": String(content.length), ...UI_HEADERS });
    response.end(content);
  } catch {
    sendError(response, 404, "not_found", "The settings UI files are missing next to src/");
  }
  return true;
}

export function createRouterServer(deps: ServerDeps): Server {
  const { router, store, logger, version } = deps;
  const applyConfig = (next: RouterConfig): void => {
    deps.config = next;
    router.setConfig(next);
    store.clearDisabled();
    for (const provider of next.providers) if (provider.apiKey) logger.protect(provider.apiKey);
    logger.log("config_reloaded", { providers: next.providers.map(provider => provider.id) });
  };

  return createServer(async (request, response) => {
    const config = deps.config;
    const traceId = randomUUID().slice(0, 8);
    const startedAt = Date.now();
    const rawPath = new URL(request.url || "/", "http://127.0.0.1").pathname;
    const path = rawPath.replace(/\/+$/, "") || "/";
    const origin = request.headers.origin;
    const host = request.headers.host ?? "";

    if (!LOOPBACK_HOST.test(host)) {
      logger.log("host_rejected", { trace: traceId, host }, "warn");
      sendError(response, 421, "host_not_allowed", "Use http://127.0.0.1 to reach this router");
      return;
    }
    if (origin && originAllowed(origin, host, config)) {
      response.setHeader("Access-Control-Allow-Origin", origin);
      response.setHeader("Vary", "Origin");
    }
    response.setHeader("Access-Control-Allow-Headers", "authorization, content-type");
    response.setHeader("Access-Control-Allow-Methods", "GET, POST, PUT, OPTIONS");
    response.setHeader("Access-Control-Expose-Headers", "x-far-provider, x-far-profile, x-far-trace-id, x-far-warning, retry-after");
    response.setHeader("Access-Control-Max-Age", "600");

    if (!originAllowed(origin, host, config)) {
      const hint = origin && EXTENSION_ORIGIN.test(origin)
        ? "browser extensions are accepted only while a profile's client is one: add an Immersive Translate profile, or list this origin in allowedOrigins"
        : "add it to allowedOrigins in config.json if it is yours";
      logger.log("origin_rejected", { trace: traceId, origin, hint }, "warn");
      sendError(response, 403, "origin_not_allowed", `Origin ${origin} is not allowed`);
      return;
    }
    if (request.method === "OPTIONS") {
      response.writeHead(204);
      response.end();
      return;
    }
    if (request.method === "GET" && path === "/healthz") {
      sendJson(response, 200, { status: "ok", service: "free-api-router", version });
      return;
    }
    if (request.method === "GET" && (await serveUi(response, rawPath))) return;
    if (!tokenMatches(request.headers.authorization, config.authToken)) {
      logger.log("unauthorized", { trace: traceId, path, authorization_present: request.headers.authorization !== undefined }, "warn");
      sendError(response, 401, "unauthorized", "Missing or wrong local token. Use the token printed by `npm run token` as the API key.", {
        "WWW-Authenticate": "Bearer",
      });
      return;
    }

    try {
      if (path.startsWith("/v1/admin/")) {
        const handled = await handleAdmin(request, response, path, {
          config: () => deps.config,
          applyConfig,
          router,
          store,
          logs: deps.logs,
          fetch: deps.fetch ?? ((input, init) => fetch(input, init)),
          env: deps.env ?? process.env,
          version,
          shutdown: deps.shutdown,
        });
        if (!handled) sendError(response, 404, "not_found", `No route for ${request.method} ${path}`);
        return;
      }
      if (request.method === "GET" && (path === "/v1/models" || path === "/models")) {
        const usable = config.providers.filter(provider => provider.enabled && !provider.configDisabledReason);
        const usableIds = new Set(usable.map(provider => provider.id));
        const profiles = config.profiles.filter(profile => profile.providers.some(id => usableIds.has(id))).map(profile => profile.id);
        const ids = ["auto", ...profiles, ...usable.map(provider => provider.id)];
        sendJson(response, 200, { object: "list", data: ids.map(id => ({ id, object: "model", created: 0, owned_by: "free-api-router" })) });
        return;
      }
      if (request.method === "GET" && path === "/v1/status") {
        const snapshots = new Map(store.snapshot(config.providers).map(snapshot => [snapshot.id, snapshot]));
        sendJson(response, 200, {
          service: "free-api-router",
          version,
          providers: config.providers.map(provider => ({ ...publicProvider(provider), state: snapshots.get(provider.id) })),
        });
        return;
      }
      if (request.method === "POST" && (path === "/v1/chat/completions" || path === "/chat/completions")) {
        const chat = parseChatRequest(await readJson(request));
        const controller = new AbortController();
        response.on("close", () => {
          if (!response.writableEnded) controller.abort(new Error("client disconnected"));
        });
        const result = await router.route(chat, controller.signal, traceId);
        logger.log(
          "request_finished",
          {
            trace: traceId,
            model: chat.model,
            profile: result.profile,
            stream: chat.stream,
            ok: result.ok,
            provider: result.ok ? result.provider.id : undefined,
            status: result.ok ? 200 : result.status,
            attempts: result.attempts,
            elapsed_ms: Date.now() - startedAt,
          },
          result.ok ? "info" : "warn",
        );
        if (result.ok) {
          writeCompletion(response, result, chat.stream, traceId);
          return;
        }
        const headers: Record<string, string> = { "X-FAR-Profile": result.profile, "X-FAR-Trace-ID": traceId };
        if (result.retryAfterMs !== undefined) headers["Retry-After"] = String(Math.ceil(result.retryAfterMs / 1_000));
        sendError(response, result.status, result.code, result.message, headers);
        return;
      }
      sendError(response, 404, "not_found", `No route for ${request.method} ${path}`);
    } catch (error) {
      if (error instanceof RequestValidationError) {
        logger.log("request_invalid", { trace: traceId, status: error.status, message: error.message }, "warn");
        sendError(response, error.status, "invalid_request", error.message);
        return;
      }
      if (response.destroyed || request.destroyed) {
        logger.log("client_disconnected", { trace: traceId, elapsed_ms: Date.now() - startedAt }, "warn");
        return;
      }
      logger.log("request_failed", { trace: traceId, path, error: error instanceof Error ? error.message : String(error) }, "error");
      sendError(response, 500, "internal_error", error instanceof Error ? error.message : "Internal router error");
    }
  });
}

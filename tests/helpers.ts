import { profileFromTemplate, type ProviderConfig, type RouteProfile, type RouterConfig } from "../src/config.ts";
import type { TemplateId } from "../src/profiles.ts";
import { Logger } from "../src/log.ts";
import { FreeApiRouter } from "../src/router.ts";
import { QuotaStore } from "../src/state.ts";
import type { FetchLike } from "../src/upstream.ts";

export const T0 = Date.UTC(2026, 10, 26, 3, 0, 0);

export function provider(id: string, overrides: Partial<ProviderConfig> = {}): ProviderConfig {
  return {
    id,
    preset: "custom",
    baseUrl: `https://${id}.example.test/v1`,
    apiKey: `key-${id}-0123456789`,
    apiKeySource: "inline",
    model: `${id}-model`,
    enabled: true,
    concurrency: 4,
    limits: {},
    reset: "utc",
    timeoutMs: 30_000,
    extraBody: {},
    headers: {},
    ...overrides,
  };
}

/** A profile from a template over the given providers (all of them, in config order, unless listed). */
export function profile(templateId: TemplateId, id: string, providers: ProviderConfig[], overrides: Partial<Omit<RouteProfile, "id" | "template">> = {}): RouteProfile {
  return profileFromTemplate(templateId, id, providers, overrides);
}

/** Defaults to what a version 1 file means: "auto" is the Immersive Translate profile over every provider. */
export function routerConfig(providers: ProviderConfig[], overrides: Partial<RouterConfig> = {}): RouterConfig {
  const translate = profile("immersive-translate", "immersive-translate", providers, { implicit: true });
  return {
    host: "127.0.0.1",
    port: 0,
    authToken: "test-token-0123456789-0123456789-abcdef",
    configPath: "memory",
    statePath: "memory",
    requestDeadlineMs: 95_000,
    maxWaitMs: 30_000,
    spillOver: false,
    allowedOrigins: [],
    providers,
    configVersion: 1,
    profiles: [translate],
    defaultProfile: translate,
    extensionOrigins: true,
    ...overrides,
  };
}

export function completion(content: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "x",
    object: "chat.completion",
    choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
    usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    ...extra,
  };
}

export function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(typeof body === "string" ? body : JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

export type Handler = (url: string, body: Record<string, unknown>, init: RequestInit) => Response | Promise<Response>;

export interface Harness {
  router: FreeApiRouter;
  store: QuotaStore;
  config: RouterConfig;
  calls: Array<{ host: string; body: Record<string, unknown>; headers: Record<string, string> }>;
  clock: { now: number };
  logs: string[];
  run: (content?: string, model?: string) => ReturnType<FreeApiRouter["route"]>;
}

/** Router with a fake clock (sleep advances it) and per-host fake upstreams. */
export function harness(providers: ProviderConfig[], handlers: Record<string, Handler>, overrides: Partial<RouterConfig> = {}): Harness {
  const clock = { now: T0 };
  const calls: Harness["calls"] = [];
  const logs: string[] = [];
  const fetchImpl: FetchLike = async (input, init) => {
    const url = new URL(input);
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    calls.push({ host: url.hostname, body, headers: init.headers as Record<string, string> });
    const id = url.hostname.split(".")[0]!;
    const handler = handlers[id];
    if (!handler) throw new TypeError("fetch failed");
    return handler(input, body, init);
  };
  const config = routerConfig(providers, overrides);
  const store = new QuotaStore(undefined, () => clock.now);
  const router = new FreeApiRouter(config, store, {
    fetch: fetchImpl,
    now: () => clock.now,
    sleep: async ms => {
      clock.now += ms;
      await new Promise(resolve => setImmediate(resolve));
    },
    logger: new Logger("debug", line => logs.push(line)),
  });
  const run: Harness["run"] = (content = "Hello", model = "auto") =>
    router.route({ model, stream: false, params: {}, messages: [{ role: "user", content }] }, new AbortController().signal, "t");
  return { router, store, config, calls, clock, logs, run };
}

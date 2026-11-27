import { classifyHttpFailure, hintFromSuccessHeaders, type Outcome } from "./classify.ts";
import type { ProviderConfig, RouteProfile, RouterConfig } from "./config.ts";
import { snippet, type Logger } from "./log.ts";
import type { QuotaStore } from "./state.ts";
import {
  buildUpstreamBody,
  callUpstream,
  parseCompletion,
  totalTokens,
  type Completion,
  type FetchLike,
  type IncomingChatRequest,
} from "./upstream.ts";
import { expectedShape, outputMatches, type OutputShape } from "./validate.ts";

export interface Attempt {
  provider: string;
  result: string;
  status?: number;
  ms: number;
}

export type RouteResult = (
  | { ok: true; provider: ProviderConfig; completion: Completion; attempts: Attempt[]; shapeMismatch: boolean }
  | { ok: false; status: number; code: string; message: string; retryAfterMs?: number; attempts: Attempt[] }
) & {
  /** The profile whose settings handled the request. */
  profile: string;
};

export interface RouterDeps {
  fetch: FetchLike;
  now: () => number;
  sleep: (ms: number, signal: AbortSignal) => Promise<void>;
  logger: Logger;
}

type AttemptResult =
  | { type: "ok"; completion: Completion }
  | { type: "mismatch"; completion: Completion }
  | { type: "failed"; label: string; status?: number; requestError?: { status: number; message: string } };

const jsonModeKey = (provider: ProviderConfig): string => `${provider.id} ${provider.model}`;

/** Keeps this much of the request deadline for the upstream call itself when deciding whether to wait. */
const CALL_MARGIN_MS = 5_000;

/**
 * A lower bound on the prompt's tokens (about 4 characters per token; Korean text and JSON need more tokens, never
 * fewer). A provider whose tokens-per-minute limit is below it can never accept the request, so it is not called.
 */
export function minimumPromptTokens(request: IncomingChatRequest): number {
  return Math.ceil(request.messages.reduce((sum, message) => sum + message.content.length, 0) / 4);
}

export function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason);
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Sends each request to the first provider (in config order) that has quota left. A provider that answers
 * 429/402/5xx is cooled down and the request moves on to the next one, so the top provider stays in use
 * until it runs dry and comes back as soon as its quota resets.
 */
export class FreeApiRouter {
  #config: RouterConfig;
  readonly #store: QuotaStore;
  readonly #deps: RouterDeps;
  /** "provider id + model" pairs that rejected response_format json_object; asked without it until restart. */
  readonly #noJsonMode = new Set<string>();
  /** Unknown model names already logged, so a misconfigured client does not flood the log. */
  readonly #reportedModels = new Set<string>();

  constructor(config: RouterConfig, store: QuotaStore, deps: RouterDeps) {
    this.#config = config;
    this.#store = store;
    this.#deps = deps;
  }

  get config(): RouterConfig {
    return this.#config;
  }

  /** Hot reload: requests already in flight finish with the config they started with. */
  setConfig(config: RouterConfig): void {
    this.#config = config;
  }

  /**
   * A profile id uses that profile's providers in its order, with its model and timeout overrides. "auto" and
   * unknown model names use the default profile; a provider id pins the request to that provider, with the default
   * profile's settings.
   */
  candidates(model: string): ProviderConfig[] {
    return this.#resolve(model).providers;
  }

  /** The profile that handles a model name, and whether the name was unknown. */
  profileFor(model: string): { profile: RouteProfile; unknown: boolean } {
    const { profile, unknown } = this.#resolve(model);
    return { profile, unknown };
  }

  #resolve(model: string): { providers: ProviderConfig[]; profile: RouteProfile; unknown: boolean } {
    const config = this.#config;
    const fallback = config.defaultProfile;
    // Same id, so quotas, cooldowns and the key stay shared across profiles.
    const apply = (provider: ProviderConfig, profile: RouteProfile): ProviderConfig => ({
      ...provider,
      model: profile.models[provider.id] ?? provider.model,
      timeoutMs: profile.timeoutMs ?? provider.timeoutMs,
    });
    const wanted = model.toLowerCase();
    const pinned = config.providers.find(provider => provider.id.toLowerCase() === wanted);
    if (pinned) return { providers: [apply(pinned, fallback)], profile: fallback, unknown: false };
    const named = wanted === "auto" ? fallback : config.profiles.find(item => item.id.toLowerCase() === wanted);
    const profile = named ?? fallback;
    const providers = profile.providers.flatMap(id => {
      const provider = config.providers.find(item => item.id === id);
      return provider ? [apply(provider, profile)] : [];
    });
    return { providers, profile, unknown: named === undefined };
  }

  async route(request: IncomingChatRequest, signal: AbortSignal, traceId: string): Promise<RouteResult> {
    const { now, sleep, logger } = this.#deps;
    const startedAt = now();
    const { providers, profile, unknown } = this.#resolve(request.model);
    if (unknown && !this.#reportedModels.has(request.model)) {
      this.#reportedModels.add(request.model);
      logger.log("unknown_model", { trace: traceId, model: request.model, profile: profile.id, hint: "add a profile with this id, or send auto" }, "warn");
    }
    const deadline = startedAt + (profile.requestDeadlineMs ?? this.#config.requestDeadlineMs);
    const waitUntil = Math.min(startedAt + this.#config.maxWaitMs, deadline - CALL_MARGIN_MS);
    const shape = profile.outputCheck === "translation-batch" ? expectedShape(request.messages) : undefined;
    const json = profile.jsonMode && request.responseFormat === "json_object";
    const base = { profile: profile.id };
    const tried = new Set<string>();
    const attempts: Attempt[] = [];
    const promptTokens = minimumPromptTokens(request);
    for (const provider of providers) {
      const tpm = provider.limits.tpm;
      if (tpm === undefined || promptTokens <= tpm) continue;
      tried.add(provider.id);
      attempts.push({ provider: provider.id, result: "skipped:too_large", ms: 0 });
      logger.log("upstream_skipped", { trace: traceId, provider: provider.id, reason: "too_large", min_prompt_tokens: promptTokens, tpm }, "info");
    }
    let mismatch: { provider: ProviderConfig; completion: Completion } | undefined;
    let requestError: { status: number; message: string } | undefined;

    for (;;) {
      signal.throwIfAborted();
      const remaining = providers.filter(provider => !tried.has(provider.id));
      if (remaining.length === 0) break;
      let chosen: ProviderConfig | undefined;
      let soonest = Infinity;
      for (const provider of remaining) {
        const availability = this.#store.availability(provider);
        if (availability.ok) {
          chosen = provider;
          break;
        }
        soonest = Math.min(soonest, availability.until);
        // A provider that only lacks a free slot keeps its turn, so bursts do not drain lower-priority
        // quotas. Once the wait budget is spent the request may move on.
        if (availability.reason === "busy" && !this.#config.spillOver && now() < waitUntil) break;
      }
      if (!chosen) {
        const current = now();
        if (Number.isFinite(soonest) && soonest <= waitUntil) {
          await sleep(Math.max(10, soonest - current), signal);
          continue;
        }
        break;
      }

      const attemptStarted = now();
      const result = await this.#attempt(chosen, request, shape, signal, deadline, traceId, json && !this.#noJsonMode.has(jsonModeKey(chosen)));
      const attempt: Attempt = { provider: chosen.id, result: result.type === "failed" ? result.label : result.type, ms: now() - attemptStarted };
      if (result.type === "failed" && result.status !== undefined) attempt.status = result.status;
      attempts.push(attempt);

      if (result.type === "ok") {
        return { ...base, ok: true, provider: chosen, completion: result.completion, attempts, shapeMismatch: false };
      }
      tried.add(chosen.id);
      if (result.type === "mismatch") mismatch ??= { provider: chosen, completion: result.completion };
      if (result.type === "failed" && result.requestError) requestError ??= result.requestError;
    }

    if (mismatch) {
      logger.log("shape_mismatch_returned", { trace: traceId, provider: mismatch.provider.id }, "warn");
      return { ...base, ok: true, provider: mismatch.provider, completion: mismatch.completion, attempts, shapeMismatch: true };
    }
    if (providers.length > 0 && attempts.length === providers.length && attempts.every(attempt => attempt.result === "skipped:too_large")) {
      return {
        ...base,
        ok: false,
        status: 413,
        code: "request_too_large",
        message: `The prompt needs at least ${promptTokens} tokens, more than every provider's tokens-per-minute limit.`,
        attempts,
      };
    }
    if (requestError && attempts.length > 0 && attempts.every(attempt => attempt.result.startsWith("request:") || attempt.result === "skipped:too_large")) {
      return { ...base, ok: false, status: requestError.status, code: "upstream_rejected_request", message: requestError.message, attempts };
    }
    const current = now();
    const resumeAt = Math.min(
      ...providers.map(provider => {
        const availability = this.#store.availability(provider);
        return availability.ok ? current : availability.until;
      }),
    );
    if (Number.isFinite(resumeAt)) {
      return {
        ...base,
        ok: false,
        status: 429,
        code: "all_providers_unavailable",
        message: `All free providers are rate limited or out of quota. Next one frees up at ${new Date(resumeAt).toISOString()}.`,
        retryAfterMs: Math.max(1_000, resumeAt - current),
        attempts,
      };
    }
    return {
      ...base,
      ok: false,
      status: 503,
      code: "no_provider_available",
      message: "No usable provider: check API keys, models and `npm run check` output.",
      attempts,
    };
  }

  async #attempt(
    provider: ProviderConfig,
    request: IncomingChatRequest,
    shape: OutputShape | undefined,
    signal: AbortSignal,
    deadline: number,
    traceId: string,
    json = false,
  ): Promise<AttemptResult> {
    const { now, logger } = this.#deps;
    const timeoutMs = Math.max(1_000, Math.min(provider.timeoutMs, deadline - now()));
    this.#store.begin(provider);
    let response;
    try {
      response = await callUpstream(provider, buildUpstreamBody(request, provider, json), signal, this.#deps.fetch, timeoutMs);
    } catch (error) {
      this.#store.end(provider, false);
      throw error;
    }

    if (response.kind === "network") {
      this.#store.end(provider, false);
      const until = this.#store.recordFailure(provider, "transient", response.reason);
      logger.log("upstream_failed", { trace: traceId, provider: provider.id, outcome: response.reason, detail: response.message, cooldown_until: new Date(until).toISOString() }, "warn");
      return { type: "failed", label: response.reason };
    }

    const { status, headers, bodyText } = response;
    this.#store.end(provider, status !== 429);
    let outcome: Outcome;
    if (status >= 200 && status < 300) {
      const parsed = parseCompletion(bodyText);
      if (parsed.ok) {
        const { completion } = parsed;
        this.#store.recordSuccess(provider, totalTokens(completion.usage));
        const hint = hintFromSuccessHeaders(headers, now());
        if (hint) this.#store.applyHint(provider, hint.until, hint.reason);
        if (shape && !outputMatches(shape, completion.content)) {
          this.#store.recordSoftFailure(provider, "shape_mismatch");
          logger.log("upstream_shape_mismatch", { trace: traceId, provider: provider.id, expected_items: shape.kind === "markers" ? shape.ids.length : shape.count + 1 }, "warn");
          return { type: "mismatch", completion };
        }
        logger.log("upstream_ok", { trace: traceId, provider: provider.id, model: provider.model, tokens: totalTokens(completion.usage), finish_reason: completion.finishReason });
        return { type: "ok", completion };
      }
      if (parsed.embeddedStatus === undefined) {
        this.#store.recordSoftFailure(provider, parsed.reason);
        logger.log("upstream_bad_response", { trace: traceId, provider: provider.id, outcome: parsed.reason, body: snippet(bodyText) }, "warn");
        return { type: "failed", label: parsed.reason, status };
      }
      outcome = classifyHttpFailure({ status: parsed.embeddedStatus, headers, bodyText }, now());
    } else {
      outcome = classifyHttpFailure({ status, headers, bodyText }, now());
    }

    const fields: Record<string, unknown> = { trace: traceId, provider: provider.id, status, outcome: outcome.kind, reason: outcome.reason, body: snippet(bodyText) };
    let label: string = outcome.kind;
    let requestError: { status: number; message: string } | undefined;
    switch (outcome.kind) {
      case "rate_limited":
      case "transient":
        fields.cooldown_until = new Date(this.#store.recordFailure(provider, outcome.kind, outcome.reason, outcome.retryAt)).toISOString();
        break;
      case "exhausted":
        fields.cooldown_until = new Date(this.#store.recordFailure(provider, "exhausted", outcome.reason, outcome.retryAt, outcome.monthly)).toISOString();
        break;
      case "disabled":
        this.#store.disable(provider, outcome.reason);
        break;
      case "request":
        if (json) {
          // Not every OpenAI-compatible API takes response_format; ask this one again without it.
          this.#noJsonMode.add(jsonModeKey(provider));
          logger.log("json_mode_unsupported", { trace: traceId, provider: provider.id, model: provider.model, status, body: snippet(bodyText) }, "warn");
          return this.#attempt(provider, request, shape, signal, deadline, traceId, false);
        }
        this.#store.recordSoftFailure(provider, outcome.reason);
        label = `request:${outcome.reason}`;
        requestError = { status: status >= 400 && status < 500 ? status : 400, message: snippet(bodyText) || outcome.reason };
        break;
    }
    logger.log("upstream_failed", fields, outcome.kind === "disabled" ? "error" : "warn");
    return requestError ? { type: "failed", label, status, requestError } : { type: "failed", label, status };
  }
}

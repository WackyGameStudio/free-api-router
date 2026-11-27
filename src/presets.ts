import type { ResetRule } from "./time.ts";

export interface ProviderLimits {
  /** requests per minute (sliding 60 s window) */
  rpm?: number;
  /** requests per daily period (see `reset`) */
  rpd?: number;
  /** tokens per minute, counted from response `usage` */
  tpm?: number;
  /** tokens per daily period, counted from response `usage` */
  tpd?: number;
  /** requests per calendar month (UTC) */
  rpmonth?: number;
}

export interface Preset {
  baseUrl: string;
  reset: ResetRule;
  limits: ProviderLimits;
  concurrency: number;
}

/**
 * Defaults checked against official docs on 2026-11-26. Free-tier numbers change often and several are
 * only visible in each provider's console, so these are conservative starting points. The router also
 * learns limits from 429 responses and rate-limit headers at runtime.
 */
export const PRESETS = {
  // https://console.groq.com/docs/openai — limits are per organization and reported in x-ratelimit-* headers.
  groq: { baseUrl: "https://api.groq.com/openai/v1", reset: "utc", limits: { rpm: 30 }, concurrency: 2 },
  // https://developers.cloudflare.com/workers-ai/platform/pricing/ — 10,000 Neurons/day, reset 00:00 UTC.
  cloudflare: {
    baseUrl: "https://api.cloudflare.com/client/v4/accounts/{accountId}/ai/v1",
    reset: "utc",
    limits: { rpm: 300 },
    concurrency: 2,
  },
  // https://openrouter.ai/docs/api-reference/limits — free models 20 RPM, 50 RPD (1000 RPD after 10 credits purchased).
  openrouter: { baseUrl: "https://openrouter.ai/api/v1", reset: "utc", limits: { rpm: 20, rpd: 50 }, concurrency: 2 },
  // https://aistudio.google.com/docs/openai — RPD resets at midnight Pacific time; per-model limits are in AI Studio.
  gemini: { baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai", reset: "pacific", limits: {}, concurrency: 2 },
  // https://docs.cohere.com/docs/rate-limits — trial keys: 20 chat req/min, 1,000 calls/month.
  cohere: { baseUrl: "https://api.cohere.ai/compatibility/v1", reset: "utc", limits: { rpm: 20, rpmonth: 1_000 }, concurrency: 1 },
  // Zhipu BigModel (mainland). Free Flash models reportedly allow one concurrent request.
  zhipu: { baseUrl: "https://open.bigmodel.cn/api/paas/v4", reset: "utc", limits: {}, concurrency: 1 },
  // Z.ai international endpoint for the same GLM models. Not verified against official docs.
  zai: { baseUrl: "https://api.z.ai/api/paas/v4", reset: "utc", limits: {}, concurrency: 1 },
  // NVIDIA API catalog. ~40 RPM is commonly reported; NVIDIA does not publish per-model limits.
  nvidia: { baseUrl: "https://integrate.api.nvidia.com/v1", reset: "utc", limits: { rpm: 40 }, concurrency: 2 },
} as const satisfies Record<string, Preset>;

export type PresetId = keyof typeof PRESETS;

export function isPresetId(value: string): value is PresetId {
  return Object.hasOwn(PRESETS, value);
}

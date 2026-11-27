import { parseDurationMs, parseResetTimestamp, parseRetryAfter } from "./time.ts";

export type Outcome =
  | { kind: "rate_limited"; reason: string; retryAt?: number }
  | { kind: "exhausted"; reason: string; retryAt?: number; monthly: boolean }
  | { kind: "transient"; reason: string; retryAt?: number }
  /** The provider cannot work until the config changes (bad key, wrong model or URL). */
  | { kind: "disabled"; reason: string }
  /** This request failed here but may work elsewhere; no cooldown. */
  | { kind: "request"; reason: string };

export interface HttpFailure {
  status: number;
  headers: Headers;
  bodyText: string;
}

const MONTHLY = /per[\s_-]?month|monthly|calls a month|\ba month\b/i;
const DAILY = /per[\s_-]?day|perday|daily|requests per day|tokens per day|\bRPD\b|\bTPD\b|free allocation/i;
const QUOTA_WORDS = /quota|limit|budget|allocation|exceed|credit/i;

function bodyRetryHint(bodyText: string, now: number): number | undefined {
  const delay = /"retryDelay"\s*:\s*"(\d+(?:\.\d+)?)s"/.exec(bodyText);
  if (delay) return now + Math.round(Number(delay[1]) * 1_000);
  const tryAgain = /(?:try again|retry) in ((?:\d+(?:\.\d+)?(?:ms|h|m|s))+)/i.exec(bodyText);
  if (tryAgain) {
    const duration = parseDurationMs(tryAgain[1]);
    if (duration !== undefined) return now + duration;
  }
  return undefined;
}

/** Latest provider hint about when a retry can succeed, from headers or the error body. */
export function retryHint(headers: Headers, bodyText: string, now: number): number | undefined {
  const candidates = [
    parseRetryAfter(headers.get("retry-after"), now),
    parseResetTimestamp(headers.get("x-ratelimit-reset"), now),
    bodyRetryHint(bodyText, now),
  ].filter((value): value is number => value !== undefined && value > now);
  return candidates.length ? Math.max(...candidates) : undefined;
}

/** Classifies a non-2xx response, or a 2xx whose body carries an `error` object. */
export function classifyHttpFailure(failure: HttpFailure, now: number): Outcome {
  const { status, headers } = failure;
  const text = failure.bodyText.slice(0, 8_000);
  const retryAt = retryHint(headers, text, now);
  const withHint = <T extends object>(outcome: T): T & { retryAt?: number } =>
    retryAt === undefined ? outcome : { ...outcome, retryAt };

  if (status === 429 || (status >= 400 && status < 500 && /used up your daily|daily free allocation/i.test(text))) {
    if (MONTHLY.test(text)) return withHint({ kind: "exhausted" as const, reason: "monthly_quota", monthly: true });
    if (DAILY.test(text)) return withHint({ kind: "exhausted" as const, reason: "daily_quota", monthly: false });
    return withHint({ kind: "rate_limited" as const, reason: "rate_limited" });
  }
  if (status === 402) return withHint({ kind: "exhausted" as const, reason: "payment_required", monthly: false });
  if (status === 401) return { kind: "disabled", reason: "unauthorized" };
  if (status === 403) {
    if (QUOTA_WORDS.test(text)) return withHint({ kind: "exhausted" as const, reason: "forbidden_quota", monthly: MONTHLY.test(text) });
    return { kind: "disabled", reason: "forbidden" };
  }
  if (status === 404) return { kind: "disabled", reason: "not_found (check baseUrl and model)" };
  // Cloudflare answers retired models with 410 (code 5028); retrying never helps.
  if (status === 410) return { kind: "disabled", reason: "gone (model retired)" };
  if (status === 408 || status === 425) return withHint({ kind: "transient" as const, reason: `http_${status}` });
  if (status >= 400 && status < 500) return { kind: "request", reason: `http_${status}` };
  return withHint({ kind: "transient" as const, reason: `http_${status}` });
}

/**
 * Cooldown implied by rate-limit headers on a successful response.
 * Groq always sends x-ratelimit-remaining-requests (per day) and x-ratelimit-remaining-tokens (per minute).
 */
export function hintFromSuccessHeaders(headers: Headers, now: number): { until: number; reason: string } | undefined {
  const remainingRequests = headers.get("x-ratelimit-remaining-requests");
  if (remainingRequests !== null && Number(remainingRequests) <= 0) {
    const reset = parseDurationMs(headers.get("x-ratelimit-reset-requests"));
    return { until: now + (reset ?? 60_000), reason: "header_requests_exhausted" };
  }
  const remainingTokens = headers.get("x-ratelimit-remaining-tokens");
  if (remainingTokens !== null && Number(remainingTokens) <= 0) {
    const reset = parseDurationMs(headers.get("x-ratelimit-reset-tokens"));
    return { until: now + (reset ?? 10_000), reason: "header_tokens_exhausted" };
  }
  return undefined;
}

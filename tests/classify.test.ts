import assert from "node:assert/strict";
import test from "node:test";
import { classifyHttpFailure, hintFromSuccessHeaders } from "../src/classify.ts";

const now = Date.UTC(2026, 10, 26, 3);
const headers = (values: Record<string, string> = {}): Headers => new Headers(values);

test("429 with Retry-After is a short rate limit", () => {
  const outcome = classifyHttpFailure({ status: 429, headers: headers({ "retry-after": "20" }), bodyText: "Too many requests" }, now);
  assert.deepEqual(outcome, { kind: "rate_limited", reason: "rate_limited", retryAt: now + 20_000 });
});

test("Groq requests-per-day 429 is exhaustion with the body hint", () => {
  const bodyText = JSON.stringify({
    error: { message: "Rate limit reached for model `openai/gpt-oss-120b` on requests per day (RPD): Limit 1000, Used 1000. Please try again in 2m59.56s.", code: "rate_limit_exceeded" },
  });
  const outcome = classifyHttpFailure({ status: 429, headers: headers(), bodyText }, now);
  assert.equal(outcome.kind, "exhausted");
  assert.equal(outcome.kind === "exhausted" && outcome.retryAt, now + 179_560);
});

test("Gemini free-tier per-day quota uses retryDelay", () => {
  const bodyText = JSON.stringify([
    {
      error: {
        code: 429,
        status: "RESOURCE_EXHAUSTED",
        details: [
          { "@type": "type.googleapis.com/google.rpc.QuotaFailure", violations: [{ quotaId: "GenerateRequestsPerDayPerProjectPerModel-FreeTier" }] },
          { "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "37s" },
        ],
      },
    },
  ]);
  const outcome = classifyHttpFailure({ status: 429, headers: headers(), bodyText }, now);
  assert.deepEqual(outcome, { kind: "exhausted", reason: "daily_quota", monthly: false, retryAt: now + 37_000 });
});

test("OpenRouter free-models-per-day carries an epoch-ms reset", () => {
  const reset = Date.UTC(2026, 10, 27);
  const outcome = classifyHttpFailure(
    { status: 429, headers: headers({ "x-ratelimit-reset": String(reset) }), bodyText: '{"error":{"message":"Rate limit exceeded: free-models-per-day"}}' },
    now,
  );
  assert.deepEqual(outcome, { kind: "exhausted", reason: "daily_quota", monthly: false, retryAt: reset });
});

test("Cloudflare daily neuron allocation counts as exhaustion whatever the 4xx", () => {
  const outcome = classifyHttpFailure({ status: 400, headers: headers(), bodyText: "you have used up your daily free allocation of 10,000 neurons" }, now);
  assert.equal(outcome.kind, "exhausted");
});

test("Cohere monthly trial cap is monthly exhaustion", () => {
  const outcome = classifyHttpFailure({ status: 429, headers: headers(), bodyText: "trial key is limited to 1000 API calls a month" }, now);
  assert.equal(outcome.kind === "exhausted" && outcome.monthly, true);
});

test("auth, config, request and server errors", () => {
  assert.equal(classifyHttpFailure({ status: 401, headers: headers(), bodyText: "" }, now).kind, "disabled");
  assert.equal(classifyHttpFailure({ status: 403, headers: headers(), bodyText: "permission denied" }, now).kind, "disabled");
  assert.equal(classifyHttpFailure({ status: 403, headers: headers(), bodyText: "budget exceeded" }, now).kind, "exhausted");
  assert.equal(classifyHttpFailure({ status: 402, headers: headers(), bodyText: "" }, now).kind, "exhausted");
  assert.equal(classifyHttpFailure({ status: 404, headers: headers(), bodyText: "model not found" }, now).kind, "disabled");
  assert.deepEqual(
    classifyHttpFailure({ status: 410, headers: headers(), bodyText: '{"errors":[{"code":5028,"message":"model deprecated"}]}' }, now),
    { kind: "disabled", reason: "gone (model retired)" },
  );
  assert.equal(classifyHttpFailure({ status: 400, headers: headers(), bodyText: "context length" }, now).kind, "request");
  assert.equal(classifyHttpFailure({ status: 503, headers: headers(), bodyText: "" }, now).kind, "transient");
  assert.equal(classifyHttpFailure({ status: 408, headers: headers(), bodyText: "" }, now).kind, "transient");
});

test("success headers announce exhaustion before the next 429", () => {
  assert.deepEqual(
    hintFromSuccessHeaders(headers({ "x-ratelimit-remaining-requests": "0", "x-ratelimit-reset-requests": "2m" }), now),
    { until: now + 120_000, reason: "header_requests_exhausted" },
  );
  assert.deepEqual(
    hintFromSuccessHeaders(headers({ "x-ratelimit-remaining-requests": "10", "x-ratelimit-remaining-tokens": "0", "x-ratelimit-reset-tokens": "7.5s" }), now),
    { until: now + 7_500, reason: "header_tokens_exhausted" },
  );
  assert.equal(hintFromSuccessHeaders(headers({ "x-ratelimit-remaining-requests": "999" }), now), undefined);
});

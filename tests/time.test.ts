import assert from "node:assert/strict";
import test from "node:test";
import { nextDailyReset, nextMonthlyReset, parseDurationMs, parseResetTimestamp, parseRetryAfter } from "../src/time.ts";

test("parses Groq/OpenAI durations", () => {
  assert.equal(parseDurationMs("2m59.56s"), 179_560);
  assert.equal(parseDurationMs("7.66s"), 7_660);
  assert.equal(parseDurationMs("20ms"), 20);
  assert.equal(parseDurationMs("1h0m5s"), 3_605_000);
  assert.equal(parseDurationMs("12"), 12_000);
  assert.equal(parseDurationMs("soon"), undefined);
  assert.equal(parseDurationMs("5s later"), undefined);
  assert.equal(parseDurationMs(null), undefined);
});

test("parses Retry-After seconds and HTTP dates", () => {
  const now = Date.UTC(2026, 10, 26);
  assert.equal(parseRetryAfter("30", now), now + 30_000);
  assert.equal(parseRetryAfter("Thu, 26 Nov 2026 00:01:00 GMT", now), now + 60_000);
  assert.equal(parseRetryAfter("garbage", now), undefined);
});

test("parses X-RateLimit-Reset in ms, seconds and deltas", () => {
  const now = Date.UTC(2026, 10, 26);
  assert.equal(parseResetTimestamp(String(now + 5_000), now), now + 5_000);
  assert.equal(parseResetTimestamp(String((now + 5_000) / 1_000), now), now + 5_000);
  assert.equal(parseResetTimestamp("15", now), now + 15_000);
  assert.equal(parseResetTimestamp("1m", now), now + 60_000);
});

test("UTC daily and monthly boundaries", () => {
  assert.equal(nextDailyReset(Date.UTC(2026, 10, 26, 23, 59), "utc"), Date.UTC(2026, 10, 27));
  assert.equal(nextDailyReset(Date.UTC(2026, 11, 31, 1), "utc"), Date.UTC(2027, 0, 1));
  assert.equal(nextMonthlyReset(Date.UTC(2026, 11, 15)), Date.UTC(2027, 0, 1));
});

test("Pacific midnight follows daylight saving time", () => {
  // 2026-11-26 is PST (UTC-8): next midnight is 08:00Z the next day.
  assert.equal(nextDailyReset(Date.UTC(2026, 10, 26, 10), "pacific"), Date.UTC(2026, 10, 27, 8));
  // Before local midnight on the 25th (05:00Z on the 26th is 21:00 PST on the 25th).
  assert.equal(nextDailyReset(Date.UTC(2026, 10, 26, 5), "pacific"), Date.UTC(2026, 10, 26, 8));
  // DST starts 2026-03-08: midnight on the 9th is PDT (UTC-7).
  assert.equal(nextDailyReset(Date.UTC(2026, 2, 8, 12), "pacific"), Date.UTC(2026, 2, 9, 7));
  // DST ends 2026-11-01: midnight on the 2nd is PST (UTC-8).
  assert.equal(nextDailyReset(Date.UTC(2026, 10, 1, 12), "pacific"), Date.UTC(2026, 10, 2, 8));
  // Exactly at a boundary the next one is a day later.
  assert.equal(nextDailyReset(Date.UTC(2026, 10, 27, 8), "pacific"), Date.UTC(2026, 10, 28, 8));
});

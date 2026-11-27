import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { QuotaStore } from "../src/state.ts";
import { provider, T0 } from "./helpers.ts";

test("daily and monthly counters gate and roll over", () => {
  const clock = { now: T0 };
  const store = new QuotaStore(undefined, () => clock.now);
  const daily = provider("a", { limits: { rpd: 2 } });
  for (let index = 0; index < 2; index += 1) {
    store.begin(daily);
    store.end(daily, true);
  }
  const blocked = store.availability(daily);
  assert.equal(blocked.ok, false);
  assert.equal(!blocked.ok && blocked.reason, "daily_request_limit");
  assert.equal(!blocked.ok && blocked.until, Date.UTC(2026, 10, 27));
  clock.now = Date.UTC(2026, 10, 27, 0, 0, 1);
  assert.deepEqual(store.availability(daily), { ok: true });

  const monthly = provider("m", { limits: { rpmonth: 1 } });
  store.begin(monthly);
  store.end(monthly, true);
  const monthBlocked = store.availability(monthly);
  assert.equal(!monthBlocked.ok && monthBlocked.until, Date.UTC(2026, 11, 1));
});

test("429s do not count toward the daily quota but do fill the minute window", () => {
  const clock = { now: T0 };
  const store = new QuotaStore(undefined, () => clock.now);
  const limited = provider("a", { limits: { rpd: 1, rpm: 2 } });
  store.begin(limited);
  store.end(limited, false);
  assert.deepEqual(store.availability(limited), { ok: true });
  store.begin(limited);
  store.end(limited, false);
  const busy = store.availability(limited);
  assert.equal(!busy.ok && busy.reason, "minute_request_limit");
  clock.now += 60_001;
  assert.deepEqual(store.availability(limited), { ok: true });
});

test("token windows and concurrency", () => {
  const clock = { now: T0 };
  const store = new QuotaStore(undefined, () => clock.now);
  const tokens = provider("t", { limits: { tpm: 100 }, concurrency: 1 });
  store.begin(tokens);
  assert.equal(store.availability(tokens).ok, false);
  store.end(tokens, true);
  store.recordSuccess(tokens, 120);
  const result = store.availability(tokens);
  assert.equal(!result.ok && result.reason, "minute_token_limit");
});

test("exhaustion trusts a short hint once, then waits for the period boundary", () => {
  const clock = { now: T0 };
  const store = new QuotaStore(undefined, () => clock.now);
  const gemini = provider("g", { reset: "pacific" });
  const first = store.recordFailure(gemini, "exhausted", "daily_quota", T0 + 37_000);
  assert.equal(first, T0 + 37_000);
  clock.now = T0 + 40_000;
  const second = store.recordFailure(gemini, "exhausted", "daily_quota", clock.now + 37_000);
  assert.equal(second, Date.UTC(2026, 10, 26, 8));
});

test("rate-limit backoff doubles without a hint and resets after success", () => {
  const clock = { now: T0 };
  const store = new QuotaStore(undefined, () => clock.now);
  const p = provider("a");
  assert.equal(store.recordFailure(p, "rate_limited", "rate_limited"), T0 + 30_000);
  clock.now = T0 + 30_000;
  assert.equal(store.recordFailure(p, "rate_limited", "rate_limited"), clock.now + 60_000);
  store.recordSuccess(p, 0);
  clock.now += 60_000;
  assert.equal(store.recordFailure(p, "rate_limited", "rate_limited"), clock.now + 30_000);
});

test("persists counters and cooldowns but not auth disables", async () => {
  const directory = await mkdtemp(join(tmpdir(), "far-state-"));
  try {
    const path = join(directory, "state.json");
    const clock = { now: T0 };
    const p = provider("a", { limits: { rpd: 5 } });
    const first = new QuotaStore(path, () => clock.now);
    first.begin(p);
    first.end(p, true);
    first.recordSuccess(p, 42);
    first.recordFailure(p, "exhausted", "daily_quota");
    first.disable(provider("b"), "unauthorized");
    await first.flush();

    const second = new QuotaStore(path, () => clock.now);
    await second.load();
    const [snapshot] = second.snapshot([p]);
    assert.equal(snapshot!.day.requests, 1);
    assert.equal(snapshot!.day.tokens, 42);
    assert.equal(snapshot!.reason, "daily_quota");
    assert.deepEqual(second.availability(provider("b")), { ok: true });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { ProviderConfig } from "./config.ts";
import { nextDailyReset, nextMonthlyReset } from "./time.ts";

const MINUTE_MS = 60_000;
const BUSY_RECHECK_MS = 200;

interface Counter {
  resetAt: number;
  requests: number;
  tokens: number;
}

interface ProviderState {
  day: Counter;
  month: Counter;
  cooldownUntil: number;
  cooldownReason: string;
  /** Daily/credit exhaustions seen in the current daily period. */
  exhaustedHits: number;
  consecutiveFailures: number;
  disabledReason: string | undefined;
  minuteRequests: number[];
  minuteTokens: Array<[at: number, tokens: number]>;
  inFlight: number;
  lastOutcome: string | undefined;
  lastOutcomeAt: number;
}

export type Availability =
  | { ok: true }
  | {
      ok: false;
      /** When the provider may be usable again. `Infinity` means only a restart or config change helps. */
      until: number;
      reason: string;
    };

export type FailureKind = "rate_limited" | "exhausted" | "transient";

export interface ProviderSnapshot {
  id: string;
  available: boolean;
  reason?: string;
  until?: string;
  inFlight: number;
  day: { requests: number; tokens: number; resetAt: string };
  month: { requests: number; resetAt: string };
  lastOutcome?: string;
  lastOutcomeAt?: string;
}

interface PersistedProvider {
  day?: Partial<Counter>;
  month?: Partial<Counter>;
  cooldownUntil?: number;
  cooldownReason?: string;
  exhaustedHits?: number;
}

function finite(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : fallback;
}

function iso(timestamp: number): string {
  return new Date(timestamp).toISOString();
}

/** Tracks per-provider quota usage and cooldowns. Counters and cooldowns survive restarts. */
export class QuotaStore {
  readonly #path: string | undefined;
  readonly #now: () => number;
  readonly #states = new Map<string, ProviderState>();
  #persisted: Record<string, PersistedProvider> = {};
  #saveTimer: NodeJS.Timeout | undefined;
  #saving: Promise<void> = Promise.resolve();

  constructor(path: string | undefined, now: () => number = Date.now) {
    this.#path = path;
    this.#now = now;
  }

  async load(): Promise<void> {
    if (!this.#path) return;
    try {
      const parsed = JSON.parse(await readFile(this.#path, "utf8")) as { version?: number; providers?: unknown };
      if (parsed.version === 1 && typeof parsed.providers === "object" && parsed.providers !== null) {
        this.#persisted = parsed.providers as Record<string, PersistedProvider>;
      }
    } catch {
      this.#persisted = {};
    }
  }

  #state(provider: ProviderConfig): ProviderState {
    const now = this.#now();
    let state = this.#states.get(provider.id);
    if (!state) {
      const saved = this.#persisted[provider.id] ?? {};
      state = {
        day: {
          resetAt: finite(saved.day?.resetAt, nextDailyReset(now, provider.reset)),
          requests: finite(saved.day?.requests, 0),
          tokens: finite(saved.day?.tokens, 0),
        },
        month: {
          resetAt: finite(saved.month?.resetAt, nextMonthlyReset(now)),
          requests: finite(saved.month?.requests, 0),
          tokens: finite(saved.month?.tokens, 0),
        },
        cooldownUntil: finite(saved.cooldownUntil, 0),
        cooldownReason: typeof saved.cooldownReason === "string" ? saved.cooldownReason : "",
        exhaustedHits: finite(saved.exhaustedHits, 0),
        consecutiveFailures: 0,
        disabledReason: undefined,
        minuteRequests: [],
        minuteTokens: [],
        inFlight: 0,
        lastOutcome: undefined,
        lastOutcomeAt: 0,
      };
      this.#states.set(provider.id, state);
    }
    if (now >= state.day.resetAt) {
      state.day = { resetAt: nextDailyReset(now, provider.reset), requests: 0, tokens: 0 };
      state.exhaustedHits = 0;
    }
    if (now >= state.month.resetAt) state.month = { resetAt: nextMonthlyReset(now), requests: 0, tokens: 0 };
    while (state.minuteRequests.length && state.minuteRequests[0]! <= now - MINUTE_MS) state.minuteRequests.shift();
    while (state.minuteTokens.length && state.minuteTokens[0]![0] <= now - MINUTE_MS) state.minuteTokens.shift();
    return state;
  }

  availability(provider: ProviderConfig): Availability {
    const now = this.#now();
    if (!provider.enabled) return { ok: false, until: Infinity, reason: "disabled_in_config" };
    if (provider.configDisabledReason) return { ok: false, until: Infinity, reason: provider.configDisabledReason };
    const state = this.#state(provider);
    if (state.disabledReason) return { ok: false, until: Infinity, reason: state.disabledReason };
    if (state.cooldownUntil > now) return { ok: false, until: state.cooldownUntil, reason: state.cooldownReason || "cooldown" };
    const { limits } = provider;
    if (limits.rpd && state.day.requests >= limits.rpd) return { ok: false, until: state.day.resetAt, reason: "daily_request_limit" };
    if (limits.tpd && state.day.tokens >= limits.tpd) return { ok: false, until: state.day.resetAt, reason: "daily_token_limit" };
    if (limits.rpmonth && state.month.requests >= limits.rpmonth) {
      return { ok: false, until: state.month.resetAt, reason: "monthly_request_limit" };
    }
    if (limits.rpm && state.minuteRequests.length >= limits.rpm) {
      return { ok: false, until: state.minuteRequests[0]! + MINUTE_MS, reason: "minute_request_limit" };
    }
    if (limits.tpm) {
      const used = state.minuteTokens.reduce((sum, [, tokens]) => sum + tokens, 0);
      if (used >= limits.tpm) return { ok: false, until: state.minuteTokens[0]![0] + MINUTE_MS, reason: "minute_token_limit" };
    }
    if (state.inFlight >= provider.concurrency) return { ok: false, until: now + BUSY_RECHECK_MS, reason: "busy" };
    return { ok: true };
  }

  /** Call synchronously right after a successful `availability` check. */
  begin(provider: ProviderConfig): void {
    const state = this.#state(provider);
    state.inFlight += 1;
    state.minuteRequests.push(this.#now());
  }

  /** `countsTowardQuota` is false for 429s and network failures, which providers do not bill. */
  end(provider: ProviderConfig, countsTowardQuota: boolean): void {
    const state = this.#state(provider);
    state.inFlight = Math.max(0, state.inFlight - 1);
    if (countsTowardQuota) {
      state.day.requests += 1;
      state.month.requests += 1;
      this.#scheduleSave();
    }
  }

  recordSuccess(provider: ProviderConfig, tokens: number): void {
    const state = this.#state(provider);
    state.consecutiveFailures = 0;
    state.lastOutcome = "ok";
    state.lastOutcomeAt = this.#now();
    if (tokens > 0) {
      state.day.tokens += tokens;
      state.month.tokens += tokens;
      state.minuteTokens.push([this.#now(), tokens]);
    }
    this.#scheduleSave();
  }

  /** Marks a request-scoped failure (bad output, 4xx) without cooling the provider down. */
  recordSoftFailure(provider: ProviderConfig, reason: string): void {
    const state = this.#state(provider);
    state.lastOutcome = reason;
    state.lastOutcomeAt = this.#now();
  }

  /**
   * Applies a cooldown and returns its end. `retryAt` is the provider's own hint, if any.
   * Exhaustion trusts the hint once per daily period, then waits for the period boundary, because some
   * providers (Gemini) send short retry hints even when the daily quota is gone.
   */
  recordFailure(provider: ProviderConfig, kind: FailureKind, reason: string, retryAt?: number, monthly = false): number {
    const now = this.#now();
    const state = this.#state(provider);
    state.consecutiveFailures += 1;
    let until: number;
    if (kind === "exhausted") {
      const boundary = monthly ? state.month.resetAt : state.day.resetAt;
      until = state.exhaustedHits === 0 && retryAt !== undefined && retryAt > now ? Math.min(retryAt, boundary) : boundary;
      state.exhaustedHits += 1;
    } else {
      const max = kind === "rate_limited" ? 15 * MINUTE_MS : 10 * MINUTE_MS;
      const backoff = Math.min(max, 30_000 * 2 ** Math.min(10, state.consecutiveFailures - 1));
      until = retryAt !== undefined && retryAt > now ? retryAt : now + backoff;
    }
    until = Math.max(until, now + 1_000);
    if (until > state.cooldownUntil) {
      state.cooldownUntil = until;
      state.cooldownReason = reason;
    }
    state.lastOutcome = reason;
    state.lastOutcomeAt = now;
    this.#scheduleSave();
    return state.cooldownUntil;
  }

  /** Header-driven cooldown after a success (for example Groq's x-ratelimit-remaining-requests: 0). */
  applyHint(provider: ProviderConfig, until: number, reason: string): void {
    const state = this.#state(provider);
    if (until > this.#now() && until > state.cooldownUntil) {
      state.cooldownUntil = until;
      state.cooldownReason = reason;
      this.#scheduleSave();
    }
  }

  /** Clears cooldowns and runtime disables for one provider. Usage counters stay. */
  resetProvider(id: string): boolean {
    const state = this.#states.get(id);
    const saved = this.#persisted[id];
    if (saved) {
      saved.cooldownUntil = 0;
      saved.cooldownReason = "";
      saved.exhaustedHits = 0;
    }
    if (!state) return saved !== undefined;
    state.cooldownUntil = 0;
    state.cooldownReason = "";
    state.exhaustedHits = 0;
    state.consecutiveFailures = 0;
    state.disabledReason = undefined;
    state.lastOutcome = "manual_reset";
    state.lastOutcomeAt = this.#now();
    this.#scheduleSave();
    return true;
  }

  /** After a config change, give providers disabled for bad keys or models another chance. */
  clearDisabled(): void {
    for (const state of this.#states.values()) state.disabledReason = undefined;
  }

  disable(provider: ProviderConfig, reason: string): void {
    const state = this.#state(provider);
    state.disabledReason = reason;
    state.lastOutcome = reason;
    state.lastOutcomeAt = this.#now();
  }

  snapshot(providers: ProviderConfig[]): ProviderSnapshot[] {
    return providers.map(provider => {
      const state = this.#state(provider);
      const availability = this.availability(provider);
      const snapshot: ProviderSnapshot = {
        id: provider.id,
        available: availability.ok || availability.reason === "busy",
        inFlight: state.inFlight,
        day: { requests: state.day.requests, tokens: state.day.tokens, resetAt: iso(state.day.resetAt) },
        month: { requests: state.month.requests, resetAt: iso(state.month.resetAt) },
      };
      if (!availability.ok && availability.reason !== "busy") {
        snapshot.reason = availability.reason;
        if (Number.isFinite(availability.until)) snapshot.until = iso(availability.until);
      }
      if (state.lastOutcome) {
        snapshot.lastOutcome = state.lastOutcome;
        snapshot.lastOutcomeAt = iso(state.lastOutcomeAt);
      }
      return snapshot;
    });
  }

  #serialize(): string {
    const providers: Record<string, PersistedProvider> = { ...this.#persisted };
    for (const [id, state] of this.#states) {
      providers[id] = {
        day: state.day,
        month: state.month,
        cooldownUntil: state.cooldownUntil,
        cooldownReason: state.cooldownReason,
        exhaustedHits: state.exhaustedHits,
      };
    }
    return `${JSON.stringify({ version: 1, providers }, null, 2)}\n`;
  }

  #scheduleSave(): void {
    if (!this.#path || this.#saveTimer) return;
    this.#saveTimer = setTimeout(() => {
      this.#saveTimer = undefined;
      void this.flush();
    }, 1_000);
    this.#saveTimer.unref();
  }

  async flush(): Promise<void> {
    if (!this.#path) return;
    if (this.#saveTimer) {
      clearTimeout(this.#saveTimer);
      this.#saveTimer = undefined;
    }
    const path = this.#path;
    const content = this.#serialize();
    this.#saving = this.#saving
      .catch(() => undefined)
      .then(async () => {
        await mkdir(dirname(path), { recursive: true });
        const temporary = `${path}.${process.pid}.tmp`;
        await writeFile(temporary, content, { encoding: "utf8", mode: 0o600 });
        await rename(temporary, path);
      });
    await this.#saving;
  }
}

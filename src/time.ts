export type ResetRule = "utc" | "pacific";

const DURATION_PART = /(\d+(?:\.\d+)?)(ms|h|m|s)/g;

/** Parses OpenAI/Groq style durations such as "2m59.56s", "7.66s", "20ms" or a bare number of seconds. */
export function parseDurationMs(value: string | null | undefined): number | undefined {
  if (!value) return undefined;
  const text = value.trim();
  if (/^\d+(?:\.\d+)?$/.test(text)) return Math.round(Number(text) * 1_000);
  let total = 0;
  let consumed = 0;
  for (const match of text.matchAll(DURATION_PART)) {
    const amount = Number(match[1]);
    const unit = match[2];
    total += unit === "h" ? amount * 3_600_000 : unit === "m" ? amount * 60_000 : unit === "s" ? amount * 1_000 : amount;
    consumed += match[0].length;
  }
  return consumed > 0 && consumed === text.length ? Math.round(total) : undefined;
}

/** Retry-After is either delta seconds or an HTTP date. Returns an absolute timestamp. */
export function parseRetryAfter(value: string | null | undefined, now: number): number | undefined {
  if (!value) return undefined;
  const text = value.trim();
  if (/^\d+(?:\.\d+)?$/.test(text)) return now + Math.round(Number(text) * 1_000);
  const date = Date.parse(text);
  return Number.isFinite(date) ? date : undefined;
}

/** X-RateLimit-Reset may be epoch milliseconds, epoch seconds, or delta seconds. Returns an absolute timestamp. */
export function parseResetTimestamp(value: string | null | undefined, now: number): number | undefined {
  if (!value) return undefined;
  const text = value.trim();
  if (!/^\d+(?:\.\d+)?$/.test(text)) {
    const duration = parseDurationMs(text);
    return duration === undefined ? undefined : now + duration;
  }
  const number = Number(text);
  if (number > 1e12) return Math.round(number);
  if (number > 1e9) return Math.round(number * 1_000);
  return now + Math.round(number * 1_000);
}

const formatters = new Map<string, Intl.DateTimeFormat>();

function zonedParts(timestamp: number, timeZone: string): [number, number, number, number, number, number] {
  let formatter = formatters.get(timeZone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
    formatters.set(timeZone, formatter);
  }
  const values: Record<string, number> = {};
  for (const part of formatter.formatToParts(timestamp)) {
    if (part.type !== "literal") values[part.type] = Number(part.value);
  }
  return [values.year!, values.month!, values.day!, values.hour!, values.minute!, values.second!];
}

function zoneOffsetMs(timestamp: number, timeZone: string): number {
  const [year, month, day, hour, minute, second] = zonedParts(timestamp, timeZone);
  return Date.UTC(year, month - 1, day, hour, minute, second) - Math.floor(timestamp / 1_000) * 1_000;
}

/** First instant strictly after `now` at which the wall clock in `timeZone` reads 00:00:00. DST-safe. */
export function nextZonedMidnight(now: number, timeZone: string): number {
  const [year, month, day] = zonedParts(now, timeZone);
  const wallClock = Date.UTC(year, month - 1, day + 1, 0, 0, 0);
  let result = wallClock - zoneOffsetMs(wallClock, timeZone);
  result = wallClock - zoneOffsetMs(result, timeZone);
  return result;
}

export function nextDailyReset(now: number, rule: ResetRule): number {
  if (rule === "pacific") return nextZonedMidnight(now, "America/Los_Angeles");
  const date = new Date(now);
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate() + 1);
}

export function nextMonthlyReset(now: number): number {
  const date = new Date(now);
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1);
}

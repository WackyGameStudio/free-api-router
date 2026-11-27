export type LogLevel = "debug" | "info" | "warn" | "error";

const LEVELS: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

/** JSON-lines logger that masks registered secrets (API keys, the local token) in every line. */
export class Logger {
  readonly #minimum: number;
  readonly #write: (line: string) => void;
  readonly #secrets = new Set<string>();

  constructor(level: string | undefined = process.env.FAR_LOG_LEVEL, write: (line: string) => void = line => process.stdout.write(`${line}\n`)) {
    this.#minimum = LEVELS[(level as LogLevel) in LEVELS ? (level as LogLevel) : "info"];
    this.#write = write;
  }

  protect(secret: string): void {
    if (secret.length >= 8) this.#secrets.add(secret);
  }

  log(event: string, fields: Record<string, unknown> = {}, level: LogLevel = "info"): void {
    if (LEVELS[level] < this.#minimum) return;
    let line = JSON.stringify({ ts: new Date().toISOString(), level, event, ...fields });
    for (const secret of this.#secrets) line = line.split(secret).join("[redacted]");
    this.#write(line);
  }
}

/** Keeps the latest log lines in memory for the settings UI. Lines are already redacted. */
export class LogBuffer {
  readonly #capacity: number;
  readonly #lines: Array<{ seq: number; line: string }> = [];
  #seq = 0;

  constructor(capacity = 500) {
    this.#capacity = capacity;
  }

  push(line: string): void {
    this.#seq += 1;
    this.#lines.push({ seq: this.#seq, line });
    if (this.#lines.length > this.#capacity) this.#lines.shift();
  }

  since(after: number): { lines: Array<{ seq: number; line: string }>; next: number } {
    return { lines: this.#lines.filter(entry => entry.seq > after), next: this.#seq };
  }
}

/** One-line, length-capped excerpt of an upstream error body for logs. */
export function snippet(text: string, max = 240): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

import type { ProviderConfig } from "./config.ts";
import { stripReasoning, type ChatMessage } from "./validate.ts";

export class RequestValidationError extends Error {
  readonly status: number;

  constructor(message: string, status = 400) {
    super(message);
    this.name = "RequestValidationError";
    this.status = status;
  }
}

export interface IncomingChatRequest {
  /** "auto" or a provider id to pin the request to one provider. */
  model: string;
  messages: ChatMessage[];
  stream: boolean;
  /** Whitelisted sampling parameters forwarded upstream. */
  params: Record<string, unknown>;
  /**
   * The client asked for JSON (`response_format` json_object or json_schema). It is not forwarded by "auto";
   * a profile with jsonMode sends `{"type":"json_object"}` (schemas are not forwarded: providers differ too much).
   */
  responseFormat?: "json_object";
}

const MAX_MESSAGES = 200;
const MAX_TOTAL_CHARACTERS = 400_000;

function textContent(content: unknown, index: number): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map(part => {
        if (typeof part === "object" && part !== null && (part as { type?: unknown }).type === "text") {
          const text = (part as { text?: unknown }).text;
          if (typeof text === "string") return text;
        }
        throw new RequestValidationError(`messages[${index}]: only text content parts are supported`);
      })
      .join("");
  }
  throw new RequestValidationError(`messages[${index}].content must be a string or text parts`);
}

function numberParam(body: Record<string, unknown>, key: string, min: number, max: number): number | undefined {
  const value = body[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value) || value < min || value > max) {
    throw new RequestValidationError(`${key} must be a number between ${min} and ${max}`);
  }
  return value;
}

export function parseChatRequest(body: unknown): IncomingChatRequest {
  if (typeof body !== "object" || body === null || Array.isArray(body)) throw new RequestValidationError("body must be a JSON object");
  const source = body as Record<string, unknown>;
  if (!Array.isArray(source.messages) || source.messages.length === 0 || source.messages.length > MAX_MESSAGES) {
    throw new RequestValidationError(`messages must be an array of 1-${MAX_MESSAGES} items`);
  }
  let total = 0;
  const messages: ChatMessage[] = source.messages.map((message, index) => {
    if (typeof message !== "object" || message === null) throw new RequestValidationError(`messages[${index}] must be an object`);
    const { role, content } = message as { role?: unknown; content?: unknown };
    const mappedRole = role === "developer" ? "system" : role;
    if (mappedRole !== "system" && mappedRole !== "user" && mappedRole !== "assistant") {
      throw new RequestValidationError(`messages[${index}].role must be system, developer, user or assistant`);
    }
    const text = textContent(content, index);
    total += text.length;
    return { role: mappedRole, content: text };
  });
  if (total > MAX_TOTAL_CHARACTERS) throw new RequestValidationError("messages are too large", 413);
  if (source.n !== undefined && source.n !== 1) throw new RequestValidationError("only n=1 is supported");
  if (source.stream !== undefined && typeof source.stream !== "boolean") throw new RequestValidationError("stream must be a boolean");
  if (source.model !== undefined && typeof source.model !== "string") throw new RequestValidationError("model must be a string");

  const params: Record<string, unknown> = {};
  const temperature = numberParam(source, "temperature", 0, 2);
  if (temperature !== undefined) params.temperature = temperature;
  const topP = numberParam(source, "top_p", 0, 1);
  if (topP !== undefined) params.top_p = topP;
  for (const key of ["presence_penalty", "frequency_penalty"]) {
    const value = numberParam(source, key, -2, 2);
    if (value !== undefined) params[key] = value;
  }
  const maxTokens = numberParam(source, "max_tokens", 1, 1_000_000) ?? numberParam(source, "max_completion_tokens", 1, 1_000_000);
  if (maxTokens !== undefined) params.max_tokens = Math.floor(maxTokens);
  const seed = numberParam(source, "seed", 0, Number.MAX_SAFE_INTEGER);
  if (seed !== undefined) params.seed = Math.floor(seed);
  if (source.stop !== undefined && source.stop !== null) {
    const stop = source.stop;
    if (typeof stop !== "string" && !(Array.isArray(stop) && stop.length <= 4 && stop.every(item => typeof item === "string"))) {
      throw new RequestValidationError("stop must be a string or up to 4 strings");
    }
    params.stop = stop;
  }

  const format = source.response_format;
  const wantsJson = typeof format === "object" && format !== null && ["json_object", "json_schema"].includes((format as { type?: unknown }).type as string);

  return {
    model: typeof source.model === "string" && source.model.trim() ? source.model.trim() : "auto",
    messages,
    stream: source.stream === true,
    params,
    ...(wantsJson ? { responseFormat: "json_object" as const } : {}),
  };
}

/** json: ask the provider for a JSON object (profile jsonMode); the provider's own extraBody still wins. */
export function buildUpstreamBody(request: IncomingChatRequest, provider: ProviderConfig, json = false): Record<string, unknown> {
  return { ...request.params, ...(json ? { response_format: { type: "json_object" } } : {}), ...provider.extraBody, model: provider.model, messages: request.messages, stream: false };
}

export type UpstreamResponse =
  | { kind: "http"; status: number; headers: Headers; bodyText: string }
  | { kind: "network"; reason: "timeout" | "network"; message: string };

export type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

const MAX_RESPONSE_CHARACTERS = 4_000_000;

/** Throws only when `signal` (the client) aborts; every upstream failure is returned as data. */
export async function callUpstream(
  provider: ProviderConfig,
  body: Record<string, unknown>,
  signal: AbortSignal,
  fetchImpl: FetchLike,
  timeoutMs: number,
): Promise<UpstreamResponse> {
  const timeout = AbortSignal.timeout(timeoutMs);
  try {
    const response = await fetchImpl(`${provider.baseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        accept: "application/json",
        "content-type": "application/json",
        ...provider.headers,
        authorization: `Bearer ${provider.apiKey}`,
      },
      body: JSON.stringify(body),
      redirect: "error",
      signal: AbortSignal.any([signal, timeout]),
    });
    const bodyText = await response.text();
    if (bodyText.length > MAX_RESPONSE_CHARACTERS) {
      return { kind: "network", reason: "network", message: "upstream response too large" };
    }
    return { kind: "http", status: response.status, headers: response.headers, bodyText };
  } catch (error) {
    if (signal.aborted) throw signal.reason ?? error;
    if (timeout.aborted) return { kind: "network", reason: "timeout", message: `no response within ${timeoutMs} ms` };
    const cause = error instanceof Error && error.cause instanceof Error ? `: ${error.cause.message}` : "";
    return { kind: "network", reason: "network", message: `${error instanceof Error ? error.message : String(error)}${cause}` };
  }
}

export interface Usage {
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
}

export interface Completion {
  content: string;
  finishReason: string;
  usage: Usage | undefined;
}

export type ParsedCompletion =
  | { ok: true; completion: Completion }
  /** `embeddedStatus` is set when a 2xx body carries an error object instead of choices. */
  | { ok: false; reason: string; embeddedStatus?: number };

function contentText(content: unknown): string | undefined {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    const parts = content
      .map(part => (typeof part === "object" && part !== null ? (part as { text?: unknown }).text : undefined))
      .filter((text): text is string => typeof text === "string");
    return parts.length ? parts.join("") : undefined;
  }
  return undefined;
}

export function parseCompletion(bodyText: string): ParsedCompletion {
  let json: unknown;
  try {
    json = JSON.parse(bodyText);
  } catch {
    return { ok: false, reason: "invalid_json" };
  }
  if (Array.isArray(json)) json = json[0];
  if (typeof json !== "object" || json === null) return { ok: false, reason: "invalid_json" };
  const record = json as { error?: unknown; choices?: unknown; usage?: unknown };
  if (record.error && !Array.isArray(record.choices)) {
    const code = (record.error as { code?: unknown }).code;
    return { ok: false, reason: "embedded_error", embeddedStatus: typeof code === "number" && code >= 400 && code < 600 ? code : 502 };
  }
  const choice = Array.isArray(record.choices) ? (record.choices[0] as Record<string, unknown> | undefined) : undefined;
  const message = choice?.message as { content?: unknown } | undefined;
  const raw = contentText(message?.content);
  const finishReason = typeof choice?.finish_reason === "string" ? choice.finish_reason : "stop";
  const content = raw === undefined ? "" : stripReasoning(raw).trim();
  if (!content) return { ok: false, reason: `empty_content (finish_reason=${finishReason})` };
  const usage = typeof record.usage === "object" && record.usage !== null ? (record.usage as Usage) : undefined;
  return { ok: true, completion: { content, finishReason, usage } };
}

export function totalTokens(usage: Usage | undefined): number {
  if (!usage) return 0;
  if (typeof usage.total_tokens === "number" && usage.total_tokens > 0) return usage.total_tokens;
  const sum = (usage.prompt_tokens ?? 0) + (usage.completion_tokens ?? 0);
  return Number.isFinite(sum) && sum > 0 ? sum : 0;
}

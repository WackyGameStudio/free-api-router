import { randomBytes } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { isPresetId, PRESETS, type PresetId, type ProviderLimits } from "./presets.ts";
import type { ResetRule } from "./time.ts";

export const DEFAULT_PORT = 48_735;

export interface ProviderConfig {
  id: string;
  preset: PresetId | "custom";
  /** Base URL without the trailing `/chat/completions`. */
  baseUrl: string;
  /** Empty when no key is configured. Never log this. */
  apiKey: string;
  /** "inline", "env:NAME" or "missing". Safe to print. */
  apiKeySource: string;
  model: string;
  enabled: boolean;
  /** Set when the config itself prevents use, such as a missing key. */
  configDisabledReason?: string;
  concurrency: number;
  limits: ProviderLimits;
  reset: ResetRule;
  timeoutMs: number;
  extraBody: Record<string, unknown>;
  headers: Record<string, string>;
}

export interface RouterConfig {
  host: "127.0.0.1";
  port: number;
  authToken: string;
  configPath: string;
  statePath: string;
  /** Upper bound for one incoming request, including waits and every failover attempt. */
  requestDeadlineMs: number;
  /** Longest the router waits for a provider slot before answering 429. */
  maxWaitMs: number;
  /** Retry another provider when the output drops multi-item markers or `%%` separators. */
  validateOutput: boolean;
  /** Send requests to the next provider while a higher one is merely at its concurrency limit. */
  spillOver: boolean;
  /** Extra exact Origin values to accept besides browser-extension origins. */
  allowedOrigins: string[];
  providers: ProviderConfig[];
  /** Named routes ("story", …) that reuse the providers above, with their keys, in another order or with other models. */
  profiles: RouteProfile[];
}

/**
 * A model name clients can request instead of "auto". It reuses the configured providers (URL, key, quotas) but
 * tries only `providers`, in that order, optionally with another model per provider and longer timeouts.
 */
export interface RouteProfile {
  id: string;
  label: string;
  providers: string[];
  /** Model per provider id; providers not listed keep their own model. */
  models: Record<string, string>;
  /** Per-attempt upstream timeout; falls back to each provider's timeoutMs. */
  timeoutMs?: number;
  /** Whole-request deadline; falls back to the router's requestDeadlineMs. */
  requestDeadlineMs?: number;
  /** Translation batch-shape check (markers / %% separators). Off for non-translation clients. */
  validateOutput: boolean;
  /**
   * When the client asks for JSON, send `response_format: {"type":"json_object"}` upstream. A provider that rejects it
   * (4xx) is asked again without it, and is not asked with it again until the router restarts.
   */
  jsonMode: boolean;
  /** Built from defaults because the config file has no profile with this id. */
  builtIn: boolean;
}

export const STORY_PROFILE_ID = "story";
/**
 * World Story Studio sends long Korean prompts (20k+ tokens) and expects one JSON object back. Long-context general
 * models go first; translation-tuned or small-TPM tiers go last (too-large requests are skipped anyway).
 */
const STORY_PRESET_ORDER = ["gemini", "cloudflare", "openrouter", "cohere", "custom", "groq", "zhipu", "zai", "nvidia"];
export function defaultStoryProfile(providers: ProviderConfig[]): RouteProfile {
  const rank = (provider: ProviderConfig): number => {
    const index = STORY_PRESET_ORDER.indexOf(provider.preset);
    return index < 0 ? STORY_PRESET_ORDER.length : index;
  };
  const ordered = providers.map((provider, index) => ({ provider, index })).sort((a, b) => rank(a.provider) - rank(b.provider) || a.index - b.index);
  return {
    id: STORY_PROFILE_ID,
    label: "World Story Studio",
    providers: ordered.map(entry => entry.provider.id),
    models: {},
    timeoutMs: 120_000,
    requestDeadlineMs: 300_000,
    validateOutput: false,
    jsonMode: true,
    builtIn: true,
  };
}

function parseProfiles(raw: unknown, providers: ProviderConfig[], errors: string[], warnings: string[]): RouteProfile[] {
  const profiles: RouteProfile[] = [];
  if (raw !== undefined && !Array.isArray(raw)) errors.push("profiles must be an array");
  const known = new Map(providers.map(provider => [provider.id.toLowerCase(), provider.id]));
  const seen = new Set<string>();
  for (const [index, entry] of (Array.isArray(raw) ? raw : []).entries()) {
    let label = `profiles[${index}]`;
    if (!isRecord(entry)) {
      errors.push(`${label} must be an object`);
      continue;
    }
    const id = entry.id;
    if (typeof id !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(id) || id.toLowerCase() === "auto") {
      errors.push(`${label}.id must match [A-Za-z0-9][A-Za-z0-9._-]{0,63} and must not be "auto"`);
      continue;
    }
    label = `profiles[${index}] (${id})`;
    if (known.has(id.toLowerCase())) {
      errors.push(`${label}: id is already a provider id`);
      continue;
    }
    if (seen.has(id.toLowerCase())) {
      errors.push(`${label}: duplicate id`);
      continue;
    }
    seen.add(id.toLowerCase());
    const before = errors.length;
    if (entry.label !== undefined && (typeof entry.label !== "string" || entry.label.length > 60)) errors.push(`${label}.label must be a string of at most 60 characters`);
    const ids: string[] = [];
    if (!Array.isArray(entry.providers) || entry.providers.some(item => typeof item !== "string")) errors.push(`${label}.providers must be an array of provider ids`);
    else {
      for (const item of entry.providers as string[]) {
        const match = known.get(item.toLowerCase());
        if (!match) warnings.push(`${label}: unknown provider "${item}" ignored`);
        else if (!ids.includes(match)) ids.push(match);
      }
    }
    const models: Record<string, string> = {};
    if (entry.models !== undefined) {
      if (!isRecord(entry.models)) errors.push(`${label}.models must be an object of provider id → model`);
      else {
        for (const [key, value] of Object.entries(entry.models)) {
          const match = known.get(key.toLowerCase());
          if (typeof value !== "string" || !value.trim() || value.length > 200) errors.push(`${label}.models.${key} must be a model name`);
          else if (!match) warnings.push(`${label}: model for unknown provider "${key}" ignored`);
          else models[match] = value.trim();
        }
      }
    }
    const timeoutMs = entry.timeoutMs === undefined ? undefined : integerField(entry, "timeoutMs", 120_000, 5_000, 300_000, label, errors);
    const requestDeadlineMs = entry.requestDeadlineMs === undefined ? undefined : integerField(entry, "requestDeadlineMs", 300_000, 10_000, 300_000, label, errors);
    if (entry.validateOutput !== undefined && typeof entry.validateOutput !== "boolean") errors.push(`${label}.validateOutput must be a boolean`);
    if (entry.jsonMode !== undefined && typeof entry.jsonMode !== "boolean") errors.push(`${label}.jsonMode must be a boolean`);
    if (errors.length > before) continue;
    if (!ids.length) warnings.push(`${label}: no usable provider listed; requests for "${id}" will fail`);
    const profile: RouteProfile = { id, label: typeof entry.label === "string" && entry.label.trim() ? entry.label.trim() : id, providers: ids, models, validateOutput: entry.validateOutput === true, jsonMode: entry.jsonMode !== false, builtIn: false };
    if (timeoutMs !== undefined) profile.timeoutMs = timeoutMs;
    if (requestDeadlineMs !== undefined) profile.requestDeadlineMs = requestDeadlineMs;
    profiles.push(profile);
  }
  if (!seen.has(STORY_PROFILE_ID) && !known.has(STORY_PROFILE_ID)) profiles.push(defaultStoryProfile(providers));
  return profiles;
}

export interface ParsedConfig {
  config: Omit<RouterConfig, "authToken" | "configPath" | "statePath"> & { authToken: string | undefined };
  errors: string[];
  warnings: string[];
}

const LIMIT_KEYS = ["rpm", "rpd", "tpm", "tpd", "rpmonth"] as const;
const FORBIDDEN_BODY_KEYS = new Set(["model", "messages", "stream"]);
const FORBIDDEN_HEADERS = new Set(["authorization", "content-type", "content-length", "host"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function integerField(
  source: Record<string, unknown>,
  key: string,
  fallback: number,
  min: number,
  max: number,
  label: string,
  errors: string[],
): number {
  const value = source[key];
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    errors.push(`${label}.${key} must be an integer between ${min} and ${max}`);
    return fallback;
  }
  return value;
}

export function normalizeBaseUrl(value: string): string {
  return value.trim().replace(/\/+$/, "").replace(/\/chat\/completions$/i, "");
}

function parseProvider(
  raw: unknown,
  index: number,
  env: NodeJS.ProcessEnv,
  seen: Set<string>,
  errors: string[],
  warnings: string[],
): ProviderConfig | undefined {
  let label = `providers[${index}]`;
  if (!isRecord(raw)) {
    errors.push(`${label} must be an object`);
    return undefined;
  }
  const id = raw.id;
  if (typeof id !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(id) || id.toLowerCase() === "auto") {
    errors.push(`${label}.id must match [A-Za-z0-9][A-Za-z0-9._-]{0,63} and must not be "auto"`);
    return undefined;
  }
  label = `providers[${index}] (${id})`;
  if (seen.has(id.toLowerCase())) {
    errors.push(`${label}: duplicate id`);
    return undefined;
  }
  seen.add(id.toLowerCase());
  const before = errors.length;

  const presetName = raw.preset === undefined ? (raw.baseUrl === undefined ? undefined : "custom") : raw.preset;
  if (typeof presetName !== "string" || (presetName !== "custom" && !isPresetId(presetName))) {
    errors.push(`${label}.preset must be one of ${[...Object.keys(PRESETS), "custom"].join(", ")} (custom needs baseUrl)`);
    return undefined;
  }
  const preset = presetName === "custom" ? undefined : PRESETS[presetName as PresetId];

  let baseUrl = typeof raw.baseUrl === "string" ? normalizeBaseUrl(raw.baseUrl) : preset?.baseUrl;
  if (raw.baseUrl !== undefined && typeof raw.baseUrl !== "string") errors.push(`${label}.baseUrl must be a string`);
  if (!baseUrl) {
    errors.push(`${label}.baseUrl is required for a custom provider`);
    return undefined;
  }
  if (baseUrl.includes("{accountId}")) {
    const accountId = raw.accountId;
    if (typeof accountId !== "string" || !/^[A-Za-z0-9]{8,64}$/.test(accountId)) {
      errors.push(`${label}.accountId must be your Cloudflare account ID (dashboard → Workers AI → REST API)`);
      return undefined;
    }
    baseUrl = baseUrl.replace("{accountId}", accountId);
  }
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(baseUrl);
  } catch {
    errors.push(`${label}.baseUrl is not a valid URL`);
    return undefined;
  }
  if (parsedUrl.protocol !== "https:" && parsedUrl.protocol !== "http:") {
    errors.push(`${label}.baseUrl must use http or https`);
    return undefined;
  }
  if (parsedUrl.protocol === "http:" && !["localhost", "127.0.0.1", "[::1]"].includes(parsedUrl.hostname)) {
    warnings.push(`${label}: plain http sends the API key unencrypted`);
  }

  let apiKey = "";
  let apiKeySource = "missing";
  if (raw.apiKey !== undefined) {
    if (typeof raw.apiKey !== "string") errors.push(`${label}.apiKey must be a string`);
    else if (raw.apiKey.trim()) {
      apiKey = raw.apiKey.trim();
      apiKeySource = "inline";
    }
  }
  if (!apiKey && raw.apiKeyEnv !== undefined) {
    if (typeof raw.apiKeyEnv !== "string" || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(raw.apiKeyEnv)) {
      errors.push(`${label}.apiKeyEnv must be an environment variable name`);
    } else {
      apiKeySource = `env:${raw.apiKeyEnv}`;
      apiKey = env[raw.apiKeyEnv]?.trim() || "";
      if (!apiKey) apiKeySource = `env:${raw.apiKeyEnv} (empty)`;
    }
  }

  const model = raw.model;
  if (typeof model !== "string" || !model.trim() || model.length > 200) {
    errors.push(`${label}.model must be a non-empty string`);
  }
  if (raw.enabled !== undefined && typeof raw.enabled !== "boolean") errors.push(`${label}.enabled must be a boolean`);

  const limits: ProviderLimits = { ...(preset?.limits ?? {}) };
  if (raw.limits !== undefined) {
    if (!isRecord(raw.limits)) errors.push(`${label}.limits must be an object`);
    else {
      for (const [key, value] of Object.entries(raw.limits)) {
        if (!(LIMIT_KEYS as readonly string[]).includes(key)) {
          errors.push(`${label}.limits.${key} is unknown (allowed: ${LIMIT_KEYS.join(", ")})`);
        } else if (value === null) {
          delete limits[key as (typeof LIMIT_KEYS)[number]];
        } else if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
          errors.push(`${label}.limits.${key} must be a positive integer or null`);
        } else {
          limits[key as (typeof LIMIT_KEYS)[number]] = value;
        }
      }
    }
  }

  const reset = raw.reset === undefined ? (preset?.reset ?? "utc") : raw.reset;
  if (reset !== "utc" && reset !== "pacific") errors.push(`${label}.reset must be "utc" or "pacific"`);

  const extraBody: Record<string, unknown> = {};
  if (raw.extraBody !== undefined) {
    if (!isRecord(raw.extraBody)) errors.push(`${label}.extraBody must be an object`);
    else {
      for (const [key, value] of Object.entries(raw.extraBody)) {
        if (FORBIDDEN_BODY_KEYS.has(key)) errors.push(`${label}.extraBody.${key} is controlled by the router`);
        else extraBody[key] = value;
      }
    }
  }

  const headers: Record<string, string> = {};
  if (raw.headers !== undefined) {
    if (!isRecord(raw.headers)) errors.push(`${label}.headers must be an object`);
    else {
      for (const [key, value] of Object.entries(raw.headers)) {
        if (FORBIDDEN_HEADERS.has(key.toLowerCase())) errors.push(`${label}.headers.${key} is controlled by the router`);
        else if (typeof value !== "string") errors.push(`${label}.headers.${key} must be a string`);
        else headers[key] = value;
      }
    }
  }

  const concurrency = integerField(raw, "concurrency", preset?.concurrency ?? 2, 1, 16, label, errors);
  const timeoutMs = integerField(raw, "timeoutMs", 60_000, 5_000, 300_000, label, errors);
  if (errors.length > before) return undefined;

  const provider: ProviderConfig = {
    id,
    preset: presetName as PresetId | "custom",
    baseUrl,
    apiKey,
    apiKeySource,
    model: (model as string).trim(),
    enabled: raw.enabled !== false,
    concurrency,
    limits,
    reset: reset as ResetRule,
    timeoutMs,
    extraBody,
    headers,
  };
  if (!apiKey) {
    provider.configDisabledReason = "missing_api_key";
    const hint = apiKeySource === "missing" ? "set apiKey or apiKeyEnv" : `${apiKeySource.replace(" (empty)", "")} is empty`;
    if (provider.enabled) warnings.push(`${label}: no API key (${hint}); provider skipped`);
  }
  return provider;
}

/** Pure validation of the config file contents. */
export function parseRouterConfig(raw: unknown, env: NodeJS.ProcessEnv = process.env): ParsedConfig {
  const errors: string[] = [];
  const warnings: string[] = [];
  const source = isRecord(raw) ? raw : {};
  if (!isRecord(raw)) errors.push("config must be a JSON object");
  if (source.version !== undefined && source.version !== 1) errors.push("version must be 1");

  const authToken = typeof source.authToken === "string" && source.authToken.length >= 32 ? source.authToken : undefined;
  if (source.authToken !== undefined && !authToken) errors.push("authToken must be a string of at least 32 characters");

  let port = integerField(source, "port", DEFAULT_PORT, 1_024, 65_535, "config", errors);
  const envPort = Number(env.FAR_PORT);
  if (env.FAR_PORT !== undefined) {
    if (Number.isInteger(envPort) && envPort >= 1_024 && envPort <= 65_535) port = envPort;
    else errors.push("FAR_PORT must be an integer between 1024 and 65535");
  }
  if (port === 11_434 || port === 1_234) {
    warnings.push(`port ${port}: Immersive Translate rewrites the Origin header for this port; requests will be rejected`);
  }

  const allowedOrigins: string[] = [];
  if (source.allowedOrigins !== undefined) {
    if (!Array.isArray(source.allowedOrigins) || source.allowedOrigins.some(item => typeof item !== "string")) {
      errors.push("allowedOrigins must be an array of strings");
    } else allowedOrigins.push(...(source.allowedOrigins as string[]));
  }
  for (const key of ["validateOutput", "spillOver"]) {
    if (source[key] !== undefined && typeof source[key] !== "boolean") errors.push(`${key} must be a boolean`);
  }

  const providers: ProviderConfig[] = [];
  if (source.providers !== undefined && !Array.isArray(source.providers)) errors.push("providers must be an array");
  const seen = new Set<string>();
  for (const [index, entry] of (Array.isArray(source.providers) ? source.providers : []).entries()) {
    const provider = parseProvider(entry, index, env, seen, errors, warnings);
    if (provider) providers.push(provider);
  }
  if (!providers.some(provider => provider.enabled && !provider.configDisabledReason)) {
    warnings.push("no usable provider configured; every request will fail with 503");
  }
  const profiles = parseProfiles(source.profiles, providers, errors, warnings);

  return {
    config: {
      host: "127.0.0.1",
      port,
      authToken,
      requestDeadlineMs: integerField(source, "requestDeadlineMs", 95_000, 10_000, 300_000, "config", errors),
      maxWaitMs: integerField(source, "maxWaitMs", 30_000, 0, 120_000, "config", errors),
      validateOutput: source.validateOutput !== false,
      spillOver: source.spillOver === true,
      allowedOrigins,
      providers,
      profiles,
    },
    errors,
    warnings,
  };
}

export function dataDirectory(env: NodeJS.ProcessEnv = process.env): string {
  if (env.FAR_DATA_DIR) return env.FAR_DATA_DIR;
  return join(env.LOCALAPPDATA || join(homedir(), ".local", "share"), "free-api-router");
}

export function configPath(env: NodeJS.ProcessEnv = process.env): string {
  return env.FAR_CONFIG || join(dataDirectory(env), "config.json");
}

export async function writeJsonAtomic(path: string, value: unknown): Promise<void> {
  const temporary = `${path}.${process.pid}.tmp`;
  await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  await rename(temporary, path);
}

export interface LoadedConfig {
  config: RouterConfig;
  errors: string[];
  warnings: string[];
  /** The config file did not exist and a skeleton was written. */
  created: boolean;
  /** A token was generated and written into an existing config file. */
  tokenAdded: boolean;
}

export async function loadRouterConfig(env: NodeJS.ProcessEnv = process.env): Promise<LoadedConfig> {
  const path = configPath(env);
  await mkdir(dirname(path), { recursive: true });
  let raw: unknown;
  let created = false;
  try {
    raw = JSON.parse(await readFile(path, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw new Error(`Cannot read ${path}: ${error instanceof Error ? error.message : String(error)}. The file was left untouched.`);
    }
    raw = { version: 1, authToken: randomBytes(32).toString("base64url"), port: DEFAULT_PORT, providers: [] };
    await writeJsonAtomic(path, raw);
    created = true;
  }

  const parsed = parseRouterConfig(raw, env);
  let authToken = parsed.config.authToken;
  let tokenAdded = false;
  if (env.FAR_AUTH_TOKEN !== undefined) {
    if (env.FAR_AUTH_TOKEN.length < 32) parsed.errors.push("FAR_AUTH_TOKEN must be at least 32 characters");
    else authToken = env.FAR_AUTH_TOKEN;
  } else if (!authToken && parsed.errors.length === 0 && typeof raw === "object" && raw !== null) {
    authToken = randomBytes(32).toString("base64url");
    await writeJsonAtomic(path, { ...(raw as Record<string, unknown>), authToken });
    tokenAdded = true;
  }

  return {
    config: {
      ...parsed.config,
      authToken: authToken ?? "",
      configPath: path,
      statePath: join(dirname(path), "state.json"),
    },
    errors: parsed.errors,
    warnings: parsed.warnings,
    created,
    tokenAdded,
  };
}

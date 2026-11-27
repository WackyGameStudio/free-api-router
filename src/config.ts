import { randomBytes } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { isPresetId, PRESETS, type PresetId, type ProviderLimits } from "./presets.ts";
import { inferTemplate, isTemplateId, OUTPUT_CHECKS, orderForTemplate, PROFILE_TEMPLATES, template, type OutputCheck, type TemplateId } from "./profiles.ts";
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
  /** Send requests to the next provider while a higher one is merely at its concurrency limit. */
  spillOver: boolean;
  /** Extra exact Origin values to accept besides the same-host settings UI and browser-extension clients. */
  allowedOrigins: string[];
  providers: ProviderConfig[];
  /** 1: the old format, where the Immersive Translate and story profiles are added automatically. 2: profiles are explicit. */
  configVersion: 1 | 2;
  /** Named routes: a client sends the profile id as its model name. */
  profiles: RouteProfile[];
  /**
   * Route for "auto", for a provider id used as the model, and for unknown model names. One of `profiles`, or an implicit
   * generic route over every provider when the file names none.
   */
  defaultProfile: RouteProfile;
  /** A profile's client is a browser extension, so chrome-extension:// and moz-extension:// origins are accepted. */
  extensionOrigins: boolean;
}

/**
 * A model name a client can request. It reuses the configured providers (URL, key, quotas) but tries only
 * `providers`, in that order, optionally with another model per provider and other timeouts. Client-specific
 * defaults come from its template (src/profiles.ts).
 */
export interface RouteProfile {
  id: string;
  label: string;
  template: TemplateId;
  providers: string[];
  /** The file lists the providers. Otherwise every provider is used in the template's order, new ones included. */
  providersListed: boolean;
  /** Model per provider id; providers not listed keep their own model. */
  models: Record<string, string>;
  /** Per-attempt upstream timeout; falls back to each provider's timeoutMs. */
  timeoutMs?: number;
  /** Whole-request deadline; falls back to the router's requestDeadlineMs. */
  requestDeadlineMs?: number;
  outputCheck: OutputCheck;
  /**
   * When the client asks for JSON, send `response_format: {"type":"json_object"}` upstream. A provider that rejects it
   * (4xx) is asked again without it, and is not asked with it again until the router restarts.
   */
  jsonMode: boolean;
  /** Not in the config file: added for a version 1 file, or the generic "auto" route when no defaultProfile is set. */
  implicit: boolean;
}

export const LEGACY_TRANSLATE_PROFILE_ID = "immersive-translate";
export const LEGACY_STORY_PROFILE_ID = "story";
export const IMPLICIT_DEFAULT_ID = "auto";

/** A profile with its template's defaults, over every provider unless `overrides.providers` lists some. */
export function profileFromTemplate(
  templateId: TemplateId,
  id: string,
  providers: ReadonlyArray<{ id: string; preset: string }>,
  overrides: Partial<Omit<RouteProfile, "id" | "template">> = {},
): RouteProfile {
  const defaults = template(templateId);
  const profile: RouteProfile = {
    id,
    label: defaults.label,
    template: templateId,
    providers: orderForTemplate(templateId, providers),
    providersListed: false,
    models: {},
    outputCheck: defaults.outputCheck,
    jsonMode: defaults.jsonMode,
    implicit: false,
    ...overrides,
  };
  if (profile.timeoutMs === undefined && defaults.timeoutMs !== undefined) profile.timeoutMs = defaults.timeoutMs;
  if (profile.requestDeadlineMs === undefined && defaults.requestDeadlineMs !== undefined) profile.requestDeadlineMs = defaults.requestDeadlineMs;
  return profile;
}

const PROFILE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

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
    if (typeof id !== "string" || !PROFILE_ID.test(id) || id.toLowerCase() === "auto") {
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
    let templateId: TemplateId = inferTemplate(id);
    if (entry.template !== undefined) {
      if (typeof entry.template === "string" && isTemplateId(entry.template)) templateId = entry.template;
      else errors.push(`${label}.template must be one of ${Object.keys(PROFILE_TEMPLATES).join(", ")}`);
    }
    if (entry.label !== undefined && (typeof entry.label !== "string" || entry.label.length > 60)) errors.push(`${label}.label must be a string of at most 60 characters`);
    const ids: string[] = [];
    if (entry.providers !== undefined) {
      if (!Array.isArray(entry.providers) || entry.providers.some(item => typeof item !== "string")) errors.push(`${label}.providers must be an array of provider ids`);
      else {
        for (const item of entry.providers as string[]) {
          const match = known.get(item.toLowerCase());
          if (!match) warnings.push(`${label}: unknown provider "${item}" ignored`);
          else if (!ids.includes(match)) ids.push(match);
        }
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
    let outputCheck: OutputCheck | undefined;
    if (entry.outputCheck !== undefined) {
      if (typeof entry.outputCheck === "string" && (OUTPUT_CHECKS as readonly string[]).includes(entry.outputCheck)) outputCheck = entry.outputCheck as OutputCheck;
      else errors.push(`${label}.outputCheck must be one of ${OUTPUT_CHECKS.join(", ")}`);
    } else if (entry.validateOutput !== undefined) {
      // Version 1 spelling.
      if (typeof entry.validateOutput === "boolean") outputCheck = entry.validateOutput ? "translation-batch" : "none";
      else errors.push(`${label}.validateOutput must be a boolean`);
    }
    if (entry.jsonMode !== undefined && typeof entry.jsonMode !== "boolean") errors.push(`${label}.jsonMode must be a boolean`);
    if (errors.length > before) continue;
    const listed = entry.providers !== undefined;
    if (listed && !ids.length) warnings.push(`${label}: no usable provider listed; requests for "${id}" will fail`);
    const overrides: Partial<RouteProfile> = { models };
    if (listed) {
      overrides.providers = ids;
      overrides.providersListed = true;
    }
    if (typeof entry.label === "string" && entry.label.trim()) overrides.label = entry.label.trim();
    if (timeoutMs !== undefined) overrides.timeoutMs = timeoutMs;
    if (requestDeadlineMs !== undefined) overrides.requestDeadlineMs = requestDeadlineMs;
    if (outputCheck !== undefined) overrides.outputCheck = outputCheck;
    if (typeof entry.jsonMode === "boolean") overrides.jsonMode = entry.jsonMode;
    profiles.push(profileFromTemplate(templateId, id, providers, overrides));
  }
  return profiles;
}

/**
 * Version 1 files had the Immersive Translate behaviour on "auto" (top-level validateOutput) and an automatic
 * "story" profile. Both become profiles here, unless the file already has profiles with those ids.
 */
function addLegacyProfiles(source: Record<string, unknown>, providers: ProviderConfig[], profiles: RouteProfile[]): RouteProfile {
  const taken = new Set([...providers.map(provider => provider.id.toLowerCase()), ...profiles.map(profile => profile.id.toLowerCase())]);
  let translate = profiles.find(profile => profile.id.toLowerCase() === LEGACY_TRANSLATE_PROFILE_ID);
  if (!translate) {
    const outputCheck: OutputCheck = source.validateOutput === false ? "none" : "translation-batch";
    const free = !taken.has(LEGACY_TRANSLATE_PROFILE_ID);
    translate = profileFromTemplate("immersive-translate", free ? LEGACY_TRANSLATE_PROFILE_ID : IMPLICIT_DEFAULT_ID, providers, { outputCheck, implicit: true });
    if (free) profiles.unshift(translate);
  }
  if (!taken.has(LEGACY_STORY_PROFILE_ID)) profiles.push(profileFromTemplate("world-story-studio", LEGACY_STORY_PROFILE_ID, providers, { implicit: true }));
  return translate;
}

/** The file contents as version 2: what a version 1 file meant, with every profile written out. */
export function upgradeRawConfig(raw: Record<string, unknown>): Record<string, unknown> {
  if (raw.version === 2) return raw;
  const next: Record<string, unknown> = { ...raw, version: 2 };
  delete next.validateOutput;
  const providerIds = new Set((Array.isArray(raw.providers) ? raw.providers : []).filter(isRecord).map(entry => String(entry.id).toLowerCase()));
  const profiles = (Array.isArray(raw.profiles) ? raw.profiles : []).map(entry => {
    if (!isRecord(entry)) return entry;
    const copy: Record<string, unknown> = { ...entry };
    if (copy.template === undefined && typeof copy.id === "string") copy.template = inferTemplate(copy.id);
    if (copy.outputCheck === undefined && typeof copy.validateOutput === "boolean") copy.outputCheck = copy.validateOutput ? "translation-batch" : "none";
    delete copy.validateOutput;
    return copy;
  });
  const ids = new Set(profiles.filter(isRecord).map(entry => String(entry.id).toLowerCase()));
  const free = (id: string): boolean => !ids.has(id) && !providerIds.has(id);
  if (free(LEGACY_TRANSLATE_PROFILE_ID)) {
    profiles.unshift({ id: LEGACY_TRANSLATE_PROFILE_ID, template: "immersive-translate", ...(raw.validateOutput === false ? { outputCheck: "none" } : {}) });
    ids.add(LEGACY_TRANSLATE_PROFILE_ID);
  }
  if (free(LEGACY_STORY_PROFILE_ID)) profiles.push({ id: LEGACY_STORY_PROFILE_ID, template: "world-story-studio" });
  next.profiles = profiles;
  if (next.defaultProfile === undefined && ids.has(LEGACY_TRANSLATE_PROFILE_ID) && !providerIds.has(LEGACY_TRANSLATE_PROFILE_ID)) {
    next.defaultProfile = LEGACY_TRANSLATE_PROFILE_ID;
  }
  return next;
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
  if (source.version !== undefined && source.version !== 1 && source.version !== 2) errors.push("version must be 1 or 2");
  const configVersion: 1 | 2 = source.version === 2 ? 2 : 1;

  const authToken = typeof source.authToken === "string" && source.authToken.length >= 32 ? source.authToken : undefined;
  if (source.authToken !== undefined && !authToken) errors.push("authToken must be a string of at least 32 characters");

  let port = integerField(source, "port", DEFAULT_PORT, 1_024, 65_535, "config", errors);
  const envPort = Number(env.FAR_PORT);
  if (env.FAR_PORT !== undefined) {
    if (Number.isInteger(envPort) && envPort >= 1_024 && envPort <= 65_535) port = envPort;
    else errors.push("FAR_PORT must be an integer between 1024 and 65535");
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
  if (configVersion === 2 && source.validateOutput !== undefined) {
    warnings.push("validateOutput is a version 1 setting and is ignored; set outputCheck on a profile");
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
  let defaultProfile: RouteProfile | undefined;
  if (configVersion === 1) {
    if (source.defaultProfile !== undefined) warnings.push("defaultProfile is a version 2 setting and is ignored in a version 1 file");
    defaultProfile = addLegacyProfiles(source, providers, profiles);
  } else if (source.defaultProfile !== undefined) {
    const wanted = typeof source.defaultProfile === "string" ? source.defaultProfile.toLowerCase() : undefined;
    defaultProfile = profiles.find(profile => profile.id.toLowerCase() === wanted);
    if (!defaultProfile) errors.push(`defaultProfile must be the id of a profile (got ${JSON.stringify(source.defaultProfile)})`);
  }
  defaultProfile ??= profileFromTemplate("generic", IMPLICIT_DEFAULT_ID, providers, { label: "auto", implicit: true });

  const clientTemplates = new Set([...profiles, defaultProfile].map(profile => profile.template));
  for (const templateId of clientTemplates) {
    if ((template(templateId).avoidPorts as readonly number[]).includes(port)) {
      warnings.push(`port ${port}: ${template(templateId).label} rewrites the Origin header for this port; its requests will be rejected`);
    }
  }

  return {
    config: {
      host: "127.0.0.1",
      port,
      authToken,
      requestDeadlineMs: integerField(source, "requestDeadlineMs", 95_000, 10_000, 300_000, "config", errors),
      maxWaitMs: integerField(source, "maxWaitMs", 30_000, 0, 120_000, "config", errors),
      spillOver: source.spillOver === true,
      allowedOrigins,
      providers,
      configVersion,
      profiles,
      defaultProfile,
      extensionOrigins: [...clientTemplates].some(templateId => template(templateId).extensionOrigins),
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
    raw = { version: 2, authToken: randomBytes(32).toString("base64url"), port: DEFAULT_PORT, providers: [], profiles: [] };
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

import type { PresetId } from "./presets.ts";

/** How an answer is checked before it is accepted; a failed check moves the request to the next provider. */
export type OutputCheck = "none" | "translation-batch";
export const OUTPUT_CHECKS: readonly OutputCheck[] = ["none", "translation-batch"];

/** The request the settings UI sends to test a route. */
export type TestKind = "chat" | "translate" | "json";

/**
 * Client-specific behaviour. A profile names a template and may override any of these defaults; the router itself
 * knows nothing about particular clients.
 */
export interface ProfileTemplate {
  /** Default label for a new profile. */
  label: string;
  /** Suggested profile id, which is the model name the client sends. */
  suggestedId: string;
  /** Provider order when the profile lists none: by preset, then config order. Omitted: config order. */
  presetOrder?: readonly (PresetId | "custom")[];
  /** Per-attempt upstream timeout; omitted: each provider's own. */
  timeoutMs?: number;
  /** Whole-request deadline; omitted: the router's requestDeadlineMs. */
  requestDeadlineMs?: number;
  outputCheck: OutputCheck;
  /** Forward a client's JSON request as `response_format: {"type":"json_object"}`. */
  jsonMode: boolean;
  /** The client is a browser extension: accept chrome-extension:// and moz-extension:// origins. */
  extensionOrigins: boolean;
  /** Ports the client cannot use. */
  avoidPorts: readonly number[];
  test: TestKind;
}

export const PROFILE_TEMPLATES = {
  generic: {
    label: "OpenAI-compatible client",
    suggestedId: "general",
    outputCheck: "none",
    jsonMode: true,
    extensionOrigins: false,
    avoidPorts: [],
    test: "chat",
  },
  // Immersive Translate (Custom AI). Batches several paragraphs per request and gives up after 101 s.
  // Its DNR rules rewrite the Origin header for ports 11434 and 1234, so the router rejects those requests.
  "immersive-translate": {
    label: "Immersive Translate",
    suggestedId: "immersive-translate",
    outputCheck: "translation-batch",
    jsonMode: false,
    extensionOrigins: true,
    avoidPorts: [11_434, 1_234],
    test: "translate",
  },
  // World Story Studio (custom API). Long Korean prompts (20k+ tokens) that expect one JSON object back, so
  // long-context general models go first and translation-tuned or small-TPM tiers go last.
  "world-story-studio": {
    label: "World Story Studio",
    suggestedId: "story",
    presetOrder: ["gemini", "cloudflare", "openrouter", "cohere", "custom", "groq", "zhipu", "zai", "nvidia"],
    timeoutMs: 120_000,
    requestDeadlineMs: 300_000,
    outputCheck: "none",
    jsonMode: true,
    extensionOrigins: false,
    avoidPorts: [],
    test: "json",
  },
} as const satisfies Record<string, ProfileTemplate>;

export type TemplateId = keyof typeof PROFILE_TEMPLATES;

export function isTemplateId(value: string): value is TemplateId {
  return Object.hasOwn(PROFILE_TEMPLATES, value);
}

export function template(id: TemplateId): ProfileTemplate {
  return PROFILE_TEMPLATES[id];
}

/** Template for a profile entry that names none: its id if that is a template or suggested id, else generic. */
export function inferTemplate(profileId: string): TemplateId {
  const wanted = profileId.toLowerCase();
  if (isTemplateId(wanted)) return wanted;
  for (const [id, entry] of Object.entries(PROFILE_TEMPLATES) as Array<[TemplateId, ProfileTemplate]>) {
    if (entry.suggestedId === wanted) return id;
  }
  return "generic";
}

/** Provider ids in the template's preferred order (stable for equal ranks). */
export function orderForTemplate(templateId: TemplateId, providers: ReadonlyArray<{ id: string; preset: string }>): string[] {
  const order = template(templateId).presetOrder;
  if (!order) return providers.map(provider => provider.id);
  const rank = (preset: string): number => {
    const index = (order as readonly string[]).indexOf(preset);
    return index < 0 ? order.length : index;
  };
  return providers
    .map((provider, index) => ({ provider, index }))
    .sort((a, b) => rank(a.provider.preset) - rank(b.provider.preset) || a.index - b.index)
    .map(entry => entry.provider.id);
}

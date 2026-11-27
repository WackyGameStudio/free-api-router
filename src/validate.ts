export interface ChatMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

/**
 * Immersive Translate batches several paragraphs per request in one of two formats:
 * - marker protocol: each item starts with a `[[pN]]` line and the input ends with `[[source_end]]`;
 *   the answer must repeat every id line exactly once (any order).
 * - legacy separator: paragraphs joined by a line holding only `%%`; the answer keeps the same count.
 */
export type OutputShape = { kind: "markers"; ids: string[] } | { kind: "separators"; count: number };

const MARKER_LINE = /^\[\[(p\d+)\]\][ \t]*$/gm;
const SOURCE_END_LINE = /^\[\[source_end\]\][ \t]*$/m;
const SEPARATOR_LINE = /^[ \t]*%%[ \t]*$/gm;

export function expectedShape(messages: ChatMessage[]): OutputShape | undefined {
  const lastUser = [...messages].reverse().find(message => message.role === "user");
  if (!lastUser) return undefined;
  const text = lastUser.content;
  if (SOURCE_END_LINE.test(text)) {
    const ids = [...new Set([...text.matchAll(MARKER_LINE)].map(match => match[1]!))];
    if (ids.length) return { kind: "markers", ids };
  }
  const count = text.match(SEPARATOR_LINE)?.length ?? 0;
  return count > 0 ? { kind: "separators", count } : undefined;
}

export function outputMatches(shape: OutputShape, content: string): boolean {
  if (shape.kind === "separators") return (content.match(SEPARATOR_LINE)?.length ?? 0) === shape.count;
  const counts = new Map<string, number>();
  for (const match of content.matchAll(MARKER_LINE)) counts.set(match[1]!, (counts.get(match[1]!) ?? 0) + 1);
  if (counts.size !== shape.ids.length) return false;
  return shape.ids.every(id => counts.get(id) === 1);
}

/** Some open models (Qwen3, DeepSeek R1 distills) prepend a <think> block to the answer. */
export function stripReasoning(content: string): string {
  return content.replace(/^\s*<think>[\s\S]*?<\/think>\s*/i, "");
}

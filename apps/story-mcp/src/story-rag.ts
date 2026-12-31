const MODEL = "@cf/baai/bge-m3";
const DIMENSIONS = 1024;
const MAX_RESULT_LENGTH = 2_200;
const TOP_K = 12;
// Starting floors measured against positive and unrelated queries on the full index.
const MIN_STORY_SCORE = 0.45;
const MIN_STYLE_SCORE = 0.50;
const INVOLVEMENT_BONUS = 0.05;

export type StoryTool = "recall_story" | "recall_style_examples";
export type SearchArguments = { query: string; limit: number; category?: string; interlocutor?: string };

export interface StoryBindings {
  AI: { run(model: typeof MODEL, args: { text: string[] }): Promise<unknown> };
  STORY_INDEX: {
    query(vector: number[], options: { topK: number; filter: { kind: string; category?: string }; returnMetadata: "all" }):
      Promise<{ matches: { id: string; score: number; metadata?: Record<string, unknown> }[] }>;
  };
}

const querySchema = { type: "string", minLength: 1, maxLength: 240 };
const labelSchema = { type: "string", minLength: 1, maxLength: 48 };

export const tools = [
  {
    name: "recall_story",
    description: "按需查找与事件、人物或章节相关的原作片段。",
    inputSchema: {
      type: "object", required: ["query"], additionalProperties: false,
      properties: { query: querySchema, limit: { type: "integer", minimum: 1, maximum: 5, default: 3 }, category: labelSchema },
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: "recall_style_examples",
    description: "按具体话题查找少量同场景表达示例。",
    inputSchema: {
      type: "object", required: ["query"], additionalProperties: false,
      properties: { query: querySchema, limit: { type: "integer", minimum: 1, maximum: 3, default: 2 }, interlocutor: labelSchema },
    },
    annotations: { readOnlyHint: true },
  },
] as const;

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function parseSearchArguments(name: StoryTool, value: unknown): SearchArguments | undefined {
  const story = name === "recall_story";
  const labelKey = story ? "category" : "interlocutor";
  if (!isRecord(value) || Object.keys(value).some(key => key !== "query" && key !== "limit" && key !== labelKey)) return;
  const query = boundedText(value.query, querySchema.maxLength);
  const limit = Object.hasOwn(value, "limit") ? value.limit : story ? 3 : 2;
  const control = /[\x00-\x1f\x7f]/;
  if (!query || control.test(query) || typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > (story ? 5 : 3)) return;
  const label = boundedText(value[labelKey], labelSchema.maxLength);
  if (Object.hasOwn(value, labelKey) && (!label || control.test(label))) return;
  return { query, limit, ...(label === undefined ? {} : { [labelKey]: label }) };
}

function boundedText(value: unknown, max: number): string | undefined {
  if (typeof value !== "string") return;
  const text = value.trim();
  if (text.length && Array.from(text).length <= max) return text;
}

function excerpt(value: unknown, max: number): string | undefined {
  if (typeof value !== "string") return;
  const text = value.trim();
  if (!text) return;
  const chars = Array.from(text);
  if (chars.length <= max) return text;
  const prefix = chars.slice(0, max - 1).join("");
  const newline = prefix.lastIndexOf("\n");
  return `${newline > 0 ? prefix.slice(0, newline) : prefix}…`;
}

function embeddingFrom(value: unknown): number[] {
  const data = isRecord(value) ? value.data : undefined;
  const vector: unknown = Array.isArray(data) && data.length === 1 ? data[0] : undefined;
  if (!Array.isArray(vector) || vector.length !== DIMENSIONS ||
      !vector.every(value => typeof value === "number" && Number.isFinite(value))) {
    throw new Error("Invalid embedding response");
  }
  return vector;
}

function storyResult(data: Record<string, unknown>) {
  const id = boundedText(data.episode_id, 64);
  const series = boundedText(data.series_or_card, 100);
  const chapter = boundedText(data.chapter_title, 100);
  const text = excerpt(data.text, 550);
  if (!id || !text) return;
  const heading = [series, chapter && chapter !== series ? chapter : undefined].filter(Boolean).join(" · ");
  const label = data.has_choice === true ? "含剧情选项，请保留分支区分" : undefined;
  return { key: id, text: [heading, label, text].filter(Boolean).join("\n") };
}

function styleResult(data: Record<string, unknown>) {
  const context = excerpt(data.context, 250);
  const response = excerpt(data.response, 450);
  if (!context || !response) return;
  return { key: `${context}\n${response}`, text: `场景\n${context}\n示例\n${response}` };
}

export async function recall(env: StoryBindings, name: StoryTool, args: SearchArguments, signal: AbortSignal): Promise<string> {
  signal.throwIfAborted();
  const vector = embeddingFrom(await env.AI.run(MODEL, { text: [args.query] }));
  signal.throwIfAborted();
  const story = name === "recall_story";
  const kind = story ? "episode" : "style";
  const minimumScore = story ? MIN_STORY_SCORE : MIN_STYLE_SCORE;
  const keyword = story && args.query.length >= 2 && args.query.length <= 24
    ? args.query.normalize("NFKC").toLowerCase()
    : undefined;
  const filter = { kind, ...(story && args.category ? { category: args.category } : {}) };
  const results = await env.STORY_INDEX.query(vector, { topK: TOP_K, filter, returnMetadata: "all" });
  signal.throwIfAborted();

  const candidates = results.matches.slice(0, TOP_K).flatMap(match => {
    const data = match.metadata;
    if (!isRecord(data) || data.kind !== kind || !Number.isFinite(match.score) || match.score < minimumScore) return [];
    if (story && args.category && data.category !== args.category) return [];
    const formatted = story ? storyResult(data) : styleResult(data);
    if (!formatted) return [];
    const preferred = story
      ? data.rinze_speaks === true
      : args.interlocutor !== undefined && args.interlocutor === data.interlocutor;
    const exact = keyword !== undefined && formatted.text.normalize("NFKC").toLowerCase().includes(keyword);
    return [{ ...formatted, exact, score: match.score + (preferred ? INVOLVEMENT_BONUS : 0) }];
  });
  candidates.sort((a, b) => Number(b.exact) - Number(a.exact) || b.score - a.score);

  const seen = new Set<string>();
  const blocks: string[] = [];
  let used = 0;
  for (const candidate of candidates) {
    if (blocks.length >= args.limit) break;
    const length = Array.from(candidate.text).length + (blocks.length ? 2 : 0);
    if (seen.has(candidate.key) || used + length > MAX_RESULT_LENGTH) continue;
    seen.add(candidate.key);
    used += length;
    blocks.push(candidate.text);
  }
  return blocks.join("\n\n") || "没有找到足够相关的片段。";
}

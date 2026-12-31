import type { ModelMessage, ModelToolCall, ModelToolDefinition } from "@mikan-utsushi/model-provider";

export type StoryToolName = "recall_story" | "recall_style_examples";
export type StoryMcpConfig = { url: string; token: string };
export type StoryToolCaller = (
  name: StoryToolName,
  args: Record<string, unknown>,
  signal: AbortSignal,
) => Promise<string>;

const MAX_QUERY = 240;
const MAX_FILTER = 48;
const TOOL_SPECS = {
  recall_story: {
    description: "核对角色原作中的剧情、人物互动和具体事件。只传与作品有关的简短关键词，省略聊天原文和用户资料。",
    filter: "category",
    limit: 5,
  },
  recall_style_examples: {
    description: "角色卡示例不足时，参考原作中相似场景的表达习惯。根据当前对话的语言作答。",
    filter: "interlocutor",
    limit: 3,
  },
} as const;

export function isStoryTool(name: string): name is StoryToolName {
  return Object.hasOwn(TOOL_SPECS, name);
}

export function redactStoryCalls(calls: ModelToolCall[]): ModelToolCall[] {
  return calls.map(call => isStoryTool(call.function.name)
    ? { ...call, function: { ...call.function, arguments: "{}" } }
    : call);
}

export function redactStoryMessages(messages: ModelMessage[]): ModelMessage[] {
  const storyCalls = new Set<string>();
  return messages.map(message => {
    if (message.role === "assistant" && message.tool_calls) {
      for (const call of message.tool_calls) if (isStoryTool(call.function.name)) storyCalls.add(call.id);
      return { ...message, tool_calls: redactStoryCalls(message.tool_calls) };
    }
    if (message.role === "tool" && storyCalls.has(message.tool_call_id)) {
      return { ...message, content: "[剧情检索结果已省略]" };
    }
    return message;
  });
}

export const STORY_TOOL_DEFINITIONS: ModelToolDefinition[] = Object.entries(TOOL_SPECS).map(([name, spec]) => ({
  type: "function",
  function: {
    name,
    description: spec.description,
    parameters: {
      type: "object",
      required: ["query"],
      additionalProperties: false,
      properties: {
        query: { type: "string", minLength: 1, maxLength: MAX_QUERY },
        [spec.filter]: { type: "string", minLength: 1, maxLength: MAX_FILTER },
        limit: { type: "integer", minimum: 1, maximum: spec.limit },
      },
    },
  },
}));

export function parseStoryMcpConfig(input?: string, token?: string): StoryMcpConfig | undefined {
  if (!input || !token || token.length > 4096 || !/^[A-Za-z0-9._~+/=-]+$/.test(token)) return;
  try {
    const url = new URL(input);
    if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) return;
    // Production endpoints are configured by the operator and use public DNS hostnames.
    const hostname = url.hostname.toLowerCase().replace(/\.$/, "");
    if (!hostname.includes(".") || /^[\d.]+$/.test(hostname) || hostname.includes(":") ||
        /\.(?:localhost|local|internal|lan)$/.test(hostname)) return;
    return { url: url.href, token };
  } catch {
    return;
  }
}

export function parseStoryArguments(name: StoryToolName, args: Record<string, unknown>): Record<string, unknown> | undefined {
  const { filter, limit: maxLimit } = TOOL_SPECS[name];
  if (Object.keys(args).some(key => key !== "query" && key !== "limit" && key !== filter)) return;
  const query = typeof args.query === "string" ? args.query.trim() : "";
  if (!query || query.length > MAX_QUERY || /[\x00-\x1f\x7f]/.test(query)) return;
  const selected = args[filter];
  if (selected !== undefined &&
      (typeof selected !== "string" || !selected.trim() || selected.length > MAX_FILTER || /[\x00-\x1f\x7f]/.test(selected))) return;
  const limit = args.limit;
  if (limit !== undefined && (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > maxLimit)) return;
  return { query, ...(selected === undefined ? {} : { [filter]: selected.trim() }), ...(limit === undefined ? {} : { limit }) };
}

import { isRecord, parseSearchArguments, recall, tools, type StoryBindings } from "./story-rag";

export interface Env extends StoryBindings {
  MCP_AUTH_TOKEN?: string;
  STORY_RATE_LIMIT: { limit(options: { key: string }): Promise<{ success: boolean }> };
}

const LEGACY = "2025-11-25";
const MODERN = "2026-07-28";
const SUPPORTED = [MODERN, LEGACY];
const VERSION_META = "io.modelcontextprotocol/protocolVersion";
const INFO_META = "io.modelcontextprotocol/serverInfo";
const SERVER = { name: "mikan-story-mcp", version: "0.1.0" };
const CAPABILITIES = { tools: {} };
const CACHE_HINT = { ttlMs: 60_000, cacheScope: "private" };
const MAX_REQUEST_BYTES = 8_192;
const encoder = new TextEncoder();

type Id = string | number | null;

function rpcError(id: Id, code: number, message: string, status = 200, data?: unknown) {
  return Response.json({ jsonrpc: "2.0", id, error: { code, message, ...(data ? { data } : {}) } }, { status });
}

function rpcResult(id: Id, result: Record<string, unknown>, modern: boolean) {
  const metadata = modern ? { _meta: { [INFO_META]: SERVER }, resultType: "complete" } : {};
  return Response.json({ jsonrpc: "2.0", id, result: { ...result, ...metadata } }, {
    headers: { "Cache-Control": "no-store" },
  });
}

function toolResult(text: string, isError = false) {
  return { content: [{ type: "text", text }], ...(isError ? { isError } : {}) };
}

async function authorized(authorization: string | null, token: string | undefined): Promise<boolean> {
  if (!token || !authorization?.startsWith("Bearer ") || authorization.length > 4096 + "Bearer ".length) return false;
  const [actual, expected] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(authorization.slice(7))),
    crypto.subtle.digest("SHA-256", encoder.encode(token)),
  ]);
  const subtle = crypto.subtle as SubtleCrypto & { timingSafeEqual(a: ArrayBuffer, b: ArrayBuffer): boolean };
  return subtle.timingSafeEqual(actual, expected);
}

class OversizedRequest extends Error {}

async function readJson(request: Request): Promise<unknown> {
  if (Number(request.headers.get("Content-Length")) > MAX_REQUEST_BYTES) throw new OversizedRequest();
  const reader = request.body?.getReader();
  if (!reader) throw new SyntaxError("Empty body");
  const bytes = new Uint8Array(MAX_REQUEST_BYTES);
  let offset = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (offset + value.length > MAX_REQUEST_BYTES) {
        void reader.cancel().catch(() => undefined);
        throw new OversizedRequest();
      }
      bytes.set(value, offset);
      offset += value.length;
    }
  } finally {
    reader.releaseLock();
  }
  return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, offset)));
}

function acceptsMcp(request: Request): boolean {
  const types = request.headers.get("Accept")?.split(",").map(value => value.split(";")[0]?.trim().toLowerCase());
  return types?.includes("application/json") === true && types.includes("text/event-stream");
}

export async function handleStoryMcp(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  if (url.pathname !== "/mcp" || url.search) return new Response(null, { status: 404 });
  const origin = request.headers.get("Origin");
  if (origin !== null && origin !== url.origin) return new Response(null, { status: 403 });
  if (!await authorized(request.headers.get("Authorization"), env.MCP_AUTH_TOKEN)) {
    return new Response(null, { status: 401, headers: { "WWW-Authenticate": "Bearer" } });
  }
  if (request.method !== "POST") return new Response(null, { status: 405, headers: { Allow: "POST" } });
  if (!acceptsMcp(request)) return new Response(null, { status: 406 });
  if (request.headers.get("Content-Type")?.split(";")[0]?.trim().toLowerCase() !== "application/json") {
    return new Response(null, { status: 415 });
  }

  let body: unknown;
  try {
    body = await readJson(request);
  } catch (error) {
    if (error instanceof OversizedRequest) return new Response(null, { status: 413 });
    return rpcError(null, -32700, "Parse error", 400);
  }

  if (!isRecord(body) || body.jsonrpc !== "2.0" || typeof body.method !== "string") {
    return rpcError(null, -32600, "Invalid Request", 400);
  }
  const { id, method } = body;
  if (id !== undefined && typeof id !== "string" && !Number.isSafeInteger(id)) {
    return rpcError(null, -32600, "Invalid request identifier", 400);
  }

  const responseId = id === undefined ? null : id as Id;
  const params = body.params === undefined ? {} : body.params;
  if (!isRecord(params)) return rpcError(responseId, -32602, "Invalid params", 400);

  const version = request.headers.get("MCP-Protocol-Version");
  const declaredVersion = isRecord(params._meta) ? params._meta[VERSION_META] : undefined;
  const modern = version === MODERN;

  if (version && !SUPPORTED.includes(version)) {
    return rpcError(responseId, -32022, "Unsupported protocol version", 400, { supported: SUPPORTED, requested: version });
  }
  if (modern || declaredVersion !== undefined || method === "server/discover") {
    if (!modern || declaredVersion !== version || request.headers.get("Mcp-Method") !== method ||
        (method === "tools/call" && request.headers.get("Mcp-Name") !== params.name)) {
      return rpcError(responseId, -32020, "Header mismatch", 400);
    }
  } else if (!version && method !== "initialize") {
    return rpcError(responseId, -32600, "Missing MCP-Protocol-Version", 400);
  }

  if (id === undefined) {
    if (method === "notifications/cancelled" || (!modern && method === "notifications/initialized")) {
      return new Response(null, { status: 202 });
    }
    return new Response(null, { status: 400 });
  }

  switch (method) {
    case "initialize":
      if (modern) break;
      if (typeof params.protocolVersion !== "string" || !isRecord(params.clientInfo) || !isRecord(params.capabilities)) {
        return rpcError(responseId, -32602, "Invalid initialization parameters");
      }
      return rpcResult(responseId, { protocolVersion: LEGACY, capabilities: CAPABILITIES, serverInfo: SERVER }, false);
    case "server/discover":
      return rpcResult(responseId, { supportedVersions: SUPPORTED, capabilities: CAPABILITIES, ...CACHE_HINT }, true);
    case "ping":
      return rpcResult(responseId, {}, modern);
    case "tools/list":
      return rpcResult(responseId, { tools, ...(modern ? CACHE_HINT : {}) }, modern);
    case "tools/call": {
      const name = params.name;
      if (name !== "recall_story" && name !== "recall_style_examples") {
        return rpcError(responseId, -32602, "Unknown tool");
      }
      const args = parseSearchArguments(name, params.arguments);
      if (!args) return rpcError(responseId, -32602, "Invalid tool arguments");
      try {
        const rate = await env.STORY_RATE_LIMIT.limit({ key: "story-search" });
        if (!rate.success) return rpcResult(responseId, toolResult("检索暂时达到调用上限。", true), modern);
        const text = await recall(env, name, args, request.signal);
        return rpcResult(responseId, toolResult(text), modern);
      } catch {
        return rpcResult(responseId, toolResult("剧情检索暂时不可用。", true), modern);
      }
    }
  }
  return rpcError(responseId, -32601, "Method not found", modern ? 404 : 200);
}

export default { fetch: handleStoryMcp } satisfies ExportedHandler<Env>;

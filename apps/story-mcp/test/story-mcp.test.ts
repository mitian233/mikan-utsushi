import { describe, expect, it, vi } from "vitest";
import { handleStoryMcp, type Env } from "../src/index";

const model = "@cf/baai/bge-m3";
const endpoint = "https://story.example/mcp";
const token = "synthetic-fixture";
const legacy = "2025-11-25";
const modern = "2026-07-28";
const vector = Array<number>(1024).fill(0.01);

function fixture(matches: Array<{id: string; score: number; metadata?: Record<string, unknown>}> = []) {
  const run = vi.fn(async () => ({ data: [vector] }));
  const query = vi.fn(async () => ({ count: matches.length, matches }));
  const limit = vi.fn(async () => ({ success: true }));
  const env: Env = { MCP_AUTH_TOKEN: token, AI: { run }, STORY_INDEX: { query }, STORY_RATE_LIMIT: { limit } };
  return { env, run, query, limit };
}

function post(body: unknown, headers?: Record<string, string>, url = endpoint, signal?: AbortSignal) {
  return new Request(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/json, text/event-stream",
      "Content-Type": "application/json",
      "MCP-Protocol-Version": legacy,
      ...headers,
    },
    body: JSON.stringify(body),
    signal,
  });
}

function rpc(method: string, params: Record<string, unknown> = {}) {
  return { jsonrpc: "2.0", id: 7, method, params };
}

function tool(name = "recall_story", args: Record<string, unknown> = { query: "ひらがな" }) {
  return rpc("tools/call", { name, arguments: args });
}

function episode(id: string, score: number, episode_id: string, text: string, rinze_speaks?: boolean, has_choice?: boolean) {
  return { id, score, metadata: {
    kind: "episode", category: "rinze_card", episode_id, series_or_card: "架空卡片", chapter_title: "测试章节", chunk_idx: 0,
    text, rinze_speaks, has_choice,
  } };
}

describe("Story MCP in Workers", () => {
  it("exposes the legacy handshake, notifications, and discovery without running a search", async () => {
    const { env, run } = fixture();
    const init = await handleStoryMcp(post(rpc("initialize", {
      protocolVersion: legacy, capabilities: {}, clientInfo: { name: "fixture", version: "0.1" },
    }), {"MCP-Protocol-Version": ""}), env);
    expect(init.status).toBe(200);
    expect(init.headers.has("Mcp-Session-Id")).toBe(false);
    expect(await init.json()).toMatchObject({ id: 7, result: { protocolVersion: legacy, capabilities: { tools: {} } } });
    const notified = await handleStoryMcp(post({ jsonrpc: "2.0", method: "notifications/initialized" }), env);
    expect(notified.status).toBe(202);
    expect(await notified.text()).toBe("");
    const list = await handleStoryMcp(post(rpc("tools/list")), env);
    expect(await list.json()).toMatchObject({ result: { tools: [
      { name: "recall_story", inputSchema: { additionalProperties: false } },
      { name: "recall_style_examples", inputSchema: { additionalProperties: false } },
    ] } });
    for (const method of ["GET", "DELETE"]) {
      const request = new Request(endpoint, { method, headers: { Authorization: `Bearer ${token}` } });
      expect((await handleStoryMcp(request, env)).status).toBe(405);
    }
    expect(run).not.toHaveBeenCalled();
  });

  it("validates and responds to the stateless protocol discovery", async () => {
    const { env } = fixture();
    const params = { _meta: { "io.modelcontextprotocol/protocolVersion": modern, "io.modelcontextprotocol/clientCapabilities": {} } };
    const headers = { "MCP-Protocol-Version": modern, "Mcp-Method": "server/discover" };
    const discovery = await handleStoryMcp(post(rpc("server/discover", params), headers), env);
    expect(discovery.status).toBe(200);
    expect(await discovery.json()).toMatchObject({ result: {
      resultType: "complete",
      supportedVersions: [modern, legacy],
      capabilities: { tools: {} },
      cacheScope: "private",
      ttlMs: 60_000,
      _meta: { "io.modelcontextprotocol/serverInfo": { name: "mikan-story-mcp" } },
    } });
    const list = await handleStoryMcp(post(rpc("tools/list", params), { ...headers, "Mcp-Method": "tools/list" }), env);
    expect(await list.json()).toMatchObject({ result: { cacheScope: "private", ttlMs: 60_000, tools: expect.any(Array) } });
    const mismatch = await handleStoryMcp(post(rpc("server/discover", params), { ...headers, "Mcp-Method": "tools/list" }), env);
    expect(mismatch.status).toBe(400);
    const unknown = await handleStoryMcp(post(rpc("unknown", params), { ...headers, "Mcp-Method": "unknown" }), env);
    expect(unknown.status).toBe(404);
    expect(await unknown.json()).toMatchObject({ id: 7, error: { code: -32601 } });
  });

  it("rejects unauthenticated, untrusted origin, invalid, and oversized calls before any provider use", async () => {
    const { env, run, query, limit } = fixture();
    expect((await handleStoryMcp(post(tool(), { Authorization: "Bearer synthetic-invalid" }), env)).status).toBe(401);
    expect((await handleStoryMcp(post(tool(), { Origin: "https://evil.example" }), env)).status).toBe(403);
    expect((await handleStoryMcp(post(tool(), {}, endpoint + "?redirect=1"), env)).status).toBe(404);
    expect((await handleStoryMcp(post(tool("recall_style_examples", { query: "x".repeat(9_000) })), env)).status).toBe(413);
    const legacyError = await handleStoryMcp(post(tool("recall_story", { query: "主题", limit: 0, unexpected: "a" })), env);
    expect(await legacyError.json()).toMatchObject({ id: 7, error: { code: -32602 } });
    const unknown = await handleStoryMcp(post(tool("write_story")), env);
    expect(await unknown.json()).toMatchObject({ id: 7, error: { code: -32602 } });
    expect(run).not.toHaveBeenCalled();
    expect(query).not.toHaveBeenCalled();
    expect(limit).not.toHaveBeenCalled();
  });

  it("filters, deduplicates entries and prefers relevant direct involvement before returning bounded excerpts", async () => {
    const { env, run, query, limit } = fixture([
      episode("ep:a:0", .89, "ep-a", "架空朋友：一段旁白。", false),
      episode("ep:a:1", .88, "ep-a", "杜野凛世：重复附近的片段。", true, true),
      episode("ep:b:0", .8, "ep-b", "杜野凛世：另一段。", true),
      episode("ep:c:0", .1, "ep-c", "低分匹配，予以略去。"),
    ]);
    const response = await handleStoryMcp(post(tool("recall_story", { query: " 近况 ", category: "rinze_card", limit: 3 })), env);
    expect(limit).toHaveBeenCalledWith({ key: "story-search" });
    expect(run).toHaveBeenCalledWith(model, { text: ["近况"] });
    expect(query).toHaveBeenCalledWith(vector, { topK: 12, filter: { kind: "episode", category: "rinze_card" }, returnMetadata: "all" });
    const body = JSON.stringify(await response.json());
    expect(body).toContain("重复附近的片段");
    expect(body).toContain("另一段");
    expect(body).toContain("含剧情选项");
    expect(body).not.toContain("一段旁白");
    expect(body).not.toContain("低分匹配");
  });

  it("uses style interlocutor as a ranking preference and rejects exhausted quota before embedding", async () => {
    const metadata = { kind: "style", context: "合成场景", response: "合成回答" };
    const { env, query, limit, run } = fixture([
      { id: "st:1", score: .9, metadata: { ...metadata, interlocutor: "树里" } },
      { id: "st:2", score: .89, metadata: { ...metadata, response: "第二个合成回答", interlocutor: "夏叶" } },
    ]);
    const request = () => post(tool("recall_style_examples", { query: "打招呼", interlocutor: "夏叶", limit: 1 }));
    const hit = await handleStoryMcp(request(), env);
    expect(JSON.stringify(await hit.json())).toContain("第二个合成回答");
    expect(query).toHaveBeenCalledWith(vector, { topK: 12, filter: { kind: "style" }, returnMetadata: "all" });
    limit.mockResolvedValueOnce({ success: false });
    const exhausted = await handleStoryMcp(request(), env);
    expect(await exhausted.json()).toMatchObject({ result: { isError: true, content: [{ type: "text", text: "检索暂时达到调用上限。" }] } });
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("promotes direct short-title or text matches and drops low-confidence results", async () => {
    const { env } = fixture([
      episode("ep:a:0", .54, "ep-a", "合成片段只有相近话题。", true),
      episode("ep:b:0", .50, "ep-b", "合成片段明确提到陶艺。"),
      episode("ep:c:0", .42, "ep-c", "另一段低相关片段。", true),
    ]);
    const best = await handleStoryMcp(post(tool("recall_story", { query: "陶艺", limit: 1 })), env);
    expect(JSON.stringify(await best.json())).toContain("明确提到陶艺");
    const { env: irrelevant } = fixture([
      episode("ep:d:0", .42, "ep-d", "不相关的剧情。", true),
      { id: "st:1", score: .487, metadata: { kind: "style", context: "合成场景", response: "不相关的回答" } },
    ]);
    for (const name of ["recall_story", "recall_style_examples"]) {
      const miss = await handleStoryMcp(post(tool(name, { query: "房贷利息" })), irrelevant);
      expect(JSON.stringify(await miss.json())).toContain("没有找到足够相关的片段");
    }
  });

  it("returns an empty match and sanitizes provider errors", async () => {
    const { env, run, query } = fixture();
    const miss = await handleStoryMcp(post(tool()), env);
    expect(await miss.json()).toMatchObject({ result: { content: [{ type: "text", text: "没有找到足够相关的片段。" }] } });
    run.mockRejectedValueOnce(new Error("fake-private-provider-error"));
    const failed = await handleStoryMcp(post(tool()), env);
    const body = await failed.json();
    expect(body).toMatchObject({ result: { isError: true, content: [{ type: "text", text: "剧情检索暂时不可用。" }] } });
    expect(JSON.stringify(body)).not.toContain("fake-private-provider-error");
    expect(query).toHaveBeenCalledTimes(1);
  });
});

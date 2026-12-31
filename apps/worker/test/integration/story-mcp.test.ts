import { describe, expect, it } from "vitest";
import { env, runInDurableObject } from "cloudflare:test";
import { parseStoryMcpConfig, parseStoryArguments, STORY_TOOL_DEFINITIONS } from "../../src/agents/story-tools";
import { MemoryToolRuntime } from "../../src/agents/tool-runtime";
import { PiRuntime } from "../../src/agents/pi-runtime";
import { fixtureCall, fixtureCompletion, seedAttempt } from "./runtime-fixtures";
import { storyMcpFetch } from "../../src/agents/story-mcp-fetch";
import { createStoryMcpCaller } from "../../src/agents/story-mcp";
import type { GroupChatAgent } from "../../src/agents/group-chat-agent";
import { handleStoryMcp } from "../../../story-mcp/src/index";
import type { Env as StoryEnv } from "../../../story-mcp/src/index";

describe("Story MCP tool policy", () => {
  it("enables a fixed HTTPS endpoint only when both settings are valid", () => {
    const token = "test-only-token";
    expect(parseStoryMcpConfig(undefined, token)).toBeUndefined();
    expect(parseStoryMcpConfig("https://story.example.com/mcp", undefined)).toBeUndefined();
    for (const url of [
      "http://story.example.com/mcp", "https://user:pw@story.example.com/mcp",
      "https://story.example.com/mcp?token=secret", "https://story.example.com/mcp#other",
      "https://127.0.0.1/mcp", "https://localhost/mcp",
    ]) expect(parseStoryMcpConfig(url, token)).toBeUndefined();
    expect(parseStoryMcpConfig("https://story.example.com/mcp", "foo\r\nbar")).toBeUndefined();
    expect(parseStoryMcpConfig("https://story.example.com/mcp", token)).toEqual({
      url: "https://story.example.com/mcp", token,
    });
  });

  it("exposes only two read-only tools and rejects unexpected arguments", () => {
    expect(STORY_TOOL_DEFINITIONS.map(tool => tool.function.name)).toEqual(["recall_story", "recall_style_examples"]);
    expect(parseStoryArguments("recall_story", { query: "  排练  ", limit: 2 })).toEqual({ query: "排练", limit: 2 });
    expect(parseStoryArguments("recall_style_examples", { query: "排练", interlocutor: "树里" })).toEqual({ query: "排练", interlocutor: "树里" });
    expect(parseStoryArguments("recall_story", { query: "a", limit: 6 })).toBeUndefined();
    expect(parseStoryArguments("recall_story", { query: "a", headers: {} })).toBeUndefined();
    expect(parseStoryArguments("recall_style_examples", { query: "a", limit: 4 })).toBeUndefined();
    expect(parseStoryArguments("recall_story", { query: " ".repeat(10) })).toBeUndefined();
  });
});

it("attaches the secret only at the configured endpoint, rejects redirects and caps response size", async () => {
  const config = { url: "https://story.example.com/mcp", token: "test-only-token" };
  let calls = 0;
  const guarded = storyMcpFetch(config, new AbortController().signal, async (_url, init) => {
    expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer test-only-token");
    expect(init?.redirect).toBe("manual");
    return ++calls === 1
      ? new Response(null, { status: 302, headers: { location: "https://other.example.com" } })
      : Response.json({ text: "x".repeat(65_537) });
  });
  await expect(guarded("https://other.example.com/mcp")).rejects.toThrow();
  expect(calls).toBe(0);
  await expect(guarded(config.url)).rejects.toThrow();
  await expect((await guarded(config.url)).text()).rejects.toThrow();
  expect(calls).toBe(2);
});

it("talks to the Story Worker without registering a durable MCP connection", async () => {
  const ns = env.GROUP_CHAT_AGENT as DurableObjectNamespace<GroupChatAgent>;
  const stub = ns.get(ns.idFromName("qq:group:story-transport"));
  await runInDurableObject(stub, async instance => {
    const token = "ephemeral-story-fixture";
    const url = "https://story.example.com/mcp";
    const requests: string[] = [];
    const fake = {
      MCP_AUTH_TOKEN: token,
      AI: { run: async () => ({ data: [Array(1024).fill(0.1)] }) },
      STORY_INDEX: { query: async () => ({ matches: [] }) },
      STORY_RATE_LIMIT: { limit: async () => ({ success: true }) },
    } as unknown as StoryEnv;
    const call = createStoryMcpCaller({ url, token }, async (target, init) => {
      expect(String(target)).toBe(url);
      const request = new Request(target, init);
      expect(request.headers.get("authorization")).toBe(`Bearer ${token}`);
      expect(JSON.stringify(instance.mcp.listServers())).not.toContain(token);
      if (request.method === "POST") requests.push((await request.clone().json<{method:string}>()).method);
      return handleStoryMcp(request, fake);
    });
    expect(typeof await call("recall_story", { query: "排练" }, AbortSignal.timeout(4000))).toBe("string");
    expect(requests).toContain("tools/list");
    expect(requests).toContain("tools/call");
    expect(instance.mcp.listServers()).toHaveLength(0);
  });
});

it.each(["group", "c2c"] as const)("exposes the configured read-only tool in %s and recovers from service failure", async chatKind => {
  const ns = env.GROUP_CHAT_AGENT as DurableObjectNamespace;
  const stub = ns.get(ns.idFromName(`qq:${chatKind}:story-test`));
  await runInDurableObject(stub, async (_instance, state) => {
    const { attempt } = seedAttempt(state.storage, { chatKind, chatId: "story-test" });
    let requests = 0;
    const runtime = new MemoryToolRuntime(state.storage.sql, {
      transactionSync: fn => state.storage.transactionSync(fn),
      storyMcp: async (name, args) => {
        expect(name).toBe("recall_story");
        expect(args).toEqual({ query: "排练" });
        throw new Error("synthetic upstream credential");
      },
    });
    const host = await PiRuntime.open(state.storage, {
      model: "fixture",
      identity: { chatKind, chatId: "story-test" },
      runtime,
      client: { complete: async input => {
        expect(input.tools?.map(tool => tool.function.name)).toContain("recall_story");
        if (++requests === 1) return fixtureCompletion([fixtureCall("recall_story", { query: "排练" })]);
        expect(JSON.stringify(input.messages)).toContain("story_unavailable");
        expect(JSON.stringify(input.messages)).not.toContain("synthetic upstream credential");
        return fixtureCompletion([fixtureCall("finish_turn", {})]);
      } },
    });
    try {
      expect(await host.runAttempt(attempt)).toMatchObject({ termination: "silent" });
      expect(state.storage.sql.exec("SELECT status FROM qq_tool_audit WHERE name='recall_story'").toArray()).toEqual([{ status: "failed" }]);
    } finally {
      await host.close();
    }
  });
});

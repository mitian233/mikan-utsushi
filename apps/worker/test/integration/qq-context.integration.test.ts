import { env, reset, runInDurableObject } from "cloudflare:test";
import { afterEach, expect, it } from "vitest";
import type { PiCompletionInput, PiCompletionClient } from "@mikan-utsushi/model-provider";
import { normalizeQQMessage, QQBotClient } from "@mikan-utsushi/qqbot";
import type { GroupChatAgent } from "../../src/agents/group-chat-agent";
import { PiRuntime } from "../../src/agents/pi-runtime";
import { MemoryToolRuntime } from "../../src/agents/tool-runtime";
import { RUNTIME_PROTOCOL } from "../../src/prompts";
import { fixtureCall, fixtureCompletion, fixtureConfig, seedAttempt } from "./runtime-fixtures";

afterEach(async () => { await reset(); });

it("explains optional discovery without changing the visible reply tool", () => {
  expect(RUNTIME_PROTOCOL).toContain("qq_context");
  expect(RUNTIME_PROTOCOL).toContain("send_message");
});

function inChat(kind: "group" | "c2c", test: (state: DurableObjectState, agent: GroupChatAgent) => Promise<void>) {
  const ns = env.GROUP_CHAT_AGENT as DurableObjectNamespace;
  return runInDurableObject(ns.get(ns.idFromName(`qq:${kind}:fixture`)), async (instance, state) =>
    test(state, instance as GroupChatAgent));
}

function toolsFor(input: PiCompletionInput) {
  const tools = input.tools.filter(tool => tool.function.name === "qq_context");
  expect(tools).toHaveLength(1);
  return tools[0]!.function.parameters;
}

function resultFor(input: PiCompletionInput, id: string) {
  const result = input.messages.find(m => m.role === "tool" && m.tool_call_id === id);
  return JSON.parse(String(result?.content));
}

it.each(["group", "c2c"] as const)("exposes one scoped tool and continues after a %s lookup", async kind => {
  await inChat(kind, async state => {
    const { attempt } = seedAttempt(state.storage, { chatKind: kind });
    const sql = state.storage.sql, inputs: PiCompletionInput[] = [], requests: string[] = [];
    const action = kind === "group" ? "group_info" : "user_info";
    const data = kind === "group" ? { group_name: "TEST-RESULT" } : { username: "TEST-RESULT" };
    const qqClient = new QQBotClient({
      appId: "synthetic", appSecret: "synthetic", apiBase: "https://api.fixture.test", tokenUrl: "https://auth.fixture.test",
      fetchFn: async (url, init) => {
        requests.push(`${init?.method} ${url}`);
        return Response.json(requests.length === 1 ? { access_token: "test-token", expires_in: 3600 } : data);
      },
    });
    const host = await PiRuntime.open(state.storage, {
      model: "fixture", identity: { chatKind: kind, chatId: "fixture" },
      runtime: new MemoryToolRuntime(sql, { qqClient, transactionSync: fn => state.storage.transactionSync(fn) }),
      client: { complete: async input => {
        inputs.push(structuredClone(input));
        if (kind === "group" && inputs.length === 1) return fixtureCompletion([fixtureCall("qq_context", {}, "list")]);
        if (inputs.length === (kind === "group" ? 2 : 1)) return fixtureCompletion([fixtureCall("qq_context", { action }, "read")]);
        return fixtureCompletion([fixtureCall("finish_turn", {})]);
      } },
    });
    try {
      expect(await host.runAttempt(attempt)).toEqual({ hasSent: false, termination: "silent" });
      const schema = JSON.stringify(toolsFor(inputs[0]!));
      expect(schema).toContain(action);
      expect(schema).toContain("message_details");
      expect(schema).not.toContain(kind === "group" ? "user_info" : "group_info");
      expect(schema).not.toContain("group_join_requests");
      if (kind === "group") {
        expect(resultFor(inputs[1]!, "list")).toMatchObject({
          scope: "group", actions: { group_info: expect.any(String), group_announcements: expect.any(String) },
        });
      }
      expect(resultFor(inputs.at(-1)!, "read")).toMatchObject({ scope: kind, action, data, trust: "untrusted_qq_content" });
      expect(requests).toEqual(["POST https://auth.fixture.test", `GET https://api.fixture.test/v2/${kind === "group" ? "groups" : "users"}/fixture/info`]);
      const audit = sql.exec("SELECT * FROM qq_tool_audit WHERE name='qq_context'").toArray();
      expect(audit).toHaveLength(kind === "group" ? 2 : 1);
      expect(audit.every(row => row.status === "completed")).toBe(true);
      expect(JSON.stringify(audit)).not.toMatch(/TEST-RESULT|test-token/);
      expect(sql.exec("SELECT action FROM qq_deliveries WHERE action='send'").toArray()).toEqual([]);
    } finally { await host.close(); }
  });
});

it.each(["group", "c2c"] as const)("blocks forged inputs and out-of-scope actions before any %s request", async kind => {
  await inChat(kind, async state => {
    const { context } = seedAttempt(state.storage, { chatKind: kind });
    let requests = 0;
    const runtime = new MemoryToolRuntime(state.storage.sql, { qqClient: {
      sendText: async () => { throw new Error("must not send"); },
      query: async () => { requests++; return {}; },
    } });
    const call = async (args: Record<string, unknown>) =>
      JSON.parse((await runtime.execute(fixtureCall("qq_context", args), context)).content);
    const menu = await call({ action: "list" });
    expect(menu.scope).toBe(kind);
    expect(await call({ action: "recent_events" })).toMatchObject({ data: { coverage: "received_only", events: [] } });
    expect(Object.keys(menu.actions).sort()).toEqual(kind === "group"
      ? ["bot_state", "group_announcements", "group_info", "group_member", "group_members", "group_state", "message_details", "recent_events"]
      : ["message_details", "recent_events", "user_info"]);
    const action = kind === "group" ? "group_info" : "user_info";
    for (const args of [
      { action: kind === "group" ? "user_info" : "group_info" }, { action, scope: kind },
      { action, group_openid: "other" }, { action, user_openid: "other" }, { action, targetId: "other" },
      { action, member_openid: "other" }, { action, cursor: "arbitrary" }, { action: "group_mute_status" },
      { action: "group_blacklist" }, { action: "group_join_requests" }, { action: "send_message" },
      { action: "set_join_reminders", enabled: true }, { action, enabled: true },
      { action: "group_members", cursor: "x".repeat(1025) }, { action: "group_member", member_openid: ".." },
      { action: "message_details", message_index: 0 }, { action: "constructor" }, { action: null }, { action: 1 },
    ]) expect(await call(args)).toHaveProperty("error");
    const forged = await runtime.execute(fixtureCall("qq_context", { action }), { ...context, chatId: "other" });
    expect(JSON.parse(forged.content)).toHaveProperty("error");
    expect(requests).toBe(0);
  });
});

it.each([true, false])("handles a group mention quoting an unseen image with vision=%s", async visionEnabled => {
  await inChat("group", async (state, instance) => {
    const inputs: PiCompletionInput[] = [];
    Object.assign(instance, {
      schedule: async () => ({ id: "controlled" }),
      getRuntimeConfig: () => ({ ...fixtureConfig, visionEnabled }),
      createToolRuntime: () => new MemoryToolRuntime(state.storage.sql, {
        transactionSync: fn => state.storage.transactionSync(fn),
      }),
      createModelClient: (): PiCompletionClient => ({ complete: async input => {
        inputs.push(structuredClone(input));
        if (!input.tools.length) return fixtureCompletion([], "quoted star");
        return fixtureCompletion([fixtureCall("finish_turn", {})]);
      } }),
    });
    const url = "https://example.test/unseen.jpg?rkey=fixture";
    const message = normalizeQQMessage({ op: 0, t: "GROUP_AT_MESSAGE_CREATE", d: {
      id: "mention", group_openid: "fixture", author: { member_openid: "speaker" },
      content: "look", message_type: 103,
      msg_elements: [{ attachments: [{ content_type: "image/jpeg", url }] }],
    } });
    await instance.receiveMessage(message!);
    await instance.flushPending();
    await instance.runTurn({ turnId: "1" });
    const prompt = JSON.stringify(inputs[0]!.messages);
    expect(inputs).toHaveLength(visionEnabled ? 2 : 1);
    expect(inputs[0]!.tools.length).toBeGreaterThan(0);
    if (visionEnabled) {
      expect(inputs[1]!.tools).toEqual([]);
      expect(JSON.stringify(inputs[1]!.messages)).toContain(url);
    }
    expect(prompt).not.toContain("quoted star");
    expect(prompt).toContain("[引用消息] look");
    expect(prompt.includes(url)).toBe(visionEnabled);
    expect(prompt.includes("image_url")).toBe(visionEnabled);
    expect(state.storage.sql.exec("SELECT images_json FROM qq_messages WHERE id=1").one().images_json).not.toContain("rkey=");
  });
});

it("makes an attached quote discoverable without preloading its content or requiring extra events", async () => {
  await inChat("c2c", async (state, instance) => {
    const agent = instance as unknown as Omit<GroupChatAgent, never> & {
      getRuntimeConfig(): typeof fixtureConfig;
      createModelClient(): PiCompletionClient;
      createToolRuntime(): MemoryToolRuntime;
    };
    agent.schedule = async () => ({ id: "controlled" } as never);
    agent.getRuntimeConfig = () => fixtureConfig;
    const sql = state.storage.sql, inputs: PiCompletionInput[] = [], sent: string[] = [];
    agent.createToolRuntime = () => new MemoryToolRuntime(sql, {
      transactionSync: fn => state.storage.transactionSync(fn),
      qqClient: { sendText: async (_target, content) => { sent.push(content); return { outcome: "sent" }; } },
    });
    agent.createModelClient = () => ({ complete: async input => {
      inputs.push(structuredClone(input));
      if (inputs.length === 1) return fixtureCompletion([fixtureCall("qq_context", { action: "message_details" }, "details")]);
      if (inputs.length === 2) return fixtureCompletion([fixtureCall("send_message", { content: "reply" })]);
      return fixtureCompletion([fixtureCall("finish_turn", {})]);
    } });
    const message = normalizeQQMessage({ op: 0, t: "C2C_MESSAGE_CREATE", d: {
      id: "msg", author: { user_openid: "fixture" }, content: "sample", message_type: 103,
      msg_elements: [{ message_type: 0, content: "QUOTE-MARKER" }],
    } });
    await agent.receiveMessage(message!);
    await agent.flushPending();
    await agent.runTurn({ turnId: "1" });
    expect(inputs[0]!.messages.at(-2)!.content).toContain("[引用消息]");
    expect(JSON.stringify(inputs[0])).not.toContain("QUOTE-MARKER");
    expect(resultFor(inputs[1]!, "details")).toMatchObject({ scope: "c2c", data: { msg_elements: [{ content: "QUOTE-MARKER" }] } });
    expect(sent).toEqual(["reply"]);
    const history = sql.exec("SELECT text,qq_details_json FROM qq_messages ORDER BY id").toArray();
    expect(history).toEqual([{ text: "sample", qq_details_json: null }, { text: "reply", qq_details_json: null }]);
  });
});

it("binds all group queries to the current group, accepts pagination and handles QQ denials", async () => {
  await inChat("group", async state => {
    const { context } = seedAttempt(state.storage);
    const requests: unknown[] = [];
    const runtime = new MemoryToolRuntime(state.storage.sql, { qqClient: {
      sendText: async () => { throw new Error("must not send"); },
      query: async (request, signal) => {
        expect(signal).toBe(context.signal);
        requests.push(request);
        if (request.action === "group_members") return { error: "qq_access_denied", code: 11253 };
        if (request.action === "bot_state") throw new Error("SENSITIVE-ERROR");
        return { sample: true };
      },
    } });
    const call = async (args: Record<string, unknown>) =>
      JSON.parse((await runtime.execute(fixtureCall("qq_context", args), context)).content);
    expect(await call({ action: "group_members", cursor: "next" })).toMatchObject({ error: "qq_access_denied", code: 11253 });
    expect(await call({ action: "group_member" })).toHaveProperty("data");
    expect(await call({ action: "group_member", member_openid: "other" })).toHaveProperty("data");
    expect(await call({ action: "group_announcements", cursor: "page" })).toHaveProperty("data");
    const failure = await call({ action: "bot_state" });
    expect(failure).toHaveProperty("error");
    expect(JSON.stringify(failure)).not.toContain("SENSITIVE-ERROR");
    expect(requests).toEqual([
      { scope: "group", targetId: "fixture", action: "group_members", cursor: "next" },
      { scope: "group", targetId: "fixture", action: "group_member", memberId: "member" },
      { scope: "group", targetId: "fixture", action: "group_member", memberId: "other" },
      { scope: "group", targetId: "fixture", action: "group_announcements", cursor: "page" },
      { scope: "group", targetId: "fixture", action: "bot_state" },
    ]);
  });
});

it.each(["admin", "owner", "mixed"] as const)("only offers management queries to a verified %s batch and scopes details to that batch", async role => {
  await inChat("group", async (state, instance) => {
    const agent = instance as unknown as Omit<GroupChatAgent, never> & {
      getRuntimeConfig(): typeof fixtureConfig;
      createModelClient(): PiCompletionClient;
      createToolRuntime(): MemoryToolRuntime;
    };
    const inputs: PiCompletionInput[] = [], requests: string[] = [];
    const sql = state.storage.sql;
    agent.schedule = async () => ({ id: "controlled" } as never);
    agent.getRuntimeConfig = () => fixtureConfig;
    agent.createModelClient = () => ({ complete: async (input: PiCompletionInput) => {
      inputs.push(structuredClone(input));
      if (inputs.length === 1) return fixtureCompletion([
        fixtureCall("qq_context", {}, "list"),
        fixtureCall("qq_context", { action: "message_details", message_index: 1 }, "first"),
        fixtureCall("qq_context", { action: "message_details" }, "latest"),
      ]);
      if (inputs.length === 2) return fixtureCompletion([fixtureCall("qq_context", { action: "group_join_requests" }, "admin")]);
      return fixtureCompletion([fixtureCall("finish_turn", {})]);
    } });
    agent.createToolRuntime = () => new MemoryToolRuntime(sql, {
      transactionSync: fn => state.storage.transactionSync(fn),
      qqClient: {
        sendText: async () => { throw new Error("must not send"); },
        query: async request => { requests.push(request.action); return { count: 2 }; },
      },
    });
    for (const n of [1, 2]) {
      const other = role === "mixed" && n === 2;
      const message = normalizeQQMessage({ op: 0, t: "GROUP_MESSAGE_CREATE", d: {
        id: `msg-${n}`, group_openid: "fixture", content: "sample", author: {
          member_openid: other ? "second" : "member", member_nickname: `name-${n}`,
          member_role: other ? "member" : role === "mixed" ? "admin" : role,
        }, message_scene: { ext: ["auth_token=HIDDEN"] },
      } });
      await agent.receiveMessage(message!);
    }
    await agent.flushPending();
    await agent.runTurn({ turnId: "1" });
    const menu = resultFor(inputs[1]!, "list");
    const schema = JSON.stringify(toolsFor(inputs[0]!));
    for (const action of ["group_join_requests", "group_mute_status", "group_blacklist", "set_join_reminders"]) {
      expect(Object.hasOwn(menu.actions, action)).toBe(role !== "mixed");
      expect(schema.includes(action)).toBe(role !== "mixed");
    }
    expect(requests).toEqual(role === "mixed" ? [] : ["group_join_requests"]);
    expect(resultFor(inputs[1]!, "first")).toMatchObject({ data: { message_index: 1, author: { member_nickname: "name-1" } } });
    expect(resultFor(inputs[1]!, "latest")).toMatchObject({ data: { message_index: 2, author: { member_nickname: "name-2" } } });
    expect(JSON.stringify(inputs)).not.toContain("HIDDEN");
    expect(JSON.stringify(sql.exec("SELECT * FROM qq_tool_audit").toArray())).not.toContain("name-1");
  });
});

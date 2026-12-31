import { env, reset, runInDurableObject } from "cloudflare:test";
import { afterEach, expect, it } from "vitest";
import type { PiCompletionClient, PiCompletionInput } from "@mikan-utsushi/model-provider";
import type { QQContextEvent } from "@mikan-utsushi/qqbot";
import type { GroupChatAgent } from "../../src/agents/group-chat-agent";
import { initializeSchema } from "../../src/agents/schema";
import { remindersEnabled } from "../../src/agents/join-reminders";
import { MemoryToolRuntime } from "../../src/agents/tool-runtime";
import { fixtureCall, fixtureCompletion, fixtureConfig, fixtureMessage } from "./runtime-fixtures";

afterEach(async () => { await reset(); });

type TestAgent = Omit<GroupChatAgent, never> & {
  getRuntimeConfig(): typeof fixtureConfig;
  createModelClient(): PiCompletionClient;
  createToolRuntime(): MemoryToolRuntime;
};

const join = (id: string): QQContextEvent => ({
  chatKind: "group", chatId: "fixture", eventId: id,
  summary: { type: "GROUP_JOIN_REQUEST", timestamp: Date.now(), apply_source: "self_apply", auto_approved: false },
});
const proactive = (value: boolean, timestamp: number) => ({
  ...join(`permission-${timestamp}`),
  summary: { type: "GROUP_BOT_PROACTIVE_MSG_CHANGE", timestamp, allow_proactive_msg: value },
});

async function inGroup(test: (ctx: {
  agent: TestAgent; sql: SqlStorage; storage: DurableObjectStorage; inputs: PiCompletionInput[]; sends: string[];
  set: (enabled: boolean, role?: "member" | "owner" | "admin", text?: string) => Promise<void>;
  respond: (fn: () => ReturnType<typeof fixtureCompletion> | Promise<ReturnType<typeof fixtureCompletion>>) => void;
}) => Promise<void>) {
  const ns = env.GROUP_CHAT_AGENT as DurableObjectNamespace;
  await runInDurableObject(ns.get(ns.idFromName("qq:group:fixture")), async (instance, state) => {
    const agent = instance as TestAgent, sql = state.storage.sql;
    const inputs: PiCompletionInput[] = [], sends: string[] = [];
    const finish = () => fixtureCompletion([fixtureCall("finish_turn", {})]);
    let answer: () => ReturnType<typeof fixtureCompletion> | Promise<ReturnType<typeof fixtureCompletion>> = finish;
    agent.schedule = async () => ({ id: "controlled" } as never);
    agent.getRuntimeConfig = () => fixtureConfig;
    agent.createModelClient = () => ({ complete: async input => {
      inputs.push(structuredClone(input));
      return answer();
    } });
    agent.createToolRuntime = () => new MemoryToolRuntime(sql, {
      transactionSync: fn => state.storage.transactionSync(fn),
      qqClient: { sendText: async (target, content) => {
        expect(target).toEqual({ scope: "group", targetId: "fixture", sequence: 1 });
        sends.push(content);
        return { outcome: "sent" };
      } },
    });
    let n = 0;
    const set = async (enabled: boolean, role: "member" | "owner" | "admin" = "admin",
      text = enabled ? "帮我开启入群申请提醒" : "关闭入群申请广播") => {
      let calls = 0;
      answer = () => calls++ === 0 ? fixtureCompletion([fixtureCall("qq_context", {
        action: "set_join_reminders", enabled,
      })]) : finish();
      await agent.receiveMessage({ ...fixtureMessage(`admin-${++n}`), text, requiresReply: true, qqDetails: { author: { member_role: role } } });
      await agent.flushPending();
      await agent.runTurn({ turnId: "1" });
      answer = finish;
    };
    await test({ agent, sql, storage: state.storage, inputs, sends, set, respond: fn => { answer = fn; } });
  });
}

it("defaults off and refuses changes from members, questions or contrary requests", async () => {
  await inGroup(async ({ agent, inputs, sql, set }) => {
    await agent.receiveContextEvent(join("off"));
    expect(sql.exec("SELECT * FROM qq_turns").toArray()).toEqual([]);
    await set(true, "member");
    await set(true, "admin", "这个群里有几个人？");
    await set(true, "admin", "入群申请提醒开启了吗？");
    await set(true, "admin", "查看入群申请提醒");
    await set(true, "owner", "关闭入群申请提醒");
    await set(true, "admin", "别人说「开启入群申请提醒」，这是什么功能？");
    inputs.length = 0;
    await agent.receiveContextEvent(join("still-off"));
    await agent.runTurn({ turnId: "3" });
    expect(inputs).toEqual([]);
    expect(sql.exec("SELECT COUNT(*) n FROM qq_turns").toArray()[0]!.n).toBe(6);
  });
});

it("distinguishes polite change requests from questions about settings or instructions", async () => {
  await inGroup(async ({ set, sql }) => {
    await set(true, "owner", "能帮我开启入群申请提醒吗？");
    expect(remindersEnabled(sql)).toBe(true);
    await set(false, "owner", "能告诉我怎么关闭入群申请提醒吗？");
    expect(remindersEnabled(sql)).toBe(true);
    await set(false, "owner", "你帮我关闭入群申请提醒了吗？");
    expect(remindersEnabled(sql)).toBe(true);
    await set(false, "admin", "可以帮忙把入群申请的群内广播关掉吗？");
    expect(remindersEnabled(sql)).toBe(false);
    await set(true, "admin", "如果开启入群申请提醒，会发生什么？");
    expect(remindersEnabled(sql)).toBe(false);
    await set(true, "admin", "如果有人申请入群，就在群里说一声");
    expect(remindersEnabled(sql)).toBe(true);
  });
});

it("limits reminder runs to announcements even when the model tries using another tool", async () => {
  await inGroup(async ({ agent, inputs, set, sql, respond }) => {
    await set(true, "owner", "以后有人申请加群就通知我一下");
    inputs.length = 0;
    await agent.receiveContextEvent(join("attempt-tool"));
    respond(() => fixtureCompletion([inputs.length === 1
      ? fixtureCall("memory_write", { scope: "group", content: "should be blocked" })
      : fixtureCall("finish_turn", {})]));
    await agent.runTurn({ turnId: "2" });
    expect(inputs).toHaveLength(2);
    expect(sql.exec("SELECT * FROM qq_memories").toArray()).toEqual([]);
  });
});

it("persists an admin opt-in, lets the model send or stay silent once per application, and honors opt-out", async () => {
  await inGroup(async ({ agent, storage, inputs, sends, sql, set, respond }) => {
    await set(true, "owner");
    expect(JSON.stringify(inputs[1]!.messages)).toContain("join_reminders_enabled");
    initializeSchema(storage);
    inputs.length = 0;
    await agent.receiveContextEvent(join("apply-1"));
    await agent.receiveContextEvent(join("apply-1"));
    let count = 0;
    respond(() => fixtureCompletion([count++ === 0 ? fixtureCall("send_message", { content: "管理员请留意新的申请。" }) : fixtureCall("finish_turn", {})]));
    await agent.runTurn({ turnId: "2" });
    expect(sends).toEqual(["管理员请留意新的申请。"]);
    expect(inputs[0]!.tools.map(t => t.function.name).sort()).toEqual(["finish_turn", "send_message"]);
    expect(JSON.stringify(inputs[0]!.messages)).toContain("入群申请");
    expect(JSON.stringify(inputs[0]!.messages)).not.toMatch(/apply-1|帮我开启入群申请提醒/);
    expect(sql.exec("SELECT direction FROM qq_messages WHERE turn_id=2").toArray()).toEqual([{ direction: "outbound" }]);
    inputs.length = 0;
    await agent.receiveContextEvent(join("apply-2"));
    await agent.runTurn({ turnId: "3" });
    expect(inputs).toHaveLength(1);
    expect(sql.exec("SELECT termination FROM qq_turns ORDER BY id").toArray().map(row => row.termination)).toEqual(["silent","sent","silent"]);
    await set(false);
    inputs.length = 0;
    await agent.receiveContextEvent(join("apply-3"));
    await agent.runTurn({ turnId: "5" });
    expect(inputs).toHaveLength(0);
    expect(sends).toHaveLength(1);
  });
});

it("suspends when QQ disallows proactive messages, even mid-generation, and never replays skipped requests", async () => {
  await inGroup(async ({ agent, inputs, sends, set, respond, sql }) => {
    await set(true);
    inputs.length = 0;
    await agent.receiveContextEvent(proactive(false, 10));
    await agent.receiveContextEvent(join("paused"));
    await agent.receiveContextEvent(proactive(true, 20));
    await agent.receiveContextEvent(join("paused"));
    await agent.runTurn({ turnId: "2" });
    expect(inputs).toHaveLength(0);
    await agent.receiveContextEvent(join("new"));
    respond(async () => {
      await agent.receiveContextEvent(proactive(false, 30));
      return fixtureCompletion([fixtureCall("send_message", { content: "blocked" })]);
    });
    await agent.runTurn({ turnId: "2" });
    expect(inputs).toHaveLength(1);
    expect(sends).toEqual([]);
    expect(sql.exec("SELECT termination FROM qq_turns WHERE id=2").toArray()).toEqual([{ termination: "silent" }]);
  });
});

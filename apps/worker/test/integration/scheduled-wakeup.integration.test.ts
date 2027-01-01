import { env, reset, runInDurableObject } from "cloudflare:test";
import { afterEach, expect, it, vi } from "vitest";
import type { PiCompletionClient, PiCompletionInput } from "@mikan-utsushi/model-provider";
import { QQBotClient, type QQMessageTarget } from "@mikan-utsushi/qqbot";
import type { GroupChatAgent } from "../../src/agents/group-chat-agent";
import { fixtureCall, fixtureCompletion, fixtureConfig, fixtureMessage } from "./runtime-fixtures";

afterEach(async () => {
  vi.restoreAllMocks();
  await reset();
});

type TestAgent = Omit<GroupChatAgent, never> & {
  getRuntimeConfig(): typeof fixtureConfig;
  createModelClient(): PiCompletionClient;
};

const trigger = "出游讨论：请大家选路线";
const reminder = "周末的路线大家决定了吗？";
const send = () => fixtureCompletion([fixtureCall("send_message", { content: reminder })]);
const finish = () => fixtureCompletion([fixtureCall("finish_turn", {})]);
type Respond = () => ReturnType<typeof fixtureCompletion> | Promise<ReturnType<typeof fixtureCompletion>>;

async function inGroup(check: (ctx: {
  agent: TestAgent;
  sql: SqlStorage;
  inputs: PiCompletionInput[];
  sends: { target: QQMessageTarget; content: string }[];
  talk: (text: string, action?: ReturnType<typeof fixtureCall>) => Promise<void>;
  permission: (allowed: boolean) => Promise<void>;
  fire: (respond: Respond) => Promise<void>;
}) => Promise<void>) {
  const ns = env.GROUP_CHAT_AGENT as DurableObjectNamespace;
  await runInDurableObject(ns.get(ns.idFromName("qq:group:fixture")), async (instance, state) => {
    const agent = instance as TestAgent, sql = state.storage.sql;
    const inputs: PiCompletionInput[] = [];
    const sends: { target: QQMessageTarget; content: string }[] = [];
    vi.spyOn(QQBotClient.prototype, "sendText").mockImplementation(async (target, content, _signal, beforeDispatch) => {
      if (beforeDispatch && !beforeDispatch()) return { outcome: "failed", status: 0 };
      sends.push({ target, content });
      return { outcome: "sent" };
    });
    let respond: Respond = finish;
    agent.getRuntimeConfig = () => fixtureConfig;
    agent.createModelClient = () => ({ complete: async input => {
      inputs.push(structuredClone(input));
      return respond();
    } });
    let n = 0;
    const talk = async (text: string, action?: ReturnType<typeof fixtureCall>) => {
      inputs.length = 0;
      respond = () => action && inputs.length === 1 ? fixtureCompletion([action]) : finish();
      await agent.receiveMessage({
        ...fixtureMessage(`chat-${++n}`), text, requiresReply: true, qqDetails: { author: { member_role: "member" } },
      });
      await agent.flushPending();
      await agent.runTurn({ turnId: String(n) });
    };
    let timestamp = 0;
    const permission = (allowed: boolean) => agent.receiveContextEvent({
      chatKind: "group", chatId: "fixture", eventId: `permission-${++timestamp}`,
      summary: { type: "GROUP_BOT_PROACTIVE_MSG_CHANGE", timestamp, allow_proactive_msg: allowed },
    });
    await permission(true);
    const time = new Date(Date.now() + 86_400_000).toISOString();
    await talk("明天晚上八点提醒大家讨论周末出游计划", fixtureCall("schedule_wakeup", { time, trigger, repeat: "once" }));
    expect(inputs[0]!.tools.map(t => t.function.name)).toEqual(expect.arrayContaining([
      "schedule_wakeup", "list_wakeups", "cancel_wakeup",
    ]));
    const scheduled = (await agent.listSchedules()).filter(s => s.callback === "wakeScheduled");
    expect(scheduled).toHaveLength(1);
    expect(Math.abs(scheduled[0]!.time * 1000 - Date.parse(time))).toBeLessThan(1000);
    inputs.length = 0;
    const fire = async (next: Respond) => {
      inputs.length = 0;
      respond = next;
      sql.exec("UPDATE qq_wakeups SET next_at=?", Date.now() - 1_000);
      await agent.wakeScheduled();
      await agent.runTurn({ turnId: "1" });
    };
    await check({ agent, sql, inputs, sends, talk, permission, fire });
  });
}

it("wakes once with fresh group context and sends an unthreaded message to the same group", async () => {
  await inGroup(async ({ agent, sql, inputs, sends, talk, fire }) => {
    await agent.wakeScheduled();
    await agent.runTurn({ turnId: "1" });
    expect(inputs).toHaveLength(0);
    await talk("我们刚决定改去山里看日出");
    sql.exec(`INSERT INTO qq_memories VALUES
      ('g','group','','集合地点在北门',NULL,1,1),
      ('u','user','member','仅限个人的备忘',NULL,1,1)`);
    await fire(send);
    expect(inputs).toHaveLength(1);
    const request = inputs[0]!;
    const messages = JSON.stringify(request.messages);
    expect(messages.match(/【当前时间 \d{4}-/g)).toHaveLength(1);
    expect(messages.match(/【计划时间 \d{4}-/g)).toHaveLength(1);
    expect(/【发言时间 \d{4}-[^】]+】 我们刚决定改去山里看日出/.test(messages)).toBe(true);
    expect(messages).toContain(trigger);
    expect(messages).toContain("我们刚决定改去山里看日出");
    expect(messages).toContain("集合地点在北门");
    expect(messages).not.toContain("仅限个人的备忘");
    expect(request.tools.map(t => t.function.name).sort()).toEqual(["finish_turn", "send_message"]);
    await agent.wakeScheduled();
    await agent.runTurn({ turnId: "1" });
    expect(inputs).toHaveLength(1);
    expect(sends).toEqual([{ target: { scope: "group", targetId: "fixture", sequence: 1 }, content: reminder }]);
    expect(sql.exec("SELECT direction FROM qq_messages ORDER BY id").toArray().map(m => m.direction))
      .toEqual(["inbound", "inbound", "outbound"]);
    expect((await agent.listSchedules()).filter(s => s.callback === "wakeScheduled")).toEqual([]);
  });
});

it("keeps ordinary time references when a reminder copies the request's clock labels", async () => {
  await inGroup(async ({ sql, inputs, sends, fire }) => {
    const reply = "明晚八点见，到时一起选路线。";
    let copied: string[] = [];
    await fire(() => {
      const request = JSON.stringify(inputs[0]!.messages);
      copied = request.match(/【(?:发言时间|计划时间|当前时间) \d{4}-[^】]+】/g) ?? [];
      return fixtureCompletion([fixtureCall("send_message", { content: copied.join("\n") + " [群聊][@你] " + reply })]);
    });
    expect(copied).toHaveLength(3);
    expect(sends.map(send => send.content)).toEqual([reply]);
    expect(sql.exec("SELECT text FROM qq_messages WHERE direction='outbound'").toArray()).toEqual([{ text: reply }]);
  });
});

it("shows a pending reminder and cancels it before a stale callback can run", async () => {
  await inGroup(async ({ agent, inputs, sends, talk }) => {
    await talk("列出我的定时提醒", fixtureCall("list_wakeups", {}));
    const result = inputs[1]!.messages.find(m => m.role === "tool");
    expect(JSON.stringify(result)).toContain(trigger);
    await talk("取消第 1 个提醒", fixtureCall("cancel_wakeup", { id: 1 }));
    expect((await agent.listSchedules()).filter(s => s.callback === "wakeScheduled")).toEqual([]);
    await talk("列出我的定时提醒", fixtureCall("list_wakeups", {}));
    expect(JSON.stringify(inputs[1]!.messages.find(m => m.role === "tool"))).not.toContain(trigger);
    inputs.length = 0;
    await agent.wakeScheduled();
    await agent.runTurn({ turnId: "1" });
    expect(inputs).toHaveLength(0);
    expect(sends).toEqual([]);
  });
});

it("skips disabled reminders before inference and does not replay them on re-enabling", async () => {
  await inGroup(async ({ agent, inputs, sends, permission, fire }) => {
    await permission(false);
    await fire(send);
    await permission(true);
    await agent.wakeScheduled();
    await agent.runTurn({ turnId: "1" });
    expect(inputs).toHaveLength(0);
    expect(sends).toEqual([]);
  });
});

it("rechecks proactive messaging permission if it changes while the model is answering", async () => {
  await inGroup(async ({ inputs, sends, permission, fire }) => {
    await fire(async () => {
      await permission(false);
      return send();
    });
    expect(inputs).toHaveLength(1);
    expect(sends).toEqual([]);
  });
});

it("processes a pending cancellation before a due reminder and exposes its original time while queued", async () => {
  await inGroup(async ({ agent, inputs, sql, sends, fire }) => {
    await agent.receiveMessage({ ...fixtureMessage("cancel-now"), text: "取消编号 1 的提醒", requiresReply: true });
    await fire(() => {
      if (inputs.length === 1) return fixtureCompletion([fixtureCall("list_wakeups", {})]);
      if (inputs.length === 2) return fixtureCompletion([fixtureCall("cancel_wakeup", { id: 1 })]);
      return inputs.length === 3 ? finish() : send();
    });
    expect(inputs).toHaveLength(3);
    const result = inputs[1]!.messages.find(m => m.role === "tool")!;
    expect(JSON.parse(String(result.content))).toMatchObject({ wakeups: [{ id: 1, queued: true, time: expect.any(String) }] });
    expect(sends).toEqual([]);
    expect(sql.exec("SELECT * FROM qq_wakeups").toArray()).toEqual([]);
    expect(sql.exec("SELECT * FROM qq_wakeup_turns").toArray()).toEqual([]);
  });
});

it("retains the saved task and repairs the next timer after a transient scheduling failure", async () => {
  await inGroup(async ({ agent, inputs, sql, talk }) => {
    const schedule = agent.schedule.bind(agent);
    let failed = false;
    agent.schedule = async (...args) => {
      if (!failed && args[1] === "wakeScheduled") {
        failed = true;
        throw new Error("private scheduler details");
      }
      return schedule(...args);
    };
    await talk("三十分钟后提醒我签到", fixtureCall("schedule_wakeup", { delay_seconds: 1800, trigger: "签到" }));
    const result = inputs[1]!.messages.find(m => m.role === "tool")!;
    expect(failed).toBe(true);
    expect(JSON.parse(String(result.content))).toMatchObject({ id: 2, schedule_pending: true });
    expect(sql.exec("SELECT id FROM qq_wakeups ORDER BY id").toArray()).toEqual([{id:1},{id:2}]);
    const timers = (await agent.listSchedules()).filter(s => s.callback === "wakeScheduled");
    expect(timers).toHaveLength(1);
    expect(timers[0]!.time * 1000).toBeLessThan(Date.now() + 1_802_000);
  });
});

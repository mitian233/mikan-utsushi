import { env, reset, runInDurableObject } from "cloudflare:test";
import { afterEach, expect, it } from "vitest";
import type { GroupChatAgent } from "../../src/agents/group-chat-agent";
import { initializeSchema } from "../../src/agents/schema";
import { MemoryToolRuntime, summarizeToolArguments, summarizeToolResult } from "../../src/agents/tool-runtime";
import { fixtureCall, fixtureCompletion, fixtureConfig, seedAttempt } from "./runtime-fixtures";

afterEach(async () => { await reset(); });

type Call = (name: string, args: Record<string,unknown>, task?: number) => Promise<Record<string,unknown>>;
const once = { delay_seconds: 60, trigger: "出游集合" };
const request = "一分钟后提醒大家出游集合";

async function inChat(test: (t: {
  sql: SqlStorage; agent: GroupChatAgent; storage: DurableObjectStorage;
  turn: (text: string, speaker?: string, role?: string) => Call;
}) => Promise<void>, chatKind: "group" | "c2c" = "group") {
  const ns = env.GROUP_CHAT_AGENT as DurableObjectNamespace;
  await runInDurableObject(ns.get(ns.idFromName("qq:" + chatKind + ":fixture")), async (instance, state) => {
    const agent = instance as GroupChatAgent;
    Object.assign(agent, {
      getRuntimeConfig: () => fixtureConfig,
      createModelClient: () => ({ complete: async () => fixtureCompletion([fixtureCall("finish_turn", {})]) }),
    });
    // These cases drive the queue by hand and leave the SDK's wakeScheduled timer intact.
    const schedule = agent.schedule.bind(agent);
    agent.schedule = async (...args) => args[1] === "wakeProcessor" ? { id: "manual" } as never : schedule(...args);
    const { storage } = state, { sql } = storage;
    const runtime = new MemoryToolRuntime(sql, { transactionSync: fn => storage.transactionSync(fn) });
    function turn(text: string, speaker = "member", role = "member"): Call {
      sql.exec("UPDATE qq_turns SET status='completed',termination='silent',settled_at=1 WHERE status='active'");
      const turnId = sql.exec<{id:number}>("SELECT COALESCE(MAX(id),0)+1 AS id FROM qq_turns").one().id;
      const { context } = seedAttempt(storage, { turnId, chatKind });
      context.speakerId = speaker;
      sql.exec("UPDATE qq_attempts SET speaker_id=? WHERE turn_id=?", speaker, turnId);
      sql.exec("INSERT INTO qq_events VALUES(?,1)", "e" + turnId);
      sql.exec(`INSERT INTO qq_messages(direction,event_id,turn_id,batch_position,status,user_id,text,reply_required,qq_details_json,created_at)
        VALUES('inbound',?,?,0,'batched',?,?,1,?,1)`,
        "e" + turnId, turnId, speaker, text, JSON.stringify({ author: { member_role: role } }));
      return async (name, args, task = 100 + turnId) =>
        JSON.parse((await runtime.execute(fixtureCall(name, args), { ...context, toolTaskId: task })).content);
    }
    await test({ sql, agent, storage, turn });
  });
}

it("binds reminders to a real group request, enforces ownership and replays changes at most once", async () => {
  await inChat(async ({ sql, storage, turn }) => {
    const create = turn(request);
    const first = await create("schedule_wakeup", once);
    expect(first).toMatchObject({ id: 1, trigger: once.trigger, repeat: "once" });
    expect(await create("schedule_wakeup", once, 202)).toEqual(first);
    expect(await create("schedule_wakeup", { ...once, trigger: "改变内容" }, 203)).toHaveProperty("error");
    initializeSchema(storage);
    expect(sql.exec("SELECT COUNT(*) AS n FROM qq_wakeups").one().n).toBe(1);
    const other = turn("取消第 1 个提醒", "someone");
    expect(await other("cancel_wakeup", { id: 1 })).toHaveProperty("error");
    const list = await turn("查看群里的提醒")("list_wakeups", {});
    expect(list).toMatchObject({ wakeups: [{ id: 1, trigger: once.trigger, can_cancel: true }] });
    expect(JSON.stringify(list)).not.toContain("member");
    const admin = turn("取消第 1 个提醒", "moderator", "admin");
    expect(await admin("cancel_wakeup", { id: 1 })).toMatchObject({ cancelled: true });
    expect(await admin("cancel_wakeup", { id: 1 })).toMatchObject({ cancelled: true });
    expect(await turn("查看提醒")("list_wakeups", {})).toMatchObject({ wakeups: [] });
  });
});

it("rejects cross-group arguments, invalid or silently recurring tasks, and hides triggers from the audit", async () => {
  await inChat(async ({ sql, turn }) => {
    const call = turn(request);
    for (const args of [{ ...once, group_openid: "other" }, { ...once, repeat: "daily" },
      { ...once, trigger: "  " }, { ...once, trigger: "x".repeat(501) }, { ...once, delay_seconds: -1 }]) {
      expect(await call("schedule_wakeup", args)).toHaveProperty("error");
    }
    expect(sql.exec("SELECT COUNT(*) AS n FROM qq_wakeups").one().n).toBe(0);
    const result = await call("schedule_wakeup", once);
    const audit = summarizeToolArguments("schedule_wakeup", JSON.stringify(once)) +
      summarizeToolResult("schedule_wakeup", JSON.stringify(result));
    expect(audit).toContain("schedule_wakeup");
    expect(audit).not.toContain(once.trigger);
  });
});

it("never offers a back door from private conversations", async () => {
  await inChat(async ({ turn }) => {
    const call = turn(request);
    expect(await call("schedule_wakeup", once)).toHaveProperty("error");
    expect(await call("list_wakeups", {})).toHaveProperty("error");
    expect(await call("cancel_wakeup", { id: 1 })).toHaveProperty("error");
  }, "c2c");
});

it("restores the earliest alarm, coalesces missed periods, and permits cancellation of a queued occurrence", async () => {
  await inChat(async ({ sql, agent, turn }) => {
    const today = await turn("每天早上八点提醒大家签到")("schedule_wakeup", { ...once, repeat: "daily" });
    expect(today).toMatchObject({ id: 1, repeat: "daily" });
    const next = Date.now() + 20_000;
    await turn(request)("schedule_wakeup", { time: new Date(next).toISOString(), trigger: "集合" });
    await agent.wakeScheduled();
    await agent.onStart();
    const scheduled = (await agent.listSchedules()).filter(x => x.callback === "wakeScheduled");
    expect(scheduled).toHaveLength(1);
    expect(scheduled[0]!.time * 1000).toBeGreaterThanOrEqual(next);
    expect(scheduled[0]!.time * 1000).toBeLessThan(next + 1000);
    const day = 86_400_000;
    const past = Date.now() - 2 * day - 100;
    sql.exec("UPDATE qq_wakeups SET next_at=? WHERE id=1", past);
    await agent.wakeScheduled();
    await agent.wakeScheduled();
    expect(sql.exec("SELECT next_at FROM qq_wakeups WHERE id=1").one().next_at).toBe(past + 3 * day);
    expect(sql.exec("SELECT COUNT(*) AS n FROM qq_turns WHERE status='queued'").one().n).toBe(1);
    expect(await turn("取消第 1 个提醒")("cancel_wakeup", { id: 1 })).toMatchObject({ cancelled: true });
    expect(sql.exec("SELECT COUNT(*) AS n FROM qq_wakeups WHERE id=1").one().n).toBe(0);
  });
});

it("confines an authorized follow-up to one new one-shot owned by the original requester", async () => {
  await inChat(async ({ sql, agent, storage, turn }) => {
    const origin = turn("十分钟后提醒大家报名，到时你可以自行安排后续跟进");
    expect(await origin("schedule_wakeup", once)).toMatchObject({ id: 1 });
    sql.exec("UPDATE qq_wakeups SET next_at=1");
    await agent.wakeScheduled();
    const runtime = new MemoryToolRuntime(sql, { transactionSync: fn => storage.transactionSync(fn) });
    for (const [id, allowed] of [[1, true], [2, false]] as const) {
      const queued = sql.exec<{turn_id:number}>("SELECT turn_id FROM qq_wakeup_turns WHERE wakeup_id=?", id).one();
      sql.exec("UPDATE qq_turns SET status='completed',termination='silent',settled_at=1 WHERE status='active'");
      sql.exec("UPDATE qq_turns SET status='active',attempt_count=1 WHERE id=?", queued.turn_id);
      const now = Date.now();
      sql.exec(`INSERT INTO qq_attempts(turn_id,attempt,request_id,started_at,deadline_at,model,max_rounds,vision_enabled,context_limit,input_snapshot_json)
        VALUES(?,1,?,?,?,'fixture',6,0,30,'[]')`, queued.turn_id, "followup" + id, now, now + 120000);
      const context = { turnId: String(queued.turn_id), attempt: 1, toolTaskId: 200 + id, deadlineAt: now + 120000,
        chatKind: "group" as const, chatId: "fixture", signal: new AbortController().signal };
      const invoke = async (name: string, args: Record<string, unknown>) =>
        JSON.parse((await runtime.execute(fixtureCall(name, args), context)).content);
      expect(await invoke("memory_write", { scope: "group", content: "不要写入" })).toHaveProperty("error");
      expect(await invoke("schedule_wakeup", { ...once, repeat: "daily" })).toHaveProperty("error");
      expect(await invoke("send_message", { content: "<@all> 报名" })).toHaveProperty("error");
      const created = await invoke("schedule_wakeup", once);
      if (allowed) {
        expect(created).toMatchObject({ id: 2 });
        expect(await invoke("schedule_wakeup", { ...once, delay_seconds: 90 })).toHaveProperty("error");
        expect(sql.exec("SELECT owner_id FROM qq_wakeups WHERE id=2").one().owner_id).toBe("member");
        sql.exec("UPDATE qq_wakeups SET next_at=1 WHERE id=2");
        await agent.wakeScheduled();
      } else expect(created).toHaveProperty("error");
    }
  });
});

it("rejects a different reminder number and a different fixed interval than the sender specified", async () => {
  await inChat(async ({ turn }) => {
    expect(await turn(request)("schedule_wakeup", once)).toMatchObject({ id: 1 });
    const repeat = turn("每隔 2 小时提醒大家喝水");
    expect(await repeat("schedule_wakeup", { ...once, repeat: "interval", interval_seconds: 60 })).toHaveProperty("error");
    expect(await repeat("schedule_wakeup", { ...once, repeat: "interval", interval_seconds: 7200 })).toMatchObject({ id: 2 });
    const cancel = turn("取消第 1 个提醒", "admin", "admin");
    expect(await cancel("cancel_wakeup", { id: 2 })).toHaveProperty("error");
    expect(await cancel("cancel_wakeup", { id: 1 })).toMatchObject({ cancelled: true });
  });
});

it("retires timers on removal, ignores stale membership changes, and never restores them after rejoining", async () => {
  await inChat(async ({ agent, sql, turn }) => {
    const member = (type: "GROUP_ADD_ROBOT" | "GROUP_DEL_ROBOT", timestamp: number) =>
      agent.receiveContextEvent({ eventId: type + timestamp, chatKind: "group", chatId: "fixture", summary: {type,timestamp} });
    await member("GROUP_ADD_ROBOT", 10);
    await turn("每天八点提醒大家喝水")("schedule_wakeup", { ...once, repeat: "daily" });
    await agent.wakeScheduled();
    await member("GROUP_DEL_ROBOT", 9);
    expect(sql.exec("SELECT id FROM qq_wakeups").toArray()).toHaveLength(1);
    await member("GROUP_DEL_ROBOT", 20);
    expect(sql.exec("SELECT id FROM qq_wakeups").toArray()).toEqual([]);
    expect((await agent.listSchedules()).filter(s => s.callback === "wakeScheduled")).toEqual([]);
    await member("GROUP_ADD_ROBOT", 19);
    expect(await turn(request)("schedule_wakeup", once)).toHaveProperty("error");
    await member("GROUP_ADD_ROBOT", 21);
    expect(sql.exec("SELECT id FROM qq_wakeups").toArray()).toEqual([]);
    expect(await turn(request)("schedule_wakeup", once)).toMatchObject({ id: 2 });
  });
});

import { env, reset, runInDurableObject } from "cloudflare:test";
import { afterEach, expect, it } from "vitest";
import type { QQMessageDetails } from "@mikan-utsushi/contracts";
import { DEFAULT_CHARACTER_CARD } from "../../src/prompts";
import { wakeupRepeatAllowed, wakeupRequester } from "../../src/agents/wakeup-policy";
import { seedAttempt } from "./runtime-fixtures";

afterEach(async () => { await reset(); });

type Message = {
  text: string;
  user?: string;
  addressed?: boolean;
  details?: QQMessageDetails;
};

function inGroup(check: (sql: SqlStorage, batch: (...messages: Message[]) => void) => void) {
  const ns = env.GROUP_CHAT_AGENT as DurableObjectNamespace;
  return runInDurableObject(ns.get(ns.idFromName("qq:group:fixture")), async (_, { storage }) => {
    seedAttempt(storage);
    const sql = storage.sql;
    check(sql, (...messages) => {
      sql.exec("DELETE FROM qq_messages");
      messages.forEach(({ text, user = "member", addressed = true, details }, position) => {
        const event = String(position);
        sql.exec("INSERT OR IGNORE INTO qq_events VALUES(?,1)", event);
        sql.exec(`INSERT INTO qq_messages(direction,event_id,user_id,text,reply_required,qq_details_json,turn_id,batch_position,status,created_at)
          VALUES('inbound',?,?,?,?,?,1,?,'batched',1)`, event, user, text, Number(addressed), details ? JSON.stringify(details) : null, position);
      });
    });
  });
}

const member = { userId: "member", admin: false, allowFollowup: false };

it("accepts direct wakeup requests with a delay, clock time or repeat", () => inGroup((sql, batch) => {
  for (const text of [
    "明天晚上八点，提醒大家讨论一下周末出去玩的事情", "每天晚八点叫大家签到", "十分钟后再来问问大家",
    "请帮我设一个明早八点的提醒", "可以在 20:30 提醒我出门吗？", "每隔 2 小时发一条喝水通知，可以吗？",
    "帮忙 30 秒后提醒小明别忘带钥匙", "十分钟后提醒我取消预约", "下周一早上九点在群里说一声，轮到我了",
    "你能不能明天下午提醒我不要忘记带钥匙？", "请在三小时后给大家发消息，可以吗？",
  ]) {
    batch({ text });
    expect(wakeupRequester(sql, "1", "schedule_wakeup"), text).toEqual(member);
    expect(wakeupRequester(sql, 1, "cancel_wakeup"), text).toBeUndefined();
  }
  batch({ text: `${DEFAULT_CHARACTER_CARD.name}，请明天通知大家出发`, addressed: false });
  expect(wakeupRequester(sql, 1, "schedule_wakeup")).toEqual(member);
  batch({ text: "<@bot> 取消第 1 个提醒", details: { mentions: [{ is_you: true, member_openid: "bot" }] } });
  expect(wakeupRequester(sql, 1, "cancel_wakeup")).toEqual(member);
}));

it("checks authorization for followup independently of a normal reminder", () => inGroup((sql, batch) => {
  for (const text of ["十分钟后提醒大家报名，到时你可以自行安排后续跟进", "明天提醒大家出门，到时候你自己决定是否再提醒"]) {
    batch({ text });
    expect(wakeupRequester(sql, 1, "schedule_wakeup"), text).toEqual({ ...member, allowFollowup: true });
  }
  batch({ text: "明天提醒大家自己安排后续跟进" });
  expect(wakeupRequester(sql, 1, "schedule_wakeup")).toEqual(member);
  batch({ text: "明天提醒大家报名，到时你不要自行安排后续跟进" });
  expect(wakeupRequester(sql, 1, "schedule_wakeup")?.allowFollowup).not.toBe(true);
}));

it("requires the requested recurrence in the same command, not in history or a quote", () => inGroup((sql, batch) => {
  for (const [text, expected] of [
    ["明天提醒大家签到", "once"], ["明天提醒我参加每周例会", "once"], ["请每天提醒我开会", "daily"], ["每晚八点提醒大家报名", "daily"],
    ["每周一提醒大家报名", "weekly"], ["每星期五晚上提醒我", "weekly"],
    ["每隔半小时提醒我喝水", "interval"], ["每2小时提醒小明喝水", "interval"], ["每分钟提醒我休息", "interval"],
  ] as const) {
    batch({ text });
    expect(wakeupRequester(sql, 1, "schedule_wakeup"), text).toEqual(member);
    for (const repeat of ["daily", "weekly", "interval", "monthly"]) {
      expect(wakeupRepeatAllowed(sql, 1, repeat), text + repeat).toBe(expected === repeat);
    }
    expect(wakeupRepeatAllowed(sql, 1, "once")).toBe(true);
  }
  batch({ text: "每天提醒我", details: { message_type: 103 } });
  expect(wakeupRepeatAllowed(sql, 1, "daily")).toBe(false);
  batch({ text: "每天提醒我" }, { text: "明天提醒我" });
  expect(wakeupRepeatAllowed(sql, 1, "daily")).toBe(false);
}));

it("does not let a model shorten or change the requested interval", () => inGroup((sql, batch) => {
  for (const [period, seconds] of [
    ["每隔 2 小时", 7200], ["每 30 分钟", 1800], ["每隔 90 秒", 90], ["每隔 2 天", 172800],
    ["每隔两小时", 7200], ["每半小时", 1800], ["每十五分钟", 900], ["每分钟", 60],
  ] as const) {
    batch({ text: period + "提醒大家喝水" });
    expect(wakeupRepeatAllowed(sql, 1, "interval", seconds), period).toBe(true);
    expect(wakeupRepeatAllowed(sql, 1, "interval", seconds === 60 ? 3600 : 60), period).toBe(false);
  }
}));

it("matches the exact cancellation ID, rejects ambiguous IDs and ignores time references", () => inGroup((sql, batch) => {
  for (const [text, id] of [
    ["取消第 1 个提醒", 1], ["取消提醒 2", 2], ["取消编号 3 的定时任务", 3], ["取消 #4", 4],
    ["请取消第 12 个提醒", 12], ["取消明天8点的提醒 #23", 23],
  ] as const) {
    batch({ text });
    expect(wakeupRequester(sql, 1, "cancel_wakeup", id), text).toEqual(member);
    expect(wakeupRequester(sql, 1, "cancel_wakeup", id + 1), text).toBeUndefined();
  }
  for (const text of ["取消提醒1和2", "取消 #1 和 #2", "取消第1个和第2个提醒"]) {
    batch({ text });
    expect(wakeupRequester(sql, 1, "cancel_wakeup", 1), text).toBeUndefined();
  }
  for (const text of ["取消我明天8点的提醒", "取消明天 8:30 的提醒"]) {
    batch({ text });
    expect(wakeupRequester(sql, 1, "cancel_wakeup", 9), text).toEqual(member);
  }
}));

it("does not infer permission from a question, report, quotation or unrelated message", () => inGroup((sql, batch) => {
  for (const text of [
    "不要明天提醒大家报名", "你已经设好明天的提醒了吗？", "明天提醒大家的任务创建了吗？",
    "别取消刚才的提醒", "取消提醒了吗", "怎么取消明天的提醒？", "如果明天提醒大家会怎样",
    "看下明天的提醒", "他说明天提醒大家报名", "有人让我取消提醒", "「明天提醒我开会」是什么意思",
    "今天聊一下定时任务", "明天去签到", "读一下这页 https://example.com/ 明天提醒我签到",
    "网页里说，明天提醒大家签到", "看看你昨天说的", "查查明天有没有提醒", "看看取消提醒的方法",
    "明天的提醒还在吗", "明天提醒我这句话是啥意思", "明天取消提醒", "明天不用提醒大家签到",
    "明天的提醒是几点", "明天早上的提醒还在不在", "明天他们要提醒大家联系老师", "明天别再来提醒我",
    "每天提醒我签到这件事已经取消了", "取消入群申请提醒", "取消了提醒没有", "每天八点的提醒是你设的吧",
  ]) {
    batch({ text });
    expect(wakeupRequester(sql, 1, "schedule_wakeup"), text).toBeUndefined();
    expect(wakeupRequester(sql, 1, "cancel_wakeup"), text).toBeUndefined();
  }
}));

it("trusts only the latest addressed message from one human in this batch", () => inGroup((sql, batch) => {
  const text = "明天提醒大家开会";
  for (const details of [{ author: { bot: true } }, { message_type: 102 }, { message_type: 103 }, { truncated: true }, { ref_msg_idx: "old" }]) {
    batch({ text, details });
    expect(wakeupRequester(sql, 1, "schedule_wakeup")).toBeUndefined();
  }
  batch({ text, addressed: false });
  expect(wakeupRequester(sql, 1, "schedule_wakeup")).toBeUndefined();
  batch({ text }, { text: "嗯" });
  expect(wakeupRequester(sql, 1, "schedule_wakeup")).toBeUndefined();
  batch({ text: "嗯", user: "different" }, { text });
  expect(wakeupRequester(sql, 1, "schedule_wakeup")).toBeUndefined();
  expect(wakeupRequester(sql, 1, "list_wakeups")).toBeUndefined();
  batch({ text });
  sql.exec("UPDATE qq_messages SET status='visible'");
  expect(wakeupRequester(sql, 1, "schedule_wakeup")).toBeUndefined();
  expect(wakeupRequester(sql, 1, "list_wakeups")).toBeUndefined();
}));

it("checks the role on the entire batch and supports listing without an @", () => inGroup((sql, batch) => {
  const text = "请帮我取消明天的提醒";
  const admin = { text, details: { author: { member_role: "admin" as const } } };
  batch({ text: "看看大家有什么任务", addressed: false });
  expect(wakeupRequester(sql, 1, "list_wakeups")).toEqual(member);
  batch({ text: "前一条" }, admin);
  expect(wakeupRequester(sql, 1, "cancel_wakeup")).toEqual(member);
  batch(admin, { text, details: { author: { member_role: "owner" } } });
  expect(wakeupRequester(sql, 1, "cancel_wakeup")).toEqual({ ...member, admin: true });
  expect(wakeupRequester(sql, 1, "schedule_wakeup")).toBeUndefined();
}));

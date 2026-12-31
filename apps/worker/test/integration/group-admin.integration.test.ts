import { env, reset, runInDurableObject } from "cloudflare:test";
import { afterEach, expect, it } from "vitest";
import type { PiCompletionInput } from "@mikan-utsushi/model-provider";
import { normalizeQQMessage, type QQGroupAdminRequest } from "@mikan-utsushi/qqbot";
import { readGroupState, applyGroupState } from "../../src/agents/group-state";
import { PiRuntime } from "../../src/agents/pi-runtime";
import { MemoryToolRuntime, type WebToolRuntimeOptions } from "../../src/agents/tool-runtime";
import { fixtureCall, fixtureCompletion, seedAttempt } from "./runtime-fixtures";

afterEach(async () => { await reset(); });

const botState = {
  member_openid: "bot", member_role: "admin", recv_msg_setting: "all",
  admin_permissions: [
    { permission: "remove_member", group_authorized: true },
    { permission: "recall_others_message", group_authorized: true },
    { permission: "at_all_members", group_authorized: false },
  ],
};
const target = { member_openid: "person", member_role: "member", bot: false };
type Overrides = { role?: string; mentions?: object[]; addressed?: boolean; kind?: "group" | "c2c"; reference?: string };
function setup(storage: DurableObjectStorage, text: string, opts: Overrides = {}) {
  const sql = storage.sql, { context, attempt } = seedAttempt(storage, { chatKind: opts.kind });
  const message = normalizeQQMessage({ op: 0, id: "user-event", t: opts.addressed === false ? "GROUP_MESSAGE_CREATE" : "GROUP_AT_MESSAGE_CREATE", d: {
    id: "user-msg", group_openid: "fixture", content: text, author: { member_openid: "member", member_role: opts.role ?? "admin", bot: false },
    mentions: opts.mentions ?? (text.includes("<@person>") ? [target] : []),
    message_scene: { ext: ["msg_idx=REFIDX_current", "auth_token=synthetic", ...(opts.reference ? ["ref_msg_idx=" + opts.reference] : [])] },
  } })!;
  sql.exec("INSERT INTO qq_events VALUES('user-event',1)");
  sql.exec(`INSERT INTO qq_messages(direction,event_id,platform_message_id,user_id,text,qq_details_json,reply_required,turn_id,batch_position,status,created_at)
    VALUES('inbound','user-event','user-msg','member',?,?,?,1,0,'batched',?)`, text, JSON.stringify(message.qqDetails), message.requiresReply ? 1 : 0, Date.now());
  const reads: string[] = [], writes: QQGroupAdminRequest[] = [];
  const client: NonNullable<WebToolRuntimeOptions["qqClient"]> = {
    sendText: async () => { throw new Error("unexpected send"); },
    query: async request => { reads.push(request.action); return botState; },
    manage: async (request, _signal, check) => {
      if (!check?.()) return { error: "qq_dispatch_blocked" };
      writes.push(request);
      return { ok: true };
    },
    resolveGroupTarget: async (group, kind, name) => {
      expect([group, name]).toEqual(["fixture", "小白"]);
      return { memberId: "candidate", ...(kind === "join" ? { requestId: "private-request" } : {}) };
    },
  };
  const runtime = new MemoryToolRuntime(sql, { qqClient: client, transactionSync: fn => storage.transactionSync(fn) });
  const call = async (action: string, extra = {}) =>
    JSON.parse((await runtime.execute(fixtureCall("qq_context", { action, ...extra }), { ...context, toolTaskId: ++context.toolTaskId })).content);
  return { sql, attempt, context, client, runtime, call, reads, writes };
}

function inGroup(check: (storage: DurableObjectStorage) => Promise<void>, kind = "group") {
  const ns = env.GROUP_CHAT_AGENT as DurableObjectNamespace;
  return runInDurableObject(ns.get(ns.idFromName(`qq:${kind}:fixture`)), async (_, state) => check(state.storage));
}

it("synchronizes QQ roles and replaces local permissions when querying bot_state", () => inGroup(async storage => {
  const { sql, call, client } = setup(storage, "同步群管理权限");
  expect((await call("bot_state")).data.member_role).toBe("admin");
  expect(readGroupState(sql)).toMatchObject({ member_role: "admin", admin_permissions: { remove_member: true, at_all_members: false } });
  client.query = async () => ({ member_role: "member", member_openid: "bot" });
  await call("bot_state");
  expect(readGroupState(sql).member_role).toBe("member");
  expect(readGroupState(sql)).not.toHaveProperty("admin_permissions");
}));

function pushRole(sql: SqlStorage, allowed = true) {
  applyGroupState(sql, { chatKind: "group", chatId: "fixture", eventId: "admin", summary: {
    type: "GROUP_MEMBER_ROLE_CHANGE", timestamp: 1000, member_role: "admin",
    admin_permissions: [{ permission: "remove_member", group_authorized: allowed }],
  } });
}

it("uses the pushed role and grant through discovery without a lookup and acts once even on replay", () => inGroup(async storage => {
  const { sql, runtime, attempt, reads, writes } = setup(storage, "<@bot> 请把 <@person> 移出群聊", {
    role: "owner", mentions: [{ is_you: true, member_openid: "bot", bot: true }, target],
  });
  pushRole(sql);
  const inputs: PiCompletionInput[] = [];
  const host = await PiRuntime.open(storage, { identity: { chatKind: "group", chatId: "fixture" }, model: "fixture", runtime,
    client: { complete: async input => {
      inputs.push(structuredClone(input));
      if (inputs.length === 1) return fixtureCompletion([fixtureCall("qq_context", {}, "list")]);
      if (inputs.length <= 3) return fixtureCompletion([fixtureCall("qq_context", { action: "remove_member" }, "execute-" + inputs.length)]);
      return fixtureCompletion([fixtureCall("finish_turn", {})]);
    } },
  });
  try {
    expect((await host.runAttempt(attempt)).termination).toBe("silent");
    expect(JSON.stringify(inputs[0]!.tools)).toContain("remove_member");
    expect(JSON.stringify(inputs[1]!.messages)).toContain("remove_member");
    expect(reads).toEqual([]);
    expect(writes).toEqual([{ action: "remove_member", targetId: "fixture", memberId: "person" }]);
    expect(readGroupState(sql).member_role).toBe("admin");
    expect(sql.exec("SELECT * FROM qq_deliveries").toArray()).toEqual([]);
  } finally { await host.close(); }
}));

it.each([
  ["不是管理员", "移除 <@person>", { role: "member" }],
  ["不是发给机器人的指令", "移除 <@person>", { addressed: false }],
  ["私聊", "移除 <@person>", { kind: "c2c" }],
  ["转述", "别人说移除 <@person>", {}],
  ["查询", "怎么移除 <@person>？", {}],
  ["否定", "不要移除 <@person>", {}],
  ["错误操作", "禁言 <@person> 5分钟", {}],
  ["伪造提及", "移除 <@person>", { mentions: [] }],
  ["管理员", "移除 <@person>", { mentions: [{ ...target, member_role: "admin" }] }],
  ["多人", "移除 <@person>", { mentions: [target, { ...target, member_openid: "another" }] }],
  ["机器人", "移除 <@person>", { mentions: [{ ...target, bot: true }] }],
] as const)("rejects unsafe commands before requesting any QQ data (%s)", (_reason, text, opts) =>
  inGroup(async storage => {
    const { call, reads, writes } = setup(storage, text, opts as Overrides);
    expect(await call("remove_member")).toHaveProperty("error");
    expect(reads).toEqual([]);
    expect(writes).toEqual([]);
  }, "kind" in opts ? opts.kind : "group"));

it("rejects forged targets, a failed initial sync and a pushed denial without polling again", () => inGroup(async storage => {
  const { client, call, sql, writes, reads } = setup(storage, "踢出 <@person>");
  expect(await call("remove_member", { member_openid: "other" })).toHaveProperty("error");
  expect(reads).toEqual([]);
  client.query = async () => ({ error: "qq_timeout" });
  expect(await call("remove_member")).toHaveProperty("error");
  pushRole(sql, false);
  client.query = async request => { reads.push(request.action); return botState; };
  expect(await call("remove_member")).toMatchObject({ error: "qq_permission_denied" });
  expect(reads).toEqual([]);
  expect(readGroupState(sql).admin_permissions).toEqual({ remove_member: false });
  expect(writes).toEqual([]);
}));

it("refreshes after an actual QQ permission error without replaying the failed command", () => inGroup(async storage => {
  const { sql, client, call, reads, writes } = setup(storage, "踢出 <@person>");
  pushRole(sql);
  client.manage = async request => {
    writes.push(request);
    expect(reads).toEqual([]);
    return { error: "qq_access_denied", code: 40103012 };
  };
  client.query = async request => {
    reads.push(request.action);
    return { member_role: "member", member_openid: "bot" };
  };
  expect(await call("remove_member")).toMatchObject({ error: "qq_access_denied" });
  expect(reads).toEqual(["bot_state"]);
  expect(readGroupState(sql).member_role).toBe("member");
  await call("remove_member");
  expect(writes).toHaveLength(1);
  expect(reads).toEqual(["bot_state"]);
}));

it("responds immediately to a permission delta and uses the cached status on ordinary questions", () => inGroup(async storage => {
  const { sql, call, reads, writes } = setup(storage, "移除 <@person>");
  pushRole(sql, false);
  expect((await call("list")).actions).not.toHaveProperty("remove_member");
  expect((await call("bot_state")).data.admin_permissions.remove_member).toBe(false);
  expect(await call("remove_member")).toHaveProperty("error");
  applyGroupState(sql, { chatKind: "group", chatId: "fixture", eventId: "on", summary: {
    type: "GROUP_BOT_PERMISSION_CHANGE", timestamp: 2000, changes: [{ permission: "remove_member", enabled: true }],
  } });
  expect((await call("list")).actions).toHaveProperty("remove_member");
  expect((await call("remove_member")).data.ok).toBe(true);
  expect(reads).toEqual([]);
  expect(writes).toHaveLength(1);
}));

it("stops offering and dispatching admin operations after a demotion without an extra lookup", () => inGroup(async storage => {
  const { sql, call, reads, writes } = setup(storage, "禁言 <@person> 10分钟");
  pushRole(sql);
  expect((await call("list")).actions).toHaveProperty("mute_member");
  applyGroupState(sql, { chatKind: "group", chatId: "fixture", eventId: "demotion", summary: {
    type: "GROUP_MEMBER_ROLE_CHANGE", timestamp: 2000, member_role: "member",
  } });
  const menu = (await call("list")).actions;
  for (const action of ["mute_member", "approve_join", "remove_member", "at_all_members", "group_mute_status"]) {
    expect(menu).not.toHaveProperty(action);
    expect(await call(action)).toHaveProperty("error");
  }
  expect(menu).toHaveProperty("bot_state");
  expect(reads).toEqual([]);
  expect(writes).toEqual([]);
}));

it("honors a permission revocation while waiting for the QQ token", () => inGroup(async storage => {
  const { sql, call, client } = setup(storage, "移除 <@person>");
  let checked = false;
  client.manage = async (_req, _signal, check) => {
    applyGroupState(sql, { chatKind: "group", chatId: "fixture", eventId: "off", summary: {
      type: "GROUP_BOT_PERMISSION_CHANGE", timestamp: Date.now() + 1000, changes: [{ permission: "remove_member", enabled: false }],
    } });
    checked = check?.() === false;
    return { error: "qq_dispatch_blocked" };
  };
  expect(await call("remove_member")).toHaveProperty("error");
  expect(checked).toBe(true);
}));

it("binds duration to the signed text, limits it to 30 days, and never repeats uncertain effects", () => inGroup(async storage => {
  const { sql, call, client, writes } = setup(storage, "禁言 <@person> 31天");
  expect(await call("mute_member")).toHaveProperty("error");
  sql.exec("UPDATE qq_messages SET text='请禁言 <@person> 10 分钟'");
  client.manage = async req => { writes.push(req); throw new Error("uncertain"); };
  const before = Date.now();
  expect(await call("mute_member")).toMatchObject({ error: "qq_outcome_unknown" });
  expect(await call("mute_member")).toMatchObject({ error: "qq_outcome_unknown" });
  expect(writes).toHaveLength(1);
  expect(writes[0]).toMatchObject({ action: "mute_member", targetId: "fixture", memberId: "person" });
  const expiry = Date.parse((writes[0] as { expireAt: string }).expireAt);
  expect(expiry).toBeGreaterThanOrEqual(before + 600_000);
  expect(expiry).toBeLessThanOrEqual(Date.now() + 600_000);
  expect(JSON.stringify(sql.exec("SELECT * FROM qq_admin_effects").toArray())).not.toContain("person");
}));

it.each([
  ["解除禁言 <@person>", { action: "unmute_member", memberId: "person" }],
  ["把 <@person> 的禁言改为 2小时", { action: "mute_member", memberId: "person", update: true }],
  ["同意小白的入群申请", { action: "approve_join", memberId: "candidate", requestId: "private-request" }],
  ["拒绝小白的入群申请并拉黑", { action: "decline_join", memberId: "candidate", requestId: "private-request", addToBlacklist: true }],
  ["将小白移出黑名单", { action: "unblacklist_member", memberId: "candidate" }],
] as const)("executes a targeted command without exposing IDs (%s)", (text, expected) => inGroup(async storage => {
  const { call, writes, sql } = setup(storage, text);
  const result = await call(expected.action);
  expect(result).toMatchObject({ data: { ok: true } });
  expect(writes).toHaveLength(1);
  expect(writes[0]).toMatchObject({ targetId: "fixture", ...expected });
  expect(JSON.stringify([result, sql.exec("SELECT * FROM qq_admin_effects").toArray()])).not.toMatch(/private-request|candidate/);
}));

it("maps only a recent, locally received quote to its real QQ message ID for recall", () => inGroup(async storage => {
  const { sql, call, writes } = setup(storage, "撤回这条消息", { reference: "REFIDX_original" });
  expect(await call("recall_message")).toHaveProperty("error");
  sql.exec("INSERT INTO qq_events VALUES('former',0)");
  sql.exec(`INSERT INTO qq_messages(direction,event_id,platform_message_id,quote_reference_id,user_id,turn_id,batch_position,status,created_at,platform_timestamp)
    VALUES('inbound','former','real-message','REFIDX_original','person',1,1,'visible',?,?)`, Date.now(), Date.now() - 125000);
  expect(await call("recall_message")).toHaveProperty("error");
  sql.exec("UPDATE qq_messages SET platform_timestamp=? WHERE event_id='former'", Date.now() - 3000);
  expect((await call("recall_message")).data).toMatchObject({ ok: true });
  expect(writes).toEqual([{ action: "recall_message", targetId: "fixture", messageId: "real-message" }]);
}));

it("sends at-all only through send_message, once, using the requested text and an active QQ grant", () => inGroup(async storage => {
  const { call, client, context, runtime, sql } = setup(storage, "请@全体成员：今晚八点开会");
  const sent: string[] = [];
  client.sendText = async (_target, content, _signal, check) => {
    if (!check?.()) throw new Error("missing permission check");
    sent.push(content);
    return { outcome: "sent", messageId: "broadcast", refIdx: "REFIDX_broadcast" };
  };
  const send = async (content: string) => JSON.parse((await runtime.execute(fixtureCall("send_message", { content }), {
    ...context, toolTaskId: ++context.toolTaskId,
  })).content);
  const text = "<qqbot-at-everyone /> 今晚八点开会";
  expect(await send(text)).toHaveProperty("error");
  applyGroupState(sql, { chatKind: "group", chatId: "fixture", eventId: "allow-all", summary: {
    type: "GROUP_BOT_PERMISSION_CHANGE", timestamp: Date.now() + 1000, changes: [{ permission: "at_all_members", enabled: true }],
  } });
  const preview = await call("at_all_members");
  expect(preview.data).toEqual({ next: "send_message", content: text });
  expect(sent).toEqual([]);
  expect(await send("<qqbot-at-everyone /> 伪造的公告")).toHaveProperty("error");
  expect(await send(text)).toMatchObject({ outcome: "sent" });
  expect(await send(text)).toHaveProperty("error");
  expect(sent).toEqual([text]);
  expect(sql.exec("SELECT own_ref_idx FROM qq_messages WHERE direction='outbound'").one().own_ref_idx).toBe("REFIDX_broadcast");
}));

it("blocks all-member mention syntax smuggled into ordinary assistant text", () => inGroup(async storage => {
  const { client, context, runtime, reads } = setup(storage, "复述一下", { role: "member" });
  let sends = 0;
  client.sendText = async () => { sends++; return { outcome: "sent" }; };
  for (const content of ["<qqbot-at-everyone /> 文本", "x @everyone", "<@all>", "<QQBOT-AT-EVERYONE/>"]) {
    const result = await runtime.execute(fixtureCall("send_message", { content }), { ...context, toolTaskId: ++context.toolTaskId });
    expect(JSON.parse(result.content)).toHaveProperty("error");
  }
  expect(sends).toBe(0);
  expect(reads).toEqual([]);
}));

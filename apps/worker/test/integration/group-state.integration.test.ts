import { env, reset, runInDurableObject } from "cloudflare:test";
import type { QQContextEvent } from "@mikan-utsushi/qqbot";
import { afterEach, expect, it } from "vitest";
import { applyGroupState, groupProactiveAllowed, readGroupState, syncBotState } from "../../src/agents/group-state";
import { initializeSchema } from "../../src/agents/schema";

afterEach(async () => { await reset(); });

it("moves earlier group setting summaries out of recent events without overwriting newer values", async () => {
  const ns = env.GROUP_CHAT_AGENT as DurableObjectNamespace;
  await runInDurableObject(ns.get(ns.idFromName("qq:group:upgrade")), async (_, state) => {
    const sql = state.storage.sql;
    sql.exec("INSERT INTO qq_identity VALUES(1,2,'group','upgrade',0)");
    sql.exec("INSERT INTO qq_context_events VALUES('old',?), ('ordinary',?), ('latest',?)",
      JSON.stringify({ type: "GROUP_BOT_RECV_SCOPE_CHANGE", timestamp: 10, recv_msg_setting: "all" }),
      JSON.stringify({ type: "GROUP_MEMBER_ADD", timestamp: 11, member_openid: "user" }),
      JSON.stringify({ type: "GROUP_BOT_RECV_SCOPE_CHANGE", timestamp: 12, recv_msg_setting: "only_mention" }));
    initializeSchema(state.storage);
    initializeSchema(state.storage);
    expect(readGroupState(sql)).toEqual({ recv_msg_setting: "only_mention" });
    expect(sql.exec("SELECT event_id FROM qq_context_events").toArray()).toEqual([{ event_id: "ordinary" }]);
  });
});

function inGroup(id: string, check: (sql: SqlStorage, apply: (event: QQContextEvent) => boolean) => void | Promise<void>) {
  const ns = env.GROUP_CHAT_AGENT as DurableObjectNamespace;
  return runInDurableObject(ns.get(ns.idFromName(`qq:group:${id}`)), async (_, state) => {
    const sql = state.storage.sql;
    await check(sql, event => state.storage.transactionSync(() => applyGroupState(sql, event)));
  });
}

function group(type: string, timestamp: number, fields: Record<string, unknown> = {}): QQContextEvent {
  return { chatKind: "group", chatId: "one", eventId: `${type}-${timestamp}`, summary: { type, timestamp, ...fields } };
}

it("keeps independent legacy, proactive and receive settings in the current group, without adding chat events", async () => {
  await inGroup("one", (sql, apply) => {
    expect(readGroupState(sql)).toEqual({});
    expect(groupProactiveAllowed(sql)).toBeUndefined();
    expect(apply({ ...group("SUBSCRIBE_MESSAGE_STATUS", 10), chatKind: "c2c" })).toBe(false);
    expect(apply(group("GROUP_MEMBER_ADD", 11))).toBe(false);
    expect(apply(group("GROUP_MSG_REJECT", 14))).toBe(true);
    expect(groupProactiveAllowed(sql)).toBeUndefined();
    expect(apply(group("GROUP_MSG_RECEIVE", 16))).toBe(true);
    expect(apply(group("GROUP_MSG_REJECT", 15))).toBe(true);
    expect(apply(group("GROUP_BOT_RECV_SCOPE_CHANGE", 10, { recv_msg_setting: "mention_and_context" }))).toBe(true);
    apply(group("GROUP_BOT_RECV_SCOPE_CHANGE", 11, { recv_msg_setting: ["all"] }));
    const disable = group("GROUP_BOT_PROACTIVE_MSG_CHANGE", 12, { allow_proactive_msg: false });
    expect(apply(disable)).toBe(true);
    expect(apply(disable)).toBe(true);
    expect(apply(group("GROUP_BOT_PROACTIVE_MSG_CHANGE", 11, { allow_proactive_msg: true }))).toBe(true);
    expect(groupProactiveAllowed(sql)).toBe(false);
    expect(readGroupState(sql)).toEqual({
      legacy_msg_enabled: true, allow_proactive_msg: false, recv_msg_setting: "mention_and_context",
    });
    expect(sql.exec("SELECT * FROM qq_group_state").toArray()).toHaveLength(3);
    expect(sql.exec("SELECT * FROM qq_context_events").toArray()).toHaveLength(0);
  });
  await inGroup("two", sql => { expect(readGroupState(sql)).toEqual({}); });
  await inGroup("one", (sql, apply) => {
    expect(groupProactiveAllowed(sql)).toBe(false);
    apply(group("GROUP_BOT_PROACTIVE_MSG_CHANGE", 13, { allow_proactive_msg: true }));
    expect(groupProactiveAllowed(sql)).toBe(true);
  });
});

it("merges permissions by item and prevents stale changes from reviving revoked permissions", async () => {
  await inGroup("one", (sql, apply) => {
    const change = (timestamp: number, permission: string, enabled: boolean) =>
      group("GROUP_BOT_PERMISSION_CHANGE", timestamp, { changes: [{ permission, enabled }] });
    const role = (timestamp: number, member_role: string, admin_permissions?: unknown[]) =>
      group("GROUP_MEMBER_ROLE_CHANGE", timestamp, { member_role, admin_permissions });
    expect(apply(change(30, "remove_member", false))).toBe(true);
    const promotion = role(10, "admin", [
      { permission: "remove_member", group_authorized: true },
      { permission: "recall_others_message", group_authorized: true },
    ]);
    expect(apply(promotion)).toBe(true);
    apply(change(20, "at_all_members", false));
    apply(change(15, "at_all_members", true));
    apply(change(31, "arbitrary", true));
    apply(promotion);
    expect(readGroupState(sql)).toEqual({
      member_role: "admin", admin_permissions: { remove_member: false, at_all_members: false, recall_others_message: true },
    });
    apply(role(40, "member"));
    apply(change(35, "remove_member", true));
    apply(role(32, "admin", [{ permission: "at_all_members", group_authorized: true }]));
    expect(readGroupState(sql)).toEqual({ member_role: "member" });
    apply(change(60, "at_all_members", true));
    apply(role(50, "admin", [{ permission: "at_all_members", group_authorized: false }]));
    expect(readGroupState(sql)).toEqual({ member_role: "admin", admin_permissions: { at_all_members: true } });
  });
});

it("keeps the newest authorization per template using its own time and never stores subscription credentials", async () => {
  await inGroup("one", (sql, apply) => {
    const event = group("SUBSCRIBE_MESSAGE_STATUS", 80, { subscriptions: [
      { template_id: 1, timestamp: 80, allowed: false, subscribe_id: "hidden" },
      { custom_template_id: "two", timestamp: 10, allowed: false, subscribe_id: "hidden" },
    ] });
    expect(apply(event)).toBe(true);
    expect(apply(group("SUBSCRIBE_MESSAGE_STATUS", 60, { subscriptions: [
      { template_id: 1, timestamp: 60, allowed: true },
      { custom_template_id: "two", timestamp: 55, allowed: true },
    ] }))).toBe(true);
    apply(event);
    const { subscriptions } = readGroupState(sql);
    expect(subscriptions).toHaveLength(2);
    expect(subscriptions).toEqual(expect.arrayContaining([
      { template_id: 1, timestamp: 80, allowed: false }, { custom_template_id: "two", timestamp: 55, allowed: true },
    ]));
    const rows = sql.exec("SELECT * FROM qq_group_state").toArray();
    expect(rows).toHaveLength(2);
    expect(JSON.stringify(rows)).not.toMatch(/subscribe_id|hidden/);
    apply(group("SUBSCRIBE_MESSAGE_STATUS", 90, { allowed: 1, rejected: 2, subscribe_id: "hidden" }));
    apply(group("SUBSCRIBE_MESSAGE_STATUS", 85, { allowed: 3, rejected: 0 }));
    expect(readGroupState(sql)).toEqual({ subscriptions, subscription_summary: { allowed: 1, rejected: 2 } });
    apply(group("SUBSCRIBE_MESSAGE_STATUS", 100, {
      allowed: 2, rejected: 1,
      subscriptions: [
        { template_id: 1, timestamp: 95, allowed: false },
        { template_id: 1, timestamp: 100, allowed: true },
      ],
    }));
    expect(readGroupState(sql).subscription_summary).toEqual({ allowed: 1, rejected: 0 });
    expect(readGroupState(sql).subscriptions).toContainEqual({ template_id: 1, timestamp: 100, allowed: true });
    expect(JSON.stringify(sql.exec("SELECT * FROM qq_group_state").toArray())).not.toMatch(/subscribe_id|hidden/);
  });
});

const enabled = { permission: "remove_member", group_authorized: true };
const bot = { member_openid: "bot", member_role: "admin", joined_at: "2026-09-11T15:10:00+08:00", admin_permissions: [enabled] };
function identify(sql: SqlStorage) {
  sql.exec("INSERT INTO qq_identity VALUES(1,2,'group','one',0)");
}

it("refreshes bot state from QQ, replacing missing grants but preserving unrelated group data", async () => {
  await inGroup("one", async (sql, apply) => {
    identify(sql);
    const signal = new AbortController().signal;
    sql.exec("INSERT INTO qq_group_state VALUES('join_reminders_enabled','true',10,'settings')");
    apply(group("GROUP_MSG_RECEIVE", 10));
    apply(group("GROUP_MEMBER_ROLE_CHANGE", 20, {
      member_role: "admin", admin_permissions: [{ permission: "at_all_members", group_authorized: true }],
    }));
    apply(group("GROUP_BOT_PROACTIVE_MSG_CHANGE", 30, { allow_proactive_msg: true }));
    const updated = await syncBotState(sql, { query: async (request, passedSignal) => {
      expect(request).toEqual({ scope: "group", targetId: "one", action: "bot_state" });
      expect(passedSignal).toBe(signal);
      return { ...bot, recv_msg_setting: "all", allow_proactive_msg: false, extra: "hidden" };
    } }, "one", signal);
    const expected = {
      member_role: "admin", admin_permissions: { remove_member: true }, allow_proactive_msg: false,
      recv_msg_setting: "all", legacy_msg_enabled: true,
    };
    expect(updated).toEqual({ ...expected, member_openid: bot.member_openid, joined_at: bot.joined_at });
    expect(readGroupState(sql)).toEqual(expected);
    expect(groupProactiveAllowed(sql)).toBe(false);
    expect(sql.exec("SELECT value_json FROM qq_group_state WHERE state_key='join_reminders_enabled'").one().value_json).toBe("true");

    const sync = (data: Record<string, unknown>) => syncBotState(sql, { query: async () => data }, "one", signal);
    expect(await sync({ ...bot, admin_permissions: [{ ...enabled, group_authorized: false }] }))
      .toMatchObject({ admin_permissions: { remove_member: false }, recv_msg_setting: "all" });
    await sync({ member_role: "admin", member_openid: "bot" });
    expect(readGroupState(sql)).not.toHaveProperty("admin_permissions");
    await sync({ ...bot, member_role: "member" });
    expect(readGroupState(sql)).toEqual({ member_role: "member", legacy_msg_enabled: true, allow_proactive_msg: false, recv_msg_setting: "all" });
    expect(sql.exec("SELECT * FROM qq_turns").toArray()).toEqual([]);
  });
});

it("never authorizes using cached or malformed bot data after a failed, mismatched or cancelled lookup", async () => {
  await inGroup("one", async (sql, apply) => {
    identify(sql);
    const signal = new AbortController().signal;
    apply(group("GROUP_MEMBER_ROLE_CHANGE", 10, { member_role: "admin", admin_permissions: [enabled] }));
    const oldState = readGroupState(sql);
    for (const data of [
      { error: "qq_access_denied", member_role: "admin", secret: "hidden" },
      { ...bot, member_role: "administrator" }, { ...bot, member_openid: "../bot" }, { ...bot, truncated: true },
      { ...bot, joined_at: "invalid" }, { ...bot, allow_proactive_msg: 1 }, { ...bot, recv_msg_setting: "none" },
      { ...bot, admin_permissions: [enabled, enabled] }, { ...bot, admin_permissions: { remove_member: true } },
      { ...bot, admin_permissions: [{ ...enabled, group_authorized: "true" }] },
      { ...bot, admin_permissions: [{ ...enabled, permission: "other" }] },
    ]) {
      expect(await syncBotState(sql, { query: async () => data }, "one", signal)).toEqual({ error: expect.any(String) });
    }
    const controller = new AbortController();
    const aborted = await syncBotState(sql, { query: async () => { controller.abort(); return bot; } }, "one", controller.signal);
    expect(aborted).toEqual({ error: "qq_aborted" });
    let calls = 0;
    const client = { query: async () => { calls++; throw new Error("hidden"); } };
    expect(await syncBotState(sql, client, "two", signal)).toEqual({ error: expect.any(String) });
    expect(await syncBotState(sql, client, "one", controller.signal)).toEqual({ error: "qq_aborted" });
    expect(calls).toBe(0);
    expect(await syncBotState(sql, client, "one", signal)).toEqual({ error: "qq_query_failed" });
    expect(readGroupState(sql)).toEqual(oldState);
  });
});

it.each(["role", "permission"] as const)("fails closed if a same-second %s revocation arrives during refresh", async kind => {
  await inGroup("one", async (sql, apply) => {
    identify(sql);
    const signal = new AbortController().signal;
    const second = Math.floor(Date.now() / 1000) * 1000;
    apply(group("GROUP_MEMBER_ROLE_CHANGE", second, { member_role: "admin", admin_permissions: [enabled] }));
    const result = await syncBotState(sql, { query: async () => {
      apply({ ...group(kind === "role" ? "GROUP_MEMBER_ROLE_CHANGE" : "GROUP_BOT_PERMISSION_CHANGE", second,
        kind === "role" ? { member_role: "member" } : { changes: [{ permission: "remove_member", enabled: false }] }),
        eventId: "revocation" });
      return bot;
    } }, "one", signal);
    expect(result).toEqual({ error: "qq_state_changed" });
    expect(readGroupState(sql)).toEqual(kind === "role" ? { member_role: "member" }
      : { member_role: "admin", admin_permissions: { remove_member: false } });
  });
});

it("keeps a later snapshot, then accepts the following QQ push at second precision", async () => {
  await inGroup("one", async (sql, apply) => {
    identify(sql);
    const signal = new AbortController().signal;
    const result = await syncBotState(sql, { query: async () => {
      const current = await syncBotState(sql, { query: async () => ({ ...bot, admin_permissions: [] }) }, "one", signal);
      expect(current.member_role).toBe("admin");
      return bot;
    } }, "one", signal);
    expect(result).toEqual({ error: "qq_state_changed" });
    expect(readGroupState(sql)).toEqual({ member_role: "admin" });
    apply(group("GROUP_MEMBER_ROLE_CHANGE", Math.floor(Date.now() / 1000) * 1000, { member_role: "member" }));
    expect(readGroupState(sql)).toEqual({ member_role: "member" });
  });
});

it("honors a same-role permission snapshot that revokes a grant within the same second", async () => {
  await inGroup("one", async (sql, apply) => {
    identify(sql);
    const signal = new AbortController().signal;
    const second = Math.floor(Date.now() / 1000) * 1000;
    const role = group("GROUP_MEMBER_ROLE_CHANGE", second, { member_role: "admin", admin_permissions: [enabled] });
    apply(role);
    const result = await syncBotState(sql, { query: async () => {
      apply({ ...role, eventId: "second-role", summary: {
        ...role.summary, admin_permissions: [{ ...enabled, group_authorized: false }],
      } });
      return bot;
    } }, "one", signal);
    expect(result).toEqual({ error: "qq_state_changed" });
    apply(role);
    expect(readGroupState(sql)).toEqual({ member_role: "admin", admin_permissions: { remove_member: false } });
  });
});

it("does not revive a same-second revoked permission when its role snapshot is delivered later", async () => {
  await inGroup("one", (sql, apply) => {
    apply(group("GROUP_BOT_PERMISSION_CHANGE", 12, { changes: [{ permission: "remove_member", enabled: false }] }));
    apply(group("GROUP_MEMBER_ROLE_CHANGE", 12, { member_role: "admin", admin_permissions: [enabled] }));
    expect(readGroupState(sql)).toEqual({ member_role: "admin", admin_permissions: { remove_member: false } });
  });
});

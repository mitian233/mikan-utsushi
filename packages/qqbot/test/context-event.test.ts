import { describe, expect, it } from "vitest";
import { normalizeQQContextEvent } from "../src/index";

const seconds = 1_796_119_332;
const group = { group_openid: "group-A", timestamp: seconds };
const user = { openid: "user-B", timestamp: seconds };
function parse(t: string, d: Record<string, unknown>, id?: string) {
  return normalizeQQContextEvent({ op: 0, t, d, id });
}

describe("QQ context events", () => {
  it.each([
    ["GROUP_ADD_ROBOT", {}],
    ["GROUP_DEL_ROBOT", {}],
    ["GROUP_MEMBER_ADD", { member_openid: "member" }],
    ["GROUP_MEMBER_REMOVE", { member_openid: "member" }],
    ["GROUP_MEMBER_ROLE_CHANGE", { member_role: "admin" }],
    ["GROUP_BOT_RECV_SCOPE_CHANGE", { recv_msg_setting: "mention_and_context" }],
    ["GROUP_BOT_PROACTIVE_MSG_CHANGE", { allow_proactive_msg: false }],
    ["GROUP_BOT_PERMISSION_CHANGE", { changes: [{ permission: "remove_member", enabled: false }] }],
  ] as const)("keeps only the current group's %s summary", (type, changes) => {
    const event = parse(type, {
      ...group, ...changes, union_group_openid: "hidden", op_member_openid: "hidden", auth_token: "hidden",
      ...(type === "GROUP_MEMBER_REMOVE" ? { user_openid: "hidden" } : {}),
      ...(type === "GROUP_BOT_PERMISSION_CHANGE" ? { changes: [{ permission: "remove_member", enabled: false, token: "hidden" }] } : {}),
    }, "event-A");
    expect(event).toEqual({
      chatKind: "group", chatId: "group-A", eventId: "event-A",
      summary: { type, timestamp: seconds * 1000, ...changes },
    });
  });

  it.each(["FRIEND_ADD", "FRIEND_DEL", "C2C_MSG_RECEIVE", "C2C_MSG_REJECT"])("isolates %s from other users", type => {
    const event = parse(type, {
      ...user, scene: 1003, author: { union_openid: "hidden" }, scene_param: "hidden", short_code: "hidden",
    });
    expect(event).toMatchObject({ chatKind: "c2c", chatId: "user-B" });
    expect(event?.summary).toEqual({ type, timestamp: seconds * 1000, ...(type === "FRIEND_ADD" ? { scene: 1003 } : {}) });
    expect(JSON.stringify(event)).not.toContain("hidden");
  });

  it("deduplicates envelope-less events without merging members with identical timestamps", () => {
    const join = (member_openid: string) => parse("GROUP_MEMBER_ADD", { ...group, member_openid });
    const first = join("one")!;
    expect(first.eventId.length).toBeLessThanOrEqual(256);
    expect(join("one")).toEqual(first);
    expect(join("two")?.eventId).not.toBe(first.eventId);
    expect(parse("GROUP_ADD_ROBOT", group, "a".repeat(300))).toBeNull();
  });

  it("keeps only subscription counts, scoped to exactly one chat", () => {
    const result = [{ op: 1, update_ts: seconds, subscribe_id: "hidden" }, { op: 2, subscribe_ts: seconds - 1 }];
    const subscribe = (ids: object) => parse("SUBSCRIBE_MESSAGE_STATUS", { ...ids, result });
    expect(subscribe({ openid: "user" })?.summary).toEqual({
      type: "SUBSCRIBE_MESSAGE_STATUS", timestamp: seconds * 1000, allowed: 1, rejected: 1,
    });
    expect(subscribe({ group_openid: "group" })).toMatchObject({ chatKind: "group", chatId: "group" });
    expect(subscribe({ group_openid: "group", openid: "user" })).toBeNull();
  });

  it("accepts only passive interaction types with consistent scope, dropping callback data", () => {
    const interaction = (override: object) => parse("INTERACTION_CREATE", {
      id: "interaction", scene: "c2c", chat_type: 2, user_openid: "user", timestamp: "2026-07-20T21:53:54+08:00",
      type: 13, data: { type: 13, resolved: { feedback_opt: "LIKE", checked: 1, button_data: "hidden" } },
      ...override,
    });
    expect(interaction({})?.summary).toEqual({
      type: "INTERACTION_CREATE", timestamp: Date.parse("2026-07-20T21:53:54+08:00"), interaction_type: 13,
      feedback_opt: "LIKE", checked: 1,
    });
    expect(interaction({ scene: "group", chat_type: 1, group_openid: "g", user_openid: undefined, type: 14, data: {} }))
      .toMatchObject({ chatKind: "group", chatId: "g", summary: { interaction_type: 14 } });
    for (const invalid of [
      { type: 11, data: {} }, { type: 12, data: {} }, { type: 14 }, { scene: "guild" }, { chat_type: 1 },
      { group_openid: "other" }, { openid: "other" }, { group_member_openid: "other" },
      { timestamp: "yesterday" }, { data: { resolved: { feedback_opt: "other" } } },
    ]) expect(interaction(invalid)).toBeNull();
  });

  it("rejects messages, unsupported types, ambiguous routing and malformed payloads", () => {
    for (const [type, data] of [
      ["GROUP_JOIN_REQUEST", group], ["GROUP_MESSAGE_CREATE", group], ["UNKNOWN", user],
      ["GROUP_MEMBER_ADD", group], ["GROUP_DEL_ROBOT", { ...group, openid: "other" }],
      ["FRIEND_ADD", { ...user, group_openid: "other" }], ["FRIEND_ADD", { ...user, timestamp: -1 }],
      ["FRIEND_DEL", { ...user, openid: " " }], ["C2C_MSG_RECEIVE", { ...user, timestamp: "missing" }],
      ["GROUP_BOT_PERMISSION_CHANGE", { ...group, changes: [{ permission: "other", enabled: true }] }],
      ["GROUP_BOT_RECV_SCOPE_CHANGE", { ...group, recv_msg_setting: "other" }],
      ["GROUP_BOT_PROACTIVE_MSG_CHANGE", { ...group, allow_proactive_msg: 1 }],
      ["GROUP_MEMBER_ROLE_CHANGE", { ...group, member_role: "root" }],
    ] as const) expect(parse(type, data)).toBeNull();
    expect(normalizeQQContextEvent({ op: 13, t: "FRIEND_ADD", d: user })).toBeNull();
  });
});

describe("group webhook summaries", () => {
  it.each(["GROUP_MSG_RECEIVE", "GROUP_MSG_REJECT"])("preserves %s without inferring current bot settings", type => {
    expect(parse(type, { ...group, op_member_openid: "hidden", allow_proactive_msg: true, recv_msg_setting: "all" })?.summary)
      .toEqual({ type, timestamp: seconds * 1000 });
  });

  it("keeps the three known permissions in a role snapshot with only boolean authorization flags", () => {
    const permissions = [
      { permission: "remove_member", group_authorized: false },
      { permission: "recall_others_message", group_authorized: true },
      { permission: "at_all_members", group_authorized: false },
    ];
    const role = (admin_permissions: unknown) => parse("GROUP_MEMBER_ROLE_CHANGE", {
      ...group, member_role: "admin", op_member_openid: "hidden", admin_permissions,
    });
    const event = role(permissions.map(item => ({ ...item, token: "hidden" })));
    expect(event?.summary).toEqual({
      type: "GROUP_MEMBER_ROLE_CHANGE", timestamp: seconds * 1000, member_role: "admin", admin_permissions: permissions,
    });
    expect(role([])?.summary.admin_permissions).toEqual([]);
    for (const invalid of [[{ permission: "unknown", group_authorized: true }], [{ permission: "remove_member", group_authorized: 1 }], [permissions[0], permissions[0]]]) {
      expect(role(invalid)).toBeNull();
    }
  });

  it("keeps group template decisions without subscription credentials or cross-chat details", () => {
    const type = "SUBSCRIBE_MESSAGE_STATUS";
    const result = [
      { template_id: 100, custom_template_id: "tpl_a", op: 1, update_ts: seconds, subscribe_id: "hidden" },
      { custom_template_id: "tpl_b", op: 2, subscribe_ts: seconds - 1, extra: "hidden" },
      { template_id: 101, op: 2, update_ts: seconds - 2 },
      { op: 1, subscribe_ts: seconds - 3, subscribe_id: "hidden" },
    ];
    const event = parse(type, { ...group, result }, "subscribe-event");
    expect(event?.summary).toEqual({
      type, timestamp: seconds * 1000, allowed: 2, rejected: 2,
      subscriptions: [
        { template_id: 100, custom_template_id: "tpl_a", allowed: true, timestamp: seconds * 1000 },
        { custom_template_id: "tpl_b", allowed: false, timestamp: (seconds - 1) * 1000 },
        { template_id: 101, allowed: false, timestamp: (seconds - 2) * 1000 },
      ],
    });
    expect(JSON.stringify(event)).not.toContain("hidden");
    expect(parse(type, { ...user, result })?.summary).toEqual({ type, timestamp: seconds * 1000, allowed: 2, rejected: 2 });
    const large = { op: 0, t: type, d: { ...group, result: Array(50).fill(result[0]) } };
    expect(normalizeQQContextEvent(large, () => "opaque")?.eventId).toBe("context:opaque");
  });

  it("retains only application time, source and automatic approval with a stable opaque ID", () => {
    const type = "GROUP_JOIN_REQUEST", apply_at = "2026-08-05T16:21:40+08:00";
    const request = (extra: object, id?: string) => normalizeQQContextEvent({
      op: 0, t: type, id, d: {
        ...group, apply_at, apply_source: "invited", join_request_id: "hidden-first", member_openid: "hidden-member",
        username: "hidden-name", invited_by: "hidden-invite", verify_info: { verify_message: "hidden-answer" },
        auto_approved: { strategy_id: "hidden-strategy" }, ...extra,
      },
    }, value => value === "hidden-first" ? "digest-A" : "digest-B");
    const first = request({})!;
    expect(first.summary).toEqual({ type, timestamp: Date.parse(apply_at), apply_source: "invited", auto_approved: true });
    expect(JSON.stringify(first)).not.toContain("hidden");
    expect(request({ username: "different" })?.eventId).toBe(first.eventId);
    expect(request({ join_request_id: "hidden-second" })?.eventId).not.toBe(first.eventId);
    expect(request({ auto_approved: null }, "new-envelope")?.eventId).toBe(first.eventId);
    expect(request({ join_request_id: undefined }, "fallback")?.eventId).toBe("fallback");
    expect(request({ join_request_id: undefined })).toBeNull();
    expect(request({ join_request_id: "  " })).toBeNull();
    expect(normalizeQQContextEvent({ op: 0, t: type, d: { ...group, apply_at, join_request_id: "secret" } })).toBeNull();
    expect(request({ auto_approved: true, apply_source: "self_apply" })?.summary).toMatchObject({ apply_source: "self_apply", auto_approved: false });
    expect(request({ auto_approved: null, apply_source: "unknown" })?.summary).toEqual({ type, timestamp: Date.parse(apply_at), auto_approved: false });
    for (const invalid of [null, seconds, "yesterday", "2026-08-05", "2026-08-05T12:00:00"]) expect(request({ apply_at: invalid })).toBeNull();
  });
});

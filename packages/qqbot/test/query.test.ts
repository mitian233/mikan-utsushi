import { describe, expect, it } from "vitest";
import { QQBotClient, type QQQueryRequest } from "../src/index";

const group = { scope: "group", targetId: "current/group" } as const;
const info = { ...group, action: "group_info" } as const;
const user = { scope: "c2c", targetId: "current?user", action: "user_info" } as const;
const base = "https://example.test/api/v2/groups/current%2Fgroup/";
const secret = "synthetic-secret";

function fixture(replies: (Response | Error)[], requestTimeoutMs = 1000) {
  const calls: { url: string; init?: RequestInit }[] = [];
  const client = new QQBotClient({
    appId: "app-id", appSecret: secret, apiBase: "https://example.test/api/", tokenUrl: "https://example.test/token",
    requestTimeoutMs,
    fetchFn: async (url, init) => {
      calls.push({ url: String(url), init });
      const result = replies.shift();
      if (result instanceof Error) throw result;
      if (!result) throw new Error("Unexpected request");
      return result;
    },
  });
  return { calls, client };
}

const token = () => Response.json({ access_token: "test-token", expires_in: 3600 });

describe("QQBotClient read-only queries", () => {
  it("uses QQ's current API host by default", async () => {
    const urls: string[] = [];
    const client = new QQBotClient({
      appId: "app-id", appSecret: secret,
      fetchFn: async (url, init) => {
        urls.push(new Request(url, init).url);
        return urls.length === 1 ? token() : Response.json({ username: "name" });
      },
    });
    await client.query(user);
    expect(urls[1]).toBe("https://api.bot.qq.com/v2/users/current%3Fuser/info");
  });

  it("reuses authentication across scoped GET requests and returns only documented conversation fields", async () => {
    const groupInfo = { group_openid: "current/group", group_name: "example", group_tags: ["topic"], group_class_text: "interest",
      group_member_num: 50, group_finger_memo: "about", owner_openid: "member" };
    const userInfo = { username: "name", avatar: "https://example.test/avatar", allow_proactive_msg: false };
    const { calls, client } = fixture([token(),
      Response.json({ ...groupInfo, union_group_openid: secret, owner_union_openid: secret, extra: secret }),
      Response.json({ ...userInfo, union_openid: secret, auth_token: secret }),
    ]);
    expect(await client.query(info)).toEqual(groupInfo);
    expect(await client.query(user)).toEqual(userInfo);
    expect(calls.map(call => call.url)).toEqual(["https://example.test/token", base + "info",
      "https://example.test/api/v2/users/current%3Fuser/info"]);
    expect(calls.every(call => call.init?.redirect === "manual")).toBe(true);
    for (const { init } of calls.slice(1)) {
      expect(init?.method).toBe("GET");
      expect(init?.body).toBeUndefined();
      expect(new Headers(init?.headers).get("authorization")).toBe("QQBot test-token");
    }
  });

  it("encodes cursors and bounds announcement content", async () => {
    const announcement = { content: "welcome", publish_time: "2026-12-18", pinned: false, publisher_openid: "m",
      publisher_name: "name", read_count: 2, images: ["https://example.test/image"], type: "announcement" };
    const { calls, client } = fixture([token(), Response.json({ announces: [{ ...announcement, token: secret }], next_cursor: "c" }),
      Response.json({ announces: Array(8).fill({ content: "x".repeat(4000) }) })]);
    expect(await client.query({ ...group, action: "group_announcements", cursor: "c&limit=9+?" }))
      .toEqual({ announces: [announcement], next_cursor: "c" });
    const url = new URL(calls[1]!.url);
    expect(url.origin + url.pathname).toBe(base + "announces");
    expect(Object.fromEntries(url.searchParams.entries())).toEqual({ limit: "5", cursor: "c&limit=9+?" });
    const result = await client.query({ ...group, action: "group_announcements" });
    expect(result.announces).toHaveLength(5);
    expect(result.truncated).toBe(true);
    expect(JSON.stringify(result).length).toBeLessThan(12000);
  });

  it.each([
    "https://name:password@example.test/avatar", "http://example.test/file?auth_token=secret",
    "https://example.test/file?access_token=secret", "https://example.test/file?Token=secret",
    "https://example.test/file#access_token=secret", "data:text/plain,secret", "not-a-link",
  ])("rejects unsafe avatar and announcement URLs (%s)", async unsafe => {
    const safe = "https://example.test/image?size=100";
    const { client } = fixture([token(), Response.json({ username: "user", avatar: unsafe }),
      Response.json({ announces: [{ images: [unsafe, safe] }] })]);
    expect(await client.query(user)).toEqual({ username: "user" });
    expect(await client.query({ ...group, action: "group_announcements" })).toEqual({ announces: [{ images: [safe] }] });
  });

  it("marks clipped text, nested lists and omitted overlong URLs without affecting subsequent results", async () => {
    const members = Array(31).fill({ member_openid: "member" });
    const { client } = fixture([token(),
      Response.json({ announces: [{ content: "x".repeat(1601) }] }),
      Response.json({ members, next_cursor: "next" }), Response.json({ members }),
      Response.json({ global_rule: { recurring_rules: Array(11).fill({ task_id: "task" }) } }),
      Response.json({ username: "user", avatar: "https://example.test/" + "x".repeat(1024) }),
      Response.json({ members: [], next_cursor: "x".repeat(1025) }),
      Response.json({ username: "user" }),
    ]);
    expect(await client.query({ ...group, action: "group_announcements" }))
      .toEqual({ announces: [{ content: "x".repeat(1600) }], truncated: true });
    for (const action of ["group_members", "group_mute_status"] as const) {
      const result = await client.query({ ...group, action });
      expect(result.members).toHaveLength(30);
      expect(result.truncated).toBe(true);
    }
    expect(await client.query({ ...group, action: "group_mute_status" })).toHaveProperty("truncated", true);
    expect(await client.query(user)).toEqual({ username: "user", truncated: true });
    expect(await client.query({ ...group, action: "group_members" })).toEqual({ members: [], truncated: true });
    expect(await client.query(user)).toEqual({ username: "user" });
  });

  it("keeps only per-group member fields, bot permissions and mute status", async () => {
    const member = { member_openid: "m", username: "member", member_role: "owner", bot: false, joined_at: "date" };
    const permission = { permission: "at_all_members", group_authorized: true };
    const rule = { task_id: "task", start_time: "20:00", end_time: "21:00", weekdays: [2], enabled: true };
    const { calls, client } = fixture([token(),
      Response.json({ members: [{ ...member, union_openid: secret }], next_cursor: "" }),
      Response.json({ ...member, union_openid: secret }),
      Response.json({ recv_msg_setting: "all", member_role: "admin", admin_permissions: [{ ...permission, token: secret }] }),
      Response.json({ global_rule: { mode: "schedule", recurring_rules: [{ ...rule, token: secret }] },
        members: [{ member_openid: "m", mute_expire_at: "later", username: "member", union_openid: secret }] }),
    ]);
    expect(await client.query({ ...group, action: "group_members", cursor: "next" })).toEqual({ members: [member], next_cursor: "" });
    expect(await client.query({ ...group, action: "group_member", memberId: "m/1" })).toEqual(member);
    expect(await client.query({ ...group, action: "bot_state" })).toEqual({
      recv_msg_setting: "all", member_role: "admin", admin_permissions: [permission],
    });
    expect(await client.query({ ...group, action: "group_mute_status" })).toEqual({
      global_rule: { mode: "schedule", recurring_rules: [rule] }, members: [{ member_openid: "m", mute_expire_at: "later", username: "member" }],
    });
    expect(calls.slice(1).map(call => call.url)).toEqual(["members?cursor=next", "members/m%2F1", "bot_state", "restrict_chat_setting"].map(path => base + path));
  });

  it.each([
    ["group_join_requests", "join_request_list", "list"],
    ["group_blacklist", "member_blacklist", "users"],
  ] as const)("reports only the current page count for %s", async (action, path, key) => {
    const { calls, client } = fixture([token(), Response.json({ [key]: [{ username: secret, verify_info: secret }], next_cursor: "b" })]);
    expect(await client.query({ ...group, action, cursor: "a" })).toEqual({ count: 1, next_cursor: "b" });
    const url = new URL(calls[1]!.url);
    expect(url.origin + url.pathname).toBe(base + path);
    expect(Object.fromEntries(url.searchParams.entries())).toEqual({ limit: "5", cursor: "a" });
  });

  it("rejects invalid identifiers, scope, action and query parameters before acquiring credentials", async () => {
    const { calls, client } = fixture([]);
    for (const request of [
      { ...user, action: "group_info" }, { ...group, action: "user_info" }, { ...group, action: "toString" },
      { ...info, targetId: "" }, { ...user, targetId: ".." }, { ...group, action: "group_member", memberId: "." },
      { ...group, action: "group_member" }, { ...group, action: "group_members", cursor: "x".repeat(1025) },
      { ...info, cursor: "abc" }, { ...info, memberId: "abc" }, { ...user, cursor: "abc" }, { ...user, memberId: "abc" },
    ]) {
      expect(await client.query(request as QQQueryRequest)).toEqual({ error: "qq_invalid_request" });
    }
    expect(calls).toHaveLength(0);
  });

  it("keeps HTTP, QQ, credential, transport and invalid response errors free of raw messages", async () => {
    const { client } = fixture([new Error(secret), token(),
      new Response(secret, { status: 429 }), Response.json({ code: 11253, message: secret }),
      Response.json({ code: 40184001, message: secret }, { status: 403 }), new Error(secret),
      new Response(secret), Response.json({ group_name: { token: secret } }), Response.json({ group_name: "x".repeat(100_000) }),
    ]);
    expect(await client.query(info)).toEqual({ error: "qq_auth_failed" });
    expect(await client.query(info)).toEqual({ error: "qq_query_failed", status: 429 });
    expect(await client.query(info)).toMatchObject({ error: "qq_access_denied", code: 11253 });
    expect(await client.query(user)).toMatchObject({ error: "qq_access_denied", status: 403 });
    expect(await client.query(info)).toEqual({ error: "qq_query_failed" });
    for (let index = 0; index < 3; index++) expect(await client.query(info)).toEqual({ error: "qq_invalid_response" });
  });

  it("honors cancellation and bounds body parsing even for a stalled stream", async () => {
    const { client, calls } = fixture([token(), new Response(new ReadableStream<Uint8Array>())], 20);
    const controller = new AbortController();
    controller.abort(new Error(secret));
    expect(await client.query(info, controller.signal)).toEqual({ error: "qq_aborted" });
    expect(calls).toHaveLength(0);
    expect(await client.query(info)).toEqual({ error: "qq_timeout" });
    expect(calls[1]!.init?.signal?.aborted).toBe(true);
  });

  it("never follows redirects on either request", async () => {
    const redirect = () => Response.redirect("https://elsewhere.example.test/", 302);
    const { calls, client } = fixture([redirect(), token(), redirect()]);
    expect(await client.query(info)).toEqual({ error: "qq_auth_failed" });
    expect(await client.query(info)).toEqual({ error: "qq_query_failed", status: 302 });
    expect(calls.map(call => new Request(call.url, call.init).redirect)).toEqual(["manual", "manual", "manual"]);
  });
});

it("rejects malformed bot permissions before projecting fields or trimming lists", async () => {
  const permission = { permission: "remove_member", group_authorized: true };
  const invalid = [
    [permission, null], [permission, {}], [permission, { permission: "at_all_members" }],
    [permission, { permission: "unknown", group_authorized: false }], [permission, { ...permission, group_authorized: false }],
    [permission, { permission: "at_all_members", group_authorized: true }, { permission: "recall_others_message", group_authorized: true }, permission],
    [{ ...permission, group_authorized: 1 }], "admin",
  ];
  const { client } = fixture([token(), ...invalid.map(admin_permissions => Response.json({
    member_role: "admin", member_openid: "bot", admin_permissions,
  }))]);
  for (const _ of invalid) expect(await client.query({ ...group, action: "bot_state" })).toEqual({ error: "qq_invalid_response" });
});

it("never promotes a truncated or explicitly invalid bot_state response to a grant", async () => {
  const state = { member_role: "admin", member_openid: "bot", admin_permissions: [{ permission: "remove_member", group_authorized: true }] };
  const malformed = [{ code: "11253" }, { truncated: true }, { allow_proactive_msg: "false" }, { recv_msg_setting: 1 }];
  const { client } = fixture([token(), ...malformed.map(extra => Response.json({ ...state, ...extra }))]);
  for (const _ of malformed) expect(await client.query({ ...group, action: "bot_state" })).toEqual({ error: "qq_invalid_response" });
});

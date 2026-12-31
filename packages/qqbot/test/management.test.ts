import { describe, expect, it, vi } from "vitest";
import { QQBotClient, type QQGroupAdminRequest } from "../src/index";

const base = "https://qq.fixture.test/v2/groups/current%2Fgroup/";
const target = { targetId: "current/group", memberId: "member/one" };
const recall = { action: "recall_message", targetId: target.targetId, messageId: "msg?1" } as const;
const token = () => Response.json({ access_token: "test-token", expires_in: 3600 });
const expireAt = new Date(Date.now() + 60_000).toISOString();

function fixture(replies: (Response | Error)[], requestTimeoutMs = 1000) {
  const calls: { url: string; init?: RequestInit }[] = [];
  const client = new QQBotClient({
    appId: "test-app", appSecret: "test-secret", apiBase: "https://qq.fixture.test/", tokenUrl: "https://auth.fixture.test/",
    requestTimeoutMs, fetchFn: async (url, init) => {
      calls.push({ url: String(url), init });
      const reply = replies.shift();
      if (!reply) throw new Error("Unexpected fetch");
      if (reply instanceof Error) throw reply;
      return reply;
    },
  });
  return { client, calls };
}

describe("QQ group management", () => {
  it("sends one scoped request per action, including separate add/update and explicit deny-and-block", async () => {
    const cases: [QQGroupAdminRequest, string, unknown, Response][] = [
      [{ ...target, action: "mute_member", expireAt }, "restrict_chat_setting",
        { members: [{ op: "add", member_openid: target.memberId, mute_expire_at: expireAt }] }, Response.json({})],
      [{ ...target, action: "mute_member", update: true, expireAt }, "restrict_chat_setting",
        { members: [{ op: "update", member_openid: target.memberId, mute_expire_at: expireAt }] }, new Response(null)],
      [{ ...target, action: "unmute_member" }, "restrict_chat_setting",
        { members: [{ op: "del", member_openid: target.memberId }] }, Response.json({})],
      [{ ...target, action: "remove_member" }, "batch_remove_members",
        { member_openids: [target.memberId] }, Response.json({ remove_members_result: "success" })],
      [recall, "messages/msg%3F1", undefined, new Response("")],
      [{ ...target, action: "approve_join", requestId: "request" }, "approval_join_request/member%2Fone",
        { op: "approve", join_request_id: "request" }, Response.json({})],
      [{ ...target, action: "decline_join", requestId: "request", addToBlacklist: false }, "approval_join_request/member%2Fone",
        { op: "decline", join_request_id: "request" }, Response.json({})],
      [{ ...target, action: "decline_join", requestId: "request", addToBlacklist: true }, "approval_join_request/member%2Fone",
        { op: "decline", join_request_id: "request", add_to_member_blacklist: true }, Response.json({})],
      [{ ...target, action: "unblacklist_member" }, "member_blacklist",
        { op: "del", member_openids: [target.memberId] }, Response.json({ fail_openids: [] })],
    ];
    const { client, calls } = fixture([token(), ...cases.map(row => row[3])]);
    for (const [request, path, body] of cases) {
      const before = vi.fn(() => true);
      expect(await client.manage(request, undefined, before)).toEqual({ ok: true });
      expect(before).toHaveBeenCalledTimes(1);
      const { url, init } = calls.at(-1)!;
      expect(url).toBe(base + path);
      expect(init?.method).toBe(body ? "POST" : "DELETE");
      expect(init?.redirect).toBe("manual");
      expect(new Headers(init?.headers).get("authorization")).toBe("QQBot test-token");
      expect(init?.body ? JSON.parse(String(init.body)) : undefined).toEqual(body);
    }
    expect(calls).toHaveLength(1 + cases.length);
  });

  it("rejects missing targets, invalid operations and unsafe durations before authentication", async () => {
    const { client, calls } = fixture([]);
    for (const input of [
      { ...recall, targetId: "." }, { ...recall, messageId: ".." }, { ...target, action: "unmute_member", memberId: "" },
      { ...target, action: "approve_join" }, { ...target, action: "decline_join", requestId: " " },
      { ...target, action: "mute_member", expireAt: "bad" }, { ...target, action: "mute_member", expireAt: new Date(0).toISOString() },
      { ...target, action: "mute_member", expireAt: new Date(Date.now() + 31 * 86400000).toISOString() },
      { ...target, action: "delete_group" }, { ...target, action: "decline_join", requestId: "request", addToBlacklist: "yes" },
    ]) expect(await client.manage(input as QQGroupAdminRequest)).toEqual({ error: "qq_invalid_request" });
    expect(calls).toHaveLength(0);
  });

  it("checks the live dispatch guard after authentication and never retries an uncertain write", async () => {
    const { client, calls } = fixture([token(), new Error("sensitive"), new Response(new ReadableStream<Uint8Array>())], 30);
    let seen = 0;
    expect(await client.manage(recall, undefined, () => { seen = calls.length; return false; })).toEqual({ error: "qq_dispatch_blocked" });
    expect(seen).toBe(1);
    const abort = new AbortController();
    expect(await client.manage(recall, abort.signal, () => { abort.abort(); return true; })).toEqual({ error: "qq_aborted" });
    expect(calls).toHaveLength(1);
    expect(await client.manage(recall)).toEqual({ error: "qq_outcome_unknown" });
    expect(await client.manage(recall)).toEqual({ error: "qq_outcome_unknown" });
    expect(calls).toHaveLength(3);
    expect(calls.at(-1)?.init?.signal?.aborted).toBe(true);
  });

  it("reports failures without raw QQ responses, treating malformed success bodies as unknown", async () => {
    const { client, calls } = fixture([
      new Error("sensitive"), token(), Response.json({ code: 40062003, message: "sensitive" }, { status: 403 }),
      Response.json({ code: 11253, message: "sensitive" }), Response.redirect("https://example.test/", 302),
      Response.json({ fail_openids: ["sensitive"] }), Response.json({ remove_members_result: "failed" }),
      Response.json({}), new Response("sensitive"), Response.json({ code: "invalid" }),
    ]);
    const before = vi.fn(() => true);
    expect(await client.manage(recall, undefined, before)).toEqual({ error: "qq_auth_failed" });
    expect(before).not.toHaveBeenCalled();
    expect(await client.manage(recall)).toEqual({ error: "qq_access_denied", code: 40062003, status: 403 });
    expect(await client.manage(recall)).toMatchObject({ error: "qq_access_denied", code: 11253 });
    expect(await client.manage(recall)).toMatchObject({ error: "qq_management_failed", status: 302 });
    for (const action of ["unblacklist_member", "remove_member"] as const) {
      expect(await client.manage({ ...target, action })).toMatchObject({ error: "qq_management_failed" });
    }
    expect(await client.manage({ ...target, action: "remove_member" })).toEqual({ error: "qq_outcome_unknown" });
    expect(await client.manage(recall)).toEqual({ error: "qq_outcome_unknown" });
    expect(await client.manage(recall)).toEqual({ error: "qq_outcome_unknown" });
    expect(calls).toHaveLength(10);
  });
});

describe("resolveGroupTarget", () => {
  const match = { username: "name", member_openid: "member", join_request_id: "request", verify_info: { answer: "sensitive" } };
  const other = { ...match, username: "nickname", member_openid: "other" };
  const page = (list: unknown[], next_cursor = "") => Response.json({ list, next_cursor });

  it("looks up exact names across complete pages and returns only necessary IDs", async () => {
    const { client, calls } = fixture([token(), page([other], "next&x=1"), page([match]), Response.json({ users: [match], next_cursor: "" })]);
    expect(await client.resolveGroupTarget(target.targetId, "join", "name")).toEqual({ memberId: "member", requestId: "request" });
    expect(await client.resolveGroupTarget(target.targetId, "blacklist", "name")).toEqual({ memberId: "member" });
    expect(calls.slice(1).map(c => c.url.split("?")[0])).toEqual([base + "join_request_list", base + "join_request_list", base + "member_blacklist"]);
    expect(new URL(calls[2]!.url).searchParams.get("cursor")).toBe("next&x=1");
    for (const { init } of calls.slice(1)) expect(init).toMatchObject({ method: "GET", redirect: "manual" });
  });

  it("rejects ambiguous, incomplete or malformed lists instead of operating on a partial match", async () => {
    const { client } = fixture([token(),
      page([match], "next"), page([{ ...match, member_openid: "second" }]), page([other]),
      Response.json({ list: [match] }), page([match, {}]), page([{ ...match, join_request_id: undefined }]),
      page([match], "cursor"), page([], "cursor"), Response.json({ code: 11253, message: "sensitive" }),
      ...Array.from({ length: 5 }, (_, i) => page(i ? [] : [match], String(i + 1))),
    ]);
    const resolve = () => client.resolveGroupTarget(target.targetId, "join", "name");
    expect(await resolve()).toEqual({ error: "qq_ambiguous_target" });
    expect(await resolve()).toEqual({ error: "qq_target_not_found" });
    for (let i = 0; i < 4; i++) expect(await resolve()).toEqual({ error: "qq_incomplete_list" });
    expect(await resolve()).toEqual({ error: "qq_access_denied" });
    expect(await resolve()).toEqual({ error: "qq_incomplete_list" });
  });
});

describe("QQ group delivery authorization", () => {
  const group = { scope: "group", targetId: target.targetId } as const;

  it("requires a live dispatch guard for every supported group-wide mention", async () => {
    const { client, calls } = fixture([]);
    for (const text of ["<qqbot-at-everyone />", "x <qqbot-at-everyone/>", "@everyone hello", "hi <@all>"]) {
      expect(await client.sendText(group, text)).toEqual({ outcome: "failed", status: 0 });
    }
    expect(calls).toHaveLength(0);
  });

  it("checks the guard after fetching the token and accepts only bounded response reference IDs", async () => {
    const { client, calls } = fixture([token(), ...["idx", "", "x".repeat(257), 42].map(ref_idx =>
      Response.json({ id: "confirmed", ext_info: { ref_idx, extra: "hidden" } }))]);
    let dispatchCount = -1;
    expect(await client.sendText(group, "text", undefined, () => { dispatchCount = calls.length; return false; }))
      .toEqual({ outcome: "failed", status: 0 });
    expect(dispatchCount).toBe(1);
    expect(calls).toHaveLength(1);
    expect(await client.sendText(group, "<qqbot-at-everyone />", undefined, () => true))
      .toEqual({ outcome: "sent", messageId: "confirmed", refIdx: "idx" });
    for (let i = 0; i < 3; i++) expect(await client.sendText(group, "text")).toEqual({ outcome: "sent", messageId: "confirmed" });
  });
});

it("refuses partial target lists and unconfirmed successful responses", async () => {
  const { client } = fixture([token(),
    Response.json({ users: [{ username: "name", member_openid: "member" }], truncated: true, next_cursor: "" }),
    Response.json({ error: "sensitive" }), new Response(null, { status: 202 }),
  ]);
  expect(await client.resolveGroupTarget(target.targetId, "blacklist", "name")).toEqual({ error: "qq_incomplete_list" });
  expect(await client.manage(recall)).toEqual({ error: "qq_outcome_unknown" });
  expect(await client.manage(recall)).toEqual({ error: "qq_outcome_unknown" });
});

import { env, reset, runInDurableObject } from "cloudflare:test";
import { afterEach, expect, it } from "vitest";
import { normalizeQQMessage } from "@mikan-utsushi/qqbot";
import type { GroupChatAgent } from "../../src/agents/group-chat-agent";
import { initializeSchema } from "../../src/agents/schema";
import { fixtureConfig, fixtureMessage } from "./runtime-fixtures";

afterEach(async () => { await reset(); });

it("adds the nullable details column to existing conversations without rewriting history", async () => {
  const ns = env.GROUP_CHAT_AGENT as DurableObjectNamespace;
  await runInDurableObject(ns.get(ns.idFromName("qq:group:upgrade")), async (_instance, state) => {
    const sql = state.storage.sql;
    if (sql.exec("PRAGMA table_info(qq_messages)").toArray().some(column => column.name === "qq_details_json")) {
      sql.exec("ALTER TABLE qq_messages DROP COLUMN qq_details_json");
    }
    sql.exec("INSERT INTO qq_events VALUES ('old',0)");
    sql.exec("INSERT INTO qq_messages (direction,event_id,status,text,created_at) VALUES ('inbound','old','pending','legacy',0)");
    initializeSchema(state.storage);
    initializeSchema(state.storage);
    expect(sql.exec("SELECT text,qq_details_json FROM qq_messages").toArray()).toEqual([{ text: "legacy", qq_details_json: null }]);
    expect(() => sql.exec("UPDATE qq_messages SET qq_details_json='[]'")).toThrow();
  });
});

it.each(["completed", "failed"])("retains details across retries and clears them on %s turns", async status => {
  const ns = env.GROUP_CHAT_AGENT as DurableObjectNamespace;
  await runInDurableObject(ns.get(ns.idFromName("qq:group:fixture")), async (instance, state) => {
    const agent = instance as Omit<GroupChatAgent, never> & { getRuntimeConfig(): typeof fixtureConfig };
    const sql = state.storage.sql;
    agent.getRuntimeConfig = () => fixtureConfig;
    const details = () => sql.exec<{ qq_details_json: string | null }>("SELECT qq_details_json FROM qq_messages WHERE event_id='evt'").toArray()[0]!.qq_details_json;
    const message = normalizeQQMessage({
      op: 0, t: "GROUP_AT_MESSAGE_CREATE", d: {
        id: "evt", group_openid: "fixture", author: { member_openid: "speaker", member_role: "owner" },
        attachments: [{ content_type: "voice", asr_refer_text: "transcript-marker", url: "https://example.test/voice" }],
      },
    })!;
    await agent.receiveMessage(message);
    await agent.receiveMessage({ ...fixtureMessage("plain"), text: "no details" });
    await agent.flushPending();
    expect(JSON.parse(details()!)).toMatchObject({ author: { member_role: "owner" }, attachments: [{ asr_refer_text: "transcript-marker" }] });
    expect(sql.exec("SELECT qq_details_json FROM qq_messages WHERE event_id='event-plain'").toArray()).toEqual([{ qq_details_json: null }]);
    let attempts = 0;
    const seen: (string | null)[] = [];
    agent.executeTurn = async () => {
      seen.push(details());
      attempts++;
      if (attempts > 1 && status === "completed") return { hasSent: false, termination: "silent" };
      return { hasSent: false, error: new Error("runtime_failed") };
    };
    const expected = status === "completed" ? 2 : 4;
    for (let attempt = 1; attempt <= expected; attempt++) {
      await agent.runTurn({ turnId: "1" });
      if (attempt < expected) {
        expect(details()).toContain("transcript-marker");
        expect(sql.exec("SELECT input_snapshot_json FROM qq_attempts").toArray().map(row => row.input_snapshot_json).join("")).not.toContain("transcript-marker");
        sql.exec("UPDATE qq_turns SET retry_at=? WHERE id=1", Date.now());
      }
    }
    expect(seen).toHaveLength(expected);
    for (const value of seen) expect(value).toContain("transcript-marker");
    expect(sql.exec("SELECT status FROM qq_turns").toArray()).toEqual([{ status }]);
    expect(details()).toBeNull();
  });
});

it("keeps an image-only message discoverable with vision disabled, without exposing a download link", async () => {
  const ns = env.GROUP_CHAT_AGENT as DurableObjectNamespace;
  await runInDurableObject(ns.get(ns.idFromName("qq:c2c:fixture")), async (instance, state) => {
    const agent = instance as Omit<GroupChatAgent, never> & { getRuntimeConfig(): typeof fixtureConfig };
    agent.getRuntimeConfig = () => ({ ...fixtureConfig, visionEnabled: false });
    let snapshot = "";
    agent.executeTurn = async () => {
      snapshot = state.storage.sql.exec<{ input_snapshot_json: string }>("SELECT input_snapshot_json FROM qq_attempts").toArray()[0]!.input_snapshot_json;
      return { hasSent: false, termination: "silent" };
    };
    await agent.receiveMessage(normalizeQQMessage({
      op: 0, t: "C2C_MESSAGE_CREATE", d: {
        id: "image-only", author: { user_openid: "fixture" },
        attachments: [{ content_type: "image/jpeg", filename: "photo.jpg", url: "https://example.test/private-image" }],
      },
    })!);
    await agent.flushPending();
    await agent.runTurn({ turnId: "1" });
    const last = JSON.parse(snapshot).at(-1);
    expect(last.role).toBe("user");
    expect(last.content).toContain("[图片]");
    expect(snapshot).not.toContain("private-image");
    expect(state.storage.sql.exec("SELECT text FROM qq_messages").toArray()).toEqual([{ text: null }]);
  });
});

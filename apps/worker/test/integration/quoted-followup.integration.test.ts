import { env, reset, runInDurableObject } from "cloudflare:test";
import { afterEach, expect, it } from "vitest";
import type { PiCompletionClient, PiCompletionInput } from "@mikan-utsushi/model-provider";
import type { GroupChatAgent } from "../../src/agents/group-chat-agent";
import { fixtureCall, fixtureCompletion, fixtureConfig, fixtureMessage } from "./runtime-fixtures";

afterEach(async () => { await reset(); });

const first = "https://example.test/first.jpg";
const pending = "https://example.test/pending.jpg";
const finish = () => fixtureCompletion([fixtureCall("finish_turn", {})]);

function imageUrls(input: PiCompletionInput) {
  return input.messages.flatMap(message => Array.isArray(message.content)
    ? message.content.flatMap(part => part.type === "image_url" ? [part.image_url.url] : [])
    : []);
}

function withChat(kind: "group" | "c2c", test: (agent: GroupChatAgent, sql: SqlStorage,
  chats: PiCompletionInput[], reads: string[], release: () => void) => Promise<void>) {
  const ns = env.GROUP_CHAT_AGENT;
  return runInDurableObject(ns.get(ns.idFromName(`qq:${kind}:fixture`)), async (instance, state) => {
    const chats: PiCompletionInput[] = [], reads: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    Object.assign(instance, {
      schedule: async () => ({ id: "controlled" }),
      getRuntimeConfig: () => fixtureConfig,
      createModelClient: (): PiCompletionClient => ({ complete: async input => {
        if (input.tools.length) {
          chats.push(structuredClone(input));
          return finish();
        }
        const urls = imageUrls(input);
        reads.push(...urls);
        if (urls.includes(pending)) await gate;
        return fixtureCompletion([], urls.includes(first) ? "山谷风景" : "海边日出");
      } }),
    });
    try { await test(instance as GroupChatAgent, state.storage.sql, chats, reads, release); }
    finally { release(); }
  });
}

it.each(["group", "c2c"] as const)("uses only unfinished pictures on an explicit %s follow-up", async kind => {
  await withChat(kind, async (agent, sql, chats, reads, release) => {
    const source = { ...fixtureMessage("source", kind), quoteReferenceId: "REFIDX_album",
      images: [{ url: first }, { url: pending }] };
    await agent.receiveMessage(source);
    await agent.flushPending();
    await agent.runTurn({ turnId: "1" });
    await expect.poll(() => sql.exec("SELECT images_json FROM qq_messages WHERE turn_id=1").one().images_json)
      .toContain("山谷风景");
    expect(reads).toEqual([first, pending]);

    const reference = kind === "group"
      ? { userId: "other-member", requiresReply: true, qqDetails: { message_type: 103, ref_msg_idx: "REFIDX_album" } }
      : { replyToMessageId: source.messageId };
    await agent.receiveMessage({ ...fixtureMessage("question", kind), ...reference });
    await agent.flushPending();
    await agent.runTurn({ turnId: "2" });
    expect(chats).toHaveLength(2);
    expect(JSON.stringify(chats[1]!.messages)).toContain("question");
    expect(JSON.stringify(chats[1]!.messages)).toContain("[引用图片描述 1] 山谷风景");
    expect(imageUrls(chats[1]!)).toEqual([pending]);
    expect(sql.exec("SELECT images_json FROM qq_messages WHERE turn_id=2").one().images_json).toBe("[]");
    release();
    await expect.poll(() => sql.exec("SELECT count(*) AS n FROM qq_image_jobs").one().n).toBe(0);
    expect(reads).toEqual([first, pending]);
    expect(sql.exec("SELECT images_json FROM qq_messages WHERE turn_id=1").one().images_json).toContain("海边日出");
  });
});

it("does not revive a stale quoted URL without an active description job", async () => {
  await withChat("group", async (agent, sql, chats, reads) => {
    await agent.receiveMessage({ ...fixtureMessage("old"), quoteReferenceId: "REFIDX_old" });
    await agent.flushPending();
    await agent.runTurn({ turnId: "1" });
    sql.exec("UPDATE qq_messages SET images_json=?,created_at=1,platform_timestamp=1 WHERE turn_id=1",
      JSON.stringify([{ description: "stored-caption" }, { url: pending }]));
    expect(sql.exec("SELECT count(*) AS n FROM qq_image_jobs").one().n).toBe(0);
    await agent.receiveMessage({ ...fixtureMessage("new-question"), requiresReply: true,
      qqDetails: { message_type: 103, ref_msg_idx: "REFIDX_old" } });
    await agent.flushPending();
    await agent.runTurn({ turnId: "2" });
    expect(JSON.stringify(chats[1]!.messages)).toContain("stored-caption");
    expect(JSON.stringify(chats[1]!.messages)).not.toContain(pending);
    expect(imageUrls(chats[1]!)).toEqual([]);
    expect(reads).toEqual([]);
  });
});

it("can quote a single picture before any description is available", async () => {
  await withChat("group", async (agent, sql, chats, reads, release) => {
    await agent.receiveMessage({ ...fixtureMessage("single"), text: undefined,
      quoteReferenceId: "REFIDX_single", images: [{ url: pending }] });
    await agent.flushPending();
    await agent.runTurn({ turnId: "1" });
    await expect.poll(() => reads).toEqual([pending]);
    await agent.receiveMessage({ ...fixtureMessage("single-question"), userId: "other-member",
      requiresReply: true, qqDetails: { message_type: 103, ref_msg_idx: "REFIDX_single" } });
    await agent.flushPending();
    await agent.runTurn({ turnId: "2" });
    expect(imageUrls(chats[1]!)).toEqual([pending]);
    release();
    await expect.poll(() => sql.exec("SELECT count(*) AS n FROM qq_image_jobs").one().n).toBe(0);
    expect(reads).toEqual([pending]);
  });
});

it.each(["group", "c2c"] as const)("uses pending images and finished descriptions together for an immediate %s question", async kind => {
  await withChat(kind, async (agent, sql, chats, reads, release) => {
    await agent.receiveMessage({...fixtureMessage("screenshot", kind), text:undefined, images:[{url:first},{url:pending}]});
    await agent.flushPending();
    await agent.runTurn({turnId:"1"});
    await expect.poll(() => sql.exec("SELECT images_json FROM qq_messages WHERE turn_id=1").one().images_json)
      .toContain("山谷风景");
    await agent.receiveMessage({...fixtureMessage("右下角报错是什么意思", kind),requiresReply:kind === "group"});
    await agent.flushPending();
    await agent.runTurn({turnId:"2"});
    expect(imageUrls(chats[1]!)).toEqual([pending]);
    expect(JSON.stringify(chats[1]!.messages)).toMatch(/山谷风景.*image_url.*右下角报错/);
    expect(sql.exec("SELECT images_json FROM qq_messages WHERE turn_id=2").one().images_json).toBe("[]");
    await agent.receiveMessage(fixtureMessage("unrelated",kind));
    await agent.flushPending();
    await agent.runTurn({turnId:"3"});
    expect(imageUrls(chats[2]!)).toEqual([]);
    release();
    await expect.poll(() => sql.exec("SELECT count(*) AS n FROM qq_image_jobs").one().n).toBe(0);
    expect(reads).toEqual([first,pending]);
  });
});

it.each(["other member", "expired", "different quote", "vision disabled", "new image"])(
  "does not attach a previous image for %s", async scenario => {
    await withChat("group", async (agent, sql, chats, reads, release) => {
      await agent.receiveMessage({...fixtureMessage("source"), text:undefined,images:[{url:pending}]});
      await agent.flushPending();
      await agent.runTurn({turnId:"1"});
      await expect.poll(() => reads).toEqual([pending]);
      if (scenario === "expired") sql.exec("UPDATE qq_image_jobs SET deadline_at=1");
      if (scenario === "vision disabled") Object.assign(agent, {
        getRuntimeConfig: () => ({...fixtureConfig,visionEnabled:false}),
      });
      const message = fixtureMessage("question");
      if (scenario === "other member") message.userId = "other";
      if (scenario === "different quote") message.qqDetails = {message_type:103,ref_msg_idx:"unrelated"};
      if (scenario === "new image") message.images = [{url:first}];
      await agent.receiveMessage(message);
      await agent.flushPending();
      await agent.runTurn({turnId:"2"});
      expect(imageUrls(chats[1]!)).toEqual(scenario === "new image" ? [first] : []);
      release();
      await expect.poll(() => sql.exec("SELECT count(*) AS n FROM qq_image_jobs").one().n).toBe(0);
    });
  },
);

it("does not queue a duplicate read when a fresh quote points at an image still being described", async () => {
  await withChat("group", async (agent, sql, chats, reads, release) => {
    await agent.receiveMessage({...fixtureMessage("album"),quoteReferenceId:"REFIDX_album",images:[{url:pending}]});
    await agent.flushPending();
    await agent.runTurn({turnId:"1"});
    await expect.poll(() => reads).toEqual([pending]);
    await agent.receiveMessage({...fixtureMessage("question"),qqDetails:{message_type:103,ref_msg_idx:"REFIDX_album"},
      images:[{url:pending,quoted:true}]});
    await agent.flushPending();
    await agent.runTurn({turnId:"2"});
    expect(imageUrls(chats[1]!)).toEqual([pending]);
    release();
    await expect.poll(() => sql.exec("SELECT count(*) AS n FROM qq_image_jobs").one().n).toBe(0);
    expect(reads).toEqual([pending]);
  });
});

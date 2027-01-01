import { env, reset, runInDurableObject } from "cloudflare:test";
import { afterEach, expect, it } from "vitest";
import { ModelProviderError, type PiCompletionClient, type PiCompletionInput } from "@mikan-utsushi/model-provider";
import { normalizeQQMessage } from "@mikan-utsushi/qqbot";
import { MemoryToolRuntime } from "../../src/agents/tool-runtime";
import type { GroupChatAgent } from "../../src/agents/group-chat-agent";
import type { RuntimeConfig } from "../../src/env";
import { fixtureCall, fixtureCompletion, fixtureConfig, fixtureMessage, seedAttempt } from "./runtime-fixtures";

type TestAgent = Omit<GroupChatAgent, never> & {
  getRuntimeConfig(): RuntimeConfig;
  createModelClient(config: RuntimeConfig): PiCompletionClient;
};

afterEach(async () => { await reset(); });

async function withAgent(kind: "group" | "c2c", test: (agent: TestAgent, storage: DurableObjectStorage) => Promise<void>) {
  const ns = env.GROUP_CHAT_AGENT;
  await runInDurableObject(ns.get(ns.idFromName(`qq:${kind}:fixture`)), async (instance, state) => {
    const agent = instance as unknown as TestAgent;
    agent.schedule = async () => ({ id: "controlled" } as never);
    agent.getRuntimeConfig = () => ({ ...fixtureConfig, turnDebugEnabled: true });
    await test(agent, state.storage);
  });
}

const finish = () => fixtureCompletion([fixtureCall("finish_turn", {})]);
const url = "https://multimedia.nt.qq.com.cn/download?appid=0&fileid=fixture&rkey=temporary&spec=0";

it("answers with an unseen quoted image before separately describing it, even past the detail cutoff", async () => {
  await withAgent("group", async (agent, {sql}) => {
    const calls: PiCompletionInput[] = [], models: string[] = [], stored: string[] = [];
    agent.createModelClient = config => ({ complete: async input => {
      calls.push(input);
      models.push(config.model);
      if (!input.tools.length) return fixtureCompletion([], "绿色山谷");
      stored.push(sql.exec<{images_json:string}>("SELECT images_json FROM qq_messages WHERE id=1").one().images_json);
      return stored.length === 1 ? fixtureCompletion([fixtureCall("qq_context", {action:"message_details"})]) : finish();
    } });
    const msg = normalizeQQMessage({op:0,t:"GROUP_AT_MESSAGE_CREATE",d:{
      id:"mention",group_openid:"fixture",author:{member_openid:"member"},content:"question",message_type:103,
      msg_elements:[{content:"a".repeat(1200)+"\n[附件1] 类型:图片 文件名:a.jpg 尺寸:2x3 大小:400 URL:"+url}],
    }})!;
    await agent.receiveMessage(msg);
    await agent.flushPending();
    await agent.runTurn({ turnId: "1" });
    expect(models).toEqual([fixtureConfig.model,fixtureConfig.model,fixtureConfig.model]);
    expect(calls[0]!.tools.length).toBeGreaterThan(0);
    expect(JSON.stringify(calls[0]!.messages)).toContain(url);
    expect(JSON.stringify(calls[0]!.messages)).toContain("question");
    expect(stored[0]).not.toContain("绿色山谷");
    expect(calls[2]!.tools).toEqual([]);
    expect(JSON.stringify(calls[2]!.messages)).toContain(url);
    expect(JSON.stringify(calls[2]!.messages)).not.toContain("question");
    expect(JSON.parse(String(sql.exec("SELECT images_json FROM qq_messages WHERE id=1").one().images_json)))
      .toEqual([{description:"绿色山谷",quoted:true}]);
    expect(sql.exec("SELECT count(*) AS n FROM qq_turn_debug WHERE payload_json LIKE '%rkey=%'").one().n).toBe(0);
    expect(sql.exec("SELECT text FROM qq_messages WHERE id=1").one().text).toBe("question");
  });
});

it("isolates expired pictures and keeps the order of images and speakers on retry", async () => {
  await withAgent("c2c", async (agent, {sql}) => {
    const seen: string[] = [], replies: string[] = [];
    agent.createModelClient = () => ({ complete: async input => {
      if (!input.tools.length) {
        const image = JSON.stringify(input);
        seen.push(image);
        if (image.includes("expired.jpg")) throw new Error("expired");
        return fixtureCompletion([], image.includes("one.jpg") ? "橘猫" : "白兔");
      }
      replies.push(JSON.stringify(input.messages));
      if (replies.length === 1) throw new Error("reply failed");
      return finish();
    } });
    const first = {...fixtureMessage("first", "c2c"), text:undefined,
      images:[{url:"https://example.test/one.jpg"},{url:"https://example.test/expired.jpg"}]};
    await agent.receiveMessage(first);
    await agent.receiveMessage({...fixtureMessage("second", "c2c"),images:[{url:"https://example.test/two.jpg"}]});
    await agent.flushPending();
    await agent.runTurn({turnId:"1"});
    expect(seen).toHaveLength(0);
    expect((await agent.receiveMessage(first)).duplicate).toBe(true);
    sql.exec("UPDATE qq_turns SET retry_at=? WHERE status='retry_wait'", Date.now());
    await agent.runTurn({turnId:"1"});
    expect(seen).toHaveLength(3);
    expect(replies).toHaveLength(2);
    for (const reply of replies) {
      expect(reply).toMatch(/one\.jpg.*expired\.jpg.*second.*two\.jpg/);
      expect(reply).not.toContain("橘猫");
    }
    const result=sql.exec<{images_json:string}>("SELECT images_json FROM qq_messages ORDER BY id").toArray();
    expect(result.map(row=>JSON.parse(row.images_json))).toEqual([[{description:"橘猫"},{description:null}],[{description:"白兔"}]]);
    expect(sql.exec("SELECT status FROM qq_turns").one().status).toBe("completed");
  });
});

it("resumes an interrupted pre-upgrade batch with both saved descriptions and newly received images", async () => {
  await withAgent("group", async (agent, storage) => {
    const {sql}=storage;
    const {attempt}=seedAttempt(storage,{snapshot:{pendingImages:true}});
    sql.exec("INSERT INTO qq_events VALUES('test',1)");
    sql.exec(`INSERT INTO qq_messages(direction,event_id,turn_id,batch_position,status,images_json,created_at)
      VALUES('inbound','test',1,0,'batched',?,1)`,JSON.stringify([{description:"cached"},{url}]));
    const calls:PiCompletionInput[]=[];
    agent.createModelClient = () => ({ complete:async input=>{
      calls.push(input);
      return input.tools.length ? finish() : fixtureCompletion([], "restored");
    } });
    await agent.runTurn({turnId:"1"});
    expect(calls).toHaveLength(2);
    expect(JSON.stringify(calls[0]!.messages)).toMatch(/cached.*image_url/);
    expect(calls[1]!.tools).toEqual([]);
    expect(JSON.stringify(calls[1]!.messages)).not.toContain("cached");
    expect(sql.exec("SELECT deadline_at FROM qq_attempts").one().deadline_at).toBe(attempt.deadline_at);
  });
});

it.each(["group", "c2c"] as const)("recalls a previously described picture on an exact %s quote without resending the original", async kind => {
  await withAgent(kind, async (agent, {sql}) => {
    const chats: string[] = [];
    let reads = 0;
    agent.createModelClient = () => ({ complete: async input => {
      if (!input.tools.length) {
        reads++;
        if (JSON.stringify(input.messages).includes("expired.jpg")) throw new Error("expired");
        return fixtureCompletion([], "丁香花");
      }
      chats.push(JSON.stringify(input.messages));
      return finish();
    } });
    const source = {...fixtureMessage("source", kind), text:undefined, images:[{url}], quoteReferenceId:"REFIDX_photo"};
    await agent.receiveMessage(source);
    await agent.flushPending();
    await agent.runTurn({turnId:"1"});
    const ref = kind === "group"
      ? {qqDetails:{message_type:103,ref_msg_idx:"REFIDX_photo"},requiresReply:true}
      : {replyToMessageId:source.messageId};
    await agent.receiveMessage({...fixtureMessage("quoted", kind), ...ref,
      images:kind === "group" ? [{url:"https://example.test/expired.jpg", quoted:true}] : []});
    await agent.flushPending();
    await agent.runTurn({turnId:"2"});
    await agent.receiveMessage({...fixtureMessage("other",kind),qqDetails:{message_type:103,ref_msg_idx:"unrelated"}});
    await agent.flushPending();
    await agent.runTurn({turnId:"3"});
    expect(chats[1]).toContain("[引用图片描述 1] 丁香花");
    expect(chats[2]).not.toContain("丁香花");
    expect(chats[2]).toContain("[历史图片]");
    expect(chats[0]).toContain(url);
    expect(chats.slice(1).join("")).not.toMatch(/image_url|rkey=/);
    expect(reads).toBe(1);
    expect(sql.exec("SELECT count(*) AS n FROM qq_messages WHERE images_json LIKE '%丁香花%'").one().n).toBe(1);
  });
});

it("skips expired image work on recovery, without dropping the question", async () => {
  await withAgent("group", async (agent, storage) => {
    const { sql } = storage;
    seedAttempt(storage, {startedAt:Date.now()-60_000,snapshot:{pendingImages:true}});
    sql.exec("INSERT INTO qq_events VALUES('test',1)");
    sql.exec(`INSERT INTO qq_messages(direction,event_id,turn_id,batch_position,status,text,images_json,created_at)
      VALUES('inbound','test',1,0,'batched','question',?,1)`, JSON.stringify([{url}]));
    const calls: PiCompletionInput[] = [];
    agent.createModelClient = () => ({complete: async input => {calls.push(input); return finish();}});
    await agent.runTurn({turnId:"1"});
    expect(calls).toHaveLength(1);
    expect(JSON.stringify(calls[0]!.messages)).toMatch(/question.*图片 1 无法识别/);
    expect(sql.exec("SELECT images_json FROM qq_messages").one().images_json).not.toContain("rkey=");
  });
});

it("keeps missing positions on quoted albums and only fills failed slots when the counts match", async () => {
  await withAgent("group", async (agent, {sql}) => {
    const chats: string[] = [];
    agent.createModelClient = () => ({complete:async input => {
      if (input.tools.length) {
        chats.push(JSON.stringify(input.messages.at(-2)?.content));
        return finish();
      }
      const request = JSON.stringify(input.messages);
      if (request.includes("expired")) throw new ModelProviderError("Model request failed with status 400: expired image");
      return fixtureCompletion([], request.includes("fresh") ? "new flower" : "old cat");
    }});
    const album = {...fixtureMessage("album"),quoteReferenceId:"IDX_album",
      images:[{url:"https://example.test/expired"},{url:"https://example.test/cat"}]};
    await agent.receiveMessage(album);
    await agent.flushPending();
    await agent.runTurn({turnId:"1"});
    const reply = {qqDetails:{message_type:103,ref_msg_idx:"IDX_album"},requiresReply:true};
    const fresh = {quoted:true as const,url:"https://example.test/fresh"};
    const expired = {quoted:true as const,url:"https://example.test/expired"};
    for (const [i,images] of [[], [fresh,expired], [expired]].entries()) {
      await agent.receiveMessage({...fixtureMessage(`q-${i}`), ...reply, images});
      await agent.flushPending();
      await agent.runTurn({turnId:String(i+2)});
    }
    expect(chats[1]).toMatch(/引用图片 1 无法识别.*引用图片描述 2.*old cat/);
    expect(chats[2]).toMatch(/fresh.*引用图片描述 2.*old cat/);
    expect(chats[2]).not.toContain("expired");
    expect(chats[3]).not.toContain("old cat");
    expect(sql.exec("SELECT count(*) AS n FROM qq_messages WHERE images_json LIKE '%old cat%'").one().n).toBe(1);
  });
});

it("sends before describing, lets the next batch run, and never resends on a failed description", async () => {
  await withAgent("group", async (agent, storage) => {
    const { sql } = storage;
    const events: string[] = [], chats: string[] = [];
    let release!: () => void;
    const blocked = new Promise<void>(resolve => { release = resolve; });
    Object.assign(agent, { createToolRuntime: () => new MemoryToolRuntime(sql, {
      transactionSync: fn => storage.transactionSync(fn),
      qqClient: { sendText: async () => { events.push("sent"); return {outcome:"sent",messageId:"ack"}; } },
    }) });
    agent.createModelClient = () => ({complete:async input => {
      if (!input.tools.length) {
        events.push("describe");
        await blocked;
        throw new Error("expired image");
      }
      chats.push(JSON.stringify(input.messages));
      events.push("chat");
      return chats.length === 1 ? fixtureCompletion([fixtureCall("send_message",{content:"ok"})]) : finish();
    }});
    const picture = {...fixtureMessage("picture"),text:undefined,images:[{url}],requiresReply:true};
    await agent.receiveMessage(picture);
    await agent.receiveMessage(fixtureMessage("read bottom right"));
    await agent.flushPending();
    const first = agent.runTurn({turnId:"1"});
    try {
      await expect.poll(() => events[0]).toBe("chat");
      await first;
      expect(events).toEqual(["chat","sent","chat","describe"]);
      expect(chats[0]).toMatch(/image_url.*read bottom right/);
      expect(chats[1]).not.toContain("image_url");
      expect((await agent.receiveMessage(picture)).duplicate).toBe(true);
      await agent.receiveMessage(fixtureMessage("next question"));
      await agent.flushPending();
      await agent.runTurn({turnId:"2"});
      expect(chats.at(-1)).toContain("next question");
      expect(chats.at(-1)).toContain(url);
      expect(chats.at(-1)).toMatch(/image_url.*next question/);
      expect(sql.exec("SELECT count(*) AS n FROM qq_turn_debug WHERE payload_json LIKE '%rkey=%'").one().n).toBe(0);
      expect(sql.exec("SELECT count(*) AS n FROM qq_turns WHERE status='completed'").one().n).toBe(2);
    } finally { release(); await first; }
    await expect.poll(() => sql.exec("SELECT images_json FROM qq_messages WHERE id=1").one().images_json)
      .toBe('[{"description":null}]');
    expect(events).toEqual(["chat","sent","chat","describe","chat"]);
    expect(sql.exec("SELECT count(*) AS n FROM qq_deliveries WHERE status='sent'").one().n).toBe(1);
  });
});

it.each([false,true])("recovers only unfinished background slots with the original deadline, expired=%s", async expired => {
  await withAgent("group", async (agent, storage) => {
    const {sql} = storage;
    seedAttempt(storage);
    sql.exec("UPDATE qq_turns SET status='completed',termination='silent',settled_at=1 WHERE id=1");
    sql.exec("UPDATE qq_attempts SET settled_at=1,input_snapshot_json=NULL WHERE turn_id=1");
    sql.exec("INSERT INTO qq_events VALUES('test',1)");
    sql.exec(`INSERT INTO qq_messages(direction,event_id,turn_id,batch_position,status,images_json,created_at)
      VALUES('inbound','test',1,0,'visible',?,1)`, JSON.stringify([{description:"previous"},{url,quoted:true}]));
    sql.exec("INSERT INTO qq_image_jobs(turn_id,deadline_at) VALUES(1,?)", Date.now()+(expired?-100:10000));
    const calls:PiCompletionInput[]=[];
    agent.createModelClient = () => ({complete:async input => { calls.push(input);return fixtureCompletion([], "restored"); }});
    await agent.flushPending();
    await expect.poll(() => sql.exec("SELECT count(*) AS n FROM qq_image_jobs").one().n).toBe(0);
    expect(calls).toHaveLength(expired ? 0 : 1);
    if (!expired) expect(calls[0]!.tools).toEqual([]);
    expect(JSON.parse(String(sql.exec("SELECT images_json FROM qq_messages WHERE id=1").one().images_json)))
      .toEqual([{description:"previous"},{description:expired ? null : "restored",quoted:true}]);
  });
});

it("keeps rejected images out of later attempts when the first text fallback also fails", async () => {
  await withAgent("group", async (agent, {sql}) => {
    const chats: string[] = [];
    let reads = 0;
    agent.createModelClient = () => ({complete:async input => {
      if (!input.tools.length) {
        reads++;
        throw new Error("invalid image");
      }
      chats.push(JSON.stringify(input.messages));
      if (chats.length === 1) throw new ModelProviderError("Model request failed with status 400: The image URL is invalid.");
      if (chats.length === 2) throw new ModelProviderError("Model request failed with status 503");
      return finish();
    }});
    await agent.receiveMessage({...fixtureMessage("still answer"),images:[{url}]});
    await agent.flushPending();
    await agent.runTurn({turnId:"1"});
    expect(chats).toHaveLength(2);
    expect(reads).toBe(0);
    sql.exec("UPDATE qq_turns SET retry_at=? WHERE status='retry_wait'", Date.now());
    await agent.runTurn({turnId:"1"});
    expect(chats).toHaveLength(3);
    expect(chats[0]).toContain(url);
    for (const chat of chats.slice(1)) {
      expect(chat).toContain("still answer");
      expect(chat).not.toMatch(/rkey=|image_url/);
    }
    expect(reads).toBe(1);
    expect(sql.exec("SELECT status FROM qq_turns").one().status).toBe("completed");
  });
});

it.each(["immediate", "after deadline", "link rejected"])("uses an empty description's link for a fresh follow-up only (%s)", async scenario => {
  await withAgent("group", async (agent, {sql}) => {
    const chats: string[] = [];
    let reads = 0;
    agent.createModelClient = () => ({complete:async input => {
      if (!input.tools.length) {
        reads++;
        return fixtureCompletion([], " ");
      }
      const request = JSON.stringify(input.messages);
      chats.push(request);
      if (scenario === "link rejected" && chats.length === 2 && request.includes("image_url")) {
        throw new ModelProviderError("Model request failed with status 400: Failed to download image");
      }
      return finish();
    }});
    await agent.receiveMessage({...fixtureMessage("screenshot"),text:undefined,images:[{url}]});
    await agent.flushPending();
    await agent.runTurn({turnId:"1"});
    await expect.poll(() => sql.exec("SELECT images_json FROM qq_messages WHERE id=1").one().images_json)
      .toBe('[{"description":null}]');
    if (scenario === "after deadline") sql.exec("UPDATE qq_image_fallbacks SET expires_at=1");
    await agent.receiveMessage(fixtureMessage("bottom-right"));
    await agent.flushPending();
    await agent.runTurn({turnId:"2"});
    expect(chats[1]).toContain("bottom-right");
    expect(chats[1]!.includes(url)).toBe(scenario !== "after deadline");
    if (scenario === "link rejected") {
      expect(chats).toHaveLength(3);
      expect(chats[2]).toContain("bottom-right");
      expect(chats[2]).not.toMatch(/image_url|rkey=/);
    }
    expect(reads).toBe(1);
    expect(sql.exec("SELECT count(*) AS n FROM qq_turn_debug WHERE payload_json LIKE '%rkey=%'").one().n).toBe(0);
    if (scenario !== "immediate") expect(sql.exec("SELECT count(*) AS n FROM qq_image_fallbacks").one().n).toBe(0);
  });
});

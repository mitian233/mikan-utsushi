import { env, reset, runInDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import type { ModelMessage, PiCompletionClient } from "@mikan-utsushi/model-provider";
import { ExaSearchClient } from "@mikan-utsushi/web-tools";
import type { GroupChatAgent } from "../../src/agents/group-chat-agent";
import { MemoryToolRuntime } from "../../src/agents/tool-runtime";
import type { RuntimeConfig } from "../../src/env";
import type { ToolRuntime } from "../../src/agents/runtime-types";
import { fixtureConfig, fixtureMessage, fixtureCall, fixtureCompletion, seedAttempt } from "./runtime-fixtures";

type TestAgent=Omit<GroupChatAgent,never> & {getRuntimeConfig():RuntimeConfig;createModelClient(config:RuntimeConfig):PiCompletionClient;createToolRuntime(config?:RuntimeConfig):ToolRuntime};
afterEach(async()=>{await reset();});
describe("complete fresh group and C2C conversation flows",()=>{
 it.each([{kind:'group' as const,visionEnabled:true},{kind:'c2c' as const,visionEnabled:false}])("executes tools, sends once, clears private execution, and isolates the next $kind context",async({kind,visionEnabled})=>{
  const ns=env.GROUP_CHAT_AGENT as DurableObjectNamespace,chatId=`flow-${kind}`;
  await runInDurableObject(ns.get(ns.idFromName(`qq:${kind}:${chatId}`)),async(instance,state)=>{
   const agent=instance as TestAgent,sql=state.storage.sql;
   const inputs:ModelMessage[][]=[],targets:unknown[]=[];
   let requests=0,visionRequests=0;
   agent.schedule=async()=>({id:'controlled-schedule'} as never);
   agent.getRuntimeConfig=()=>({...fixtureConfig,visionEnabled});
   agent.createModelClient=()=>({complete:async input=>{
    if(input.tools.length===0){
     visionRequests++;
     expect(JSON.stringify(input.messages)).toContain('https://image.example.test/cat.jpg');
     return fixtureCompletion([], 'spring-cat');
    }
    inputs.push(structuredClone(input.messages));requests++;
    if(requests === 1)return fixtureCompletion([fixtureCall('memory_search',{scope:'group',query:'hello'}),fixtureCall('search_web',{query:'current'}),fixtureCall('read_web',{url:'https://example.test/source'})]);
    if(requests === 2)return fixtureCompletion([fixtureCall('send_message',{content:'actual reply'})]);
    if(requests===4)return fixtureCompletion([fixtureCall('conversation_search',{query:'spring-cat'})]);
    return fixtureCompletion([fixtureCall('finish_turn',{} ,'finish-next')]);
   }});
   agent.createToolRuntime=()=>new MemoryToolRuntime(sql,{transactionSync:fn=>state.storage.transactionSync(fn),exaClient:new ExaSearchClient({apiKey:'synthetic-exa',fetchFn:async()=>Response.json({results:[{title:'Current',url:'https://example.test',highlights:['answer']}]})}),readWebFn:async()=>({url:'https://example.test/source',contentType:'text/html',text:'PRIVATE-EXECUTION-MARKER',truncated:false,trust:'untrusted_web_content'}),qqClient:{sendText:async(target,content)=>{targets.push({...target,content});return {outcome:'sent',messageId:'confirmed-platform-id'};}}});
   const message={...fixtureMessage('hello',kind,chatId),timestamp:Date.parse('2027-01-01T15:59:58Z'),images:[{url:'https://image.example.test/cat.jpg'}],requiresReply:kind === 'group',quoteReferenceId:kind === 'group' ? 'REFIDX-platform' : undefined};
   await agent.receiveMessage(message);await agent.flushPending();await agent.runTurn({turnId:'1'});
   expect(targets).toEqual([{scope:kind,targetId:chatId,content:'actual reply',sequence:1,replyTo:message.messageId,...(kind === 'group' ? {quoteTo:'REFIDX-platform'} : {})}]);
   expect(sql.exec('SELECT status,termination FROM qq_turns').toArray()).toEqual([{status:'completed',termination:'sent'}]);
   expect(sql.exec('SELECT direction,text,status FROM qq_messages ORDER BY id').toArray()).toEqual([{direction:'inbound',text:'hello',status:'visible'},{direction:'outbound',text:'actual reply',status:'visible'}]);
   expect(sql.exec('SELECT name,status FROM qq_tool_audit ORDER BY name').toArray()).toEqual([{name:'finish_turn',status:'completed'},{name:'memory_search',status:'completed'},{name:'read_web',status:'completed'},{name:'search_web',status:'completed'},{name:'send_message',status:'completed'}]);
   expect(JSON.stringify(sql.exec('SELECT * FROM qq_tool_audit').toArray())).not.toContain('PRIVATE-EXECUTION-MARKER');
   expect(sql.exec('SELECT id FROM entries').toArray()).toEqual([]);
   expect(sql.exec('SELECT id FROM tasks').toArray()).toEqual([]);
   expect(sql.exec('SELECT id FROM submissions').toArray()).toEqual([]);
   expect(sql.exec('SELECT input_snapshot_json FROM qq_attempts').toArray()).toEqual([{input_snapshot_json:null}]);
   expect(visionRequests).toBe(visionEnabled ? 1 : 0);
   expect(JSON.stringify(inputs[0]).includes('image_url')).toBe(visionEnabled);
   const sentAt='【发言时间 2027-01-01T23:59:58+08:00】';
   expect(JSON.stringify(inputs[0]).includes(`${sentAt} ${kind === 'group' ? '[群聊][@你]' : '[私聊]'} hello`)).toBe(true);
   expect(JSON.stringify(inputs[0])).not.toContain('spring-cat');
   expect(JSON.stringify(inputs[2])).not.toContain('image_url');
   expect(inputs[1]).toContainEqual(expect.objectContaining({role:'tool',tool_call_id:'read_web',content:'{"url":"https://example.test/source","contentType":"text/html","text":"PRIVATE-EXECUTION-MARKER","truncated":false,"trust":"untrusted_web_content"}'}));
   const nextId=sql.exec<{next_id:string}>('SELECT next_id FROM durable_metadata').toArray()[0]!.next_id;
   await agent.receiveMessage(fixtureMessage('next chat',kind,chatId));await agent.flushPending();await agent.runTurn({turnId:'2'});
   expect(targets).toHaveLength(1);
   expect(inputs[3]).toContainEqual({role:'assistant',content:'actual reply'});
   const history=inputs[3]!, replyIndex=history.findIndex(m=>m.role==='assistant' && m.content==='actual reply');
   const beforeReply=history[replyIndex-1]!;
   expect(beforeReply.role).toBe('user');
   expect(String(beforeReply.content).includes(`${sentAt} hello`)).toBe(true);
   expect(/【下条回复时间 \d{4}-.+?\+08:00】$/.test(String(beforeReply.content))).toBe(true);
   for(const input of inputs) expect(JSON.stringify(input).match(/【当前时间 \d{4}-/g)).toHaveLength(1);
   expect(JSON.stringify(inputs[3])).not.toContain('PRIVATE-EXECUTION-MARKER');
   expect(JSON.stringify(inputs[3])).not.toContain('image_url');
   expect(JSON.stringify(inputs[3]).includes('spring-cat')).toBe(visionEnabled);
   const result=inputs[4]!.find(message=>message.role==='tool' && message.tool_call_id==='conversation_search');
   expect(JSON.parse(String(result?.content))).toMatchObject(visionEnabled
     ? [{text:'hello',imageDescriptions:[{index:1,quoted:false,description:'spring-cat'}]}] : []);
   expect(inputs[3]!.some(message=>message.role === 'tool')).toBe(false);
   expect(Number(sql.exec<{next_id:string}>('SELECT next_id FROM durable_metadata').toArray()[0]!.next_id)).toBeGreaterThan(Number(nextId));
   expect(sql.exec('SELECT status,termination FROM qq_turns ORDER BY id').toArray()).toEqual([{status:'completed',termination:'sent'},{status:'completed',termination:'silent'}]);
  });
 });
});

it("searches image descriptions separately from the author's text without exposing attachment credentials", async () => {
  const ns = env.GROUP_CHAT_AGENT as DurableObjectNamespace;
  await runInDurableObject(ns.get(ns.idFromName("qq:group:fixture")), async (_instance, state) => {
    const { context } = seedAttempt(state.storage);
    const sql = state.storage.sql;
    const runtime = new MemoryToolRuntime(sql, { transactionSync: fn => state.storage.transactionSync(fn) });
    const search = async (args: Record<string, unknown>) =>
      JSON.parse((await runtime.execute(fixtureCall("conversation_search", args), context)).content);
    sql.exec("INSERT INTO qq_turns(id,status,termination,created_at,settled_at) VALUES(2,'completed','silent',0,0)");
    function add(time: number, text: string | null, images: unknown[], status = "visible") {
      sql.exec("INSERT INTO qq_events VALUES(?,?)", String(time), time);
      sql.exec(`INSERT INTO qq_messages(direction,event_id,turn_id,batch_position,status,text,images_json,created_at)
        VALUES('inbound',?,2,?,?,?,?,?)`, String(time), time, status, text, JSON.stringify(images), time);
    }
    const legacy = { url: "https://image.example.test/cat?sig=private", fileId: "private.jpg" };
    add(1, "legacy caption", [legacy]);
    add(2, null, [{ description: null }, { description: "cat %_", quoted: true }]);
    add(3, "actual caption", [{ description: "cat on desk" }, { description: "red lamp" }]);
    add(4, null, [legacy]);
    add(5, null, [{ description: null }]);
    add(6, null, [{ description: "cat" }], "failed");

    const quoted = { text: null, imageDescriptions: [{ index: 2, quoted: true, description: "cat %_" }] };
    const direct = { text: "actual caption", imageDescriptions: [
      { index: 1, quoted: false, description: "cat on desk" },
      { index: 2, quoted: false, description: "red lamp" },
    ] };
    expect(await search({ query: "cat" })).toMatchObject([quoted, direct]);
    expect(await search({ query: "%_" })).toMatchObject([quoted]);
    expect(await search({ query: "actual" })).toMatchObject([direct]);
    expect(await search({ after: 1, before: 3 })).toMatchObject([quoted]);
    expect(await search({ limit: 1 })).toMatchObject([direct]);
    expect(await search({ query: "private" })).toEqual([]);
    expect(await search({ query: "legacy" })).toEqual([{
      id: "1", direction: "inbound", userId: null, username: null, text: "legacy caption", timestamp: null, createdAt: 1,
    }]);
  });
});

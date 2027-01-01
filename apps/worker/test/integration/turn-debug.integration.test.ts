/// <reference types="@cloudflare/workers-types" />
/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { env,reset,runInDurableObject } from 'cloudflare:test';
import { afterEach,expect,it } from 'vitest';
import type { GroupChatAgent } from '../../src/agents/group-chat-agent';
import type { ModelMessage, PiCompletionClient } from '@mikan-utsushi/model-provider';
import { DEFAULT_CHARACTER_CARD } from '../../src/prompts';
import type { Env,RuntimeConfig } from '../../src/env';
import { fixtureCall,fixtureCompletion,fixtureConfig,fixtureMessage } from './runtime-fixtures';

type TestAgent=Omit<GroupChatAgent,never>&{env:Env;getRuntimeConfig():RuntimeConfig;createModelClient(config:RuntimeConfig):PiCompletionClient};
afterEach(async()=>{await reset();});
async function capture(enabled:boolean,fail=false){
 const ns=(env as Env).GROUP_CHAT_AGENT;
 return runInDurableObject(ns.get(ns.idFromName('qq:group:fixture')),async(instance,state)=>{
  const agent=instance as unknown as TestAgent;let calls=0;
  agent.env.TURN_DEBUG_ENABLED=String(enabled);
  agent.schedule=async()=>({id:'controlled'} as never);agent.getRuntimeConfig=()=>({...fixtureConfig,turnDebugEnabled:enabled});
  const requests:ModelMessage[][]=[];
  const persisted:{hasSnapshot:boolean;hasAnchor:boolean}[]=[];
  agent.createModelClient=()=>({complete:async input=>{
   if(fail)throw new Error('PRIVATE-UPSTREAM-ERROR');
   requests.push(structuredClone(input.messages));
   const snapshot=state.storage.sql.exec<{input_snapshot_json:string}>('SELECT input_snapshot_json FROM qq_attempts WHERE turn_id=1').toArray()[0]?.input_snapshot_json;
   const entries=state.storage.sql.exec('SELECT record FROM entries').toArray();
   persisted.push({hasSnapshot:!!snapshot?.includes('PRIVATE-CHAT-BODY'),hasAnchor:JSON.stringify([snapshot,entries]).includes('【本轮表达提示')});
   calls++;
   return calls === 1 ? fixtureCompletion([fixtureCall('memory_write',{scope:'group',content:'PRIVATE-MEMORY-BODY'},'memory-call')]) : fixtureCompletion([fixtureCall('finish_turn',{} ,'silent-call')]);
  }});
  await agent.receiveMessage({...fixtureMessage('debug'),text:'PRIVATE-CHAT-BODY'});await agent.flushPending();await agent.runTurn({turnId:'1'});
  return {requests,persisted,rows:state.storage.sql.exec<{round:number;event:string;payload_json:string}>('SELECT round,event,payload_json FROM qq_turn_debug ORDER BY id').toArray(),audits:state.storage.sql.exec('SELECT arguments_meta_json,result_meta_json FROM qq_tool_audit').toArray()};
 });
}
it('keeps raw debug disabled while retaining only redacted tool audits',async()=>{
 const {rows,audits}=await capture(false);
 expect(rows).toEqual([]);expect(audits).toHaveLength(2);
 expect(JSON.stringify(audits)).not.toContain('PRIVATE-MEMORY-BODY');expect(JSON.stringify(audits)).not.toContain('PRIVATE-CHAT-BODY');
});
it('captures explicit raw requests, responses and the preceding tool result with durable round numbers',async()=>{
 const {rows,requests,persisted}=await capture(true);
 expect(rows.map(row=>[row.event,row.round])).toEqual([['model_request',1],['model_response',1],['model_request',2],['model_response',2]]);
 const first=JSON.parse(rows[0]!.payload_json),response=JSON.parse(rows[1]!.payload_json),second=JSON.parse(rows[2]!.payload_json);
 expect(persisted).toEqual([{hasSnapshot:true,hasAnchor:false},{hasSnapshot:true,hasAnchor:false}]);
 expect(requests).toEqual([first.messages,second.messages]);
 const hint=`【本轮表达提示｜非用户发言，仅约束说话口吻】\n${DEFAULT_CHARACTER_CARD.voiceAnchor}`;
 const anchor={role:'user',content:expect.stringMatching(/^【当前时间 \d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\+08:00】\n【本轮表达提示/)};
 for(const messages of requests){
  expect(messages[0]?.role).toBe('system');
  expect(messages.filter(message=>message.role==='system')).toHaveLength(1);
  expect(messages.at(-1)).toEqual(anchor);
  expect(String(messages.at(-1)?.content).split("\n").slice(1).join("\n")===hint).toBe(true);
  expect(messages.filter(message=>String(message.content).endsWith(hint))).toHaveLength(1);
 }
 expect(first.messages[1]).toMatchObject({role:'user',content:expect.stringContaining('【语气示例')});
 expect(first.messages.at(-2)).toEqual({role:'user',content:expect.stringContaining('PRIVATE-CHAT-BODY')});
 expect(response.message.toolCalls).toContainEqual(fixtureCall('memory_write',{scope:'group',content:'PRIVATE-MEMORY-BODY'},'memory-call'));
 expect(second.messages.slice(-3)).toEqual([
  expect.objectContaining({role:'assistant',tool_calls:[expect.objectContaining({id:'memory-call'})]}),
  expect.objectContaining({role:'tool',tool_call_id:'memory-call'}),
  anchor,
 ]);
});
it('preloads only the latest three group and first-speaker memories in a mixed batch',async()=>{
 const ns=(env as Env).GROUP_CHAT_AGENT;
 await runInDurableObject(ns.get(ns.idFromName('qq:group:fixture')),async(instance,state)=>{
  const agent=instance as unknown as TestAgent,sql=state.storage.sql;
  agent.schedule=async()=>({id:'controlled'} as never);
  agent.getRuntimeConfig=()=>({...fixtureConfig,turnDebugEnabled:true});
  agent.createModelClient=()=>({complete:async()=>fixtureCompletion([fixtureCall('finish_turn',{})])});
  for(const [scope,owner] of [['group',''],['user','member'],['user','other']] as const){
   for(const n of [1,2,3,4]){
    const value=`memo-${owner || scope}-${n}`;
    sql.exec('INSERT INTO qq_memories(id,scope_kind,owner_id,content,created_at,updated_at) VALUES(?,?,?,?,?,?)',
     value,scope,owner,value,n,n===2?10:1);
   }
  }
  await agent.receiveMessage(fixtureMessage('first'));
  await agent.receiveMessage({...fixtureMessage('second'),userId:'other'});
  await agent.flushPending();
  await agent.runTurn({turnId:'1'});
  const row=sql.exec<{payload_json:string}>("SELECT payload_json FROM qq_turn_debug WHERE event='model_request' AND round=1").toArray()[0]!;
  const {messages}=JSON.parse(row.payload_json) as {messages:ModelMessage[]};
  expect(messages[0]?.content).not.toContain('memo-');
  expect(messages.at(-2)?.content).toContain([
   '- [群记忆] memo-group-2','- [群记忆] memo-group-4','- [群记忆] memo-group-3',
   '- [当前成员记忆] memo-member-2','- [当前成员记忆] memo-member-4','- [当前成员记忆] memo-member-3',
  ].join('\n'));
  expect(messages.at(-2)?.content).toContain('[群聊] second');
  expect(row.payload_json).not.toMatch(/memo-other|memo-(group|member)-1/);
 });
});

it('records the failing request and structured business error without persisting an upstream error body',async()=>{
 const {rows}=await capture(true,true);
 expect(rows.map(row=>row.event)).toEqual(['model_request','turn_error']);
 expect(JSON.parse(rows[1]!.payload_json)).toEqual({code:'model_failed'});
 expect(JSON.stringify(rows)).not.toContain('PRIVATE-UPSTREAM-ERROR');
});

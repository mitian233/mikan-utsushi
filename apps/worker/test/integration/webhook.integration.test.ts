import { env,listDurableObjectIds,reset,runInDurableObject } from 'cloudflare:test';
import { afterEach,describe,expect,it,vi } from 'vitest';
import { OpenAICompatibleClient,type PiCompletionClient } from '@mikan-utsushi/model-provider';
import { QQBotClient } from '@mikan-utsushi/qqbot';
import type * as QQBotModule from '@mikan-utsushi/qqbot';
import worker from '../../src/index';
import type { GroupChatAgent } from '../../src/agents/group-chat-agent';
import { MemoryToolRuntime } from '../../src/agents/tool-runtime';
import type { Env,RuntimeConfig } from '../../src/env';
import { fixtureCall,fixtureCompletion,fixtureConfig,fixtureMessage,seedAttempt } from './runtime-fixtures';

vi.mock('@mikan-utsushi/qqbot',async()=>{
 const actual=await vi.importActual<typeof QQBotModule>('@mikan-utsushi/qqbot');
 return {...actual,verifyQQWebhookSignature:vi.fn(async({signature}:{signature:string})=>signature !== 'bad')};
});
const workerEnv={...env,QQ_APP_SECRET:'synthetic-webhook-secret'} as Env;
type TestAgent=Omit<GroupChatAgent,never>&{getRuntimeConfig():RuntimeConfig;createModelClient(config:RuntimeConfig):PiCompletionClient;createToolRuntime(config?:RuntimeConfig):MemoryToolRuntime};
type Payload=Record<string,unknown>;
function groupPayload(eventId='group-event'):Payload {
 return {id:eventId,op:0,t:'GROUP_AT_MESSAGE_CREATE',d:{id:`message-${eventId}`,group_openid:'group-openid-1',content:'hello',timestamp:'2026-09-15T00:00:00.000Z',author:{member_openid:'member-openid-1',username:'Mikan'},message_scene:{source:'default',ext:[`msg_idx=REFIDX-${eventId}==`,'auth_token=synthetic-token']}}};
}
function c2cPayload(eventId='c2c-event'):Payload {
 return {id:eventId,op:0,t:'C2C_MESSAGE_CREATE',d:{id:`message-${eventId}`,content:'hello c2c',author:{user_openid:'user-openid-1'}}};
}
function sendWebhook(payload:Payload,options:{signature?:string;env?:Env}={}) {
 return worker.fetch(new Request('https://worker.test/webhooks/qq',{method:'POST',headers:{'content-type':'application/json','x-signature-timestamp':'1726358400','x-signature-ed25519':options.signature ?? 'valid'},body:JSON.stringify(payload)}),options.env ?? workerEnv);
}
function stub(name:string){const ns=env.GROUP_CHAT_AGENT as DurableObjectNamespace;return ns.get(ns.idFromName(name));}
function storedRows(name:string){return runInDurableObject(stub(name),(_instance,state)=>state.storage.sql.exec('SELECT m.event_id,i.chat_id,i.chat_kind,m.status FROM qq_messages m JOIN qq_identity i ON i.singleton=1 ORDER BY m.id').toArray());}
afterEach(async()=>{await reset();});

describe('QQ webhook integration',()=>{
 it('deduplicates join applications across envelope IDs, excludes secrets and keeps summaries private to admins',async()=>{
  const application=(id:string)=>({op:0,id,t:'GROUP_JOIN_REQUEST',d:{
   group_openid:'requests',join_request_id:'sensitive-request',member_openid:'sensitive-person',
   apply_at:'2026-12-31T09:00:00+08:00',apply_source:'invited',verify_info:{verify_message:'sensitive-answer'},
  }});
  for (const id of ['first','retry']) expect((await sendWebhook(application(id))).status).toBe(200);
  await runInDurableObject(stub('qq:group:requests'),async(_instance,state)=>{
   const sql=state.storage.sql;
   expect(sql.exec('SELECT * FROM qq_turns').toArray()).toEqual([]);
   expect(sql.exec('SELECT * FROM qq_messages').toArray()).toEqual([]);
   const rows=sql.exec('SELECT * FROM qq_context_events').toArray();
   expect(rows).toHaveLength(1);
   expect(JSON.stringify([rows,sql.exec('SELECT * FROM qq_events').toArray()])).not.toContain('sensitive');
   const {context}=seedAttempt(state.storage,{chatId:'requests'});
   const runtime=new MemoryToolRuntime(sql);
   const inspect=async()=>JSON.parse((await runtime.execute(fixtureCall('qq_context',{action:'recent_events'}),context)).content).data.events;
   expect(await inspect()).toEqual([]);
   sql.exec("INSERT INTO qq_events VALUES('auth',0)");
   sql.exec(`INSERT INTO qq_messages(direction,event_id,status,user_id,turn_id,batch_position,qq_details_json,created_at)
     VALUES('inbound','auth','batched','member',1,0,'{"author":{"member_role":"admin"}}',0)`);
   expect(await inspect()).toEqual([{type:'GROUP_JOIN_REQUEST',timestamp:Date.parse('2026-12-31T09:00:00+08:00'),apply_source:'invited',auto_approved:false}]);
  });
 });
 it('persists group switches as latest settings only, never in chat, events or inference work',async()=>{
  const send = async (t:string, timestamp:number, extra:Payload={}) => {
   const response=await sendWebhook({op:0,id:`${t}-${timestamp}`,t,d:{group_openid:'state',timestamp,...extra}});
   expect(response.status).toBe(200);
  };
  await send('GROUP_BOT_PROACTIVE_MSG_CHANGE',101,{allow_proactive_msg:false});
  await send('GROUP_BOT_PROACTIVE_MSG_CHANGE',100,{allow_proactive_msg:true});
  await send('GROUP_BOT_RECV_SCOPE_CHANGE',102,{recv_msg_setting:'mention_and_context'});
  await send('GROUP_MSG_RECEIVE',103);
  await send('GROUP_MSG_REJECT',104);
  await send('GROUP_MEMBER_ROLE_CHANGE',105,{member_role:'admin',admin_permissions:[{permission:'remove_member',group_authorized:true}]});
  await send('GROUP_BOT_PERMISSION_CHANGE',106,{changes:[{permission:'at_all_members',enabled:false}]});
  await send('SUBSCRIBE_MESSAGE_STATUS',107,{result:[{template_id:8,op:1,update_ts:107,subscribe_id:'sensitive'}]});
  await runInDurableObject(stub('qq:group:state'),async(instance,state)=>{
   const sql=state.storage.sql;
   for (const table of ['qq_messages','qq_events','qq_context_events','qq_turns','qq_attempts','qq_turn_debug','qq_deliveries']) {
    expect(sql.exec(`SELECT * FROM ${table}`).toArray(),table).toEqual([]);
   }
   expect((await (instance as GroupChatAgent).listSchedules()).filter(s=>['flushPending','wakeProcessor'].includes(s.callback))).toEqual([]);
   const rows=sql.exec('SELECT * FROM qq_group_state').toArray();
   expect(JSON.stringify(rows)).not.toContain('sensitive');
   const {context}=seedAttempt(state.storage,{chatId:'state'});
   const runtime=new MemoryToolRuntime(sql);
   const read=await runtime.execute(fixtureCall('qq_context',{action:'group_state'}),context);
   expect(JSON.parse(read.content).data).toMatchObject({
    legacy_msg_enabled:false,allow_proactive_msg:false,recv_msg_setting:'mention_and_context',
    member_role:'admin',admin_permissions:{remove_member:true,at_all_members:false},
    subscriptions:[expect.objectContaining({template_id:8,allowed:true})],join_reminders_enabled:false,
   });
  });
 });
 it('keeps bounded, verified local QQ event summaries per chat without starting a conversation',async()=>{
  const group=(n:number)=>({id:`evt-${n}`,op:0,t:'GROUP_MEMBER_ADD',d:{
   group_openid:'shared',member_openid:`member-${n}`,timestamp:1726358400+n,union_openid:'skip-private',
  }});
  expect((await sendWebhook(group(1),{signature:'bad'})).status).toBe(401);
  for(let i=2;i<=22;i++)expect((await sendWebhook(group(i))).status).toBe(200);
  expect((await sendWebhook(group(21))).status).toBe(200);
  expect((await sendWebhook({id:'evt-22',op:0,t:'FRIEND_ADD',d:{
   openid:'shared',timestamp:1726358401,scene:1003,scene_param:'skip-private',
  }})).status).toBe(200);
  const inspect=(kind:'group'|'c2c')=>runInDurableObject(stub(`qq:${kind}:shared`),async(_instance,state)=>{
   const sql=state.storage.sql;
   expect(sql.exec('SELECT * FROM qq_messages').toArray()).toEqual([]);
   expect(sql.exec('SELECT * FROM qq_turns').toArray()).toEqual([]);
   const stored=sql.exec('SELECT * FROM qq_context_events').toArray();
   expect(JSON.stringify(stored)).not.toContain('skip-private');
   expect(stored).toHaveLength(kind==='group'?20:1);
   const {context}=seedAttempt(state.storage,{chatKind:kind,chatId:'shared'});
   const runtime=new MemoryToolRuntime(sql);
   const result=await runtime.execute(fixtureCall('qq_context',{action:'recent_events'}),context);
   return JSON.parse(result.content).data.events;
  });
  const groups=await inspect('group');
  expect(groups[0]).toMatchObject({type:'GROUP_MEMBER_ADD',member_openid:'member-22'});
  expect(groups.at(-1)).toMatchObject({member_openid:'member-3'});
  expect(await inspect('c2c')).toEqual([{type:'FRIEND_ADD',timestamp:1726358401000,scene:1003}]);
 });
 it('requires the admin secret for manual retries',async()=>{
  const response=await worker.fetch(new Request('https://worker.test/admin/retry-turn',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({agentName:'qq:group:fixture',turnId:'1'})}),{...workerEnv,ADMIN_RETRY_SECRET:'synthetic-admin-secret'});
  expect(response.status).toBe(401);
 });
 it('executes an eligible persisted retry after an authorized admin request',async()=>{
  let requests=0;
  await runInDurableObject(stub('qq:group:fixture'),async(instance,state)=>{
   const agent=instance as TestAgent;
   agent.schedule=async()=>({id:'controlled'} as never);agent.getRuntimeConfig=()=>fixtureConfig;
   agent.createModelClient=()=>({complete:async()=>{requests++;if(requests === 1)throw new Error('controlled failure');return fixtureCompletion([fixtureCall('finish_turn',{} )]);}});
   await agent.receiveMessage(fixtureMessage('admin'));await agent.flushPending();await agent.runTurn({turnId:'1'});
   expect(state.storage.sql.exec('SELECT status FROM qq_turns').toArray()).toEqual([{status:'retry_wait'}]);
   state.storage.sql.exec('UPDATE qq_turns SET retry_at=? WHERE id=1',Date.now());
  });
  const response=await worker.fetch(new Request('https://worker.test/admin/retry-turn',{method:'POST',headers:{'content-type':'application/json',authorization:'Bearer synthetic-admin-secret'},body:JSON.stringify({agentName:'qq:group:fixture',turnId:'1'})}),{...workerEnv,ADMIN_RETRY_SECRET:'synthetic-admin-secret'});
  expect(response.status).toBe(200);expect(requests).toBe(2);
  expect(await runInDurableObject(stub('qq:group:fixture'),(_instance,state)=>state.storage.sql.exec('SELECT status,attempt_count,termination FROM qq_turns').toArray())).toEqual([{status:'completed',attempt_count:2,termination:'silent'}]);
 });
 it('persists a supported callback once and ACKs duplicate events',async()=>{
  expect((await sendWebhook(groupPayload())).status).toBe(200);expect((await sendWebhook(groupPayload())).status).toBe(200);
  expect(await storedRows('qq:group:group-openid-1')).toEqual([{event_id:'group-event',chat_id:'group-openid-1',chat_kind:'group',status:'pending'}]);
 });
 it('requires a group reply only when the bot is mentioned',async()=>{
  const without={...groupPayload('without'),t:'GROUP_MESSAGE_CREATE'},withMention={...groupPayload('mention'),t:'GROUP_MESSAGE_CREATE',d:{...groupPayload('mention').d as Record<string,unknown>,mentions:[{id:'bot',is_you:true,bot:true}]}};
  expect((await sendWebhook(without)).status).toBe(200);expect((await sendWebhook(withMention)).status).toBe(200);
  expect(await runInDurableObject(stub('qq:group:group-openid-1'),(_instance,state)=>state.storage.sql.exec('SELECT event_id,platform_message_id,reply_required FROM qq_messages ORDER BY id').toArray())).toEqual([{event_id:'without',platform_message_id:'message-without',reply_required:0},{event_id:'mention',platform_message_id:'message-mention',reply_required:1}]);
 });
 it.each(['group','c2c'] as const)('runs a webhook-created %s message through Pi and one QQ HTTP delivery',async kind=>{
  const eventId=`e2e-${kind}`,name=kind === 'group' ? 'qq:group:group-openid-1' : 'qq:c2c:user-openid-1',payload=kind === 'group' ? groupPayload(eventId) : c2cPayload(eventId);
  expect((await sendWebhook(payload)).status).toBe(200);
  const observed=await runInDurableObject(stub(name),async(instance,state)=>{
   const agent=instance as TestAgent,requests:Array<{url:string;body:Record<string,unknown>}>=[];let completions=0;
   agent.getRuntimeConfig=()=>fixtureConfig;
   agent.createModelClient=()=>new OpenAICompatibleClient({url:fixtureConfig.llmUrl,apiKey:'synthetic-key',model:'fixture',fetchFn:async()=>{
    completions++;return Response.json({choices:[{message:{role:'assistant',content:null,tool_calls:[{id:`call-${completions}`,type:'function',function:completions === 1 ? {name:'send_message',arguments:JSON.stringify({content:'webhook reply'})} : {name:'finish_turn',arguments:'{}'}}]}}]});
   }});
   const qq=new QQBotClient({appId:'synthetic-app',appSecret:'synthetic-secret',apiBase:'https://qq.fixture.test',tokenUrl:'https://token.fixture.test',fetchFn:async(url,init)=>{
    requests.push({url:String(url),body:JSON.parse(String(init?.body))});return String(url).includes('token.') ? Response.json({access_token:'synthetic-access-token',expires_in:7200}) : Response.json({id:'confirmed-message'});
   }});
   agent.createToolRuntime=()=>new MemoryToolRuntime(state.storage.sql,{qqClient:qq,transactionSync:fn=>state.storage.transactionSync(fn)});
   await agent.flushPending();await agent.runTurn({turnId:'1'});
   return {requests,completions,deliveries:state.storage.sql.exec('SELECT status,platform_message_id FROM qq_deliveries').toArray(),messages:state.storage.sql.exec('SELECT direction,status,text FROM qq_messages ORDER BY id').toArray(),schedules:await agent.listSchedules()};
  });
  expect(observed.completions).toBe(2);expect(observed.requests).toHaveLength(2);
  const send=observed.requests[1]!;
  expect(send.url).toBe(kind === 'group' ? 'https://qq.fixture.test/v2/groups/group-openid-1/messages' : 'https://qq.fixture.test/v2/users/user-openid-1/messages');
  expect(send.body).toMatchObject({content:'webhook reply',msg_seq:1,msg_id:`message-${eventId}`});
  if(kind === 'group')expect(send.body).toMatchObject({msg_id:'message-e2e-group',message_reference:{message_id:'REFIDX-e2e-group=='}});
  expect(observed.deliveries).toEqual([{status:'sent',platform_message_id:'confirmed-message'}]);
  expect(observed.messages).toEqual([{direction:'inbound',status:'visible',text:kind === 'group' ? 'hello' : 'hello c2c'},{direction:'outbound',status:'visible',text:'webhook reply'}]);
  expect(observed.schedules.filter(schedule=>['flushPending','wakeProcessor'].includes(schedule.callback))).toEqual([]);
  expect((await sendWebhook(payload)).status).toBe(200);
  expect(await runInDurableObject(stub(name),(_instance,state)=>state.storage.sql.exec('SELECT send_attempts,status FROM qq_deliveries').toArray())).toEqual([{send_attempts:1,status:'sent'}]);
 });
 it('isolates group and C2C conversation identities',async()=>{
  expect((await sendWebhook(groupPayload())).status).toBe(200);expect((await sendWebhook(c2cPayload())).status).toBe(200);
  expect(await storedRows('qq:group:group-openid-1')).toEqual([{event_id:'group-event',chat_id:'group-openid-1',chat_kind:'group',status:'pending'}]);
  expect(await storedRows('qq:c2c:user-openid-1')).toEqual([{event_id:'c2c-event',chat_id:'user-openid-1',chat_kind:'c2c',status:'pending'}]);
 });
 it('rejects missing and invalid signatures',async()=>{
  expect((await worker.fetch(new Request('https://worker.test/webhooks/qq',{method:'POST',body:JSON.stringify(groupPayload())}),workerEnv)).status).toBe(401);
  expect((await sendWebhook(groupPayload(),{signature:'bad'})).status).toBe(401);
 });
 it('ACKs unsupported events without creating an Agent',async()=>{
  const ns=env.GROUP_CHAT_AGENT as DurableObjectNamespace,before=(await listDurableObjectIds(ns)).map(id=>id.toString()).sort();
  const response=await sendWebhook({id:'ready',op:0,t:'READY',d:{}});
  expect(response.status).toBe(200);expect(await response.json()).toEqual({op:12,d:0});expect((await listDurableObjectIds(ns)).map(id=>id.toString()).sort()).toEqual(before);
 });
 it.each(['','{',JSON.stringify({op:0,t:'MESSAGE_CREATE',d:null}),JSON.stringify({op:0,t:'MESSAGE_CREATE',d:[]})])('rejects an invalid payload: %s',async body=>{
  expect((await worker.fetch(new Request('https://worker.test/webhooks/qq',{method:'POST',headers:{'content-type':'application/json'},body}),workerEnv)).status).toBe(400);
 });
 it('withholds ACK on scheduling failure and repairs the persisted event on redelivery',async()=>{
  const ns=env.GROUP_CHAT_AGENT as DurableObjectNamespace;
  await runInDurableObject(stub('qq:group:group-openid-1'),async(instance)=>{
   const agent=instance as TestAgent;await agent.lifecycle.start();const original=agent.schedule.bind(agent);let calls=0;
   agent.schedule=async(...args)=>{if(++calls === 1)throw new Error('scheduler unavailable');return original(...args);};
  });
  expect((await sendWebhook(groupPayload('schedule-retry'))).status).toBe(503);
  expect(await storedRows('qq:group:group-openid-1')).toEqual([{event_id:'schedule-retry',chat_id:'group-openid-1',chat_kind:'group',status:'pending'}]);
  expect((await sendWebhook(groupPayload('schedule-retry'))).status).toBe(200);
  const observed=await runInDurableObject(ns.get(ns.idFromName('qq:group:group-openid-1')),async(instance,state)=>({events:state.storage.sql.exec('SELECT event_id FROM qq_events').toArray(),messages:state.storage.sql.exec('SELECT event_id FROM qq_messages').toArray(),schedules:await(instance as GroupChatAgent).listSchedules()}));
  expect(observed.events).toEqual([{event_id:'schedule-retry'}]);expect(observed.messages).toEqual([{event_id:'schedule-retry'}]);expect(observed.schedules.filter(schedule=>schedule.callback === 'flushPending')).toHaveLength(1);
 });
 it('returns 503 when Agent persistence fails',async()=>{
  const failingNamespace={idFromName:()=>({}) as DurableObjectId,get:()=>({receiveMessage:async()=>{throw new Error('persistence failed');}})} as unknown as DurableObjectNamespace;
  expect((await sendWebhook(groupPayload(),{env:{...workerEnv,GROUP_CHAT_AGENT:failingNamespace}})).status).toBe(503);
 });
});

import { env,reset,runInDurableObject } from 'cloudflare:test';
import { afterEach,expect,it } from 'vitest';
import { MemoryToolRuntime, SEND_MESSAGE_TOOL_DEFINITION } from '../../src/agents/tool-runtime';
import { seedAttempt,fixtureCall } from './runtime-fixtures';

afterEach(async()=>{await reset();});
const time = '2027-01-02T08:00:00+08:00';

it('keeps the timestamp warning when wakeups replace the tool summary', () => {
 expect(SEND_MESSAGE_TOOL_DEFINITION.function.parameters).toMatchObject({
  properties:{content:{description:expect.stringContaining('不要照抄内部时间标签')}},
 });
});

it.each(['group','c2c'] as const)('removes copied time markers before measuring, planning, replaying and saving a %s reply', async chatKind => {
 const ns = env.GROUP_CHAT_AGENT as DurableObjectNamespace;
 await runInDurableObject(ns.get(ns.idFromName(`qq:${chatKind}:fixture`)), async (_, state) => {
  const {context} = seedAttempt(state.storage, {chatKind}), sql = state.storage.sql;
  const sent: string[] = [], plans: string[] = [];
  const runtime = new MemoryToolRuntime(sql, {
   transactionSync: fn => state.storage.transactionSync(fn),
   qqClient: {sendText: async (_target, content) => {
    sent.push(content);
    plans.push(sql.exec<{content:string}>("SELECT content FROM qq_deliveries WHERE status='planned'").one().content);
    return {outcome:'sent', messageId:'confirmed'};
   }},
  });
  const scene = chatKind === 'group' ? '[群聊][@你]' : '[私聊]';
  const reply = '早'.repeat(197) + '\n集合';
  const marked = [
   `【当前时间 ${time}】`,
   `${scene}【发言时间 ${time}】 ${'早'.repeat(197)}`,
   `【下条回复时间 ${time}】`,
   `集合【计划时间 ${time}】`,
  ].join('\n');
  const send = (content:string) => runtime.execute(fixtureCall('send_message',{content}), context);
  const result = await send(marked);
  expect(JSON.parse(result.content)).toMatchObject({outcome:'sent'});
  expect(await send(reply)).toEqual(result);
  expect(plans).toEqual([reply]);
  expect(sent).toEqual([reply]);
  expect(sql.exec('SELECT text FROM qq_messages').toArray()).toEqual([{text:reply}]);
 });
});

it('rejects empty marked output and preserves ordinary timestamps, tags and formatting', async () => {
 const ns = env.GROUP_CHAT_AGENT as DurableObjectNamespace;
 await runInDurableObject(ns.get(ns.idFromName('qq:group:fixture')), async (_, state) => {
  const {context} = seedAttempt(state.storage), sql = state.storage.sql;
  const sent: string[] = [];
  const runtime = new MemoryToolRuntime(sql, {
   transactionSync: fn => state.storage.transactionSync(fn),
   qqClient: {sendText: async (_target, content) => { sent.push(content); return {outcome:'sent'}; }},
  });
  const send = async (content:string) => JSON.parse((await runtime.execute(fixtureCall('send_message',{content}), context)).content);
  expect(await send(`  【发言时间 ${time}】[群聊][@你] \n [私聊] 【下条回复时间 ${time}】 `)).toHaveProperty('error');
  expect(await send(`【发言时间 ${time}】${'长'.repeat(201)}`)).toHaveProperty('error');
  expect(sent).toEqual([]);
  expect(sql.exec('SELECT * FROM qq_deliveries').toArray()).toEqual([]);
  const text = `  【集合时间 ${time}】\n[群聊] 明早 08:00\n\n【计划时间 明天】 ${time}  `;
  expect(await send(text)).toMatchObject({outcome:'sent'});
  expect(sent).toEqual([text]);
 });
});

it('verifies all-member announcements against the original text without stripping labels', async () => {
 const ns = env.GROUP_CHAT_AGENT as DurableObjectNamespace;
 await runInDurableObject(ns.get(ns.idFromName('qq:group:fixture')), async (_, state) => {
  const {context} = seedAttempt(state.storage), sql = state.storage.sql;
  const body = `【计划时间 ${time}】集合`;
  sql.exec("INSERT INTO qq_events VALUES('announcement',1)");
  sql.exec(`INSERT INTO qq_messages(direction,event_id,user_id,text,reply_required,qq_details_json,turn_id,batch_position,status,created_at)
   VALUES('inbound','announcement','member',?,1,?,1,0,'batched',1)`, '@全体成员：' + body, JSON.stringify({author:{member_role:'admin'}}));
  const sent: string[] = [];
  const runtime = new MemoryToolRuntime(sql, {
   transactionSync: fn => state.storage.transactionSync(fn),
   qqClient: {
    query: async () => ({member_openid:'bot', member_role:'admin', admin_permissions:[{permission:'at_all_members', group_authorized:true}]}),
    sendText: async (_target, content, _signal, check) => {
     if (!check?.()) throw new Error('missing permission');
     sent.push(content);
     return {outcome:'sent'};
    },
   },
  });
  const send = async (content:string) => JSON.parse((await runtime.execute(fixtureCall('send_message',{content}), context)).content);
  const original = '<qqbot-at-everyone /> ' + body;
  expect(await send(`【当前时间 ${time}】${original}`)).toHaveProperty('error');
  expect(await send(original)).toMatchObject({outcome:'sent'});
  expect(sent).toEqual([original]);
 });
});

it.each(['planned','outcome_unknown'] as const)('preserves the %s barrier across task IDs and reopening',async status=>{
 const ns=env.GROUP_CHAT_AGENT as DurableObjectNamespace;
 await runInDurableObject(ns.get(ns.idFromName('qq:group:fixture')),async(_instance,state)=>{
  const {context}=seedAttempt(state.storage),sql=state.storage.sql;let requests=0;
  sql.exec("INSERT INTO qq_deliveries(turn_id,action,status,tool_task_id,payload_hash,content,send_attempts,created_at,updated_at) VALUES(1,'send',?,100,'hash',?,1,0,0)",status,status === 'planned' ? 'ambiguous reply' : null);
  const options={transactionSync:<T>(fn:()=>T)=>state.storage.transactionSync(fn),qqClient:{sendText:async()=>{requests++;return {outcome:'sent' as const};}}};
  const call=fixtureCall('send_message',{content:'another reply'},'new-call-id');
  const first=await new MemoryToolRuntime(sql,options).execute(call,{...context,toolTaskId:101});
  const replay=await new MemoryToolRuntime(sql,options).execute(call,{...context,toolTaskId:102});
  expect(first).toMatchObject({terminal:true,termination:'sent'});
  expect(replay).toMatchObject({terminal:true,termination:'sent'});expect(requests).toBe(0);
  expect(sql.exec('SELECT status,content FROM qq_deliveries').toArray()).toEqual([{status:'outcome_unknown',content:null}]);
  expect(sql.exec('SELECT id FROM qq_messages').toArray()).toEqual([]);
 });
});
it.each(['group','c2c'] as const)('commits the plan before %s I/O and binds platform fields and sequence',async chatKind=>{
 const ns=env.GROUP_CHAT_AGENT as DurableObjectNamespace;
 await runInDurableObject(ns.get(ns.idFromName(`qq:${chatKind}:fixture`)),async(_instance,state)=>{
  const {context}=seedAttempt(state.storage,{chatKind,replyTo:'platform-reply',quoteTo:'platform-quote'}),sql=state.storage.sql;let requests=0;
  const options={transactionSync:<T>(fn:()=>T)=>state.storage.transactionSync(fn),qqClient:{sendText:async(target:unknown,content:string)=>{
   requests++;
   expect(sql.exec('SELECT status,content,send_attempts FROM qq_deliveries').toArray()).toEqual([{status:'planned',content:'reply',send_attempts:1}]);
   expect(target).toEqual({scope:chatKind,targetId:'fixture',replyTo:'platform-reply',quoteTo:'platform-quote',sequence:1});expect(content).toBe('reply');
   return {outcome:'sent' as const,messageId:'confirmed-id'};
  }}};
  const call=fixtureCall('send_message',{content:'reply'});
  const result=await new MemoryToolRuntime(sql,options).execute(call,context);
  expect(result).toMatchObject({terminal:false});
  expect(await new MemoryToolRuntime(sql,options).execute({...call,id:'recovery-gap'},context)).toEqual(result);
  expect(requests).toBe(1);
  expect(sql.exec('SELECT text,platform_message_id,reply_to_message_id,quote_reference_id FROM qq_messages').toArray()).toEqual([{text:'reply',platform_message_id:'confirmed-id',reply_to_message_id:'platform-reply',quote_reference_id:'platform-quote'}]);
 });
});
it('replays definite failures without another request and never retries an uncertain transmission',async()=>{
 const ns=env.GROUP_CHAT_AGENT as DurableObjectNamespace;
 await runInDurableObject(ns.get(ns.idFromName('qq:group:fixture')),async(_instance,state)=>{
  const {context}=seedAttempt(state.storage),sql=state.storage.sql;let requests=0;
  const runtime=new MemoryToolRuntime(sql,{transactionSync:fn=>state.storage.transactionSync(fn),qqClient:{sendText:async()=>{requests++;return requests === 1 ? {outcome:'failed',status:429} : {outcome:'unknown',reason:'transport'};}}});
  const call=fixtureCall('send_message',{content:'reply'});
  const failed=await runtime.execute(call,context);
  expect(failed).toMatchObject({terminal:false});
  expect(await runtime.execute(call,context)).toEqual(failed);expect(requests).toBe(1);
  expect(await runtime.execute(call,{...context,toolTaskId:101})).toMatchObject({terminal:true,termination:'sent'});
  expect(await runtime.execute(call,{...context,toolTaskId:102})).toMatchObject({terminal:true,termination:'sent'});
  expect(requests).toBe(2);expect(sql.exec('SELECT id FROM qq_messages').toArray()).toEqual([]);
 });
});
it('does not finalize or dispatch another effect while a send is in flight',async()=>{
 const ns=env.GROUP_CHAT_AGENT as DurableObjectNamespace;
 await runInDurableObject(ns.get(ns.idFromName('qq:group:fixture')),async(_instance,state)=>{
  const {context}=seedAttempt(state.storage),sql=state.storage.sql;let release!:()=>void,began!:()=>void;
  const gate=new Promise<void>(resolve=>{release=resolve;}),started=new Promise<void>(resolve=>{began=resolve;});
  const runtime=new MemoryToolRuntime(sql,{transactionSync:fn=>state.storage.transactionSync(fn),qqClient:{sendText:async()=>{began();await gate;return {outcome:'sent'};}}});
  const call=fixtureCall('send_message',{content:'reply'}),running=runtime.execute(call,context);await started;
  expect(JSON.parse((await runtime.execute(call,{...context,toolTaskId:101})).content)).toHaveProperty('error');
  expect(JSON.parse((await runtime.execute(fixtureCall('finish_turn',{}),{...context,toolTaskId:102})).content)).toHaveProperty('error');
  expect(sql.exec('SELECT status FROM qq_deliveries').toArray()).toEqual([{status:'planned'}]);
  release();expect(await running).toMatchObject({terminal:false});
 });
});
it('refuses expired and retired attempts before any QQ request',async()=>{
 const ns=env.GROUP_CHAT_AGENT as DurableObjectNamespace;
 await runInDurableObject(ns.get(ns.idFromName('qq:group:fixture')),async(_instance,state)=>{
  const {context}=seedAttempt(state.storage,{startedAt:Date.now()-120001});let requests=0;
  const runtime=new MemoryToolRuntime(state.storage.sql,{transactionSync:fn=>state.storage.transactionSync(fn),qqClient:{sendText:async()=>{requests++;return {outcome:'sent'};}}});
  expect(JSON.parse((await runtime.execute(fixtureCall('send_message',{content:'late'}),context)).content)).toHaveProperty('error');
  expect(requests).toBe(0);expect(state.storage.sql.exec('SELECT status FROM qq_deliveries').toArray()).toEqual([]);
 });
});

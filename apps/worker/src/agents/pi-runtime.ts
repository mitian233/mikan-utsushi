import { hasDispatched, recordTurnFinish, recoverPlannedDeliveries, turnCompletion } from "./delivery-state";
import { BACKGROUND_CONTEXT, awaitWithContext, withAbortSignal } from "@earendil-works/chord/context";
import { GenerationTask, Harness, ToolTask, configure, createRegistry, defineDocFamily, defineExtension, hook, type ConversationId, type ToolRegistration } from "@earendil-works/pi-durable";
import { SqliteStorage } from "@earendil-works/pi-durable/storage/sqlite";
import { createPiModels, type PiCompletionClient } from "@mikan-utsushi/model-provider";
import { DEFAULT_CONTEXT_TOKEN_LIMIT } from "../env";
import { DEFAULT_CHARACTER_CARD } from "../prompts";
import { appendVoiceAnchor, type ContextSnapshot } from "./context";
import { fitContext, textOnly } from "./context-budget";
import { rejectedImage } from "./describe-image";
import { qqContextDefinition } from "./qq-context";
import { mayInspectManagement } from "./group-admin";
import { joinReminder } from "./join-reminders";
import { WAKEUP_TOOLS, wakeupForTurn, wakeupToolAllowed } from "./wakeups";
import { DurableSqliteDatabase, cleanupExecution } from "./pi-storage";
import { MEMORY_TOOL_DEFINITIONS, WEB_TOOL_DEFINITIONS, SEND_MESSAGE_TOOL_DEFINITION, FINISH_TURN_TOOL_DEFINITION, hashAuditIdentifier, sanitizeAuditToolName, summarizeToolArguments, summarizeToolResult } from "./tool-runtime";
import type { AttemptRow, ConversationIdentity, ToolRuntime, TurnExecutionResult } from "./runtime-types";
import { redactStoryCalls, redactStoryMessages, STORY_TOOL_DEFINITIONS } from "./story-tools";

const AttemptLink = defineDocFamily<{conversationId:number},number>({kind:"app.qq-attempt-link",version:1,scope:"session",family:true,initial:conversationId=>({conversationId}),checkpointWhen:()=>true});
export const ORDINARY_TEXT_CONTINUATION="普通 assistant 文本没有发送到 QQ。要发送请调用 send_message({content})，已经发送成功的内容不要重复。需要的话继续使用工具，完成后调用 finish_turn({}) 结束本轮；不需要回应时直接调用 finish_turn。";
const IMAGE_UNAVAILABLE = "【本轮图片无法读取，请仅根据文字回答，不要猜测图片内容。】";

export interface PiRuntimeOptions {
  model: string;
  client: PiCompletionClient;
  runtime: ToolRuntime;
  identity: ConversationIdentity;
  contextTokenLimit?: number;
  debugEnabled?: boolean;
  voiceAnchor?: string;
}

export class PiRuntime {
  private harness!: Harness;
  private sqlite!: SqliteStorage;
  private active?: AttemptRow;
  private conversationId?: ConversationId;
  private controller?: AbortController;
  private closed = false;
  private policyError?: string;
  private imageUrls: string[] = [];
  private constructor(private readonly storage:DurableObjectStorage,private readonly options:PiRuntimeOptions) {}

  static async open(storage:DurableObjectStorage,options:PiRuntimeOptions):Promise<PiRuntime> {
    const host = new PiRuntime(storage,options),registry = createRegistry();
    const qqTool = qqContextDefinition(options.identity.chatKind, true);
    const storyTools = options.runtime.storyEnabled ? STORY_TOOL_DEFINITIONS : [];
    const wakeupTools = options.identity.chatKind === "group" ? WAKEUP_TOOLS : [];
    const definitions = [...MEMORY_TOOL_DEFINITIONS, ...WEB_TOOL_DEFINITIONS, qqTool, ...storyTools, ...wakeupTools, SEND_MESSAGE_TOOL_DEFINITION, FINISH_TURN_TOOL_DEFINITION];
    const models = createPiModels({model:options.model,client:{complete:async(input,signal)=>{
      const attempt = host.assertActive();
      const combined = AbortSignal.any([signal,host.controller!.signal]);
      try {
        return await options.client.complete(input,combined);
      } catch (error) {
        combined.throwIfAborted();
        if (!rejectedImage(error) || !input.messages.some(message => Array.isArray(message.content)
          && message.content.some(part => part.type === "image_url"))) throw error;
        host.assertActive();
        const snapshot = JSON.parse(attempt.input_snapshot_json!) as ContextSnapshot;
        if (Array.isArray(snapshot) || !snapshot.currentImages?.length) throw error;
        // Persist the decision before retrying so tool continuations and a
        // resumed generation never try the rejected URLs again.
        const fallback = { ...snapshot, imagesUnavailable: true, currentImages: [], currentLines: [...snapshot.currentLines, IMAGE_UNAVAILABLE] };
        attempt.input_snapshot_json = JSON.stringify(fallback);
        storage.sql.exec("UPDATE qq_attempts SET input_snapshot_json=? WHERE turn_id=? AND attempt=? AND settled_at IS NULL",
          attempt.input_snapshot_json, attempt.turn_id, attempt.attempt);
        storage.sql.exec("DELETE FROM qq_image_fallbacks WHERE url IN (SELECT value FROM json_each(?))",
          JSON.stringify(snapshot.currentImages.map(image => image.url)));
        const messages = input.messages.map(message => {
          const plain = textOnly(message);
          return Array.isArray(message.content) ? { ...plain, content: plain.content + "\n" + IMAGE_UNAVAILABLE } : plain;
        });
        if (options.debugEnabled) host.debug("model_request", { ...input, messages: redactStoryMessages(messages), imageFallback: true }, host.rounds());
        return options.client.complete({ ...input, messages }, combined);
      }
    }},prepare:input=>{
      const attempt = host.assertActive();
      const round = host.rounds();
      if (round > attempt.max_rounds) { host.policyError="max_rounds"; throw new Error("Model round budget exhausted"); }
      const snapshot = JSON.parse(attempt.input_snapshot_json!) as ContextSnapshot;
      if (!Array.isArray(snapshot) && snapshot.currentImages?.length) {
        host.imageUrls = snapshot.currentImages.map(image => image.url);
        if (hasDispatched(storage.sql, attempt.turn_id)) snapshot.currentImages = [];
      }
      const placeholder = input.messages.findIndex(message=>message.role === "user");
      const tail = appendVoiceAnchor(input.messages.slice(placeholder + 1), options.voiceAnchor ?? DEFAULT_CHARACTER_CARD.voiceAnchor, Date.now());
      const wakeup = wakeupForTurn(storage.sql, attempt.turn_id);
      const join = joinReminder(storage.sql, attempt.turn_id);
      const tools = input.tools.filter(tool => {
        if (wakeup) return wakeupToolAllowed(wakeup, tool.function.name);
        return !join || tool.function.name === "send_message" || tool.function.name === "finish_turn";
      }).map(tool => {
        if (wakeup && tool.function.name === "send_message") return { ...tool, function: { ...tool.function,
          description: "向当前群主动发送一条不超过 200 字的提醒。发送后本轮立即结束。" } };
        if (tool.function.name !== "qq_context" || options.identity.chatKind !== "group") return tool;
        return qqContextDefinition("group", mayInspectManagement(storage.sql, attempt.turn_id, attempt.speaker_id), storage.sql);
      });
      const { messages, estimatedTokens, removed } = fitContext(snapshot, tail, tools, options.contextTokenLimit ?? DEFAULT_CONTEXT_TOKEN_LIMIT);
      const prepared = { ...input, tools, messages };
      if (options.debugEnabled) host.debug("model_request", { ...prepared, estimatedTokens, removedHistoryMessages: removed, messages: redactStoryMessages(prepared.messages) }, round);
      return prepared;
    },onResponse:result=>{
      if (options.debugEnabled) host.debug("model_response", {
        ...result,
        message: { ...result.message, toolCalls: redactStoryCalls(result.message.toolCalls) },
      }, host.rounds());
    }});
    const tools:ToolRegistration[] = definitions.map(definition=>({
      name:definition.function.name,
      description:definition.function.description ?? "",
      parameters:definition.function.parameters as ToolRegistration["parameters"],
      replay:"safe",
      executionMode:"sequential",
      execute:async(args,api,context)=>{
        const attempt = host.assertActive();
        const call = {id:api.callId,type:"function" as const,function:{name:definition.function.name,arguments:JSON.stringify(args)}};
        const [turnHash,taskHash] = await Promise.all([hashAuditIdentifier(String(attempt.turn_id)),hashAuditIdentifier(String(api.taskId))]);
        host.assertActive();
        const name = sanitizeAuditToolName(call.function.name);
        storage.sql.exec(`INSERT OR IGNORE INTO qq_tool_audit(turn_hash,task_hash,name,status,arguments_meta_json,created_at) VALUES(?,?,?,'running',?,?)`,turnHash,taskHash,name,summarizeToolArguments(name,call.function.arguments),Date.now());
        const result = await options.runtime.execute(call,{turnId:String(attempt.turn_id),attempt:attempt.attempt,toolTaskId:api.taskId,deadlineAt:attempt.deadline_at,
          speakerId:attempt.speaker_id ?? undefined,requiredReplyToMessageId:attempt.reply_to_message_id ?? undefined,requiredQuoteReferenceId:attempt.quote_reference_id ?? undefined,
          ...options.identity,signal:AbortSignal.any([context.abortSignal ?? host.controller!.signal,host.controller!.signal])});
        const value:unknown = JSON.parse(result.content),failed = typeof value === "object" && value !== null && "error" in value;
        storage.sql.exec("UPDATE qq_tool_audit SET status=?,result_meta_json=?,completed_at=? WHERE turn_hash=? AND task_hash=?",failed?"failed":"completed",summarizeToolResult(name,result.content),Date.now(),turnHash,taskHash);
        return {output:[{type:"text",text:result.content}],isError:failed,...(result.terminal ? {control:{terminate:true as const}} : {})};
      },
    }));
    registry.install(defineExtension({
      name:"qq-companion",
      tools,
      hooks:[
        hook(GenerationTask,{
          onYield:()=>({kind:"continue",continue:ORDINARY_TEXT_CONTINUATION}),
          afterResponse:async(message,api)=>{
            for (const [index,call] of message.content.entries()) {
              if (call.type === "toolCall" && !definitions.some(definition=>definition.function.name === call.name)) {
                await host.auditRejectedCall(call,`${api.taskId}:${index}`);
              }
            }
          },
        }),
        hook(ToolTask,{
          beforeTool:(_call,api)=>{
            host.assertActive();
            const record = storage.sql.exec<{record:string}>("SELECT record FROM tasks WHERE id=?",api.taskId).toArray()[0];
            const task = JSON.parse(record!.record) as {input:{assistant:number}};
            const entry = storage.sql.exec<{record:string}>("SELECT record FROM entries WHERE id=?",task.input.assistant).toArray()[0];
            const assistant = JSON.parse(entry!.record) as {model?:Array<{content:Array<{type:string;name?:string}>}>};
            const calls = assistant.model?.[0]?.content.filter(part=>part.type === "toolCall") ?? [];
            if (calls.length > 1 && calls.some(call=>call.name === "send_message" || call.name === "finish_turn")) return {block:"send_message and finish_turn must each be the only tool in their response"};
            return undefined;
          },
          afterTool:async(call,result,api)=>{
            if (result.isError) await host.auditRejectedCall(call,String(api.taskId));
            return undefined;
          },
        }),
      ],
    }));
    host.sqlite = await SqliteStorage.open(new DurableSqliteDatabase(storage));
    host.harness = await Harness.open(host.sqlite,{
      models,
      registry,
      identity:{attribution:null},
      settings:{
        toolExecution:"sequential",
        retry:{enabled:false,maxRetries:0,baseDelayMs:0},
        compaction:{enabled:false,reserveTokens:0,keepRecentTokens:0,backgroundTokens:0},
      },
    },BACKGROUND_CONTEXT);
    return host;
  }

  private assertActive():AttemptRow {
    if (this.closed || !this.active || !this.controller) throw new Error("No active QQ attempt");
    this.controller.signal.throwIfAborted();
    const current = this.storage.sql.exec<{status:string;attempt_count:number}>("SELECT status,attempt_count FROM qq_turns WHERE id=?",this.active.turn_id).toArray()[0];
    if (!current || current.status !== "active" || current.attempt_count !== this.active.attempt || this.active.settled_at !== null) throw new Error("QQ attempt is no longer active");
    if (Date.now() >= this.active.deadline_at) {this.policyError="deadline";throw new Error("Attempt deadline exceeded");}
    return this.active;
  }

  private rounds():number {
    return this.storage.sql.exec<{n:number}>("SELECT COUNT(*) AS n FROM tasks WHERE conversation_id=? AND kind=?",this.conversationId!,"pi.generation").toArray()[0]!.n;
  }

  private async auditRejectedCall(call:{name:string;arguments:unknown},taskId:string):Promise<void> {
    const attempt=this.assertActive();
    const [turnHash,taskHash]=await Promise.all([hashAuditIdentifier(String(attempt.turn_id)),hashAuditIdentifier(taskId)]);
    this.assertActive();
    const name=sanitizeAuditToolName(call.name),now=Date.now();
    this.storage.sql.exec(`INSERT INTO qq_tool_audit(turn_hash,task_hash,name,status,arguments_meta_json,result_meta_json,created_at,completed_at)
      VALUES(?,?,?,'failed',?,?,?,?) ON CONFLICT(turn_hash,task_hash) DO UPDATE SET status='failed',result_meta_json=excluded.result_meta_json,completed_at=excluded.completed_at`,
      turnHash,taskHash,name,summarizeToolArguments(name,JSON.stringify(call.arguments)),summarizeToolResult(name,JSON.stringify({error:"tool_rejected"})),now,now);
  }

  private debug(event:"model_request"|"model_response",payload:unknown,round:number):void {
    if (!this.options.debugEnabled || !this.active) return;
    const json = JSON.stringify(payload, (_, value) => {
      if (typeof value !== "string") return value;
      for (const url of this.imageUrls) value = value.replaceAll(url, "[图片链接]");
      return value;
    });
    this.storage.sql.exec("INSERT INTO qq_turn_debug(turn_id,attempt,round,event,payload_json,created_at) VALUES(?,?,?,?,?,?)",this.active.turn_id,this.active.attempt,round,event,json,Date.now());
  }

  async runAttempt(attempt:AttemptRow):Promise<TurnExecutionResult> {
    if (this.active) throw new Error("Pi attempt is already running");
    if (this.closed) throw new Error("Pi runtime is closed");
    this.active=attempt;this.controller=new AbortController();this.policyError=undefined;
    const key=`${attempt.turn_id}:${attempt.attempt}`;
    let conversation;
    const timer=setTimeout(()=>{this.policyError="deadline";this.controller?.abort(new Error("Attempt deadline exceeded"));},Math.max(0,attempt.deadline_at-Date.now()));
    try {
      const link=await this.harness.snapshot(AttemptLink,key,BACKGROUND_CONTEXT);
      if (link) this.conversationId=link.conversationId as ConversationId;
      else {
        this.assertActive();
        this.conversationId=await this.harness.commit(async tx=>{
          const record=await tx.createConversation({ownership:{kind:"ownerless"}});
          await tx.doc(AttemptLink,key,record.id);
          await configure(tx,record.id,{model:{provider:"mikan",modelId:attempt.model}});
          return record.id;
        },BACKGROUND_CONTEXT);
      }
      conversation=await this.harness.conversation(this.conversationId,BACKGROUND_CONTEXT);
      if (!conversation) throw new Error("Missing Pi attempt conversation");
      this.storage.transactionSync(() => recoverPlannedDeliveries(this.storage.sql,attempt.turn_id));
      const completed = turnCompletion(this.storage.sql,attempt.turn_id);
      if (completed) {
        await conversation.abort(BACKGROUND_CONTEXT);
        return completed;
      }
      this.assertActive();
      const stored=await this.sqlite.submissionByRequest(this.conversationId,attempt.request_id,BACKGROUND_CONTEXT);
      const submission=stored ? await this.harness.submission(stored.id,BACKGROUND_CONTEXT) : await conversation.submit({type:"input",requestId:attempt.request_id,content:"Execute this QQ attempt."},BACKGROUND_CONTEXT);
      if (!submission) throw new Error("Missing Pi submission");
      this.harness.resume();
      await awaitWithContext(submission.wait(BACKGROUND_CONTEXT),withAbortSignal(this.controller.signal,BACKGROUND_CONTEXT));
      await conversation.waitForIdle(BACKGROUND_CONTEXT);
      const completedAfterRun = turnCompletion(this.storage.sql,attempt.turn_id);
      if (completedAfterRun) return completedAfterRun;
      if (hasDispatched(this.storage.sql,attempt.turn_id)) return this.storage.transactionSync(() => recordTurnFinish(this.storage.sql,attempt.turn_id));
      return {hasSent:false,error:new Error(this.policyError ?? "model_failed")};
    } catch {
      if (conversation && !this.closed) await conversation.abort(BACKGROUND_CONTEXT);
      const completedAfterError = turnCompletion(this.storage.sql,attempt.turn_id);
      if (completedAfterError) return completedAfterError;
      // An interrupted host keeps its checkpoint for reopen; a live failed run
      // must not regenerate previously delivered text in another business attempt.
      if (!this.closed && hasDispatched(this.storage.sql,attempt.turn_id)) return this.storage.transactionSync(() => {
        recoverPlannedDeliveries(this.storage.sql,attempt.turn_id);
        return recordTurnFinish(this.storage.sql,attempt.turn_id);
      });
      return {hasSent:hasDispatched(this.storage.sql,attempt.turn_id),error:new Error(this.policyError ?? "runtime_failed")};
    } finally {clearTimeout(timer);this.imageUrls=[];this.active=undefined;this.controller=undefined;this.conversationId=undefined;}
  }

  async close():Promise<void> {
    this.closed=true;
    await this.harness.close(BACKGROUND_CONTEXT);
  }

  async cleanupAttempt(attempt:AttemptRow):Promise<void> {
    if (this.active) throw new Error("Cannot clean active execution");
    const key=`${attempt.turn_id}:${attempt.attempt}`;
    const link=await this.harness.snapshot(AttemptLink,key,BACKGROUND_CONTEXT);
    const id=link?.conversationId ?? this.storage.sql.exec<{id:number}>(`SELECT json_extract(r.content,'$.conversationId') AS id FROM documents d JOIN document_revisions r ON r.document_id=d.id
      WHERE d.kind=? AND d.key_value=? AND r.kind='base' ORDER BY r.seq DESC LIMIT 1`,"app.qq-attempt-link",key).toArray()[0]?.id;
    if (link) {
      const conversation=await this.harness.conversation(link.conversationId as ConversationId,BACKGROUND_CONTEXT);
      if (conversation) await conversation.abort(BACKGROUND_CONTEXT);
      await this.harness.commit(tx=>tx.retireDoc(AttemptLink,key),BACKGROUND_CONTEXT);
    }
    await this.close();
    cleanupExecution(this.storage,attempt.turn_id,attempt.attempt,id);
  }
}

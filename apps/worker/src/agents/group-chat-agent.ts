import { hasDispatched, recordTurnFinish, recoverPlannedDeliveries, turnCompletion } from "./delivery-state";
import type { ChatMessage } from "@mikan-utsushi/contracts";
import { OpenAICompatibleClient, type PiCompletionClient } from "@mikan-utsushi/model-provider";
import { messagePlaceholder, QQBotClient, type QQContextEvent } from "@mikan-utsushi/qqbot";
import { Agent, type FiberRecoveryContext, type Schedule } from "agents";
import { parseRuntimeConfig, type Env, type RuntimeConfig } from "../env";
import { DEFAULT_CHARACTER_CARD } from "../prompts";
import { buildContextSnapshot, type ContextMessage } from "./context";
import {
  describeTurnImages, discardPendingImages, expireImageFallbacks, IMAGE_BUDGET_MS, immediatePictures, nextImageJob, PENDING_IMAGES,
  resolveTurnImages, scheduleImageDescriptions, type TurnImage,
} from "./turn-images";
import { initializeSchema } from "./schema";
import { applyGroupState, botRemoved } from "./group-state";
import { canAnnounceJoin, joinReminder, reminderMessages } from "./join-reminders";
import { canSendWakeup, enqueueWakeups, nextWakeup, settleWakeup, wakeupForTurn, wakeupInstruction } from "./wakeups";
import { PiRuntime } from "./pi-runtime";
import { MemoryToolRuntime } from "./tool-runtime";
import { parseStoryMcpConfig } from "./story-tools";
import { createStoryMcpCaller } from "./story-mcp";
import type { AttemptRow, ConversationIdentity, ToolRuntime, TurnExecutionResult } from "./runtime-types";

export function retryDelaySeconds(attemptCount:number):number|null {
  return [5,30,120][attemptCount-1] ?? null;
}
interface MessageRow extends Record<string,string|number|null> {
  id:number; direction:"inbound"|"outbound"; status:ContextMessage["status"];
  text:string|null; images_json:string; qq_details_json:string|null; user_id:string|null; username:string|null;
  platform_message_id:string|null; reply_required:number; reply_to_message_id:string|null; quote_reference_id:string|null;
  platform_timestamp:number|null; created_at:number;
}
interface TurnRow extends Record<string,string|number|null> {
  id:number; status:string; attempt_count:number; retry_at:number|null;
}

export class GroupChatAgent extends Agent<Env,Record<string,never>> {
  private processing?:Promise<void>;
  private describing?:Promise<void>;
  private host?:PiRuntime;
  private hostOpening?:Promise<PiRuntime>;
  private qqClient?:QQBotClient;
  private scheduling:Promise<void>=Promise.resolve();

  constructor(ctx:DurableObjectState,env:Env) {
    super(ctx,env);
    initializeSchema(ctx.storage,this.agentIdentity());
  }

  async onStart():Promise<void> {
    // SQL conversion completes in the constructor before any recovery or RPC.
    // Persist retry deadlines before canceling legacy callbacks; a restart can
    // then reconstruct the new wakeup even if the handoff was interrupted.
    const schedules=await this.listSchedules();
    const legacyMapping=this.ctx.storage.sql.exec("SELECT name FROM sqlite_master WHERE type='table' AND name='qq_legacy_turn_ids'").toArray().length > 0;
    for (const schedule of schedules) {
      if (schedule.callback !== "runTurn" && schedule.callback !== "retryTurn") continue;
      const payload=schedule.payload;
      if (legacyMapping && schedule.callback === "retryTurn" && typeof payload === "object" && payload !== null && "turnId" in payload && typeof payload.turnId === "string") {
        this.ctx.storage.sql.exec(`UPDATE qq_turns SET retry_at=MIN(retry_at,?) WHERE status='retry_wait'
          AND id=(SELECT turn_id FROM qq_legacy_turn_ids WHERE legacy_id=?)`,schedule.time*1000,payload.turnId);
      }
      await this.cancelSchedule(schedule.id);
    }
    await this.arrangeWork();
  }

  private bindIdentity(input: ConversationIdentity): void {
    const identity=this.agentIdentity();
    if (identity.chatKind !== input.chatKind || identity.chatId !== input.chatId) throw new Error("Conversation identity mismatch");
    const sql=this.ctx.storage.sql;
    const existing=sql.exec<{chat_kind:string;chat_id:string}>("SELECT chat_kind,chat_id FROM qq_identity WHERE singleton=1").toArray()[0];
    if (existing && (existing.chat_kind !== identity.chatKind || existing.chat_id !== identity.chatId)) throw new Error("Conversation identity mismatch");
    sql.exec("INSERT OR IGNORE INTO qq_identity VALUES(1,2,?,?,?)",identity.chatKind,identity.chatId,Date.now());
  }

  // Only a new application in a group that opted in can enqueue a notification.
  async receiveContextEvent(event: QQContextEvent): Promise<void> {
    await this.lifecycle.start();
    const needsWork = this.ctx.storage.transactionSync(() => {
      this.bindIdentity(event);
      const sql = this.ctx.storage.sql;
      if (applyGroupState(sql, event)) return false;
      const application = event.chatKind === "group" && event.summary.type === "GROUP_JOIN_REQUEST";
      if (application) {
        const receipt = sql.exec("INSERT OR IGNORE INTO qq_events(event_id,received_at) VALUES(?,?)",
          `join-request:${event.eventId}`, Date.now());
        // Redelivery can repair a failed wakeup, but never enqueue the application twice.
        if (!receipt.rowsWritten) return true;
      }
      const inserted = sql.exec("INSERT OR IGNORE INTO qq_context_events(event_id,summary_json) VALUES(?,?)",
        event.eventId, JSON.stringify(event.summary));
      if (inserted.rowsWritten) sql.exec(`DELETE FROM qq_context_events WHERE rowid IN
        (SELECT rowid FROM qq_context_events ORDER BY rowid DESC LIMIT -1 OFFSET 20)`);
      if (event.chatKind === "group" && event.summary.type === "GROUP_DEL_ROBOT" && botRemoved(sql)) {
        sql.exec("DELETE FROM qq_wakeups");
        return true;
      }
      if (!application || !canAnnounceJoin(sql)) return false;
      const turn = sql.exec<{id:number}>("INSERT INTO qq_turns(status,created_at) VALUES('queued',?) RETURNING id", Date.now()).one();
      sql.exec("INSERT INTO qq_join_reminder_turns(turn_id,auto_approved) VALUES(?,?)", turn.id, event.summary.auto_approved ? 1 : 0);
      return true;
    });
    if (needsWork) await this.arrangeWork();
  }

  async receiveMessage(message:ChatMessage):Promise<{accepted:true;duplicate:boolean}> {
    await this.lifecycle.start();
    const duplicate=this.ctx.storage.transactionSync(()=>{
      const sql=this.ctx.storage.sql;
      this.bindIdentity(message);
      const event=sql.exec("INSERT OR IGNORE INTO qq_events(event_id,received_at) VALUES(?,?)",message.eventId,Date.now());
      if (!event.rowsWritten) return true;
      sql.exec(`INSERT INTO qq_messages(direction,event_id,platform_message_id,status,user_id,username,text,images_json,qq_details_json,reply_required,reply_to_message_id,quote_reference_id,platform_timestamp,created_at)
        VALUES('inbound',?,?,'pending',?,?,?,?,?,?,?,?,?,?)`,message.eventId,message.messageId,message.userId,message.username ?? null,message.text ?? null,
        JSON.stringify(message.images ?? []),message.qqDetails ? JSON.stringify(message.qqDetails) : null,
        message.requiresReply ? 1 : 0,message.replyToMessageId ?? (message.requiresReply ? message.messageId : null),message.quoteReferenceId ?? null,message.timestamp,Date.now());
      return false;
    });
    // Failed scheduling leaves the durable event intact. Its redelivery repairs the wakeup.
    await this.arrangeWork();
    return {accepted:true,duplicate};
  }

  async flushPending(_payload?:unknown,schedule?:Schedule<unknown>):Promise<void> {
    await this.lifecycle.start();
    if (schedule) await this.cancelSchedule(schedule.id);
    this.ctx.storage.transactionSync(() => this.batchPending());
    await this.arrangeWork();
  }

  private batchPending(): void {
    const sql=this.ctx.storage.sql;
    const messages=sql.exec<{id:number}>("SELECT id FROM qq_messages WHERE status='pending' ORDER BY id").toArray();
    if (!messages.length) return;
    const turn=sql.exec<{id:number}>("INSERT INTO qq_turns(status,created_at) VALUES('queued',?) RETURNING id",Date.now()).one();
    for (let position=0;position<messages.length;position++) sql.exec("UPDATE qq_messages SET status='batched',turn_id=?,batch_position=? WHERE id=? AND status='pending'",turn.id,position,messages[position]!.id);
  }

  async wakeScheduled(_payload?: unknown, schedule?: Schedule<unknown>): Promise<void> {
    await this.lifecycle.start();
    if (this.agentIdentity().chatKind !== "group") return;
    this.ctx.storage.transactionSync(() => {
      const sql = this.ctx.storage.sql, now = Date.now();
      if ((nextWakeup(sql) ?? Infinity) > now) return;
      // Keep messages (especially cancellations) received before this tick ahead of it.
      this.batchPending();
      enqueueWakeups(sql, now);
    });
    if (schedule) await this.cancelSchedule(schedule.id);
    await this.arrangeWork();
  }

  private arrangeWork():Promise<void> {
    const work=this.scheduling.then(async()=>{
      const sql=this.ctx.storage.sql;
      const pending=sql.exec<{created_at:number}>("SELECT created_at FROM qq_messages WHERE status='pending' ORDER BY id LIMIT 1").toArray()[0];
      const active=sql.exec<TurnRow>("SELECT id,status,attempt_count,retry_at FROM qq_turns WHERE status IN ('active','retry_wait') LIMIT 1").toArray()[0];
      const queued=!active && sql.exec("SELECT id FROM qq_turns WHERE status='queued' ORDER BY id LIMIT 1").toArray().length > 0;
      const cleanup=sql.exec("SELECT turn_id FROM qq_attempts WHERE settled_at IS NOT NULL AND input_snapshot_json IS NOT NULL AND turn_id IN (SELECT id FROM qq_turns WHERE status IN ('completed','failed')) LIMIT 1").toArray().length > 0;
      const schedules=await this.listSchedules();
      const arm=async(callback:"flushPending"|"wakeProcessor"|"wakeScheduled",at:number|undefined)=>{
        const existing=schedules.filter(schedule=>schedule.callback === callback);
        if (at === undefined) {for (const schedule of existing) await this.cancelSchedule(schedule.id);return;}
        if (existing.length === 1 && (callback === "wakeScheduled" ? existing[0]!.time*1000 === at : existing[0]!.time*1000 <= at)) return;
        for (const schedule of existing) await this.cancelSchedule(schedule.id);
        await this.schedule(new Date(Math.max(Date.now(),at)),callback,{}, {idempotent:true});
      };
      await arm("flushPending",pending ? pending.created_at+2000 : undefined);
      if (this.agentIdentity().chatKind === "group") {
        const next = nextWakeup(sql);
        // The SDK stores whole seconds. Round up so a callback cannot fire early.
        await arm("wakeScheduled", next === undefined ? undefined : Math.ceil(next / 1000) * 1000);
      }
      let wake:number|undefined;
      if (active?.status === "retry_wait") wake=active.retry_at!;
      else if (active) {
        const deadline=sql.exec<{deadline_at:number}>("SELECT deadline_at FROM qq_attempts WHERE turn_id=? AND attempt=?",active.id,active.attempt_count).toArray()[0]?.deadline_at;
        wake=this.processing ? Math.min(deadline ?? Date.now(),Date.now()+30000) : Date.now();
      } else if (queued || cleanup) wake=Date.now();
      // The watchdog is durable, but the chat processor never awaits an image request.
      const images = nextImageJob(sql);
      if (images) wake = Math.min(wake ?? Infinity, Date.now() + 30_000);
      const expires = expireImageFallbacks(sql);
      if (expires !== null) wake = Math.min(wake ?? Infinity, Math.ceil(expires / 1000) * 1000);
      await arm("wakeProcessor",wake);
      if (images && !this.describing) {
        const work = this.processImageJobs();
        this.describing = work;
        this.ctx.waitUntil(work.finally(() => { this.describing = undefined; }).then(() => this.arrangeWork()));
      }
    });
    this.scheduling=work.catch(()=>{});
    return work;
  }

  private async processImageJobs(): Promise<void> {
    const sql = this.ctx.storage.sql;
    for (;;) {
      const job = nextImageJob(sql);
      if (!job) return;
      let client: PiCompletionClient | undefined;
      if (job.vision_enabled && job.deadline_at > Date.now()) {
        try {
          const config = this.getRuntimeConfig();
          if (config.visionEnabled) client = this.createModelClient({ ...config, model: job.model });
        } catch {
          // A configuration change must not retain signed links or reopen the turn.
        }
      }
      await describeTurnImages(sql, job, client);
    }
  }

  async wakeProcessor(_payload?:unknown,schedule?:Schedule<unknown>):Promise<void> {
    await this.lifecycle.start();
    if (schedule) await this.cancelSchedule(schedule.id);
    if (this.processing) {await this.arrangeWork();return;}
    const run=this.runFiber("qq-pi-processor",async fiber=>{
      fiber.stash({kind:"qq-pi-processor"});
      await this.processQueue();
    });
    this.processing=run;
    this.ctx.waitUntil(run.finally(()=>{this.processing=undefined;}));
  }

  async onFiberRecovered(_context:FiberRecoveryContext):Promise<void> {
    await this.arrangeWork();
  }

  async runTurn(_payload:{turnId:string}):Promise<void> {
    await this.wakeProcessor();
    await this.processing;
  }

  async retryTurn(payload:{turnId:string}):Promise<void> {
    const turn=this.ctx.storage.sql.exec<TurnRow>("SELECT id,status,attempt_count,retry_at FROM qq_turns WHERE id=?",payload.turnId).toArray()[0];
    if (!turn || turn.status !== "retry_wait") return;
    await this.runTurn(payload);
  }

  private async processQueue():Promise<void> {
    try {
      for (;;) {
        await this.cleanupTerminalAttempts();
        const sql=this.ctx.storage.sql;
        let turn=sql.exec<TurnRow>("SELECT id,status,attempt_count,retry_at FROM qq_turns WHERE status IN ('active','retry_wait') LIMIT 1").toArray()[0];
        if (turn?.status === "retry_wait" && turn.retry_at! > Date.now()) break;
        if (!turn) turn=sql.exec<TurnRow>("SELECT id,status,attempt_count,retry_at FROM qq_turns WHERE status='queued' ORDER BY id LIMIT 1").toArray()[0];
        if (!turn) break;
        this.ctx.storage.transactionSync(() => recoverPlannedDeliveries(sql,turn.id));
        const completed=turnCompletion(sql,turn.id);
        if (completed) {
          this.settleTurn(turn,completed);
          continue;
        }
        if ((joinReminder(sql, turn.id) && !canAnnounceJoin(sql)) ||
            (wakeupForTurn(sql, turn.id) && !canSendWakeup(sql, turn.id))) {
          this.settleTurn(turn, this.ctx.storage.transactionSync(() => recordTurnFinish(sql, turn.id)));
          continue;
        }
        if (turn.status !== "active") {
          let config:RuntimeConfig;
          try {config=this.getRuntimeConfig();}
          catch {this.settleTurn(turn,{hasSent:false,error:new Error("configuration")},true);continue;}
          this.claimAttempt(turn,config);
          turn={...turn,status:"active",attempt_count:turn.attempt_count+1,retry_at:null};
        }
        await this.arrangeWork();
        let outcome:TurnExecutionResult;
        try {
          this.resumePendingSnapshot(turn.id);
          outcome=await this.executeTurn(String(turn.id));
        }
        catch {outcome={hasSent:false,error:new Error("runtime_failed")};}
        this.settleTurn(turn,outcome);
        await this.arrangeWork();
      }
    } finally {
      if (this.host) {await this.host.close();this.host=undefined;}
      await this.arrangeWork();
    }
  }

  private claimAttempt(turn:TurnRow,config:RuntimeConfig):void {
    this.ctx.storage.transactionSync(()=>{
      const sql=this.ctx.storage.sql,now=Date.now();
      const reminder = joinReminder(sql, turn.id);
      const wakeup = wakeupForTurn(sql, turn.id);
      const rows=sql.exec<MessageRow>("SELECT * FROM qq_messages WHERE turn_id=? AND direction='inbound' ORDER BY batch_position",turn.id).toArray();
      const speakerId = rows[0]?.user_id ?? null;
      // Reuse a text fallback across business retries too. Retrying a failed
      // text completion must not reintroduce rejected URLs from the inbox.
      const fallback = turn.attempt_count ? sql.exec<{ input_snapshot_json: string }>(
        "SELECT input_snapshot_json FROM qq_attempts WHERE turn_id=? AND attempt=? AND json_extract(input_snapshot_json,'$.imagesUnavailable')=1",
        turn.id, turn.attempt_count,
      ).toArray()[0] : undefined;
      const snapshot = reminder ? JSON.stringify(reminderMessages(sql, reminder.auto_approved === 1))
        : fallback?.input_snapshot_json ?? JSON.stringify(this.chatSnapshot(rows, config, wakeup && wakeupInstruction(wakeup)));
      const reply=rows.find(row=>row.reply_required === 1) ?? (this.agentIdentity().chatKind === "c2c" ? rows[0] : undefined),attempt=turn.attempt_count+1;
      sql.exec("UPDATE qq_turns SET status='active',attempt_count=?,retry_at=NULL,error_code=NULL WHERE id=?",attempt,turn.id);
      sql.exec(`INSERT INTO qq_attempts(turn_id,attempt,request_id,started_at,deadline_at,model,max_rounds,vision_enabled,context_limit,speaker_id,reply_to_message_id,quote_reference_id,input_snapshot_json)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`,turn.id,attempt,`qq-turn:${turn.id}:attempt:${attempt}`,now,now+120000,config.model,config.modelMaxRounds,config.visionEnabled?1:0,config.contextMessageLimit,
        speakerId,reply?.platform_message_id ?? null,reply?.quote_reference_id ?? null,snapshot);
    });
  }

  private chatSnapshot(rows: MessageRow[], config: Pick<RuntimeConfig, "visionEnabled" | "contextMessageLimit">, scheduledInstruction?: string) {
    const sql = this.ctx.storage.sql;
    const speakerId = rows[0]?.user_id ?? null;
    const history = sql.exec<MessageRow & { describing: number }>(
      `SELECT m.*,j.turn_id IS NOT NULL AS describing FROM qq_messages m
       LEFT JOIN qq_image_jobs j ON j.turn_id=m.turn_id
       WHERE m.status='visible' ORDER BY m.created_at DESC,m.id DESC LIMIT ?`,
      config.contextMessageLimit,
    ).toArray().reverse();
    const latestMemories = (scope: "group" | "user", ownerId: string) =>
      sql.exec<{scope: "group" | "user"; content: string}>(
        "SELECT scope_kind AS scope, content FROM qq_memories WHERE scope_kind=? AND owner_id=? ORDER BY updated_at DESC, id DESC LIMIT 3",
        scope, ownerId,
      ).toArray();
    const preloadedMemories = latestMemories("group", "");
    if (speakerId !== null) preloadedMemories.push(...latestMemories("user", speakerId));
    const details = rows.map(row => row.qq_details_json ? JSON.parse(row.qq_details_json) as ChatMessage["qqDetails"] : undefined);
    // A reference, a new attachment or multiple speakers supersede the
    // implicit connection to the sender's previous batch.
    const followUp = config.visionEnabled && speakerId && rows.every((row, index) =>
      row.user_id === speakerId && row.text?.trim() && row.images_json === "[]" &&
      (!row.reply_to_message_id || row.reply_to_message_id === row.platform_message_id) &&
      !details[index]?.ref_msg_idx && !messagePlaceholder(details[index]));
    return buildContextSnapshot({
      runtimeConfig: config,
      chatKind: this.agentIdentity().chatKind,
      characterCard: DEFAULT_CHARACTER_CARD,
      preloadedMemories,
      scheduledInstruction,
      followUpImages: followUp ? immediatePictures(sql, speakerId) : [],
      turnMessages: rows.map((row, index) => {
        const message = toContextMessage(row);
        // Hint at the attachment without preloading a quoted thread or card into the prompt.
        const detail = details[index];
        if (config.visionEnabled) {
          const replyId = row.reply_to_message_id !== row.platform_message_id ? row.reply_to_message_id : null;
          message.images = resolveTurnImages(sql, row.id, message.images ?? [], detail?.ref_msg_idx, replyId);
        }
        const hint = messagePlaceholder(detail);
        if (hint && message.text && !message.text.includes(hint) &&
            (detail?.msg_elements || detail?.ark_data || detail?.nudge || !message.images?.length)) {
          message.text = `${hint} ${message.text}`;
        }
        return message;
      }),
      recentVisibleMessages: history.map(row => {
        const message = toContextMessage(row);
        if (message.images?.length && config.visionEnabled) {
          // The ordinary history only indicates presence. Current references
          // and the immediate follow-up are resolved separately above.
          if (row.describing && message.images.some(image => "url" in image)) {
            message.text = [message.text, "[图片描述生成中]"].filter(Boolean).join(" ");
          } else if (!message.text) message.text = "[历史图片]";
        }
        return message;
      }),
    });
  }

  private resumePendingSnapshot(turnId: number): void {
    const sql = this.ctx.storage.sql;
    const attempt = sql.exec<AttemptRow>(`SELECT * FROM qq_attempts
      WHERE turn_id=? AND settled_at IS NULL AND input_snapshot_json=?`, turnId, PENDING_IMAGES).toArray()[0];
    if (!attempt) return;
    const config = this.getRuntimeConfig();
    const visionEnabled = config.visionEnabled && attempt.vision_enabled === 1;
    this.ctx.storage.transactionSync(() => {
      if (!visionEnabled || Date.now() >= attempt.started_at + IMAGE_BUDGET_MS) discardPendingImages(sql, turnId);
      const rows = sql.exec<MessageRow>("SELECT * FROM qq_messages WHERE turn_id=? AND direction='inbound' ORDER BY batch_position", turnId).toArray();
      const snapshot = this.chatSnapshot(rows, { visionEnabled, contextMessageLimit: attempt.context_limit });
      sql.exec(`UPDATE qq_attempts SET input_snapshot_json=?
        WHERE turn_id=? AND attempt=? AND settled_at IS NULL AND input_snapshot_json=?`,
        JSON.stringify(snapshot), turnId, attempt.attempt, PENDING_IMAGES);
    });
  }

  private settleTurn(turn:TurnRow,outcome:TurnExecutionResult,configurationFailure=false):void {
    const sql=this.ctx.storage.sql,now=Date.now();
    if (!outcome.termination && outcome.error && hasDispatched(sql,turn.id)) this.ctx.storage.transactionSync(() => {
      recoverPlannedDeliveries(sql,turn.id);
      recordTurnFinish(sql,turn.id);
    });
    const termination=turnCompletion(sql,turn.id)?.termination ?? outcome.termination;
    const message=outcome.error instanceof Error ? outcome.error.message : "runtime_failed";
    const errorCode=["deadline","max_rounds","model_failed","runtime_failed","configuration"].includes(message) ? message : "runtime_failed";
    const delay=!termination && !configurationFailure ? retryDelaySeconds(turn.attempt_count) : null;
    this.ctx.storage.transactionSync(()=>{
      sql.exec("UPDATE qq_attempts SET settled_at=?,error_code=? WHERE turn_id=? AND attempt=? AND settled_at IS NULL",now,termination ? null : errorCode,turn.id,turn.attempt_count);
      if (termination) {
        sql.exec("UPDATE qq_turns SET status='completed',termination=?,retry_at=NULL,error_code=NULL,settled_at=? WHERE id=?",termination,now,turn.id);
        sql.exec("UPDATE qq_messages SET status='visible',qq_details_json=NULL WHERE turn_id=? AND direction='inbound' AND status='batched'",turn.id);
      } else if (delay !== null) sql.exec("UPDATE qq_turns SET status='retry_wait',retry_at=?,error_code=? WHERE id=?",now+delay*1000,errorCode,turn.id);
      else {
        sql.exec("UPDATE qq_turns SET status='failed',retry_at=NULL,error_code=?,settled_at=? WHERE id=?",errorCode,now,turn.id);
        sql.exec("UPDATE qq_messages SET status='failed',qq_details_json=NULL WHERE turn_id=? AND direction='inbound' AND status='batched'",turn.id);
      }
      if (!termination && this.env.TURN_DEBUG_ENABLED === "true" && turn.attempt_count > 0) sql.exec("INSERT INTO qq_turn_debug(turn_id,attempt,round,event,payload_json,created_at) VALUES(?,?,0,'turn_error',?,?)",turn.id,turn.attempt_count,JSON.stringify({code:errorCode}),now);
      if (termination) scheduleImageDescriptions(sql, turn.id, now);
      else if (delay === null) discardPendingImages(sql, turn.id);
      if (termination || delay === null) {
        settleWakeup(sql, turn.id);
        this.cleanupVisibleMessages(turn.id);
      }
    });
  }

  async executeTurn(turnId:string):Promise<TurnExecutionResult> {
    const attempt=this.ctx.storage.sql.exec<AttemptRow>("SELECT a.* FROM qq_attempts a JOIN qq_turns t ON t.id=a.turn_id WHERE a.turn_id=? AND t.status='active' AND t.attempt_count=a.attempt",turnId).toArray()[0];
    if (!attempt) throw new Error("Missing active QQ attempt");
    return (await this.openHost(attempt.model)).runAttempt(attempt);
  }

  private async openHost(model:string):Promise<PiRuntime> {
    if (this.host) return this.host;
    if (!this.hostOpening) {
      const config={...this.getRuntimeConfig(),model};
      this.hostOpening=PiRuntime.open(this.ctx.storage,{model,client:this.createModelClient(config),runtime:this.createToolRuntime(config),identity:this.agentIdentity(),contextTokenLimit:config.contextTokenLimit,debugEnabled:config.turnDebugEnabled});
    }
    try {this.host=await this.hostOpening;return this.host;}
    finally {this.hostOpening=undefined;}
  }

  private async cleanupTerminalAttempts():Promise<void> {
    const attempts=this.ctx.storage.sql.exec<AttemptRow>("SELECT a.* FROM qq_attempts a JOIN qq_turns t ON t.id=a.turn_id WHERE t.status IN ('completed','failed') AND a.input_snapshot_json IS NOT NULL ORDER BY a.turn_id,a.attempt").toArray();
    for (const attempt of attempts) {
      const host=await this.openHost(attempt.model);
      try {await host.cleanupAttempt(attempt);} finally {this.host=undefined;}
    }
  }

  protected getRuntimeConfig():RuntimeConfig {return parseRuntimeConfig(this.env);}
  protected createModelClient(config:RuntimeConfig):PiCompletionClient {
    return new OpenAICompatibleClient({url:config.llmUrl,apiKey:config.llmApiKey,model:config.model,
      temperature:config.temperature,topP:config.topP,frequencyPenalty:config.frequencyPenalty,presencePenalty:config.presencePenalty});
  }
  protected createToolRuntime(config?:RuntimeConfig):ToolRuntime {
    if (config && !this.qqClient) this.qqClient=new QQBotClient({appId:config.qqAppId,appSecret:config.qqAppSecret,apiBase:config.qqApiBase,tokenUrl:config.qqTokenUrl});
    const story = parseStoryMcpConfig(this.env.STORY_MCP_URL, this.env.STORY_MCP_TOKEN);
    return new MemoryToolRuntime(this.ctx.storage.sql, {
      onWakeupsChanged: () => this.arrangeWork(),
      exaApiKey: config?.exaApiKey,
      qqClient: this.qqClient,
      storyMcp: story && createStoryMcpCaller(story),
      transactionSync: fn => this.ctx.storage.transactionSync(fn),
    });
  }

  private cleanupVisibleMessages(turnId:number):void {
    if (turnId % 10 !== 0) return;
    const limit=this.getRuntimeConfig().messageRetentionLimit;
    this.ctx.storage.sql.exec("DELETE FROM qq_messages WHERE id IN (SELECT id FROM qq_messages WHERE status='visible' ORDER BY created_at DESC,id DESC LIMIT -1 OFFSET ?)",limit);
  }

  private agentIdentity():ConversationIdentity {
    const name=this.ctx.id.name;
    if (typeof name !== "string") throw new Error("Invalid QQ Agent identity");
    if (name.startsWith("qq:group:") && name.length > 9) return {chatKind:"group",chatId:name.slice(9)};
    if (name.startsWith("qq:c2c:") && name.length > 7) return {chatKind:"c2c",chatId:name.slice(7)};
    throw new Error("Invalid QQ Agent identity");
  }
}

function toContextMessage(row:MessageRow):ContextMessage {
  const images = JSON.parse(row.images_json) as TurnImage[];
  return {id:String(row.id),direction:row.direction,status:row.status,text:row.text,images,userId:row.user_id,username:row.username,
    replyRequired:row.reply_required === 1,
    timestamp:row.platform_timestamp ?? (row.direction === "outbound" ? row.created_at : null)};
}

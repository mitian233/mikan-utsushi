import type { QQMessageDetails } from "@mikan-utsushi/contracts";
import type { QQBotClient, QQGroupAdminRequest } from "@mikan-utsushi/qqbot";
import { readGroupState, syncBotState } from "./group-state";
import type { ToolExecutionContext } from "./runtime-types";

export type QQContextClient = Partial<Pick<QQBotClient, "query" | "manage" | "resolveGroupTarget">>;
export const adminActions = {
  mute_member: "禁言一名被 @ 的普通成员或修改禁言时间，需要明确时长，最长 30 天",
  unmute_member: "解除一名被 @ 的成员的禁言",
  remove_member: "移除一名被 @ 的普通成员，需群主授权",
  recall_message: "撤回管理员引用的本群消息，限两分钟内，撤回他人的消息需额外授权",
  approve_join: "同意指定昵称的入群申请，重名时不执行",
  decline_join: "拒绝指定昵称的入群申请，仅明确要求同时拉黑时附加拉黑",
  unblacklist_member: "按完整昵称移出黑名单，需 QQ 内邀权限",
  at_all_members: "检查 @全体成员权限，返回待发送原文。还需单独调用 send_message，禁止自行编造通知",
} satisfies Record<QQGroupAdminRequest["action"] | "at_all_members", string>;

export type AdminAction = keyof typeof adminActions;
export function isAdminAction(name: string): name is AdminAction {
  return Object.hasOwn(adminActions, name);
}

// No message in a batch can borrow another speaker's authority.
export function mayInspectManagement(sql: SqlStorage, turnId: string | number, speakerId?: string | null): boolean {
  if (!speakerId) return false;
  return sql.exec<{ allowed: number | null }>(
    `SELECT MIN(CASE WHEN user_id=? AND json_extract(qq_details_json,'$.author.member_role') IN ('admin','owner')
      AND json_extract(qq_details_json,'$.author.bot') IS NOT 1 THEN 1 ELSE 0 END) AS allowed FROM qq_messages
      WHERE turn_id=? AND direction='inbound' AND status='batched'`, speakerId, turnId,
  ).toArray()[0]?.allowed === 1;
}

function commandSource(sql: SqlStorage, ctx: ToolExecutionContext) {
  if (ctx.chatKind !== "group" || !mayInspectManagement(sql, ctx.turnId, ctx.speakerId)) return;
  const row = sql.exec<{ text: string | null; qq_details_json: string; reply_required: number; id: number }>(
    `SELECT id,text,qq_details_json,reply_required FROM qq_messages WHERE turn_id=? AND direction='inbound'
      AND status='batched' ORDER BY batch_position DESC LIMIT 1`, ctx.turnId).toArray()[0];
  if (!row?.text || !row.reply_required || row.text.length > 1024) return;
  const details: QQMessageDetails = JSON.parse(row.qq_details_json);
  if (details.truncated || details.message_type === 102) return;
  let text = row.text.trim();
  const mentions = details.mentions ?? [];
  for (const bot of mentions.filter(m => m.is_you === true)) {
    if (typeof bot.member_openid === "string") text = text.replace("<@" + bot.member_openid + ">", "").trim();
  }
  text = text.replace(/^(?:请|麻烦)?(?:帮我|帮忙)?[，,\s]*/, "");
  return { text, details, mentions: mentions.filter(m => !m.is_you), id: row.id };
}

type Source = NonNullable<ReturnType<typeof commandSource>>;
type Permission = "remove_member" | "recall_others_message" | "at_all_members";
type Selection =
  | { request: QQGroupAdminRequest; permission?: Permission; expires?: number }
  | { name: string; action: "approve_join" | "decline_join" | "unblacklist_member"; blacklist?: boolean }
  | { announcement: string; permission: "at_all_members" };

function recallTarget(sql: SqlStorage, source: Source, targetId: string): Selection | undefined {
  const index = source.details.ref_msg_idx;
  if (!index) return;
  // A reference index is not an API message ID. Never substitute quoted text or a guessed ID.
  const refs = sql.exec<{ platform_message_id: string | null; direction: string; sent: number }>(
    `SELECT platform_message_id,direction,COALESCE(platform_timestamp,created_at) sent FROM qq_messages
     WHERE id<>? AND ((direction='inbound' AND quote_reference_id=?) OR (direction='outbound' AND own_ref_idx=?))
     LIMIT 2`, source.id, index, index).toArray();
  const ref = refs[0];
  if (refs.length !== 1 || !ref?.platform_message_id || ref.platform_message_id.startsWith("delivery:")) return;
  if (ref.sent > Date.now() || ref.sent + 120_000 <= Date.now()) return;
  return {
    request: { action: "recall_message", targetId, messageId: ref.platform_message_id },
    permission: ref.direction === "inbound" ? "recall_others_message" : undefined, expires: ref.sent + 120_000,
  };
}

export function containsMassMention(content: string): boolean {
  return /<\s*qqbot-at-everyone|@everyone|<\s*@all\s*>/i.test(content);
}

// The model selects the operation. The signed command supplies every target, duration and announcement.
function select(sql: SqlStorage, source: Source, action: AdminAction, ctx: ToolExecutionContext): Selection | undefined {
  const targetId = ctx.chatId!;
  if (action === "at_all_members") {
    const body = /^(?:@全体(?:成员)?|@所有人|<@all>|通知全体成员|通知所有人)(?:\s*[:：，,]\s*|\s+)([\s\S]+)$/.exec(source.text)?.[1]?.trim();
    if (!body || containsMassMention(body) || /<\s*qqbot-|<@/i.test(body)) return;
    const announcement = "<qqbot-at-everyone /> " + body;
    if (Array.from(announcement).length > 200) return;
    return { announcement, permission: "at_all_members" };
  }
  const text = source.text.replace(/[。！!]$/, "").trim();
  if (action === "recall_message") {
    if (/^撤回(?:这条|引用的|这条引用的|该条)?(?:群聊|群)?(?:消息|发言)?$/.test(text)) return recallTarget(sql, source, targetId);
    return;
  }
  if (action === "approve_join" || action === "decline_join" || action === "unblacklist_member") {
    const match = action === "approve_join" ? /^(?:通过|批准|同意)\s*(.+?)\s*的(?:入群|加群)申请$/.exec(text)
      : action === "decline_join" ? /^拒绝\s*(.+?)\s*的(?:入群|加群)申请(并拉黑)?$/.exec(text)
      : /^(?:把|将)?\s*(.+?)\s*移出黑名单$/.exec(text);
    const name = match?.[1]?.trim();
    if (!name || name.length > 128 || /[<>@?？“”「」]|不要|别把|如何|怎么|是否/.test(name)) return;
    return { name, action, blacklist: !!match?.[2] };
  }

  const person = source.mentions[0];
  const memberId = person?.member_openid;
  if (source.mentions.length !== 1 || typeof memberId !== "string" || !/^[\w-]{1,128}$/.test(memberId)
      || memberId === ctx.speakerId || person?.bot || person?.member_role !== "member") return;
  const token = "<@" + memberId + ">";
  if (!text.includes(token) || text.includes("#")) return;
  const command = text.replace(token, "#").replace(/\s+/g, "");
  if (action === "remove_member" && /^(?:(?:踢出|踢掉|移除|移出|踢)#(?:出群|群聊)?|(?:把|将)?#(?:踢出|移出|移除|踢掉)(?:本群|群聊|群)?)$/.test(command)) {
    return { request: { action, targetId, memberId }, permission: "remove_member" };
  }
  if (action === "unmute_member" && /^(?:(?:解除禁言|取消禁言|解禁)#|(?:把|将)?#(?:解除禁言|解禁)|(?:解除|取消)#的禁言)$/.test(command)) {
    return { request: { action, targetId, memberId } };
  }
  if (action !== "mute_member") return;
  const mute = /^(?:禁言#|(?:把|将)?#的?禁言)(改为|改成|调整为|延长至)?([1-9]\d{0,6})(秒钟?|分钟?|小时|天)$/.exec(command);
  if (!mute) return;
  const unit = mute[3]!;
  const seconds = Number(mute[2]) * (unit.startsWith("秒") ? 1 : unit.startsWith("分") ? 60 : unit === "小时" ? 3600 : 86400);
  if (seconds > 30 * 86400) return;
  const expireAt = new Date(Date.now() + seconds * 1000).toISOString();
  return { request: { action, memberId, targetId, expireAt, ...(mute[1] ? { update: true } : {}) }, expires: Date.parse(expireAt) };
}

function authorized(state: Record<string, unknown>, permission?: Permission): boolean {
  if (state.member_role !== "admin" && state.member_role !== "owner") return false;
  return !permission || (state.admin_permissions as Record<string, boolean> | undefined)?.[permission] === true;
}

export async function refreshPermissions(sql: SqlStorage, client: QQContextClient | undefined, ctx: ToolExecutionContext) {
  if (!client?.query || !ctx.chatId || ctx.chatKind !== "group") return { error: "qq_query_unavailable" };
  return syncBotState(sql, { query: client.query.bind(client) }, ctx.chatId, ctx.signal);
}

export async function botStatus(sql: SqlStorage, client: QQContextClient | undefined, ctx: ToolExecutionContext) {
  const local = readGroupState(sql);
  const command = commandSource(sql, ctx);
  const explicit = command && /^(?:刷新|同步|重新获取)(?:一下)?(?:机器人|本群|群管理|群)?(?:管理员)?(?:权限|状态)(?:列表)?[。！!]?$/.test(command.text);
  return local.member_role && !explicit ? local : refreshPermissions(sql, client, ctx);
}

// QQ sends complete role snapshots and individual grants. Unknown differs from an explicit denial.
async function permissionState(sql: SqlStorage, client: QQContextClient | undefined, ctx: ToolExecutionContext, permission?: Permission) {
  const local = readGroupState(sql);
  const grant = permission && (local.admin_permissions as Record<string, boolean> | undefined)?.[permission];
  if (local.member_role === "member" || grant === false) return denied;
  if (local.member_role && (!permission || grant !== undefined)) return local;
  return refreshPermissions(sql, client, ctx);
}

function active(sql: SqlStorage, ctx: ToolExecutionContext, permission?: Permission, expires?: number): boolean {
  if (ctx.signal.aborted || Date.now() >= Math.min(ctx.deadlineAt, expires ?? Infinity)) return false;
  if (!mayInspectManagement(sql, ctx.turnId, ctx.speakerId) || !authorized(readGroupState(sql), permission)) return false;
  return !!sql.exec(`SELECT 1 FROM qq_turns WHERE id=? AND status='active' AND attempt_count=?
    AND NOT EXISTS(SELECT 1 FROM qq_turn_finishes WHERE turn_id=qq_turns.id)`, ctx.turnId, ctx.attempt).toArray().length;
}

const denied = { error: "qq_permission_denied", hint: "请检查机器人管理员身份和群主授予的对应权限。" };
const unknown = { error: "qq_outcome_unknown", hint: "执行结果不确定，勿重复操作，请在 QQ 内核实。" };
const invalid = { error: "qq_explicit_command_required", hint: "请群主或管理员直接 @ 机器人，明确一个操作及对象。禁言要说明时长，撤回须引用本群收到的两分钟内消息。" };

export async function executeAdminAction(
  sql: SqlStorage, client: QQContextClient | undefined, action: AdminAction, ctx: ToolExecutionContext,
): Promise<Record<string, unknown>> {
  const source = commandSource(sql, ctx);
  if (!source || !ctx.chatId) return invalid;
  const previous = sql.exec<{action:string; result_json:string|null}>("SELECT action,result_json FROM qq_admin_effects WHERE turn_id=?", ctx.turnId).toArray()[0];
  if (previous) {
    if (previous.action !== action || action === "at_all_members") return { error: "qq_command_already_dispatched" };
    return previous.result_json ? JSON.parse(previous.result_json) : unknown;
  }
  const selection = select(sql, source, action, ctx);
  if (!selection) return invalid;
  const permission = "permission" in selection ? selection.permission : undefined;
  const state = await permissionState(sql, client, ctx, permission);
  if ("error" in state) return state;
  if (!authorized(state, permission)) return denied;
  if ("announcement" in selection) return { next: "send_message", content: selection.announcement };
  if (!client?.manage) return { error: "qq_management_unavailable" };

  let request: QQGroupAdminRequest;
  if ("name" in selection) {
    if (!client.resolveGroupTarget) return { error: "qq_query_unavailable" };
    const { action: op, name } = selection;
    const target = await client.resolveGroupTarget(ctx.chatId, op === "unblacklist_member" ? "blacklist" : "join", name, ctx.signal)
      .catch(() => ({ error: "qq_query_failed" }));
    if ("error" in target) {
      if (target.error === "qq_access_denied") await refreshPermissions(sql, client, ctx);
      return target;
    }
    if (op === "unblacklist_member") request = { action: op, memberId: target.memberId, targetId: ctx.chatId };
    else {
      if (!target.requestId) return { error: "qq_incomplete_target" };
      request = { action: op, memberId: target.memberId, targetId: ctx.chatId, requestId: target.requestId,
        ...(op === "decline_join" && selection.blacklist ? { addToBlacklist: true } : {}) };
    }
  } else request = selection.request;
  if ("memberId" in request && (request.memberId === state.member_openid || request.memberId === ctx.speakerId)) return invalid;
  const check = () => active(sql, ctx, permission, "expires" in selection ? selection.expires : undefined);
  if (!check()) return denied;
  // Persist before dispatch. A restart, tool replay or model retry cannot repeat a moderation action.
  if (!sql.exec("INSERT OR IGNORE INTO qq_admin_effects(turn_id,action) VALUES(?,?)", ctx.turnId, action).rowsWritten) return unknown;
  let result: Record<string, unknown>;
  try { result = await client.manage(request, ctx.signal, check); }
  catch { result = unknown; }
  if (result.error === "qq_outcome_unknown") result = unknown;
  sql.exec("UPDATE qq_admin_effects SET result_json=? WHERE turn_id=?", JSON.stringify(result), ctx.turnId);
  if (result.error === "qq_access_denied" || result.error === "qq_management_failed") {
    await refreshPermissions(sql, client, ctx);
  }
  return result;
}

export function canSendAnnouncement(sql: SqlStorage, ctx: ToolExecutionContext): boolean {
  return active(sql, ctx, "at_all_members");
}

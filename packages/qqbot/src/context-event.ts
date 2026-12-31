import type { QQWebhookPayload } from "./types";

export interface QQContextEvent {
  chatKind: "group" | "c2c";
  chatId: string;
  eventId: string;
  summary: { type: string; timestamp: number; [key: string]: unknown };
}

function fields(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function openId(value: unknown): value is string {
  return typeof value === "string" && /^[\w-]{1,128}$/.test(value);
}

function milliseconds(value: unknown): number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value < 1e11 ? value * 1000 : 0;
}

export function permissions(value: unknown, flag: "group_authorized" | "enabled") {
  if (!Array.isArray(value) || value.length > 3) return null;
  const result: { permission: string; group_authorized?: boolean; enabled?: boolean }[] = [];
  for (const item of value) {
    if (!fields(item) || typeof item[flag] !== "boolean" || typeof item.permission !== "string"
      || !["remove_member", "recall_others_message", "at_all_members"].includes(item.permission)
      || result.some(change => change.permission === item.permission)) return null;
    result.push({ permission: item.permission, [flag]: item[flag] });
  }
  return result;
}

/** Only signed status callbacks belong here. Never copy a raw callback into a conversation. */
export function normalizeQQContextEvent(payload: QQWebhookPayload, digest?: (value: string) => string): QQContextEvent | null {
  const { t: type, d } = payload;
  if (payload.op !== 0 || typeof type !== "string" || !fields(d) || d.guild_id || d.channel_id) return null;
  const group = type === "INTERACTION_CREATE" ? d.scene === "group"
    : type === "SUBSCRIBE_MESSAGE_STATUS" ? !!d.group_openid : type.startsWith("GROUP_");
  const chatId = group ? d.group_openid : type === "INTERACTION_CREATE" ? d.user_openid : d.openid;
  if (!openId(chatId) || (group ? d.openid : d.group_openid || d.group_member_openid)) return null;
  if (d.openid && d.openid !== chatId) return null;
  if (d.chat_type !== undefined && d.chat_type !== (group ? 1 : 2)) return null;
  // Member removal can carry a separate C2C identifier. It must never be used for routing.
  if (d.user_openid && type !== "GROUP_MEMBER_REMOVE" && (group || d.user_openid !== chatId)) return null;

  const summary: QQContextEvent["summary"] = { type, timestamp: milliseconds(d.timestamp) };
  switch (type) {
    case "GROUP_ADD_ROBOT":
    case "GROUP_DEL_ROBOT":
    case "GROUP_MSG_RECEIVE":
    case "GROUP_MSG_REJECT":
    case "FRIEND_DEL":
    case "C2C_MSG_RECEIVE":
    case "C2C_MSG_REJECT":
      break;
    case "FRIEND_ADD":
      if (typeof d.scene === "number" && [1000, 1001, 1002, 1003, 1004, 2001, 2002, 2003, 2004].includes(d.scene)) summary.scene = d.scene;
      break;
    case "GROUP_MEMBER_ADD":
    case "GROUP_MEMBER_REMOVE":
      if (!openId(d.member_openid)) return null;
      summary.member_openid = d.member_openid;
      break;
    case "GROUP_MEMBER_ROLE_CHANGE":
      if (d.member_role !== "member" && d.member_role !== "owner" && d.member_role !== "admin") return null;
      summary.member_role = d.member_role;
      if (d.admin_permissions !== undefined) {
        const snapshot = permissions(d.admin_permissions, "group_authorized");
        if (!snapshot) return null;
        summary.admin_permissions = snapshot;
      }
      break;
    case "GROUP_JOIN_REQUEST":
      if (typeof d.apply_at !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(d.apply_at)) return null;
      summary.timestamp = Date.parse(d.apply_at);
      if (d.apply_source === "self_apply" || d.apply_source === "invited") summary.apply_source = d.apply_source;
      summary.auto_approved = fields(d.auto_approved);
      break;
    case "GROUP_BOT_RECV_SCOPE_CHANGE":
      if (d.recv_msg_setting !== "all" && d.recv_msg_setting !== "only_mention" && d.recv_msg_setting !== "mention_and_context") return null;
      summary.recv_msg_setting = d.recv_msg_setting;
      break;
    case "GROUP_BOT_PROACTIVE_MSG_CHANGE":
      if (typeof d.allow_proactive_msg !== "boolean") return null;
      summary.allow_proactive_msg = d.allow_proactive_msg;
      break;
    case "GROUP_BOT_PERMISSION_CHANGE": {
      const changes = permissions(d.changes, "enabled");
      if (!changes?.length) return null;
      summary.changes = changes;
      break;
    }
    case "SUBSCRIBE_MESSAGE_STATUS": {
      if (!Array.isArray(d.result) || !d.result.length || d.result.length > 50) return null;
      let allowed = 0;
      const subscriptions = [];
      summary.timestamp = 0;
      for (const item of d.result) {
        if (!fields(item) || (item.op !== 1 && item.op !== 2)) return null;
        const timestamp = milliseconds(item.update_ts ?? item.subscribe_ts);
        if (!timestamp) return null;
        summary.timestamp = Math.max(summary.timestamp, timestamp);
        if (item.op === 1) allowed++;
        if (group) {
          const numeric = typeof item.template_id === "number" && Number.isSafeInteger(item.template_id) && item.template_id > 0;
          const custom = typeof item.custom_template_id === "string" && /^[\w.-]{1,128}$/.test(item.custom_template_id);
          if (numeric || custom) subscriptions.push({
            ...(numeric ? { template_id: item.template_id } : {}),
            ...(custom ? { custom_template_id: item.custom_template_id } : {}),
            allowed: item.op === 1, timestamp,
          });
        }
      }
      summary.allowed = allowed;
      summary.rejected = d.result.length - allowed;
      if (subscriptions.length) summary.subscriptions = subscriptions;
      break;
    }
    case "INTERACTION_CREATE": {
      if (d.scene !== "group" && d.scene !== "c2c") return null;
      if (typeof d.type !== "number" || ![13, 14, 15, 16, 18, 19].includes(d.type) || !fields(d.data)) return null;
      if (d.data.type !== undefined && d.data.type !== d.type) return null;
      if (typeof d.timestamp !== "string" || !/^\d{4}-\d\d-\d\dT/.test(d.timestamp)) return null;
      summary.timestamp = Date.parse(d.timestamp);
      summary.interaction_type = d.type;
      if (d.type === 13) {
        const info = d.data.resolved;
        if (!fields(info) || (info.feedback_opt !== "LIKE" && info.feedback_opt !== "UNLIKE")) return null;
        summary.feedback_opt = info.feedback_opt;
        if (info.checked === 0 || info.checked === 1) summary.checked = info.checked;
      }
      break;
    }
    default: return null;
  }
  if (!(summary.timestamp > 0)) return null;
  let eventId = payload.id ?? (type === "INTERACTION_CREATE" ? d.id : undefined);
  // QQ can retry a single application with different envelope IDs. Keep only the digest.
  if (type === "GROUP_JOIN_REQUEST") {
    if (d.join_request_id != null) {
      const key = d.join_request_id;
      if (!digest || typeof key !== "string" || !key.trim() || key.length > 4096) return null;
      eventId = "join:" + digest(key);
    }
  } else if (eventId == null) {
    const fallback = JSON.stringify(Object.values(summary));
    eventId = "context:" + (digest ? digest(fallback) : fallback);
  }
  if (typeof eventId !== "string" || !eventId.trim() || eventId.length > 256) return null;
  return { chatKind: group ? "group" : "c2c", chatId, eventId, summary };
}

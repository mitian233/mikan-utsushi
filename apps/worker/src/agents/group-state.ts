import type { QQBotClient, QQContextEvent } from "@mikan-utsushi/qqbot";

const permissions = new Set(["remove_member", "recall_others_message", "at_all_members"]);
const settings = new Set(["legacy_msg_enabled", "allow_proactive_msg", "recv_msg_setting", "member_role", "subscription_summary"]);

function records(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? value.filter(item => item && typeof item === "object") : [];
}

// The caller binds the group identity and runs all writes for a callback in one transaction.
export function applyGroupState(sql: SqlStorage, event: QQContextEvent): boolean {
  if (event.chatKind !== "group") return false;
  const { summary, eventId } = event;
  const { type, timestamp } = summary;
  function put(key: string, value: unknown, at = timestamp): boolean {
    // QQ timestamps have second precision. A revocation wins a same-second tie.
    const revoke = (key === "member_role" && value === "member") ||
      ((key.startsWith("permission:") || key === "allow_proactive_msg" || key === "bot_in_group") && value === false);
    return sql.exec(`INSERT INTO qq_group_state(state_key,value_json,updated_at,event_id) VALUES(?,?,?,?)
      ON CONFLICT(state_key) DO UPDATE SET value_json=excluded.value_json,updated_at=excluded.updated_at,event_id=excluded.event_id
      WHERE excluded.updated_at > qq_group_state.updated_at
        OR (? AND excluded.updated_at = qq_group_state.updated_at AND excluded.value_json <> qq_group_state.value_json)`,
      key, JSON.stringify(value), at, eventId, revoke ? 1 : 0).rowsWritten > 0;
  }

  function updatePermissions(items: unknown, flag: "enabled" | "group_authorized", revocationsOnly = false) {
    for (const item of records(items)) {
      const { permission } = item;
      if (revocationsOnly && item[flag] !== false) continue;
      if (typeof permission === "string" && permissions.has(permission) && typeof item[flag] === "boolean") {
        put("permission:" + permission, item[flag]);
      }
    }
  }

  switch (type) {
    case "GROUP_ADD_ROBOT":
    case "GROUP_DEL_ROBOT":
      put("bot_in_group", type === "GROUP_ADD_ROBOT");
      // Keep membership notifications available in recent_events as before.
      return false;
    case "GROUP_MSG_RECEIVE":
    case "GROUP_MSG_REJECT":
      put("legacy_msg_enabled", type === "GROUP_MSG_RECEIVE");
      break;
    case "GROUP_BOT_PROACTIVE_MSG_CHANGE":
      if (typeof summary.allow_proactive_msg === "boolean") put("allow_proactive_msg", summary.allow_proactive_msg);
      break;
    case "GROUP_BOT_RECV_SCOPE_CHANGE": {
      const scope = summary.recv_msg_setting;
      if (scope === "all" || scope === "only_mention" || scope === "mention_and_context") put("recv_msg_setting", scope);
      break;
    }
    case "GROUP_MEMBER_ROLE_CHANGE": {
      const role = summary.member_role;
      if (role !== "member" && role !== "admin" && role !== "owner") break;
      if (!put("member_role", role)) {
        // Two role snapshots can share a timestamp but disagree about the attached grants.
        if (Array.isArray(summary.admin_permissions) && sql.exec(`SELECT 1 FROM qq_group_state
          WHERE state_key='member_role' AND updated_at=? AND event_id<>? AND value_json<>'"member"'`,
          timestamp, eventId).toArray().length) {
          const items = records(summary.admin_permissions);
          for (const name of permissions) {
            if (items.some(item => item.permission === name && item.group_authorized === true)) continue;
            sql.exec(`UPDATE qq_group_state SET value_json='false',event_id=? WHERE state_key=?
              AND value_json='true' AND updated_at=?`, eventId, "permission:" + name, timestamp);
          }
        }
        break;
      }
      // A role change starts a new permission snapshot. Later deltas may already have arrived.
      sql.exec(`DELETE FROM qq_group_state WHERE state_key GLOB 'permission:*'
        AND (updated_at < ? OR (updated_at = ? AND (?='member' OR value_json<>'false')))`, timestamp, timestamp, role);
      if (role !== "member") updatePermissions(summary.admin_permissions, "group_authorized");
      break;
    }
    case "GROUP_BOT_PERMISSION_CHANGE": {
      const role = sql.exec<{updated_at: number}>("SELECT updated_at FROM qq_group_state WHERE state_key='member_role'").toArray()[0];
      if (!role || timestamp >= role.updated_at) updatePermissions(summary.changes, "enabled", timestamp === role?.updated_at);
      break;
    }
    case "SUBSCRIBE_MESSAGE_STATUS": {
      // QQ may batch templates with different update times. Only unidentified items need counts.
      let allowed = Number(summary.allowed), rejected = Number(summary.rejected);
      for (const item of records(summary.subscriptions)) {
        const { template_id, custom_template_id, allowed: accepted, timestamp: at } = item;
        if (typeof accepted !== "boolean" || typeof at !== "number" || !Number.isSafeInteger(at) || at <= 0) continue;
        const numeric = typeof template_id === "number" && Number.isSafeInteger(template_id) && template_id > 0;
        const custom = typeof custom_template_id === "string" && /^[\w.-]{1,128}$/.test(custom_template_id);
        if (!numeric && !custom) continue;
        const key = custom ? `subscription:custom:${custom_template_id}` : `subscription:id:${template_id}`;
        put(key, {
          ...(numeric ? { template_id } : {}), ...(custom ? { custom_template_id } : {}),
          allowed: accepted, timestamp: at,
        }, at);
        if (accepted) allowed--;
        else rejected--;
      }
      if (Number.isSafeInteger(allowed) && Number.isSafeInteger(rejected) && allowed >= 0 && rejected >= 0 && allowed + rejected > 0) {
        put("subscription_summary", { allowed, rejected });
      }
      break;
    }
    default: return false;
  }
  return true;
}

export function readGroupState(sql: SqlStorage): Record<string, unknown> {
  const state: Record<string, unknown> = {};
  const admin: Record<string, boolean> = {};
  const subscriptions: unknown[] = [];
  const rows = sql.exec<{state_key: string; value_json: string}>("SELECT state_key,value_json FROM qq_group_state ORDER BY state_key");
  for (const { state_key: key, value_json } of rows) {
    const value: unknown = JSON.parse(value_json);
    if (settings.has(key)) state[key] = value;
    else if (key.startsWith("permission:")) {
      const permission = key.slice("permission:".length);
      if (permissions.has(permission) && typeof value === "boolean") admin[permission] = value;
    } else if (key.startsWith("subscription:")) subscriptions.push(value);
  }
  if (Object.keys(admin).length && state.member_role !== "member") state.admin_permissions = admin;
  if (subscriptions.length) state.subscriptions = subscriptions;
  return state;
}

export function botRemoved(sql: SqlStorage): boolean {
  return sql.exec("SELECT 1 FROM qq_group_state WHERE state_key='bot_in_group' AND value_json='false'").toArray().length > 0;
}

export function groupProactiveAllowed(sql: SqlStorage): boolean | undefined {
  const row = sql.exec<{value_json: string}>("SELECT value_json FROM qq_group_state WHERE state_key='allow_proactive_msg'").toArray()[0];
  if (row?.value_json === "true") return true;
  if (row?.value_json === "false") return false;
}

function botVersion(sql: SqlStorage): string {
  // Compare only rows a snapshot can replace. Unrelated notifications remain independent.
  return JSON.stringify(sql.exec(`SELECT state_key,updated_at,event_id,value_json FROM qq_group_state
    WHERE state_key IN ('member_role','allow_proactive_msg','recv_msg_setting') OR state_key GLOB 'permission:*'
    ORDER BY state_key`).toArray());
}

function snapshotValues(data: Record<string, unknown>): Record<string, unknown> | undefined {
  const { member_openid, member_role, admin_permissions = [], joined_at, allow_proactive_msg, recv_msg_setting } = data;
  if (data.truncated || typeof member_openid !== "string" || !/^[\w-]{1,128}$/.test(member_openid)) return;
  if (member_role !== "member" && member_role !== "admin" && member_role !== "owner") return;
  if (joined_at !== undefined && (typeof joined_at !== "string" || !/^\d{4}-\d\d-\d\dT/.test(joined_at)
    || !Number.isFinite(Date.parse(joined_at)))) return;
  if (allow_proactive_msg !== undefined && typeof allow_proactive_msg !== "boolean") return;
  if (recv_msg_setting !== undefined && recv_msg_setting !== "all" && recv_msg_setting !== "only_mention" &&
    recv_msg_setting !== "mention_and_context") return;
  if (!Array.isArray(admin_permissions) || admin_permissions.length > permissions.size) return;

  const values: Record<string, unknown> = { member_role };
  if (allow_proactive_msg !== undefined) values.allow_proactive_msg = allow_proactive_msg;
  if (recv_msg_setting !== undefined) values.recv_msg_setting = recv_msg_setting;
  // An omitted permission must not inherit a previous grant. Null is absent from the public snapshot.
  for (const name of permissions) values["permission:" + name] = null;
  for (const item of admin_permissions) {
    const { permission, group_authorized } = item ?? {};
    if (!permissions.has(permission) || typeof group_authorized !== "boolean" || values["permission:" + permission] !== null) return;
    values["permission:" + permission] = group_authorized;
  }
  if (member_role === "member") for (const name of permissions) values["permission:" + name] = null;
  return values;
}

export async function syncBotState(
  sql: SqlStorage, client: Pick<QQBotClient, "query">, chatId: string, signal: AbortSignal,
): Promise<Record<string, unknown>> {
  if (signal.aborted) return { error: "qq_aborted" };
  if (!sql.exec("SELECT 1 FROM qq_identity WHERE singleton=1 AND chat_kind='group' AND chat_id=?", chatId).toArray().length) {
    return { error: "qq_identity_mismatch" };
  }
  const before = botVersion(sql);
  const second = Math.floor(Date.now() / 1000) * 1000;
  let data: Record<string, unknown>;
  try {
    data = await client.query({ scope: "group", targetId: chatId, action: "bot_state" }, signal);
  } catch {
    return { error: signal.aborted ? "qq_aborted" : "qq_query_failed" };
  }
  if (signal.aborted) return { error: "qq_aborted" };
  if (!data || typeof data !== "object") return { error: "qq_invalid_response" };
  if ("error" in data) {
    const known = ["qq_access_denied", "qq_timeout", "qq_aborted", "qq_auth_failed", "qq_invalid_response", "qq_invalid_request"];
    return { error: typeof data.error === "string" && known.includes(data.error) ? data.error : "qq_query_failed" };
  }
  const values = snapshotValues(data);
  if (!values) return { error: "qq_invalid_response" };
  if (before !== botVersion(sql)) return { error: "qq_state_changed" };

  // One synchronous statement replaces the full permission set. A unique version also detects concurrent reads.
  const revision = "snapshot:" + crypto.randomUUID();
  const entries = Object.entries(values);
  sql.exec(`INSERT OR REPLACE INTO qq_group_state(state_key,value_json,updated_at,event_id)
    VALUES ${entries.map(() => "(?,?,?,?)").join(",")}`,
    ...entries.flatMap(([key, value]) => [key, JSON.stringify(value), second, revision]));
  return { ...readGroupState(sql), member_openid: data.member_openid, ...(data.joined_at ? { joined_at: data.joined_at } : {}) };
}

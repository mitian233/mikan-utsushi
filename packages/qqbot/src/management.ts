import { isObject, queryPath, readBoundedJson, validId } from "./query";
import type { QQGroupAdminRequest } from "./types";

const TARGET_PAGE_SIZE = 50;
const MAX_PAGES = 5;
const MAX_MUTE_MS = 30 * 24 * 60 * 60 * 1000;

function requestId(value: unknown): value is string {
  return typeof value === "string" && !!value.trim() && value.length <= 4096;
}

export function managementRequest(request: QQGroupAdminRequest): { path: string; method: string; body?: string } | undefined {
  if (!validId(request.targetId)) return;
  const base = `/v2/groups/${encodeURIComponent(request.targetId)}/`;
  if (request.action === "recall_message") {
    if (!validId(request.messageId)) return;
    return { path: base + "messages/" + encodeURIComponent(request.messageId), method: "DELETE" };
  }
  const member = request.memberId;
  if (!validId(member)) return;
  const post = (path: string, body: unknown) => ({ path: base + path, method: "POST", body: JSON.stringify(body) });
  switch (request.action) {
    case "mute_member": {
      if (typeof request.expireAt !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(request.expireAt)
        || (request.update !== undefined && typeof request.update !== "boolean")) return;
      const duration = Date.parse(request.expireAt) - Date.now();
      if (!(duration > 0 && duration <= MAX_MUTE_MS)) return;
      return post("restrict_chat_setting", { members: [{
        op: request.update ? "update" : "add", member_openid: member, mute_expire_at: request.expireAt,
      }] });
    }
    case "unmute_member":
      return post("restrict_chat_setting", { members: [{ op: "del", member_openid: member }] });
    case "remove_member":
      return post("batch_remove_members", { member_openids: [member] });
    case "approve_join":
    case "decline_join": {
      if (!requestId(request.requestId)) return;
      const decline = request.action === "decline_join";
      if (decline && request.addToBlacklist !== undefined && typeof request.addToBlacklist !== "boolean") return;
      return post("approval_join_request/" + encodeURIComponent(member), {
        op: decline ? "decline" : "approve", join_request_id: request.requestId,
        ...(decline && request.addToBlacklist === true ? { add_to_member_blacklist: true } : {}),
      });
    }
    case "unblacklist_member":
      return post("member_blacklist", { op: "del", member_openids: [member] });
  }
}

function denied(status: number, code: unknown): boolean {
  return status === 403 || code === 11253 || code === 40062003 || code === 40103011 || code === 40103012;
}

export async function managementResponse(action: QQGroupAdminRequest["action"], response: Response): Promise<Record<string, unknown>> {
  const data = await readBoundedJson(response, 16 * 1024, true).catch(() => null);
  const code = isObject(data) && typeof data.code === "number" && Number.isSafeInteger(data.code) ? data.code : undefined;
  const failed = {
    error: denied(response.status, code) ? "qq_access_denied" : "qq_management_failed",
    status: response.status, ...(code ? { code } : {}),
  };
  if (!response.ok || code) return failed;
  const unknown = { error: "qq_outcome_unknown" };
  if ((response.status !== 200 && response.status !== 204) || !isObject(data)
      || data.error !== undefined || (data.code !== undefined && code === undefined)) return unknown;
  if (action === "remove_member") {
    if (typeof data.remove_members_result !== "string") return unknown;
    if (data.remove_members_result !== "success") return failed;
  } else if (action === "unblacklist_member") {
    if (!Array.isArray(data.fail_openids)) return unknown;
    if (data.fail_openids.length) return failed;
  }
  return { ok: true };
}

type ResolvedTarget = { memberId: string; requestId?: string };
type TargetPage = { status: number; data: unknown };

// This lookup is private to the action path. No list entries or verification text enter the model.
export async function findGroupTarget(
  targetId: string, kind: "join" | "blacklist", username: string, read: (path: string) => Promise<TargetPage>,
): Promise<ResolvedTarget | { error: string }> {
  if (!validId(targetId) || (kind !== "join" && kind !== "blacklist") ||
      typeof username !== "string" || !username.trim() || username.length > 256) return { error: "qq_invalid_request" };
  const action = kind === "join" ? "group_join_requests" : "group_blacklist";
  const incomplete = { error: "qq_incomplete_list" };
  const seen = new Set<string>();
  let found: ResolvedTarget | undefined;
  let cursor: string | undefined;
  for (let page = 0; page < MAX_PAGES; page++) {
    const path = queryPath({ scope: "group", targetId, action, cursor }, TARGET_PAGE_SIZE);
    if (!path) return { error: "qq_invalid_request" };
    const { status, data } = await read(path);
    if (denied(status, isObject(data) ? data.code : undefined)) return { error: "qq_access_denied" };
    if (status !== 200 || !isObject(data) || data.error !== undefined || data.truncated || (data.code !== undefined && data.code !== 0)) return incomplete;
    const records = kind === "join" ? data.list : data.users;
    if (!Array.isArray(records) || records.length > TARGET_PAGE_SIZE || typeof data.next_cursor !== "string") return incomplete;
    for (const row of records) {
      if (!isObject(row) || typeof row.username !== "string" || !row.username.trim() || !validId(row.member_openid)
        || (kind === "join" && !requestId(row.join_request_id))) return incomplete;
      if (row.username !== username) continue;
      if (found) return { error: "qq_ambiguous_target" };
      found = { memberId: row.member_openid };
      if (kind === "join" && requestId(row.join_request_id)) found.requestId = row.join_request_id;
    }
    cursor = data.next_cursor;
    if (!cursor) return found ?? { error: "qq_target_not_found" };
    if (cursor.length > 1024 || seen.has(cursor)) return incomplete;
    seen.add(cursor);
  }
  return incomplete;
}

import { permissions } from "./context-event";
import type { QQQueryRequest } from "./types";
import { webLink } from "./web-link";

const MAX_CURSOR_LENGTH = 1024;
const PAGE_SIZE = 5;

export function validId(value: unknown): value is string {
  return typeof value === "string" && value.length <= 256 && !!value.trim() && value !== "." && value !== "..";
}

export function queryPath(request: QQQueryRequest, pageSize = PAGE_SIZE): string | undefined {
  if (!validId(request.targetId)) return;
  const target = encodeURIComponent(request.targetId);
  if (request.scope === "c2c") {
    if ("cursor" in request || "memberId" in request) return;
    return request.action === "user_info" ? `/v2/users/${target}/info` : undefined;
  }
  if (request.scope !== "group") return;
  const { action, cursor, memberId } = request;
  if (memberId !== undefined && action !== "group_member") return;
  if (cursor !== undefined && (typeof cursor !== "string" || cursor.length > MAX_CURSOR_LENGTH ||
    !["group_announcements", "group_members", "group_join_requests", "group_blacklist"].includes(action))) return;

  const base = `/v2/groups/${target}/`;
  const params = new URLSearchParams();
  if (cursor) params.set("cursor", cursor);
  if (action !== "group_members") params.set("limit", String(pageSize));
  const page = params.toString() ? "?" + params : "";
  switch (action) {
    case "group_info": return base + "info";
    case "group_announcements": return base + "announces" + page;
    case "bot_state": return base + "bot_state";
    case "group_members": return base + "members" + page;
    case "group_member": return validId(memberId) ? base + "members/" + encodeURIComponent(memberId) : undefined;
    case "group_mute_status": return base + "restrict_chat_setting";
    case "group_join_requests": return base + "join_request_list" + page;
    case "group_blacklist": return base + "member_blacklist" + page;
  }
}

// Keep the bound on decoded bytes, even without Content-Length or for compressed bodies.
export async function readBoundedJson(response: Response, maxBytes = 64 * 1024, allowEmpty = false): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader && allowEmpty) return {};
  if (!reader) throw new Error("Missing QQ response");
  const decoder = new TextDecoder();
  let json = "";
  let bytes = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    bytes += value.byteLength;
    if (bytes > maxBytes) {
      void reader.cancel().catch(() => {});
      throw new Error("QQ response too large");
    }
    json += decoder.decode(value, { stream: true });
  }
  if (bytes === 0 && allowEmpty) return {};
  return JSON.parse(json + decoder.decode());
}

type Fields = Record<string, unknown>;
type ProjectionState = { truncated?: true };
type Filter = (value: unknown, state: ProjectionState) => unknown;

export function isObject(value: unknown): value is Fields {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const string = (limit: number): Filter => (value, state) => {
  if (typeof value !== "string") return;
  if (value.length <= limit) return value;
  state.truncated = true;
  return value.slice(0, limit).replace(/[\uD800-\uDBFF]$/, "");
};
const text = string(256);
const flag: Filter = value => typeof value === "boolean" ? value : undefined;
const integer: Filter = value => Number.isSafeInteger(value) ? value : undefined;

function list(item: Filter, max: number): Filter {
  return (value, state) => {
    if (!Array.isArray(value)) return;
    if (value.length > max) state.truncated = true;
    return value.slice(0, max).map(entry => item(entry, state)).filter(entry => entry !== undefined);
  };
}

// Only explicitly allowed fields may be returned, including inside nested objects.
function fields(schema: Record<string, Filter>): (value: unknown, state: ProjectionState) => Fields | undefined {
  return (value, state) => {
    if (!isObject(value)) return;
    const output: Fields = {};
    for (const [key, filter] of Object.entries(schema)) {
      const entry = filter(value[key], state);
      if (entry !== undefined) output[key] = entry;
    }
    return Object.keys(output).length ? output : undefined;
  };
}

const member = fields({ member_openid: text, username: text, member_role: text, bot: flag, joined_at: text });
const announcement = fields({
  content: string(1600), publish_time: text, pinned: flag, publisher_openid: text, publisher_name: text,
  read_count: integer, images: list(webLink, 3), type: text,
});
const muteRule = fields({
  mode: text,
  schedule_rules: list(fields({ task_id: text, start_at: text, end_at: text, enabled: flag }), 10),
  recurring_rules: list(fields({ task_id: text, weekdays: list(integer, 7), start_time: text, end_time: text, enabled: flag }), 10),
});
const cursor: Filter = (value, state) => {
  if (typeof value !== "string") return;
  if (value.length <= MAX_CURSOR_LENGTH) return value;
  state.truncated = true;
};

function pageCount(key: "list" | "users") {
  return (value: Fields, state: ProjectionState) => {
    const records = value[key];
    if (!Array.isArray(records)) return;
    // Never return applicant details, verification answers or blacklisted identities to a shared chat.
    return { count: records.length, next_cursor: cursor(value.next_cursor, state) };
  };
}

const projections: Record<QQQueryRequest["action"], (value: Fields, state: ProjectionState) => Fields | undefined> = {
  group_info: fields({
    group_openid: text, group_name: text, group_finger_memo: string(1600), group_class_text: text,
    group_tags: list(text, 20), group_member_num: integer, owner_openid: text,
  }),
  group_announcements: fields({ announces: list(announcement, PAGE_SIZE), next_cursor: cursor }),
  bot_state: (value, state) => {
    // Validate the entire permission snapshot before any fields can be dropped or truncated.
    if (value.truncated || value.error !== undefined || (value.code !== undefined && value.code !== 0)
      || (value.allow_proactive_msg !== undefined && typeof value.allow_proactive_msg !== "boolean")
      || (value.recv_msg_setting !== undefined && typeof value.recv_msg_setting !== "string")
      || (value.joined_at !== undefined && typeof value.joined_at !== "string")) return;
    const snapshot = value.admin_permissions === undefined ? undefined : permissions(value.admin_permissions, "group_authorized");
    if (snapshot === null) return;
    return fields({
      member_openid: text, joined_at: text, allow_proactive_msg: flag, recv_msg_setting: text, member_role: text,
      admin_permissions: () => snapshot,
    })(value, state);
  },
  group_members: fields({ members: list(member, 30), next_cursor: cursor }),
  group_member: member,
  group_mute_status: fields({
    global_rule: muteRule, members: list(fields({ member_openid: text, mute_expire_at: text, username: text }), 30),
  }),
  group_join_requests: pageCount("list"),
  group_blacklist: pageCount("users"),
  user_info: fields({ username: text, avatar: webLink, allow_proactive_msg: flag }),
};

export async function parseQueryResponse(action: QQQueryRequest["action"], response: Response): Promise<Fields> {
  const payload = await readBoundedJson(response).catch(() => null);
  const code = isObject(payload) && typeof payload.code === "number" && Number.isSafeInteger(payload.code) ? payload.code : 0;
  if (!response.ok || code) {
    const denied = response.status === 403 || code === 11253 || code === 40184001;
    return { error: denied ? "qq_access_denied" : "qq_query_failed", status: response.status, ...(code ? { code } : {}) };
  }
  const state: ProjectionState = {};
  const data = isObject(payload) && projections[action](payload, state);
  return data ? { ...data, ...state } : { error: "qq_invalid_response" };
}

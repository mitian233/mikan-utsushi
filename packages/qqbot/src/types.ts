export interface QQWebhookPayload {
  id?: string;
  op: number;
  d?: unknown;
  s?: number;
  t?: string;
}

export interface QQMessageTarget {
  scope: "group" | "c2c";
  targetId: string;
  replyTo?: string;
  quoteTo?: string;
  sequence?: number;
}

export type QQSendResult =
  | { outcome: "sent"; messageId?: string; refIdx?: string }
  | { outcome: "failed"; status: number }
  | { outcome: "unknown"; reason: "timeout" | "transport" };

export interface QQBotClientOptions {
  appId: string;
  appSecret: string;
  apiBase?: string;
  tokenUrl?: string;
  fetchFn?: typeof fetch;
  requestTimeoutMs?: number;

}

export interface QQAccessTokenResponse {
  access_token: string;
  expires_in: number;
}

export type QQGroupAdminRequest = { targetId: string } & (
  | { action: "mute_member"; memberId: string; expireAt: string; update?: boolean }
  | { action: "unmute_member" | "remove_member" | "unblacklist_member"; memberId: string }
  | { action: "recall_message"; messageId: string }
  | { action: "approve_join"; memberId: string; requestId: string }
  | { action: "decline_join"; memberId: string; requestId: string; addToBlacklist?: boolean }
);

export type QQQueryRequest =
  | { scope: "c2c"; targetId: string; action: "user_info" }
  | {
      scope: "group";
      targetId: string;
      action: "group_info" | "group_announcements" | "bot_state" | "group_members" | "group_member"
        | "group_mute_status" | "group_join_requests" | "group_blacklist";
      memberId?: string;
      cursor?: string;
    };

export type Platform = "qq";

export type ChatKind = "group" | "c2c";

export interface ImageReference {
  url: string;
  fileId?: string;
  quoted?: true;
}

/** Filtered callback data available only until the current turn settles. */
export interface QQMessageDetails {
  author?: {
    member_role?: "member" | "admin" | "owner";
    member_nickname?: string;
    avatar?: string;
    bot?: boolean;
  };
  message_type?: number;
  ref_msg_idx?: string;
  mentions?: Record<string, unknown>[];
  attachments?: Record<string, unknown>[];
  ark_data?: Record<string, unknown>;
  msg_elements?: Record<string, unknown>[];
  nudge?: Record<string, unknown>;
  truncated?: boolean;
}

export interface ChatMessage {
  platform: "qq";
  eventId: string;
  messageId: string;
  chatId: string;
  chatKind: "group" | "c2c";
  userId: string;
  username?: string;
  text?: string;
  images: ImageReference[];
  qqDetails?: QQMessageDetails;
  replyToMessageId?: string;
  requiresReply?: boolean;
  quoteReferenceId?: string;
  timestamp: number;
}

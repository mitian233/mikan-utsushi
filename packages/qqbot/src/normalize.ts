import type { ChatMessage, ImageReference } from "@mikan-utsushi/contracts";
import { messageDetails, messagePlaceholder } from "./message-details";
import type { QQWebhookPayload } from "./types";

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" ? value as Record<string, unknown> : undefined;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function textValue(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = value.trim();
  return text.length > 0 ? text : undefined;
}

function normalizeImages(value: unknown): ImageReference[] {
  if (!Array.isArray(value)) return [];

  return value.flatMap((item): ImageReference[] => {
    const attachment = record(item);
    const url = stringValue(attachment?.url);
    if (!url) return [];

    const fileId = stringValue(attachment?.filename);
    const mime = stringValue(attachment?.content_type);
    // Older callbacks can omit the MIME type. Never override an explicit file/voice type.
    const image = mime ? /^image\//i.test(mime) : /\.(?:png|jpe?g|gif|webp|bmp|avif)$/i.test(fileId ?? url.split(/[?#]/)[0]);
    if (!image) return [];
    return fileId ? [{ url, fileId }] : [{ url }];
  });
}

function replyToMessageId(value: unknown): string | undefined {
  return stringValue(record(value)?.message_id);
}

function mentionsThisBot(value: unknown): boolean {
  if (!Array.isArray(value)) return false;
  return value.some((item) => record(item)?.is_you === true);
}

function sceneMsgIdx(value: unknown): string | undefined {
  const ext = record(value)?.ext;
  if (!Array.isArray(ext)) return undefined;
  for (const item of ext) {
    if (typeof item !== "string" || !item.startsWith("msg_idx=")) continue;
    const idx = item.slice("msg_idx=".length).trim();
    if (idx.length > 0) return idx;
  }
  return undefined;
}

function timestamp(value: unknown): number {
  if (typeof value !== "string") return Date.now();
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : Date.now();
}

export function normalizeQQMessage(payload: QQWebhookPayload): ChatMessage | null {
  const data = record(payload.d);
  const author = record(data?.author);
  const messageId = stringValue(data?.id);
  const eventId = stringValue(payload.id) ?? messageId;
  if (!data || !messageId || !eventId) return null;

  const group = payload.t === "GROUP_AT_MESSAGE_CREATE" || payload.t === "GROUP_MESSAGE_CREATE";
  if (!group && payload.t !== "C2C_MESSAGE_CREATE") return null;
  const images = normalizeImages(data.attachments);
  const directCount = images.length;
  // Reuse the bounded element traversal, keeping signed URLs out of qqDetails.
  const qqDetails = messageDetails(data, group, attachments => {
    for (const image of normalizeImages(attachments)) {
      if (images.length - directCount >= 10) break;
      if (!images.some(existing => existing.url === image.url)) images.push({ ...image, quoted: true });
    }
  });
  const text = textValue(data.content) ?? (directCount ? undefined : messagePlaceholder(qqDetails));
  const replyId = replyToMessageId(data.message_reference);
  const username = stringValue(author?.username);
  if (!text && images.length === 0) return null;

  if (group) {
    const groupId = stringValue(data.group_openid);
    const memberOpenId = stringValue(author?.member_openid);
    if (!groupId || !memberOpenId) return null;
    return {
      platform: "qq",
      eventId,
      messageId,
      chatId: groupId,
      chatKind: "group",
      userId: memberOpenId,
      username,
      text,
      images,
      qqDetails,
      replyToMessageId: replyId,
      requiresReply: payload.t === "GROUP_AT_MESSAGE_CREATE" || mentionsThisBot(data.mentions),
      quoteReferenceId: sceneMsgIdx(data.message_scene),
      timestamp: timestamp(data.timestamp),
    };
  }

  if (payload.t === "C2C_MESSAGE_CREATE") {
    const userOpenId = stringValue(author?.user_openid);
    if (!userOpenId) return null;
    return {
      platform: "qq",
      eventId,
      messageId,
      chatId: userOpenId,
      chatKind: "c2c",
      userId: userOpenId,
      username,
      text,
      images,
      qqDetails,
      replyToMessageId: replyId,
      timestamp: timestamp(data.timestamp),
    };
  }

  return null;
}

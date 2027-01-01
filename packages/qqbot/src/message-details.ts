import type { QQMessageDetails } from "@mikan-utsushi/contracts";
import { webLink } from "./web-link";

type Fields = Record<string, unknown>;
const MAX_DETAILS_BYTES = 12 * 1024;
const encoder = new TextEncoder();

function object(value: unknown): Fields | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Fields : undefined;
}

function present<T extends Fields>(fields: T): T | undefined {
  return Object.values(fields).some(value => value !== undefined) ? fields : undefined;
}

function number(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function bool(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

function role(value: unknown) {
  if (value === "member" || value === "admin" || value === "owner") return value;
}

// Match complete QQ attachment lines only. Never validate a sliced URL.
const imageLine = /^\[附件\d+\][ \t]+类型:图片[ \t]+文件名:(.{1,256}?)[ \t]+尺寸:.{1,64}?[ \t]+大小:.{1,64}?[ \t]+URL:(\S+)[ \t]*$/gm;

function isQQDownload(url: string): boolean {
  if (url.length > 4096 || !url.startsWith("https://multimedia.nt.qq.com.cn/download?")) return false;
  if (/[^\x21-\x7e]|[#\\]|%(?![0-9a-f]{2})/i.test(url)) return false;
  const params = new URL(url).searchParams;
  for (const key of ["appid", "fileid", "rkey", "spec"]) {
    if (params.getAll(key).length !== 1 || !params.get(key)?.trim()) return false;
  }
  return /^\d+$/.test(params.get("appid")!) && /^\d+$/.test(params.get("spec")!);
}

// No raw callback objects, signed attachment URLs or message_scene.ext tokens.
export function messageDetails(
  data: Fields, group: boolean, onQuotedAttachments?: (attachments: unknown[]) => void,
): QQMessageDetails | undefined {
  let truncated = false;
  let remainingElements = 16;
  function text(value: unknown, limit = 128): string | undefined {
    if (typeof value !== "string" || !value) return;
    if (value.length <= limit) return value;
    truncated = true;
    return value.slice(0, limit).replace(/[\uD800-\uDBFF]$/, "");
  }
  function list(value: unknown, select: (item: Fields) => Fields | undefined): Fields[] | undefined {
    if (!Array.isArray(value)) return;
    if (value.length > 10) truncated = true;
    const items: Fields[] = [];
    for (const item of value.slice(0, 10)) {
      const row = object(item);
      const selected = row && select(row);
      if (selected) items.push(selected);
    }
    return items.length ? items : undefined;
  }
  function person(value: unknown) {
    const user = object(value);
    if (!user) return;
    return present({
      id: text(user.id), username: text(user.username), bot: bool(user.bot), is_you: bool(user.is_you),
      ...(group ? {
        member_openid: text(user.member_openid), member_nickname: text(user.member_nickname),
        member_role: role(user.member_role), scope: text(user.scope),
      } : { user_openid: text(user.user_openid) }),
    });
  }
  function attachment(item: Fields) {
    return present({
      filename: text(item.filename, 256), content_type: text(item.content_type), size: number(item.size),
      width: number(item.width), height: number(item.height), asr_refer_text: text(item.asr_refer_text, 1024),
    });
  }
  function card(value: unknown) {
    const item = object(value);
    if (!item) return;
    const fields = object(item.fields);
    return present({
      ark_type: text(item.ark_type), ark_name: text(item.ark_name), prompt: text(item.prompt, 256),
      fields: fields && present({
        title: text(fields.title, 256), desc: text(fields.desc, 512), source: text(fields.source),
        jump_url: webLink(fields.jump_url), preview: webLink(fields.preview), address: text(fields.address, 256),
      }),
    });
  }
  function elementContent(value: unknown, quoted: boolean): string | undefined {
    if (typeof value !== "string") return;
    if (quoted && onQuotedAttachments) {
      for (const [, filename, url] of value.matchAll(imageLine)) {
        if (url && isQQDownload(url)) onQuotedAttachments([{ filename, url, content_type: "image/*" }]);
      }
    }
    // Redact signed links even in malformed records or ordinary forwarded text.
    const safe = value.replace(/https?:\/\/\S+|\brkey=\S*/gi, link =>
      /(?:^|[?&])rkey=|^https?:\/\/multimedia\.nt\.qq\.com\.cn\/download\?/i.test(link) ? "[图片链接]" : link);
    return text(safe, 1024);
  }
  function elements(value: unknown, depth: number, inQuote: boolean): Fields[] | undefined {
    return list(value, item => {
      if (depth >= 3 || remainingElements <= 0) {
        truncated = true;
        return;
      }
      remainingElements--;
      const quoted = inQuote || item.message_type === 103;
      if (quoted && Array.isArray(item.attachments)) onQuotedAttachments?.(item.attachments.slice(0, 10));
      return present({
        msg_idx: text(item.msg_idx), message_type: number(item.message_type), content: elementContent(item.content, quoted),
        attachments: list(item.attachments, attachment), ark_data: card(item.ark_data),
        msg_elements: elements(item.msg_elements, depth + 1, quoted),
      });
    });
  }

  const author = object(data.author);
  const nudge = object(data.nudge);
  const ext = group && object(data.message_scene)?.ext;
  const references = Array.isArray(ext) ? ext.filter(key => typeof key === "string" && key.startsWith("ref_msg_idx=")) : [];
  const reference = references.length === 1 ? references[0].slice("ref_msg_idx=".length).trim() : "";
  const details: QQMessageDetails = {
    author: author && present({
      bot: bool(author.bot), avatar: webLink(author.avatar),
      ...(group ? { member_role: role(author.member_role), member_nickname: text(author.member_nickname) } : {}),
    }),
    message_type: number(data.message_type),
    ref_msg_idx: reference && reference.length <= 256 ? reference : undefined,
    nudge: nudge && present({ from: person(nudge.from), to: person(nudge.to), action: text(nudge.action) }),
    mentions: group ? list(data.mentions, person) : undefined,
    attachments: list(data.attachments, attachment),
    ark_data: card(data.ark_data),
    msg_elements: elements(data.msg_elements, 0, data.message_type === 103),
  };
  if (!Object.values(details).some(value => value !== undefined)) return;
  // Retain the authenticated author's role even if a forwarded thread exceeds the budget.
  if (truncated) details.truncated = true;
  for (const key of ["msg_elements", "attachments", "mentions", "ark_data", "nudge"] as const) {
    if (encoder.encode(JSON.stringify(details)).length <= MAX_DETAILS_BYTES) break;
    details.truncated = true;
    const items = details[key];
    if (Array.isArray(items)) {
      while (items.length && encoder.encode(JSON.stringify(details)).length > MAX_DETAILS_BYTES) items.pop();
      if (items.length) break;
    }
    delete details[key];
  }
  return details;
}

export function messagePlaceholder(details: QQMessageDetails | undefined): string | undefined {
  if (!details) return;
  if (details.nudge) return "[戳一戳]";
  if (details.message_type === 103) return "[引用消息]";
  if (details.message_type === 102) return "[聊天记录]";
  if (details.ark_data) return "[分享卡片]";
  if (details.msg_elements) return "[组合消息]";
  const attachment = details.attachments?.[0];
  if (!attachment) return;
  const type = String(attachment.content_type ?? "");
  if (type === "voice" || type.startsWith("audio/")) return "[语音]";
  if (type.startsWith("video/")) return "[视频]";
  if (type.startsWith("image/")) return "[图片]";
  return "[文件]";
}

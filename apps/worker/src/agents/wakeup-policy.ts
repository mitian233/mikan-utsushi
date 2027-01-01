import type { QQMessageDetails } from "@mikan-utsushi/contracts";
import { DEFAULT_CHARACTER_CARD } from "../prompts";
import { mayInspectManagement } from "./group-admin";

type WakeupAction = "schedule_wakeup" | "cancel_wakeup" | "list_wakeups";
type Requester = { userId: string; admin: boolean; allowFollowup: boolean };

// An explicit request authorizes the action. The model resolves the time and topic.
function directRequest(raw: string, addressed: boolean, details: QQMessageDetails) {
  if (details.truncated || details.ref_msg_idx || details.message_type === 102 || details.message_type === 103) return;
  let text = raw.trim();
  for (const mention of details.mentions ?? []) {
    if (mention.is_you && typeof mention.member_openid === "string") text = text.replace("<@" + mention.member_openid + ">", "").trim();
  }
  const name = DEFAULT_CHARACTER_CARD.name;
  if (text.startsWith(name) && /^[\s,，、!！:：]/.test(text.slice(name.length))) {
    text = text.slice(name.length).replace(/^[\s,，、!！:：]+/, "");
  } else if (!addressed) return;

  text = text.replace(/\s+/g, "").replace(/^你/, "");
  if (/[“”「」『』"‘’]|https?:\/\/|如何|怎么|什么是|意思|查询|查看|有没有|已经|了吗|了没|如果|假如|转发|网页|(?:入群|加群)申请提醒/.test(text)) return;
  if (/^(?:能不能|可以|能否|能|可不可以)/.test(text) || /(?:可以|好|行)吗[?？]?$/.test(text)) {
    text = text.replace(/^(?:能不能|可以|能否|能|可不可以)/, "").replace(/[?？]$/, "").replace(/(?:可以|好|行)?吗$/, "");
  }
  if (/[?？吗]|(?:不要|不用|不需要|别)(?:再)?(?:设|提醒|叫|通知|取消|删|安排|创建)/.test(text)) return;
  return text.replace(/^(?:请|麻烦|帮我|帮忙|你|给我|记得|劳烦|[，,])+/, "");
}

const reminderVerb = /提醒|叫(?:我|大家|人)|通知|说一声|喊|问问|问一下|跟进|发(?:一条|个|消息)|唤醒/;

function scheduleRequest(text: string): boolean {
  const hasTime = /[今明后]天|[今明][早午晚夜]|周[一二三四五六日天末]|星期|每个?[天日周晚早隔月分时小]|[\d零一二两三四五六七八九十百半](?:[点时分秒年月日号天周]|个?小时|[:：]\d)/.test(text);
  if (!hasTime) return false;
  if (/^(?:设|定个|创建|新建|安排)/.test(text)) return /提醒|定时任务|闹钟|唤醒/.test(text);
  const verb = text.search(reminderVerb);
  if (verb < 0) return false;
  // Permit a time and direct address before the verb, not a third-party instruction or a report.
  const prefix = text.slice(0, verb).replace(/记得|麻烦|请|你|帮忙|帮我|给我|给大家|在群里|在本群|再来|再/g, "");
  return /^[\d零一二两三四五六七八九十百半，,:：./\-年月日号周末星期天每个隔今明后早晚夜点时分秒小钟刻过在于到凌晨中午上下]*$/.test(prefix);
}

function requestSource(sql: SqlStorage, turnId: number | string) {
  // Read the speaker's own text only, never embedded cards, history or other tool output.
  const row = sql.exec<{ user_id: string | null; text: string | null; reply_required: number; qq_details_json: string | null }>(
    `SELECT user_id,text,reply_required,qq_details_json FROM qq_messages
      WHERE turn_id=? AND direction='inbound' AND status='batched'
      AND EXISTS(SELECT 1 FROM qq_identity WHERE chat_kind='group') ORDER BY batch_position DESC LIMIT 1`, turnId,
  ).toArray()[0];
  if (!row?.user_id || sql.exec(`SELECT 1 FROM qq_messages WHERE turn_id=? AND direction='inbound' AND status='batched'
    AND (user_id IS NOT ? OR json_extract(qq_details_json,'$.author.bot')=1) LIMIT 1`, turnId, row.user_id).toArray().length) return;
  const text = row.text && row.text.length <= 1024
    ? directRequest(row.text, row.reply_required === 1, row.qq_details_json ? JSON.parse(row.qq_details_json) : {})
    : undefined;
  return { userId: row.user_id, text };
}

function intervalCount(value: string): number {
  if (!value) return 1;
  if (value === "半") return 0.5;
  if (/^\d+$/.test(value)) return Number(value);
  const digits = value.replace("两", "二").replace(/[一二三四五六七八九]/g, n => String("零一二三四五六七八九".indexOf(n)));
  const tens = /^(\d?)十(\d?)$/.exec(digits);
  if (tens) return Number(tens[1] || 1) * 10 + Number(tens[2] || 0);
  return digits.length === 1 ? Number(digits) : NaN;
}

export function wakeupRepeatAllowed(sql: SqlStorage, turnId: number | string, repeat: string, intervalSeconds?: number): boolean {
  if (repeat === "once") return true;
  const text = requestSource(sql, turnId)?.text;
  if (!text || !scheduleRequest(text)) return false;
  // A recurring event in the subject ("明天提醒我参加每周例会") does not make the reminder recurring.
  const when = text.split(reminderVerb, 1)[0]!;
  if (repeat === "daily") return /每(?:天|日|晚|早|个早上|个晚上)/.test(when);
  if (repeat === "weekly") return /每(?:个)?(?:周|星期)/.test(when);
  if (repeat !== "interval") return false;
  const period = /每隔?([\d零一二两三四五六七八九十百半]*)个?(小时|分钟?|秒钟?|天|周)/.exec(when);
  if (!period || (!period[1] && (period[2] === "天" || period[2] === "周"))) return false;
  const unit: Record<string, number> = { 小时: 3600, 分钟: 60, 分: 60, 秒: 1, 秒钟: 1, 天: 86400, 周: 604800 };
  return intervalSeconds === undefined || intervalSeconds === intervalCount(period[1]!) * unit[period[2]!]!;
}

export function wakeupRequester(sql: SqlStorage, turnId: number | string, action: WakeupAction, requestedId?: number): Requester | undefined {
  const source = requestSource(sql, turnId);
  if (!source) return;
  const { userId, text } = source;
  const requester = { userId, admin: mayInspectManagement(sql, turnId, userId), allowFollowup: false };
  if (action === "list_wakeups") return requester;
  if (!text) return;
  if (action === "cancel_wakeup") {
    if (/了|没有|是否|方法|步骤/.test(text)) return;
    // Ignore dates and times in the subject, but never let a tool choose a different or ambiguous ID.
    const ids = text.replace(/\d+[:：]\d+|\d+(?:小时|[年月日点时分秒天周])/g, "").match(/\d+/g);
    if (ids && (ids.length !== 1 || (requestedId !== undefined && Number(ids[0]) !== requestedId))) return;
    const cancel = /^(?:取消|删除|撤销|移除|关闭|停止)|^(?:把|将).+(?:取消|删除|撤销|关掉)/.test(text);
    if (cancel && /提醒|任务|闹钟|唤醒|定时|(?:编号|#)\d/.test(text)) return requester;
    return;
  }
  if (!scheduleRequest(text)) return;
  requester.allowFollowup = /到时(?:候)?[，,]?你(?:可以)?(?:自己|自行)(?:决定是否|安排)(?:再提醒|后续跟进)/.test(text);
  return requester;
}

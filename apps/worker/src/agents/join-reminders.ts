import type { ModelMessage } from "@mikan-utsushi/model-provider";
import { SYSTEM_PROMPT } from "../prompts";
import { groupProactiveAllowed } from "./group-state";

export function remindersEnabled(sql: SqlStorage): boolean {
  return sql.exec("SELECT 1 FROM qq_group_state WHERE state_key='join_reminders_enabled' AND value_json='true'").toArray().length > 0;
}

export function canAnnounceJoin(sql: SqlStorage): boolean {
  return remindersEnabled(sql) && groupProactiveAllowed(sql) !== false;
}

// The model selects the action. Require matching intent in the speaker's own text as well.
function requestsReminderChange(message: string, enabled: boolean): boolean {
  const text = message.replace(/\s+/g, "");
  if (!/(入群|进群|加群|申请加入)/.test(text) || !/(申请|请求)/.test(text)) return false;
  if (!/(提醒|广播|通知|播报|提示|告诉|说一声)/.test(text)) return false;
  if (/[“”「」『』"‘’]|是否|怎么|如何|什么|有没有|开没开|关没关|现在是|已经|别人说|查看|查询/.test(text)) return false;
  if (/(如果|假如)(?!有人(?:申请|请求))/.test(text)) return false;
  if (/了[吗嘛没]|确认|检查/.test(text)) return false;
  if (/[?？吗]/.test(text) && !/帮(?:我|忙)/.test(text)) return false;
  if (/(不要|别|不用|没|没有|不想)(再)?(开|关|启用|取消)/.test(text)) return false;
  const turnOff = /关闭|关掉|关一下|关了|关吧|关上|禁用|取消|停止|停用|暂停|停掉|别再|不要|不再|不用|不需要|别.*(?:通知|提醒|播报|广播)/.test(text);
  // “申请提醒” alone is the name of the setting, not “请提醒”.
  const turnOn = /开启|打开|开通|启用|开一下|开起来|开吧|恢复|启动/.test(text)
    || /(?:就|(?<!申)请|记得|都要|(?<!不)需要|时)(?:在群里)?(?:提醒|通知|广播|告诉|播报|说一声)/.test(text);
  return enabled ? turnOn && !turnOff : turnOff && !turnOn;
}

// Called only after checking the QQ role on every message in this group batch.
export function setJoinReminders(sql: SqlStorage, turnId: string, enabled: boolean) {
  const text = sql.exec<{ text: string | null }>(`SELECT text FROM qq_messages WHERE turn_id=? AND direction='inbound'
    AND status='batched' ORDER BY batch_position DESC LIMIT 1`, turnId).toArray()[0]?.text ?? "";
  // Ignore instructions embedded in web pages, forwarded messages or a previous turn.
  if (!requestsReminderChange(text, enabled)) {
    return { error: "explicit_request_required", hint: "请群主或管理员明确说开启或关闭入群申请提醒。" };
  }
  // Store the requested value, never invert the previous value when a task is replayed.
  sql.exec(`INSERT INTO qq_group_state(state_key,value_json,updated_at,event_id) VALUES('join_reminders_enabled',?,?,?)
    ON CONFLICT(state_key) DO UPDATE SET value_json=excluded.value_json,updated_at=excluded.updated_at,event_id=excluded.event_id
    WHERE qq_group_state.event_id<>excluded.event_id`, JSON.stringify(enabled), Date.now(), `turn:${turnId}`);
  return { join_reminders_enabled: remindersEnabled(sql), paused_by_qq: groupProactiveAllowed(sql) === false };
}

export function joinReminder(sql: SqlStorage, turnId: number | string) {
  return sql.exec<{ auto_approved: number }>("SELECT auto_approved FROM qq_join_reminder_turns WHERE turn_id=?", turnId).toArray()[0];
}

export function reminderMessages(sql: SqlStorage, autoApproved: boolean): ModelMessage[] {
  const recent = sql.exec<{ n: number }>(`SELECT COUNT(*) n FROM qq_messages m JOIN qq_join_reminder_turns j ON j.turn_id=m.turn_id
    WHERE m.status='visible' AND m.direction='outbound' AND m.created_at>=?`, Date.now() - 600_000).toArray()[0]!.n;
  return [
    { role: "system", content: SYSTEM_PROMPT },
    { role: "user", content: [
      "【群内通知任务】本群收到一条新的入群申请。请自行判断是否需要在群里提醒管理员，并自行措辞。",
      autoApproved ? "QQ 已自动批准，无需请管理员再次审批。" : "尚未确认审批结果，不要声称已通过或拒绝。",
      `最近十分钟已发出 ${recent} 条申请提醒。避免连续打扰，不提及或猜测任何申请人资料。`,
      "如需提醒只用 send_message 发一条简短消息，否则单独调用 finish_turn 保持安静。不处理审批。",
    ].join("\n") },
  ];
}

import { env, evictDurableObject, reset, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { afterEach, expect, it, vi } from "vitest";
import { OpenAICompatibleClient } from "@mikan-utsushi/model-provider";
import { QQBotClient } from "@mikan-utsushi/qqbot";
import { GroupChatAgent } from "../../src/agents/group-chat-agent";
import { fixtureCall, fixtureCompletion, fixtureConfig, fixtureMessage } from "./runtime-fixtures";

afterEach(async () => {
  await reset();
  vi.restoreAllMocks();
});

it("executes a persisted SDK alarm after eviction without an incoming QQ message", async () => {
  const ns = env.GROUP_CHAT_AGENT as DurableObjectNamespace;
  const group = ns.get(ns.idFromName("qq:group:fixture"));
  const proto = GroupChatAgent.prototype as unknown as { getRuntimeConfig(): typeof fixtureConfig };
  vi.spyOn(proto, "getRuntimeConfig").mockReturnValue(fixtureConfig);
  const model = vi.spyOn(OpenAICompatibleClient.prototype, "complete")
    .mockResolvedValueOnce(fixtureCompletion([fixtureCall("schedule_wakeup", { delay_seconds: 1, trigger: "关窗" })]))
    .mockResolvedValueOnce(fixtureCompletion([fixtureCall("finish_turn", {})]))
    .mockResolvedValue(fixtureCompletion([fixtureCall("send_message", { content: "下雨前记得关窗。" })]));
  const send = vi.spyOn(QQBotClient.prototype, "sendText").mockResolvedValue({ outcome: "sent" });
  const at = await runInDurableObject(group, async instance => {
    const agent = instance as GroupChatAgent;
    await agent.receiveMessage({ ...fixtureMessage("提醒"), text: "一秒后提醒大家关窗", requiresReply: true });
    await agent.flushPending();
    await agent.runTurn({ turnId: "1" });
    return (await agent.listSchedules()).find(s => s.callback === "wakeScheduled")!.time * 1000;
  });
  expect(send).not.toHaveBeenCalled();
  await evictDurableObject(group);
  await new Promise(resolve => setTimeout(resolve, Math.max(0, at - Date.now() + 50)));
  // The Workers pool may already have delivered the alarm naturally. If not,
  // dispatch via the platform helper, never by calling the app's callback.
  await vi.waitFor(async () => {
    if (!send.mock.calls.length) await runDurableObjectAlarm(group);
    expect(send).toHaveBeenCalledTimes(1);
  }, { timeout: 4000 });
  expect(model).toHaveBeenCalledTimes(3);
  expect(send.mock.calls[0]![0]).toEqual({ scope: "group", targetId: "fixture", sequence: 1 });
  await runInDurableObject(group, async (instance, state) => {
    await (instance as GroupChatAgent).runTurn({ turnId: "2" });
    expect(state.storage.sql.exec("SELECT * FROM qq_wakeups").toArray()).toEqual([]);
    expect(state.storage.sql.exec("SELECT * FROM qq_wakeup_turns").toArray()).toEqual([]);
  });
  expect(send).toHaveBeenCalledTimes(1);
}, 12_000);

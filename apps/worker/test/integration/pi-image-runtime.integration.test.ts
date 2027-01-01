import { env, reset, runInDurableObject } from "cloudflare:test";
import { afterEach, expect, it } from "vitest";
import { ModelProviderAbortError, ModelProviderError, type ChatCompletionResult } from "@mikan-utsushi/model-provider";
import { buildContextSnapshot } from "../../src/agents/context";
import { PiRuntime } from "../../src/agents/pi-runtime";
import { MemoryToolRuntime } from "../../src/agents/tool-runtime";
import { seedAttempt, fixtureCall, fixtureCompletion } from "./runtime-fixtures";

afterEach(async () => { await reset(); });

const url = "https://multimedia.nt.qq.com.cn/download?appid=1&fileid=fixture&rkey=temporary&spec=1";
const finish = () => fixtureCompletion([fixtureCall("finish_turn", {})]);

async function run(answer: (request: number) => ChatCompletionResult) {
  const ns = env.GROUP_CHAT_AGENT;
  return runInDurableObject(ns.get(ns.idFromName("qq:group:fixture")), async (_instance, { storage }) => {
    const snapshot = buildContextSnapshot({
      runtimeConfig: { visionEnabled: true, contextMessageLimit: 30 },
      systemPrompt: "fixture", recentVisibleMessages: [],
      turnMessages: [{ id: "1", direction: "inbound", status: "batched", text: "question", images: [{url}] }],
    });
    const {attempt} = seedAttempt(storage, {snapshot});
    const requests: string[] = [];
    const host = await PiRuntime.open(storage, {
      model: "fixture", identity: {chatKind:"group",chatId:"fixture"}, debugEnabled: true,
      client: { complete: async input => {
        requests.push(JSON.stringify(input.messages));
        return answer(requests.length);
      } },
      runtime: new MemoryToolRuntime(storage.sql, {
        transactionSync: fn => storage.transactionSync(fn),
        qqClient: { sendText: async () => ({ outcome: "sent", messageId:"sent" }) },
      }),
    });
    const outcome = await host.runAttempt(attempt);
    await host.close();
    const debug = JSON.stringify(storage.sql.exec("SELECT payload_json FROM qq_turn_debug").toArray());
    const stored = storage.sql.exec<{ input_snapshot_json:string }>("SELECT input_snapshot_json FROM qq_attempts").one();
    return { requests, debug, stored: JSON.parse(stored.input_snapshot_json), termination: outcome.termination };
  });
}

it("keeps image parts through a lookup, redacts debug echoes and stops sending images after delivery", async () => {
  const {requests, debug, termination} = await run(n => {
    if (n === 1) return fixtureCompletion([fixtureCall("memory_search", {query: url})], url);
    if (n === 2) return fixtureCompletion([fixtureCall("send_message", {content:"answer"})]);
    return finish();
  });
  expect(termination).toBe("sent");
  expect(requests.map(x => x.includes("image_url"))).toEqual([true,true,false]);
  expect(debug).toContain("question");
  expect(debug).not.toMatch(/temporary|multimedia\.nt/);
});

it("falls back once on rejected media, retaining the question and suppressing the bad image across tools", async () => {
  const {requests, debug, stored, termination} = await run(n => {
    if (n === 1) throw new ModelProviderError("Model request failed with status 400: Failed to download image");
    if (n === 2) return fixtureCompletion([fixtureCall("memory_search", {query:"topic"})]);
    return finish();
  });
  expect(termination).toBe("silent");
  expect(stored).toMatchObject({ imagesUnavailable:true, currentImages:[] });
  expect(JSON.stringify(stored)).not.toContain("temporary");
  expect(requests.map(x => x.includes("image_url"))).toEqual([true,false,false]);
  for (const text of requests.slice(1)) {
    expect(text).toContain("question");
    expect(text).toMatch(/无法.*图|图.*无法/);
    expect(text).not.toContain("temporary");
  }
  expect(debug).not.toContain("temporary");
});

it.each([
  new ModelProviderError("Model request failed with status 429: image rate limited"),
  new ModelProviderError("Model request failed with status 400: invalid temperature"),
  new ModelProviderError("Model request failed with status 400: model vision-1 has invalid temperature"),
  new ModelProviderError("Model request failed with status 400: image download timed out"),
  new ModelProviderAbortError(),
  new DOMException("image timeout", "TimeoutError"),
])("does not replay an unrelated failure or cancellation (%s)", async error => {
  const {requests, termination} = await run(() => { throw error; });
  expect(requests).toHaveLength(1);
  expect(requests[0]).toContain("image_url");
  expect(termination).toBeUndefined();
});

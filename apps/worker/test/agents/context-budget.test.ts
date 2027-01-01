import { expect, it } from "vitest";
import { buildContextSnapshot, buildInitialModelMessages, type InitialModelMessagesInput } from "../../src/agents/context";
import { fitContext } from "../../src/agents/context-budget";

const input: InitialModelMessagesInput = {
  runtimeConfig: { visionEnabled: true, contextMessageLimit: 30 },
  systemPrompt: "system",
  exampleDialogue: [[{ role: "user", content: "example" }, { role: "assistant", content: "answer" }]],
  preloadedMemories: [{ scope: "user", content: "memory" }],
  recentVisibleMessages: [
    { id: "1", direction: "outbound", status: "visible", text: "old".repeat(5000) },
    { id: "2", direction: "inbound", status: "visible", text: "中".repeat(5000) + "\nold second line" },
    { id: "3", direction: "inbound", status: "visible", text: "recent\nsecond line" },
  ],
  turnMessages: [{ id: "4", direction: "inbound", status: "batched", text: "current", images: [{url:"https://example.test/img"}] }],
};

it("keeps whole recent messages, examples, references and the current image", () => {
  const snapshot = buildContextSnapshot(input);
  const fit = fitContext(snapshot, [], [], 4000);
  expect(fit.removed).toBe(2);
  expect(fit.messages).toEqual(buildInitialModelMessages({...input, recentVisibleMessages: input.recentVisibleMessages.slice(2)}));
  expect(fit.estimatedTokens).toBeLessThanOrEqual(3600);
  expect(fitContext(snapshot, [], [], 500000).messages).toEqual(buildInitialModelMessages(input));
});

it("rechecks tool results and definitions each round and never discards required input", () => {
  const snapshot = buildContextSnapshot(input);
  const tail = [{role:"assistant" as const, content:null, tool_calls:[{id:"1",type:"function" as const,function:{name:"read",arguments:"{}"}}]},
    {role:"tool" as const,tool_call_id:"1",content:"字".repeat(6000)}];
  const fit = fitContext(snapshot, tail, [], 4000);
  expect(fit.removed).toBe(3);
  expect(fit.messages).toEqual([...buildInitialModelMessages({...input, recentVisibleMessages: []}), ...tail]);
  expect(fit.estimatedTokens).toBeGreaterThan(4000);
  expect(fitContext(snapshot, [], [{type:"function", function:{name:"read",description:"字".repeat(6000),parameters:{}}}], 4000).removed).toBe(3);
  const legacy = buildInitialModelMessages(input);
  expect(fitContext(legacy, [], [], 10).messages).toEqual(legacy);
});

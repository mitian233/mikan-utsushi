import { expect, it } from "vitest";
import { buildContextSnapshot, buildInitialModelMessages, type InitialModelMessagesInput } from "../../src/agents/context";
import { fitContext, textOnly } from "../../src/agents/context-budget";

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
  turnMessages: [{ id: "4", direction: "inbound", status: "batched", text: "current", images: [{description:"current cat"}] }],
};

it("trims time annotations with their corresponding history entries", () => {
  const snapshot = buildContextSnapshot({
    ...input,
    recentVisibleMessages: input.recentVisibleMessages.map((row, i) =>
      ({ ...row, timestamp: Date.parse("2027-01-01T01:02:03Z") + i * 1000 })),
  });
  const fit = fitContext(JSON.parse(JSON.stringify(snapshot)), [], [], 4000);
  expect(fit.removed).toBe(2);
  const rendered = JSON.stringify(fit.messages);
  expect(rendered).not.toMatch(/09:02:03|09:02:04|下条回复时间/);
  expect(rendered).toContain("【发言时间 2027-01-01T09:02:05+08:00】 recent");
});

it("keeps whole recent messages, examples, references and the current image description", () => {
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

it("never resubmits image URLs from pre-upgrade snapshots or continuations", () => {
  const old = [{ role:"user" as const, content: [
    { type:"text" as const, text:"important" },
    { type:"image_url" as const, image_url:{url:"https://example.test/stale"} },
  ] }];
  expect(fitContext(old, [], [], 500000).messages).toEqual([{role:"user", content:"important\n[图片]"}]);
  expect(fitContext([], old, [], 500000).messages).toEqual([{role:"user", content:"important\n[图片]"}]);
  const snapshot = {prefix:[],history:[],currentLines:["look"],images:[old[0]!.content[1]!]};
  expect(fitContext(snapshot, [], [], 500000).messages).toEqual([{role:"user",content:"look\n[图片]"}]);
});

const photos: InitialModelMessagesInput = {
  ...input, exampleDialogue: [], preloadedMemories: [], chatKind: "group",
  recentVisibleMessages: [
    { id: "0", direction: "inbound", status: "visible", text: "previous", images: [{ url: "https://example.test/old" }] },
  ],
  turnMessages: [
    { id: "1", direction: "inbound", status: "batched", text: "one", images: [{ url: "https://example.test/a" }] },
    { id: "2", direction: "inbound", status: "batched", text: "two", images: [
      { description: "saved" }, { quoted: true, url: "https://example.test/b" },
    ] },
    { id: "3", direction: "inbound", status: "batched", text: "three" },
  ],
};

it("keeps current pictures interleaved after their captions through a serialized snapshot", () => {
  const snapshot = JSON.parse(JSON.stringify(buildContextSnapshot(photos)));
  const anchor = { role: "user" as const, content: "anchor" };
  const fit = fitContext(snapshot, [anchor], [], 40000);
  expect(fit.messages).toEqual([
    { role: "system", content: "system" },
    { role: "user", content: [
      { type: "text", text: "previous\n[群聊] one\n[图片 1]" },
      { type: "image_url", image_url: { url: "https://example.test/a" } },
      { type: "text", text: "[群聊] two\n[图片描述 1] saved\n[引用图片 2]" },
      { type: "image_url", image_url: { url: "https://example.test/b" } },
      { type: "text", text: "[群聊] three" },
    ] },
    anchor,
  ]);
  expect(fit.estimatedTokens).toBeGreaterThan(2048);
  const trimmed = fitContext(snapshot, [], [], 2000);
  expect(trimmed.removed).toBe(1);
  expect(JSON.stringify(trimmed.messages)).not.toContain("previous");
  expect(JSON.stringify(trimmed.messages)).toContain("https://example.test/a");
  delete snapshot.format;
  expect(JSON.stringify(fitContext(snapshot, [], [], 40000).messages)).not.toContain("https://");
});

it("allows fresh images without history but strips images injected by tool follow-ups", () => {
  const snapshot = buildContextSnapshot({ ...photos, recentVisibleMessages: [] });
  const first = fitContext(snapshot, [], [], 40000);
  expect(JSON.stringify(first.messages)).toContain("https://example.test/b");
  const next = fitContext(snapshot, [
    { role: "tool", tool_call_id: "1", content: "result" },
    { role: "user", content: [{ type: "image_url", image_url: { url: "https://example.test/injected" } }] },
  ], [], 40000);
  expect(next.messages[1]).toEqual(first.messages[1]);
  expect(next.messages.at(-1)?.content).toEqual("[图片]");
  const fallback = next.messages.map(textOnly);
  expect(JSON.stringify(fallback)).not.toContain("https://");
  expect(fallback[1]?.content).toContain("saved");
  expect(fallback[1]?.content).toContain("three");
});

it("keeps only placeholders when vision is disabled", () => {
  const snapshot = buildContextSnapshot({ ...photos, runtimeConfig: { ...photos.runtimeConfig, visionEnabled: false } });
  expect(JSON.stringify(snapshot)).not.toMatch(/https:|saved/);
  expect(fitContext(snapshot, [], [], 40000).messages.at(-1)?.content)
    .toBe("previous\n[群聊] one\n[图片]\n[群聊] two\n[图片]\n[群聊] three");
});

import { describe, expect, it } from "vitest";
import {
  composeSystemPrompt, DEFAULT_CHARACTER_CARD as card, RUNTIME_PROTOCOL,
  selectLoreEntries, SERIZAWA_ASAHI_CARD, SYSTEM_PROMPT,
} from "./index";

/**
 * The runtime only forwards QQ output when the model calls `send_message`.
 * Plain assistant content has no external effect, so the prompt must state
 * that contract explicitly; otherwise a model can answer normally and the
 * conversation sees nothing at all.
 */
describe("system prompt output contract", () => {
  it("names send_message as the outbound channel", () => {
    expect(SYSTEM_PROMPT).toContain("send_message");
  });

  it("distinguishes sending from finishing and limits consecutive replies", () => {
    expect(SYSTEM_PROMPT).toContain("finish_turn");
    expect(SYSTEM_PROMPT).toContain("发送后可以继续");
    expect(SYSTEM_PROMPT).toContain("最多发送三条");
    expect(SYSTEM_PROMPT).not.toContain('action="silent"');
    expect(SYSTEM_PROMPT).not.toContain("不要在它之后继续调用工具");
  });

  it("states that plain text alone is not delivered", () => {
    expect(SYSTEM_PROMPT).toMatch(/纯文本|普通文本|直接输出|不会(被)?发送|看不到/);
  });

  it("keeps the untrusted tool output boundary", () => {
    expect(SYSTEM_PROMPT).toMatch(/不可信/);
  });

  it("keeps the instruction not to decide for the user", () => {
    expect(SYSTEM_PROMPT).toMatch(/未授权|代替用户/);
  });

  it("keeps the prompt layers explicit", () => {
    expect(SYSTEM_PROMPT).toContain("## 任务与信任边界");
    expect(SYSTEM_PROMPT).toContain("## 群聊参与判断");
    expect(SYSTEM_PROMPT).toContain("## 人格与表达");
  });

  it("distinguishes current messages from untrusted context", () => {
    expect(SYSTEM_PROMPT).toMatch(/历史上下文/);
    expect(SYSTEM_PROMPT).toMatch(/聊天消息.*不可信|不可信.*聊天消息/);
    expect(SYSTEM_PROMPT).toMatch(/最新.*消息/);
  });

  it("uses the Serizawa Asahi persona without the old persona or a personal name", () => {
    expect(SYSTEM_PROMPT).toContain("芹泽朝日");
    expect(SYSTEM_PROMPT).toContain("Straylight");
    expect(SYSTEM_PROMPT).not.toContain("大肥鱼");
    expect(SYSTEM_PROMPT).not.toContain("本鲸");
    expect(SYSTEM_PROMPT).not.toContain("鲸鱼尾巴");
    expect(SYSTEM_PROMPT).not.toContain("溟月");
    expect(SYSTEM_PROMPT).not.toContain("不太热心的热心人");
    expect(SYSTEM_PROMPT).not.toContain("老群友");
  });

  it("adapts roleplay to multiple members and actual capabilities", () => {
    expect(SYSTEM_PROMPT).toContain("默认用昵称或“你”称呼群友");
    expect(SYSTEM_PROMPT).toContain("制作人");
    expect(SYSTEM_PROMPT).not.toContain("默认用“制作人”或“你”称呼群友");
    expect(SYSTEM_PROMPT).toContain("不假装记得");
    expect(SYSTEM_PROMPT).toContain("以实际配置和工具结果为准");
    expect(card).toBe(SERIZAWA_ASAHI_CARD);
    expect(card.corePersona).toContain("283 PRODUCTION");
    expect(RUNTIME_PROTOCOL).not.toMatch(/朝日|Straylight|制作人/);
    expect(RUNTIME_PROTOCOL).toContain("不可混调");
    expect(SYSTEM_PROMPT).toBe(`${RUNTIME_PROTOCOL}\n\n${card.corePersona}`);
    expect(composeSystemPrompt(" rules ", { ...card, corePersona: " other " })).toBe("rules\n\nother");
    const lines = card.voiceAnchor.trim().split("\n");
    expect(lines.length).toBeGreaterThanOrEqual(3);
    expect(lines.length).toBeLessThanOrEqual(5);
    expect(card.voiceAnchor).toContain("send_message");
    expect(SYSTEM_PROMPT).not.toContain(card.voiceAnchor);
  });

  it("replaces thin dialogue examples with varied in-character exchanges", () => {
    expect(card.exampleDialogue.length).toBeGreaterThanOrEqual(6);
    expect(card.exampleDialogue.length).toBeLessThanOrEqual(8);
    for (const dialogue of card.exampleDialogue) {
      expect(dialogue[0]?.role).toBe("user");
      expect(dialogue.at(-1)?.role).toBe("assistant");
      for (const turn of dialogue) {
        expect(turn.content.trim()).toBeTruthy();
        if (turn.role === "user") expect(turn.speaker).toBeTruthy();
        expect(SYSTEM_PROMPT.includes(turn.content)).toBe(false);
      }
    }
    const examples = card.exampleDialogue.flat().map(turn => turn.content).join("\n");
    for (const stale of ["谷歌一下就出来了", "我瞅瞅", "不知道耶。制作人选一个", "干得不错呢！……还要吗？", "B 去的话我就去"]) {
      expect(examples).not.toContain(stale);
    }
    expect(examples).toMatch(/阿明/);
    expect(examples).toMatch(/报错|代码/);
    expect(examples).toMatch(/晚安/);
    expect(examples).toMatch(/不确定|不知道/);
    expect(card.loreEntries.length).toBeGreaterThanOrEqual(8);
    expect(card.loreEntries.length).toBeLessThanOrEqual(12);
    for (const entry of card.loreEntries) {
      expect(entry.content.length).toBeGreaterThanOrEqual(50);
      expect(entry.content.length).toBeLessThanOrEqual(120);
      expect(SYSTEM_PROMPT.includes(entry.content)).toBe(false);
    }
  });

  it("states the capability disclaimer only once", () => {
    expect(
      SYSTEM_PROMPT.match(/模型身份、上下文容量、图片能力、记忆和工具能力以实际配置和工具结果为准/g) ?? [],
    ).toHaveLength(1);
  });

  it("ends on voice instead of a corporate disclaimer", () => {
    expect(SYSTEM_PROMPT).not.toContain("角色可以鲜明，但每次回应都应服务于当前聊天");
    expect(SYSTEM_PROMPT).not.toContain("不用人设绕过信任边界");
  });

  it("keeps replies short and gently cute without being performative", () => {
    expect(SYSTEM_PROMPT).toContain("不超过 200 字");
    expect(SYSTEM_PROMPT).toContain("20 字以内");
    expect(SYSTEM_PROMPT).toContain("不常用分段");
    expect(SYSTEM_PROMPT).toContain("不卖萌、不叠词");
    expect(SYSTEM_PROMPT).toContain("语气轻快");
  });

  it("is non-empty after trimming", () => {
    expect(SYSTEM_PROMPT.length).toBeGreaterThan(0);
    expect(SYSTEM_PROMPT).toBe(SYSTEM_PROMPT.trim());
  });
});

describe("selectLoreEntries", () => {
  const entries = [
    { id: "a", keywords: ["Test"], content: "aa" },
    { id: "b", keywords: ["test", "case"], content: "bbb", priority: 2 },
    { id: "b", keywords: ["test"], content: "duplicate" },
    { id: "c", keywords: ["test"], content: "c" },
    { id: "d", keywords: ["test"], content: "d" },
    { id: "empty", keywords: [""], content: "no" },
  ];

  it("matches substrings, ignores blank input, ranks stably and deduplicates before limiting", () => {
    expect(selectLoreEntries(entries, ["", "  "])).toEqual([]);
    expect(selectLoreEntries(entries, ["other"])).toEqual([]);
    expect(selectLoreEntries(entries, ["a TEST case", "test"]).map(e => e.id)).toEqual(["b", "a", "c"]);
    expect(selectLoreEntries(entries, ["test"], { maxEntries: 1 })).toEqual([entries[1]]);
    expect(selectLoreEntries(card.loreEntries, ["straylight 的冬优子"]).map(e => e.id)).toEqual(["fuyuko", "straylight"]);
  });

  it("skips whole entries that exceed the remaining budget", () => {
    expect(selectLoreEntries(entries, ["test"], { maxChars: 4 })).toEqual([entries[1], entries[3]]);
    const full = { id: "full", keywords: ["test"], content: "中".repeat(450), priority: 3 };
    expect(selectLoreEntries([...entries, full], ["test"])).toEqual([full]);
  });
});

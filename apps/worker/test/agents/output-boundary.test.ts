import { describe, expect, it } from "vitest";
import { FINISH_TURN_TOOL_DEFINITION, SEND_MESSAGE_TOOL_DEFINITION } from "../../src/agents/tool-runtime";
import { ORDINARY_TEXT_CONTINUATION } from "../../src/agents/pi-runtime";

describe("output boundary prompts", () => {
  it("describes send_message in concise Chinese without changing its schema", () => {
    expect(SEND_MESSAGE_TOOL_DEFINITION.function.name).toBe("send_message");
    expect(SEND_MESSAGE_TOOL_DEFINITION.function.description).toMatch(/发送/);
    expect(SEND_MESSAGE_TOOL_DEFINITION.function.description).not.toMatch(/Send one plain-text/);
    expect(SEND_MESSAGE_TOOL_DEFINITION.function.parameters).toEqual({
      type: "object",
      additionalProperties: false,
      required: ["content"],
      properties: {
        content: {
          type: "string", minLength: 1, maxLength: 200,
          description: expect.stringMatching(/自然口语.*消化工具结果.*不要照搬报告、清单或客服腔/),
        },
      },
    });
  });

  it("describes finish_turn in concise Chinese without changing its schema", () => {
    expect(FINISH_TURN_TOOL_DEFINITION.function.name).toBe("finish_turn");
    expect(FINISH_TURN_TOOL_DEFINITION.function.description).toMatch(/结束/);
    expect(FINISH_TURN_TOOL_DEFINITION.function.description).not.toMatch(/End the current turn/);
    expect(FINISH_TURN_TOOL_DEFINITION.function.parameters).toEqual({
      type: "object",
      additionalProperties: false,
      properties: {},
    });
  });

  it("keeps the continuation contract in Chinese", () => {
    expect(ORDINARY_TEXT_CONTINUATION).toContain("send_message({content})");
    expect(ORDINARY_TEXT_CONTINUATION).toContain("finish_turn({})");
    expect(ORDINARY_TEXT_CONTINUATION).toMatch(/没有发送|未发送/);
    expect(ORDINARY_TEXT_CONTINUATION).toContain("不要重复");
    expect(ORDINARY_TEXT_CONTINUATION).not.toMatch(/Your ordinary assistant text/);
  });
});

import type { ChatCompletionResult, PiCompletionClient } from "@mikan-utsushi/model-provider";
import { describe, expect, it, vi } from "vitest";
import { describeImage } from "../../src/agents/describe-image";

const url = "https://images.example.test/file?signature=temporary";
const reply = (content: string | null): ChatCompletionResult => ({
  message: { role: "assistant", content, toolCalls: [] },
});

describe("describeImage", () => {
  it("sends only the image and an isolated description instruction with the caller's signal", async () => {
    const signal = new AbortController().signal;
    const complete = vi.fn<PiCompletionClient["complete"]>(async () => reply("  两只猫。  "));
    expect(await describeImage({ complete }, url, signal)).toBe("两只猫。");
    expect(complete).toHaveBeenCalledExactlyOnceWith({
      messages: [
        { role: "system", content: expect.stringMatching(/中文.*客观.*报错原文.*错误码.*位置/) },
        { role: "user", content: [{ type: "image_url", image_url: { url } }] },
      ],
      tools: [],
    }, signal);
  });

  it("removes image links and credential values before returning a description", async () => {
    const complete = async () => reply(
      `两只猫。 ${url} https://other.example.test/f.png\nAuthorization: Bearer fixture-auth\nLLM_API_KEY=fixture-key\n密码：fixture-pass\nsk-fakefixture123456789`,
    );
    const result = await describeImage({ complete }, url, new AbortController().signal);
    expect(result).toContain("两只猫。");
    expect(result).not.toMatch(/https|temporary|fixture|sk-/i);
  });

  it("bounds long descriptions without splitting surrogate pairs", async () => {
    const complete = async () => reply("猫" + "🐈".repeat(900));
    expect(await describeImage({ complete }, url, new AbortController().signal)).toBe("猫" + "🐈".repeat(799));
  });

  it.each([null, "  ", url])("discards empty or link-only descriptions", async content => {
    const complete = async () => reply(content);
    expect(await describeImage({ complete }, url, new AbortController().signal)).toBeNull();
  });

  it("discards tool calls even with accompanying text", async () => {
    const response = reply("猫");
    response.message.toolCalls.push({ id: "1", type: "function", function: { name: "send_message", arguments: "{}" } });
    expect(await describeImage({ complete: async () => response }, url, new AbortController().signal)).toBeNull();
  });

  it("discards malformed responses and provider failures", async () => {
    const signal = new AbortController().signal;
    const malformed = { message: { content: "猫" } } as ChatCompletionResult;
    expect(await describeImage({ complete: async () => malformed }, url, signal)).toBeNull();
    expect(await describeImage({ complete: async () => { throw new Error("failed"); } }, url, signal)).toBeNull();
  });

  it("skips cancelled requests and ignores results returned after cancellation", async () => {
    const controller = new AbortController();
    const complete = vi.fn(async () => {
      controller.abort();
      return reply("猫");
    });
    expect(await describeImage({ complete }, url, controller.signal)).toBeNull();
    expect(await describeImage({ complete }, url, controller.signal)).toBeNull();
    expect(complete).toHaveBeenCalledTimes(1);
  });
});

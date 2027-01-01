import { describe, expect, it, vi } from "vitest";
import {
  OpenAICompatibleClient,
  type ModelMessage,
  type ModelToolDefinition,
} from "../src/openai-compatible";

const messages: ModelMessage[] = [
  { role: "system", content: "You are concise." },
  { role: "user", content: "What is the weather?" },
];

const tools: ModelToolDefinition[] = [
  {
    type: "function",
    function: {
      name: "get_weather",
      description: "Get weather for a city.",
      parameters: {
        type: "object",
        properties: { city: { type: "string" } },
        required: ["city"],
      },
    },
  },
];

function completionResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function assistantResponse(overrides: Record<string, unknown> = {}) {
  return {
    id: "completion-1",
    object: "chat.completion",
    choices: [
      {
        index: 0,
        message: { role: "assistant", content: "The weather is sunny.", ...overrides },
        finish_reason: "stop",
      },
    ],
    usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
  };
}

describe("OpenAICompatibleClient", () => {
  it("binds the Workers global fetch on the direct-fetch path", async () => {
    const runtimeFetch = function (this: unknown, _input: RequestInfo | URL, _init?: RequestInit): Promise<Response> {
      if (this !== globalThis) throw new TypeError("Illegal invocation");
      return Promise.resolve(completionResponse(assistantResponse()));
    };
    vi.stubGlobal("fetch", runtimeFetch);
    try {
      const client = new OpenAICompatibleClient({
        url: "https://gateway.example/custom/chat",
        apiKey: "secret",
        model: "compatible-model",
      });

      await expect(client.complete({ messages, tools }, new AbortController().signal))
        .resolves.toMatchObject({ message: { content: "The weather is sunny." } });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("forwards optional sampling parameters on the direct-fetch path", async () => {
    let request: Request | undefined;
    const client = new OpenAICompatibleClient({
      url: "https://gateway.example/custom/chat",
      apiKey: "secret",
      model: "compatible-model",
      temperature: 0,
      topP: 0.9,
      frequencyPenalty: -0.5,
      presencePenalty: 0.25,
      fetchFn: async (input, init) => {
        request = new Request(input, init);
        return completionResponse(assistantResponse());
      },
    });

    await client.complete({ messages, tools }, new AbortController().signal);
    expect(await request?.json()).toEqual({
      model: "compatible-model",
      messages,
      tools,
      temperature: 0,
      top_p: 0.9,
      frequency_penalty: -0.5,
      presence_penalty: 0.25,
    });
  });

  it("forwards only explicitly defined sampling parameters and leaves the default body unchanged", async () => {
    let explicitBody: unknown;
    const explicitClient = new OpenAICompatibleClient({
      url: "https://gateway.example/custom/chat",
      apiKey: "secret",
      model: "compatible-model",
      temperature: 0.7,
      fetchFn: async (input, init) => {
        explicitBody = await new Request(input, init).json();
        return completionResponse(assistantResponse());
      },
    });
    await explicitClient.complete({ messages, tools }, new AbortController().signal);
    expect(explicitBody).toEqual({
      model: "compatible-model",
      messages,
      tools,
      temperature: 0.7,
    });

    let defaultBody: unknown;
    const defaultClient = new OpenAICompatibleClient({
      url: "https://gateway.example/custom/chat",
      apiKey: "secret",
      model: "compatible-model",
      fetchFn: async (input, init) => {
        defaultBody = await new Request(input, init).json();
        return completionResponse(assistantResponse());
      },
    });
    await defaultClient.complete({ messages, tools }, new AbortController().signal);
    expect(defaultBody).toEqual({ model: "compatible-model", messages, tools });
  });

  it("forwards optional sampling parameters on the standard SDK path", async () => {
    let request: Request | undefined;
    const client = new OpenAICompatibleClient({
      url: "https://gateway.example/v1/chat/completions",
      apiKey: "secret",
      model: "compatible-model",
      topP: 0.8,
      presencePenalty: 1,
      fetchFn: async (input, init) => {
        request = new Request(input, init);
        return completionResponse(assistantResponse());
      },
    });

    await client.complete({ messages, tools }, new AbortController().signal);
    expect(await request?.json()).toEqual({
      model: "compatible-model",
      messages,
      tools,
      top_p: 0.8,
      presence_penalty: 1,
    });
  });

  it("sends the exact configured URL, auth, body, and maps assistant content and usage", async () => {
    let request: Request | undefined;
    const fetchFn = async (input: RequestInfo | URL, init?: RequestInit) => {
      request = new Request(input, init);
      return completionResponse(assistantResponse());
    };
    const client = new OpenAICompatibleClient({
      url: "https://gateway.example/custom/chat",
      apiKey: "secret",
      model: "compatible-model",
      fetchFn,
    });

    await expect(client.complete({ messages, tools }, new AbortController().signal)).resolves.toEqual({
      message: {
        role: "assistant",
        content: "The weather is sunny.",
        toolCalls: [],
      },
      usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
    });
    expect(request?.url).toBe("https://gateway.example/custom/chat");
    expect(request?.method).toBe("POST");
    expect(request?.headers.get("authorization")).toBe("Bearer secret");
    expect(request?.headers.get("content-type")).toBe("application/json");
    expect(await request?.json()).toEqual({
      model: "compatible-model",
      messages,
      tools,
    });
  });

  it("maps multiple tool calls without changing their arguments", async () => {
    const client = new OpenAICompatibleClient({
      url: "https://gateway.example/custom/chat",
      apiKey: "secret",
      model: "compatible-model",
      fetchFn: async () =>
        completionResponse(
          assistantResponse({
            content: null,
            tool_calls: [
              {
                id: "call-1",
                type: "function",
                function: { name: "get_weather", arguments: '{"city":"Tokyo"}' },
              },
              {
                id: "call-2",
                type: "function",
                function: { name: "get_weather", arguments: '{"city":"Osaka"}' },
              },
            ],
          }),
        ),
    });

    await expect(client.complete({ messages, tools }, new AbortController().signal)).resolves.toMatchObject({
      message: {
        role: "assistant",
        content: null,
        toolCalls: [
          {
            id: "call-1",
            type: "function",
            function: { name: "get_weather", arguments: '{"city":"Tokyo"}' },
          },
          {
            id: "call-2",
            type: "function",
            function: { name: "get_weather", arguments: '{"city":"Osaka"}' },
          },
        ],
      },
    });
  });

  it("rejects malformed tool arguments as a validation error", async () => {
    const client = new OpenAICompatibleClient({
      url: "https://gateway.example/custom/chat",
      apiKey: "secret",
      model: "compatible-model",
      fetchFn: async () =>
        completionResponse(
          assistantResponse({
            content: null,
            tool_calls: [
              {
                id: "call-1",
                type: "function",
                function: { name: "get_weather", arguments: "not-json" },
              },
            ],
          }),
        ),
    });

    await expect(client.complete({ messages, tools }, new AbortController().signal)).rejects.toThrow(
      /tool call arguments/i,
    );
  });

  it("includes the complete raw provider error body for non-2xx responses", async () => {
    const providerError = { unexpected_code: "E_TOOL_SCHEMA", details: { reason: "tools are not supported" } };
    const client = new OpenAICompatibleClient({
      url: "https://gateway.example/custom/chat",
      apiKey: "secret",
      model: "compatible-model",
      fetchFn: async () => completionResponse(providerError, 400),
    });

    await expect(client.complete({ messages, tools }, new AbortController().signal)).rejects.toThrow(
      `Model request failed with status 400: ${JSON.stringify(providerError)}`,
    );
  });

  it("rejects an invalid completion response shape", async () => {
    const client = new OpenAICompatibleClient({
      url: "https://gateway.example/custom/chat",
      apiKey: "secret",
      model: "compatible-model",
      fetchFn: async () => completionResponse({ choices: [] }),
    });

    await expect(client.complete({ messages, tools }, new AbortController().signal)).rejects.toThrow(
      /completion response/i,
    );
  });

  it("propagates the caller abort signal", async () => {
    let observedSignal: AbortSignal | undefined;
    const fetchFn = (_input: RequestInfo | URL, init?: RequestInit) => {
      observedSignal = init?.signal as AbortSignal;
      return new Promise<Response>((_resolve, reject) => {
        observedSignal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), {
          once: true,
        });
      });
    };
    const client = new OpenAICompatibleClient({
      url: "https://gateway.example/custom/chat",
      apiKey: "secret",
      model: "compatible-model",
      fetchFn,
    });
    const controller = new AbortController();
    const pending = client.complete({ messages, tools }, controller.signal);
    controller.abort();

    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(observedSignal).toBe(controller.signal);
  });

  it("normalizes an abort raised while reading the direct-fetch response body", async () => {
    const abortedResponse = new Response();
    Object.defineProperty(abortedResponse, "json", {
      value: async () => {
        throw new DOMException("Aborted", "AbortError");
      },
    });
    const client = new OpenAICompatibleClient({
      url: "https://gateway.example/custom/chat",
      apiKey: "secret",
      model: "compatible-model",
      fetchFn: async () => abortedResponse,
    });

    await expect(client.complete({ messages, tools }, new AbortController().signal)).rejects.toMatchObject({
      name: "AbortError",
    });
  });

  it("uses the SDK-compatible path only when it preserves the standard endpoint URL", async () => {
    let request: Request | undefined;
    const client = new OpenAICompatibleClient({
      url: "https://gateway.example/v1/chat/completions",
      apiKey: "secret",
      model: "compatible-model",
      fetchFn: async (input, init) => {
        request = new Request(input, init);
        return completionResponse(assistantResponse());
      },
    });

    await client.complete({ messages, tools }, new AbortController().signal);
    expect(request?.url).toBe("https://gateway.example/v1/chat/completions");
    expect(request?.headers.get("authorization")).toBe("Bearer secret");
    expect(await request?.json()).toEqual({
      model: "compatible-model",
      messages,
      tools,
    });
  });

  it("normalizes the SDK APIUserAbortError to the adapter abort contract", async () => {
    const client = new OpenAICompatibleClient({
      url: "https://gateway.example/v1/chat/completions",
      apiKey: "secret",
      model: "compatible-model",
      fetchFn: async () => completionResponse(assistantResponse()),
    });
    const controller = new AbortController();
    controller.abort();

    await expect(client.complete({ messages, tools }, controller.signal)).rejects.toMatchObject({
      name: "AbortError",
    });
  });

  it("maps standard SDK provider error details without retrying", async () => {
    let calls = 0;
    const client = new OpenAICompatibleClient({
      url: "https://gateway.example/v1/chat/completions",
      apiKey: "secret",
      model: "compatible-model",
      fetchFn: async () => {
        calls += 1;
        return completionResponse({ error: { message: "model does not support tools" } }, 400);
      },
    });

    await expect(client.complete({ messages, tools }, new AbortController().signal)).rejects.toThrow(
      `Model request failed with status 400: ${JSON.stringify({ message: "model does not support tools" })}`,
    );
    expect(calls).toBe(1);
  });

  it("validates invalid standard SDK response shapes", async () => {
    const client = new OpenAICompatibleClient({
      url: "https://gateway.example/v1/chat/completions",
      apiKey: "secret",
      model: "compatible-model",
      fetchFn: async () => completionResponse({ choices: [] }),
    });

    await expect(client.complete({ messages, tools }, new AbortController().signal)).rejects.toThrow(
      /completion response/i,
    );
  });

  it("validates malformed tool arguments returned by the standard SDK path", async () => {
    const client = new OpenAICompatibleClient({
      url: "https://gateway.example/v1/chat/completions",
      apiKey: "secret",
      model: "compatible-model",
      fetchFn: async () =>
        completionResponse(
          assistantResponse({
            content: null,
            tool_calls: [
              {
                id: "call-1",
                type: "function",
                function: { name: "get_weather", arguments: "not-json" },
              },
            ],
          }),
        ),
    });

    await expect(client.complete({ messages, tools }, new AbortController().signal)).rejects.toThrow(
      /tool call arguments/i,
    );
  });

  it("uses direct fetch when SDK URL reconstruction would change the configured endpoint", async () => {
    let requestedUrl: RequestInfo | URL | undefined;
    const configuredUrl = "https://user:pass@gateway.example/v1/chat/completions";
    const client = new OpenAICompatibleClient({
      url: configuredUrl,
      apiKey: "secret",
      model: "compatible-model",
      fetchFn: async (input, init) => {
        requestedUrl = input;
        void init;
        return completionResponse(assistantResponse());
      },
    });

    await client.complete({ messages, tools }, new AbortController().signal);
    expect(String(requestedUrl)).toBe(configuredUrl);
  });
});

it.each(["https://gateway.example/custom", "https://gateway.example/v1/chat/completions"])(
  "omits tools entirely for an isolated vision request at %s", async (url) => {
    let sent: unknown;
    const client = new OpenAICompatibleClient({
      url, apiKey: "fixture", model: "same-model",
      fetchFn: async (input, init) => {
        sent = await new Request(input, init).json();
        return completionResponse(assistantResponse());
      },
    });
    const image: ModelMessage = {role:"user",content:[{type:"image_url",image_url:{url:"https://example.test/img.jpg"}}]};
    await client.complete({messages:[image], tools:[]}, new AbortController().signal);
    expect(sent).toEqual({model:"same-model", messages:[image]});
  },
);

import type { StoryMcpConfig } from "./story-tools";

type EndpointFetch = (url: string | URL, init?: RequestInit) => Promise<Response>;
const MAX_RESPONSE_BYTES = 64 * 1024;

export function storyMcpFetch(config: StoryMcpConfig, turnSignal: AbortSignal, send: EndpointFetch = fetch): EndpointFetch {
  return async (url, init) => {
    if (new URL(url).href !== config.url) throw new Error("Unexpected Story MCP endpoint");
    const signal = init?.signal ? AbortSignal.any([turnSignal, init.signal]) : turnSignal;
    signal.throwIfAborted();
    const headers = new Headers(init?.headers);
    headers.set("Authorization", `Bearer ${config.token}`);
    const response = await send(url, { ...init, headers, signal, redirect: "manual" });
    const invalid = response.status >= 300 && response.status < 400 ||
      response.headers.get("content-type")?.toLowerCase().includes("text/event-stream") ||
      Number(response.headers.get("content-length")) > MAX_RESPONSE_BYTES;
    if (invalid) {
      await response.body?.cancel().catch(() => {});
      throw new Error("Unsupported Story MCP response");
    }
    if (!response.body) return response;
    return new Response(limitBody(response.body, signal), {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  };
}

function limitBody(body: ReadableStream<Uint8Array>, signal: AbortSignal): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  let bytes = 0;
  return new ReadableStream({
    async pull(controller) {
      try {
        signal.throwIfAborted();
        const part = await reader.read();
        if (part.done) {
          controller.close();
          return;
        }
        bytes += part.value.byteLength;
        if (bytes > MAX_RESPONSE_BYTES) throw new Error("Story MCP response too large");
        controller.enqueue(part.value);
      } catch (error) {
        controller.error(error);
        await reader.cancel().catch(() => {});
      }
    },
    cancel: () => reader.cancel(),
  });
}

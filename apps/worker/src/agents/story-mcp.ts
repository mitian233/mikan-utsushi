import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { storyMcpFetch } from "./story-mcp-fetch";
import type { StoryMcpConfig, StoryToolCaller } from "./story-tools";

export function createStoryMcpCaller(
  config: StoryMcpConfig,
  send?: Parameters<typeof storyMcpFetch>[2],
): StoryToolCaller {
  return async (name, args, signal) => {
    signal.throwIfAborted();
    const client = new Client({ name: "mikan-utsushi", version: "1" }, {
      versionNegotiation: { mode: "auto" },
    });
    const transport = new StreamableHTTPClientTransport(new URL(config.url), {
      fetch: storyMcpFetch(config, signal, send),
      onInsufficientScope: "throw",
      reconnectionOptions: {
        maxRetries: 0,
        initialReconnectionDelay: 0,
        maxReconnectionDelay: 0,
        reconnectionDelayGrowFactor: 1,
      },
    });
    try {
      await client.connect(transport, { signal });
      const { tools } = await client.listTools(undefined, { signal });
      if (!tools.some(tool => tool.name === name)) throw new Error("Story MCP tool unavailable");
      const result = await client.callTool({ name, arguments: args }, { signal });
      if (result.isError) throw new Error("Story MCP tool failed");
      return result.content.flatMap(item => item.type === "text" ? [item.text] : []).join("\n");
    } finally {
      await client.close();
    }
  };
}

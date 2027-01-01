import { env, reset, runInDurableObject } from "cloudflare:test";
import { afterEach, expect, it } from "vitest";
import type { PiCompletionClient } from "@mikan-utsushi/model-provider";
import type { GroupChatAgent } from "../../src/agents/group-chat-agent";
import type { RuntimeConfig } from "../../src/env";
import { fixtureCall, fixtureCompletion, fixtureConfig, fixtureMessage } from "./runtime-fixtures";

type TestAgent = Omit<GroupChatAgent, never> & {
  getRuntimeConfig(): RuntimeConfig;
  createModelClient(config: RuntimeConfig): PiCompletionClient;
};

afterEach(async () => { await reset(); });

it("omits over-budget history from model input without deleting stored messages", async () => {
  const ns = env.GROUP_CHAT_AGENT as DurableObjectNamespace;
  await runInDurableObject(ns.get(ns.idFromName("qq:group:fixture")), async (instance, state) => {
    const agent = instance as TestAgent;
    const sql = state.storage.sql;
    const inputs: string[] = [];
    agent.schedule = async () => ({ id: "controlled" } as never);
    agent.getRuntimeConfig = () => ({ ...fixtureConfig, contextTokenLimit: 40000 });
    agent.createModelClient = () => ({
      complete: async input => {
        inputs.push(JSON.stringify(input.messages));
        return fixtureCompletion([fixtureCall("finish_turn", {})]);
      },
    });

    const oversized = "超长历史".repeat(12500);
    sql.exec("INSERT INTO qq_turns(id,status,termination,created_at,settled_at) VALUES(1,'completed','silent',0,0)");
    for (const [position, text] of [oversized, "recent-history-marker"].entries()) {
      const eventId = `history-${position}`;
      sql.exec("INSERT INTO qq_events VALUES(?,?)", eventId, position);
      sql.exec(`INSERT INTO qq_messages(direction,event_id,turn_id,batch_position,status,text,created_at)
        VALUES('inbound',?,1,?,'visible',?,?)`, eventId, position, text, position);
    }
    await agent.receiveMessage(fixtureMessage("current-message-marker"));
    await agent.flushPending();
    await agent.runTurn({ turnId: "2" });

    expect(inputs).toHaveLength(1);
    expect(inputs[0]!.includes("recent-history-marker")).toBe(true);
    expect(inputs[0]!.includes("current-message-marker")).toBe(true);
    expect(sql.exec("SELECT count(*) AS n FROM qq_messages WHERE turn_id=1 AND status='visible'").one().n).toBe(2);
    expect(sql.exec("SELECT text FROM qq_messages WHERE event_id='history-0'").one().text === oversized).toBe(true);
    expect(inputs[0]!.includes("超长历史")).toBe(false);
  });
});

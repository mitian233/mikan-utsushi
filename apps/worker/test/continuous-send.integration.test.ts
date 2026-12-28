import { env, reset, runInDurableObject } from "cloudflare:test";
import { afterEach, expect, it } from "vitest";
import { PiRuntime } from "../src/agents/pi-runtime";
import { MemoryToolRuntime } from "../src/agents/tool-runtime";
import { seedAttempt, fixtureCall, fixtureCompletion } from "./runtime-fixtures";

afterEach(async () => { await reset(); });

it("sends, corrects ordinary text, continues working, sends again and explicitly finishes", async () => {
  const ns = env.GROUP_CHAT_AGENT as DurableObjectNamespace;
  await runInDurableObject(ns.get(ns.idFromName("qq:group:fixture")), async (_instance, state) => {
    const { attempt } = seedAttempt(state.storage, { maxRounds: 6, replyTo: "trigger" });
    const replies: Array<{ content: string; sequence?: number }> = [];
    let rounds = 0;
    const host = await PiRuntime.open(state.storage, {
      model: "fixture", identity: { chatKind: "group", chatId: "fixture" },
      client: { complete: async input => {
        rounds++;
        if (rounds === 1) return fixtureCompletion([fixtureCall("send_message", { content: "checking" })]);
        if (rounds === 2) return fixtureCompletion([], "not delivered directly");
        if (rounds === 3) {
          expect(JSON.stringify(input.messages)).toContain("finish_turn");
          return fixtureCompletion([fixtureCall("memory_write", { scope: "group", content: "stable fact" })]);
        }
        if (rounds === 4) return fixtureCompletion([fixtureCall("send_message", { content: "found it" }, "second")]);
        return fixtureCompletion([fixtureCall("finish_turn", {})]);
      } },
      runtime: new MemoryToolRuntime(state.storage.sql, {
        transactionSync: fn => state.storage.transactionSync(fn),
        qqClient: { sendText: async (target, content) => {
          replies.push({ content, sequence: (target as { sequence?: number }).sequence });
          return { outcome: "sent", messageId: `reply-${replies.length}` };
        } },
      }),
    });
    expect(await host.runAttempt(attempt)).toEqual({ hasSent: true, termination: "sent" });
    expect(rounds).toBe(5);
    expect(replies).toEqual([{ content: "checking", sequence: 1 }, { content: "found it", sequence: 2 }]);
    expect(state.storage.sql.exec("SELECT text FROM qq_messages WHERE direction='outbound' ORDER BY id").toArray())
      .toEqual([{ text: "checking" }, { text: "found it" }]);
    expect(state.storage.sql.exec("SELECT content FROM qq_memories").toArray()).toEqual([{ content: "stable fact" }]);
    await host.close();
  });
});

it("replays individual sends, limits a turn to three messages, and closes only on finish", async () => {
  const ns = env.GROUP_CHAT_AGENT as DurableObjectNamespace;
  await runInDurableObject(ns.get(ns.idFromName("qq:group:fixture")), async (_instance, state) => {
    const { context } = seedAttempt(state.storage);
    let sends = 0;
    const options = { transactionSync: <T>(fn: () => T) => state.storage.transactionSync(fn), qqClient: { sendText: async () => {
      sends++; return { outcome: "sent" as const, messageId: `sent-${sends}` };
    } } };
    const runtime = new MemoryToolRuntime(state.storage.sql, options);
    const first = fixtureCall("send_message", { content: "one" });
    const result = await runtime.execute(first, context);
    expect(result.terminal).toBe(false);
    expect(await new MemoryToolRuntime(state.storage.sql, options).execute(first, context)).toEqual(result);
    for (let index = 1; index < 3; index++) {
      expect((await runtime.execute(fixtureCall("send_message", { content: `next-${index}` }), { ...context, toolTaskId: 100 + index })).terminal).toBe(false);
    }
    const blocked = await runtime.execute(first, { ...context, toolTaskId: 103 });
    expect(JSON.parse(blocked.content)).toMatchObject({ error: "message_limit", next: "finish_turn" });
    expect(sends).toBe(3);
    expect(await runtime.execute(fixtureCall("finish_turn", {}), { ...context, toolTaskId: 104 })).toMatchObject({ terminal: true, termination: "sent" });
    await runtime.execute(first, { ...context, toolTaskId: 105 });
    expect(sends).toBe(3);
  });
});

it("resumes after a confirmed send without replaying it or renewing the logical round budget", async () => {
  const ns = env.GROUP_CHAT_AGENT as DurableObjectNamespace;
  await runInDurableObject(ns.get(ns.idFromName("qq:group:fixture")), async (_instance, state) => {
    const { attempt } = seedAttempt(state.storage, { maxRounds: 3 });
    let requests = 0, sends = 0, began!: () => void;
    const started = new Promise<void>(resolve => { began = resolve; });
    const options = {
      model: "fixture", identity: { chatKind: "group" as const, chatId: "fixture" },
      client: { complete: async (_input: unknown, signal: AbortSignal) => {
        requests++;
        if (requests === 1) return fixtureCompletion([fixtureCall("send_message", { content: "first" })]);
        if (requests === 2) {
          began();
          await new Promise<void>((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
        }
        if (requests === 3) return fixtureCompletion([fixtureCall("send_message", { content: "second" })]);
        return fixtureCompletion([fixtureCall("finish_turn", {})]);
      } },
      runtime: new MemoryToolRuntime(state.storage.sql, {
        transactionSync: <T>(fn: () => T) => state.storage.transactionSync(fn),
        qqClient: { sendText: async () => { sends++; return { outcome: "sent" as const, messageId: `sent-${sends}` }; } },
      }),
    };
    const first = await PiRuntime.open(state.storage, options), running = first.runAttempt(attempt);
    await started;
    await first.close(); await running;
    expect(state.storage.sql.exec("SELECT * FROM qq_turn_finishes").toArray()).toEqual([]);
    const recovered = await PiRuntime.open(state.storage, options);
    expect(await recovered.runAttempt(attempt)).toEqual({ hasSent: true, termination: "sent" });
    expect(sends).toBe(2); expect(requests).toBe(4);
    expect(state.storage.sql.exec("SELECT sequence,status FROM qq_deliveries ORDER BY sequence").toArray())
      .toEqual([{ sequence: 1, status: "sent" }, { sequence: 2, status: "sent" }]);
    expect(state.storage.sql.exec("SELECT COUNT(*) AS n FROM tasks WHERE kind=?", JSON.stringify("pi.generation")).toArray()).toEqual([{ n: 3 }]);
    await recovered.close();
  });
});

it("closes after a model failure following delivery instead of regenerating the turn", async () => {
  const ns = env.GROUP_CHAT_AGENT as DurableObjectNamespace;
  await runInDurableObject(ns.get(ns.idFromName("qq:group:fixture")), async (_instance, state) => {
    const { attempt } = seedAttempt(state.storage);
    let requests = 0, sends = 0;
    const options = {
      model: "fixture", identity: { chatKind: "group" as const, chatId: "fixture" },
      client: { complete: async () => {
        if (++requests === 1) return fixtureCompletion([fixtureCall("send_message", { content: "delivered" })]);
        throw new Error("provider unavailable");
      } },
      runtime: new MemoryToolRuntime(state.storage.sql, {
        transactionSync: <T>(fn: () => T) => state.storage.transactionSync(fn),
        qqClient: { sendText: async () => { sends++; return { outcome: "sent" as const }; } },
      }),
    };
    const host = await PiRuntime.open(state.storage, options);
    expect(await host.runAttempt(attempt)).toEqual({ hasSent: true, termination: "sent" });
    await host.close();
    const reopened = await PiRuntime.open(state.storage, options);
    expect(await reopened.runAttempt(attempt)).toEqual({ hasSent: true, termination: "sent" });
    expect(sends).toBe(1); expect(requests).toBe(2);
    await reopened.close();
  });
});

it("finishes an empty turn silently and stops all sends after an unknown result", async () => {
  const ns = env.GROUP_CHAT_AGENT as DurableObjectNamespace;
  await runInDurableObject(ns.get(ns.idFromName("qq:group:fixture")), async (_instance, state) => {
    const { context } = seedAttempt(state.storage);
    const runtime = new MemoryToolRuntime(state.storage.sql, { transactionSync: fn => state.storage.transactionSync(fn) });
    expect(await runtime.execute(fixtureCall("finish_turn", {}), context)).toMatchObject({ terminal: true, termination: "silent" });
  });
  await runInDurableObject(ns.get(ns.idFromName("qq:group:unknown")), async (_instance, state) => {
    const { context } = seedAttempt(state.storage, { chatId: "unknown" });
    let sends = 0;
    const runtime = new MemoryToolRuntime(state.storage.sql, {
      transactionSync: fn => state.storage.transactionSync(fn),
      qqClient: { sendText: async () => { sends++; return { outcome: "unknown", reason: "timeout" }; } },
    });
    const call = fixtureCall("send_message", { content: "uncertain" });
    expect(await runtime.execute(call, context)).toMatchObject({ terminal: true, termination: "sent" });
    await runtime.execute(call, { ...context, toolTaskId: 101 });
    expect(sends).toBe(1);
    expect(state.storage.sql.exec("SELECT text FROM qq_messages").toArray()).toEqual([]);
  });
});

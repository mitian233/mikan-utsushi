import { env, reset, runInDurableObject } from "cloudflare:test";
import { afterEach, expect, it } from "vitest";
import { SCHEMA_STATEMENTS, initializeSchema } from "../../src/agents/schema";
import type { SqliteExecutor } from "@earendil-works/pi-durable/storage/sqlite";
import { DurableSqliteDatabase } from "../../src/agents/pi-storage";

afterEach(async () => { await reset(); });

it("enforces inbox ownership, one active turn and immutable delivery barriers in Workers SQLite", async () => {
  const ns = env.GROUP_CHAT_AGENT as DurableObjectNamespace;
  const stub = ns.get(ns.idFromName("qq:group:schema-contract"));
  await runInDurableObject(stub, async (_instance, state) => {
    const sql = state.storage.sql;
    for (const statement of SCHEMA_STATEMENTS) sql.exec(statement);
    for (const statement of SCHEMA_STATEMENTS) sql.exec(statement);
    sql.exec("INSERT INTO qq_events VALUES ('accepted-event',0)");
    expect(() => sql.exec("INSERT INTO qq_messages (direction,event_id,status,created_at) VALUES ('inbound','unaccepted-event','pending',0)")).toThrow();
    sql.exec("INSERT INTO qq_messages (direction,event_id,status,created_at) VALUES ('inbound','accepted-event','pending',0)");
    sql.exec("INSERT INTO qq_turns (id,status,created_at) VALUES (1,'active',0)");
    expect(() => sql.exec("INSERT INTO qq_turns (status,created_at) VALUES ('active',0)")).toThrow();
    expect(() => sql.exec("INSERT INTO qq_turns (status,created_at) VALUES ('retry_wait',0)")).toThrow();
    sql.exec("INSERT INTO qq_deliveries (turn_id,action,status,tool_task_id,payload_hash,send_attempts,created_at,updated_at) VALUES (1,'send','sent',11,'hash',1,0,0)");
    expect(() => sql.exec("UPDATE qq_deliveries SET status='failed' WHERE turn_id=1")).toThrow();
    expect(() => sql.exec("DELETE FROM qq_deliveries WHERE turn_id=1")).toThrow();
    sql.exec("DELETE FROM qq_messages WHERE event_id='accepted-event'");
    expect(() => sql.exec("INSERT INTO qq_events VALUES ('accepted-event',1)")).toThrow();
  });
});

it("upgrades single-delivery databases atomically and preserves closed turns and message tombstones", async () => {
  const ns = env.GROUP_CHAT_AGENT as DurableObjectNamespace;
  await runInDurableObject(ns.get(ns.idFromName("qq:group:upgrade-v1")), async (_instance, state) => {
    const sql = state.storage.sql;
    sql.exec("DROP TABLE qq_messages; DROP TABLE qq_deliveries; DROP TABLE qq_turn_finishes");
    for (const statement of SCHEMA_STATEMENTS) sql.exec(statement);
    sql.exec("INSERT INTO qq_identity VALUES(1,1,'group','upgrade-v1',0)");
    sql.exec("INSERT INTO qq_turns(id,status,attempt_count,created_at) VALUES(1,'active',1,0),(2,'queued',0,0)");
    sql.exec("INSERT INTO qq_deliveries(turn_id,action,status,tool_task_id,payload_hash,content,send_attempts,created_at,updated_at) VALUES(1,'send','sent',100,'hash',NULL,1,0,0),(2,'send','planned',101,'hash','unconfirmed',1,0,0)");
    sql.exec("INSERT INTO qq_messages(id,direction,delivery_turn_id,turn_id,status,text,created_at) VALUES(1,'outbound',1,1,'visible','confirmed',0)");
    sql.exec("INSERT INTO qq_events VALUES('tombstone',0)");
    sql.exec("INSERT INTO qq_messages(id,direction,event_id,status,created_at) VALUES(999,'inbound','tombstone','pending',0)");
    sql.exec("DELETE FROM qq_messages WHERE id=999");
    initializeSchema(state.storage);
    initializeSchema(state.storage);
    expect(sql.exec("SELECT schema_version FROM qq_identity").toArray()).toEqual([{ schema_version: 2 }]);
    expect(sql.exec("SELECT turn_id,termination FROM qq_turn_finishes ORDER BY turn_id").toArray()).toEqual([{ turn_id: 1, termination: "sent" }, { turn_id: 2, termination: "sent" }]);
    expect(sql.exec("SELECT sequence,status,content FROM qq_deliveries ORDER BY turn_id").toArray()).toEqual([{ sequence: 1, status: "sent", content: null }, { sequence: 1, status: "outcome_unknown", content: null }]);
    expect(sql.exec("SELECT text,delivery_sequence FROM qq_messages").toArray()).toEqual([{ text: "confirmed", delivery_sequence: 1 }]);
    sql.exec("INSERT INTO qq_events VALUES('new',1)");
    sql.exec("INSERT INTO qq_messages(direction,event_id,status,created_at) VALUES('inbound','new','pending',1)");
    expect(sql.exec("SELECT id FROM qq_messages WHERE event_id='new'").toArray()).toEqual([{ id: 1000 }]);
    expect(sql.exec("PRAGMA foreign_key_check").toArray()).toEqual([]);
    expect(() => sql.exec("UPDATE qq_turn_finishes SET termination='silent' WHERE turn_id=1")).toThrow();
    expect(() => sql.exec("DELETE FROM qq_turn_finishes WHERE turn_id=1")).toThrow();
  });
});

it("rolls back a portable SQLite transaction and invalidates handles without deleting data", async () => {
  const ns = env.GROUP_CHAT_AGENT as DurableObjectNamespace;
  const stub = ns.get(ns.idFromName("qq:group:adapter-contract"));
  await runInDurableObject(stub, async (_instance, state) => {
    const db = new DurableSqliteDatabase(state.storage);
    await db.exec("CREATE TABLE adapter_fixture (id INTEGER PRIMARY KEY,value TEXT)");
    const failure = new Error("controlled rollback");
    let transaction!: SqliteExecutor;
    await expect(db.transaction(async (handle) => {
      transaction = handle;
      await handle.run("INSERT INTO adapter_fixture VALUES (?,?)",1,"rolled back");
      throw failure;
    })).rejects.toBe(failure);
    expect(await db.all("SELECT * FROM adapter_fixture")).toEqual([]);
    await expect(transaction.run("INSERT INTO adapter_fixture VALUES (?,?)",3,"late write")).rejects.toThrow("no longer active");
    await db.transaction(async (handle) => { await handle.run("INSERT INTO adapter_fixture VALUES (?,?)",2,"durable"); });
    await db.close();
    const reopened = new DurableSqliteDatabase(state.storage);
    expect(await reopened.all("SELECT * FROM adapter_fixture")).toEqual([{id:2,value:"durable"}]);
    await reopened.close();
  });
});

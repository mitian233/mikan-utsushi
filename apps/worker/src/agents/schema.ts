import type { ConversationIdentity } from "./runtime-types";
import { applyGroupState } from "./group-state";
import { migrateLegacyDatabase } from "./legacy-migration";

export type MessageStatus = "pending" | "batched" | "visible" | "failed";
export type TurnStatus = "queued" | "active" | "retry_wait" | "completed" | "failed";
export type DeliveryStatus = "planned" | "sent" | "failed" | "outcome_unknown" | "silent";

/** Application schema; Pi and cf_agents tables are owned by their SDKs. */
export const SCHEMA_STATEMENTS: readonly string[] = [String.raw`
CREATE TABLE IF NOT EXISTS qq_identity (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  schema_version INTEGER NOT NULL CHECK (schema_version >= 1),
  chat_kind TEXT NOT NULL CHECK (chat_kind IN ('group', 'c2c')),
  chat_id TEXT NOT NULL CHECK (length(chat_id) > 0),
  created_at INTEGER NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS qq_events (
  event_id TEXT PRIMARY KEY NOT NULL,
  received_at INTEGER NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS qq_context_events (
  event_id TEXT PRIMARY KEY NOT NULL,
  summary_json TEXT NOT NULL CHECK (json_valid(summary_json) AND json_type(summary_json)='object')
) STRICT;

CREATE TABLE IF NOT EXISTS qq_group_state (
  state_key TEXT PRIMARY KEY NOT NULL,
  value_json TEXT NOT NULL CHECK (json_valid(value_json)),
  updated_at INTEGER NOT NULL,
  event_id TEXT NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS qq_turns (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  status TEXT NOT NULL CHECK (status IN ('queued', 'active', 'retry_wait', 'completed', 'failed')),
  attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count BETWEEN 0 AND 4),
  retry_at INTEGER,
  termination TEXT CHECK (termination IN ('sent', 'silent')),
  error_code TEXT,
  created_at INTEGER NOT NULL,
  settled_at INTEGER,
  CHECK ((status = 'retry_wait') = (retry_at IS NOT NULL)),
  CHECK ((status IN ('completed', 'failed')) = (settled_at IS NOT NULL)),
  CHECK ((status = 'completed') = (termination IS NOT NULL))
) STRICT;

CREATE UNIQUE INDEX IF NOT EXISTS qq_one_active_turn ON qq_turns ((1))
  WHERE status IN ('active', 'retry_wait');
CREATE INDEX IF NOT EXISTS qq_queued_turns ON qq_turns (id) WHERE status = 'queued';

-- Only new, completed batches enqueue image work. Never sweep legacy signed URLs.
CREATE TABLE IF NOT EXISTS qq_image_jobs (
  turn_id INTEGER PRIMARY KEY REFERENCES qq_turns(id),
  deadline_at INTEGER NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS qq_join_reminder_turns (
  turn_id INTEGER PRIMARY KEY REFERENCES qq_turns(id),
  auto_approved INTEGER NOT NULL CHECK (auto_approved IN (0,1))
) STRICT;

-- Each database belongs to one chat. A one-shot has no next_at while queued.
CREATE TABLE IF NOT EXISTS qq_wakeups (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  owner_id TEXT NOT NULL,
  trigger_text TEXT NOT NULL,
  next_at INTEGER,
  repeat TEXT NOT NULL CHECK (repeat IN ('once','daily','weekly','interval')),
  interval_ms INTEGER CHECK (interval_ms >= 60000),
  allow_followup INTEGER NOT NULL CHECK (allow_followup IN (0,1)),
  CHECK ((repeat = 'once') = (interval_ms IS NULL))
) STRICT;
CREATE INDEX IF NOT EXISTS qq_next_wakeup ON qq_wakeups(next_at) WHERE next_at IS NOT NULL;

-- Removing a cancelled task must leave its queued turn identifiable and inert.
CREATE TABLE IF NOT EXISTS qq_wakeup_turns (
  turn_id INTEGER PRIMARY KEY REFERENCES qq_turns(id),
  wakeup_id INTEGER NOT NULL UNIQUE,
  scheduled_at INTEGER NOT NULL
) STRICT;

-- Keep the original result across retries until this turn has settled.
CREATE TABLE IF NOT EXISTS qq_wakeup_changes (
  turn_id INTEGER PRIMARY KEY REFERENCES qq_turns(id),
  fingerprint TEXT NOT NULL,
  result_json TEXT NOT NULL CHECK (json_valid(result_json))
) STRICT;

-- A single explicit command can have at most one external management effect.
-- A missing response is an uncertain outcome, never a reason to dispatch again.
CREATE TABLE IF NOT EXISTS qq_admin_effects (
  turn_id INTEGER PRIMARY KEY REFERENCES qq_turns(id),
  action TEXT NOT NULL,
  result_json TEXT CHECK(result_json IS NULL OR json_valid(result_json))
) STRICT;

CREATE TABLE IF NOT EXISTS qq_attempts (
  turn_id INTEGER NOT NULL REFERENCES qq_turns(id),
  attempt INTEGER NOT NULL CHECK (attempt BETWEEN 1 AND 4),
  request_id TEXT NOT NULL UNIQUE,
  started_at INTEGER NOT NULL,
  deadline_at INTEGER NOT NULL,
  model TEXT NOT NULL,
  max_rounds INTEGER NOT NULL CHECK (max_rounds > 0),
  vision_enabled INTEGER NOT NULL CHECK (vision_enabled IN (0, 1)),
  context_limit INTEGER NOT NULL CHECK (context_limit > 0),
  speaker_id TEXT,
  reply_to_message_id TEXT,
  quote_reference_id TEXT,
  input_snapshot_json TEXT CHECK (input_snapshot_json IS NULL OR json_valid(input_snapshot_json)),
  settled_at INTEGER,
  error_code TEXT,
  PRIMARY KEY (turn_id, attempt),
  CHECK (deadline_at = started_at + 120000),
  CHECK (settled_at IS NOT NULL OR input_snapshot_json IS NOT NULL),
  CHECK (settled_at IS NOT NULL OR error_code IS NULL)
) STRICT;

CREATE TABLE IF NOT EXISTS qq_deliveries (
  turn_id INTEGER PRIMARY KEY REFERENCES qq_turns(id),
  action TEXT NOT NULL CHECK (action IN ('send', 'silent')),
  status TEXT NOT NULL CHECK (status IN ('planned', 'sent', 'failed', 'outcome_unknown', 'silent')),
  tool_task_id INTEGER NOT NULL CHECK (tool_task_id > 0),
  payload_hash TEXT,
  content TEXT,
  reply_to_message_id TEXT,
  quote_reference_id TEXT,
  platform_message_id TEXT,
  send_attempts INTEGER NOT NULL DEFAULT 0 CHECK (send_attempts >= 0),
  error_code TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  CHECK ((action = 'silent') = (status = 'silent')),
  CHECK (action <> 'silent' OR (content IS NULL AND send_attempts = 0)),
  CHECK (action <> 'send' OR payload_hash IS NOT NULL),
  CHECK (status <> 'planned' OR (content IS NOT NULL AND send_attempts > 0))
) STRICT;

CREATE TRIGGER IF NOT EXISTS qq_delivery_terminal_update
BEFORE UPDATE OF action, status ON qq_deliveries
WHEN OLD.status IN ('sent', 'outcome_unknown', 'silent')
  AND (NEW.action IS NOT OLD.action OR NEW.status IS NOT OLD.status)
BEGIN
  SELECT RAISE(ABORT, 'terminal delivery cannot be reopened');
END;

CREATE TRIGGER IF NOT EXISTS qq_delivery_terminal_delete
BEFORE DELETE ON qq_deliveries
WHEN OLD.status IN ('sent', 'outcome_unknown', 'silent')
BEGIN
  SELECT RAISE(ABORT, 'terminal delivery barrier cannot be deleted');
END;

CREATE TABLE IF NOT EXISTS qq_messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  direction TEXT NOT NULL CHECK (direction IN ('inbound', 'outbound')),
  event_id TEXT UNIQUE REFERENCES qq_events(event_id),
  delivery_turn_id INTEGER UNIQUE REFERENCES qq_deliveries(turn_id),
  platform_message_id TEXT,
  turn_id INTEGER REFERENCES qq_turns(id),
  batch_position INTEGER CHECK (batch_position >= 0),
  status TEXT NOT NULL CHECK (status IN ('pending', 'batched', 'visible', 'failed')),
  user_id TEXT,
  username TEXT,
  text TEXT,
  images_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(images_json) AND json_type(images_json) = 'array'),
  reply_required INTEGER NOT NULL DEFAULT 0 CHECK (reply_required IN (0, 1)),
  reply_to_message_id TEXT,
  quote_reference_id TEXT,
  platform_timestamp INTEGER,
  created_at INTEGER NOT NULL,
  CHECK ((direction = 'inbound') = (event_id IS NOT NULL)),
  CHECK ((direction = 'outbound') = (delivery_turn_id IS NOT NULL)),
  CHECK (direction <> 'outbound' OR (status = 'visible' AND turn_id = delivery_turn_id AND turn_id IS NOT NULL)),
  CHECK (direction <> 'inbound' OR (
    (status = 'pending' AND turn_id IS NULL AND batch_position IS NULL)
    OR (status IN ('batched', 'visible', 'failed') AND turn_id IS NOT NULL AND batch_position IS NOT NULL)
  )),
  UNIQUE (turn_id, batch_position)
) STRICT;

CREATE INDEX IF NOT EXISTS qq_pending_messages ON qq_messages (id) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS qq_visible_messages ON qq_messages (created_at DESC, id DESC) WHERE status = 'visible';
CREATE INDEX IF NOT EXISTS qq_visible_inbound_refs ON qq_messages (quote_reference_id)
  WHERE direction='inbound' AND status='visible' AND quote_reference_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS qq_visible_inbound_ids ON qq_messages (platform_message_id)
  WHERE direction='inbound' AND status='visible' AND platform_message_id IS NOT NULL;

-- Empty captions get only the unused portion of the original image deadline.
CREATE TABLE IF NOT EXISTS qq_image_fallbacks (
  message_id INTEGER NOT NULL REFERENCES qq_messages(id) ON DELETE CASCADE,
  position INTEGER NOT NULL,
  url TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  PRIMARY KEY (message_id, position)
) STRICT;

CREATE TABLE IF NOT EXISTS qq_memories (
  id TEXT PRIMARY KEY NOT NULL,
  scope_kind TEXT NOT NULL CHECK (scope_kind IN ('group', 'user')),
  owner_id TEXT NOT NULL,
  content TEXT NOT NULL,
  source_message_id TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  CHECK ((scope_kind = 'group' AND owner_id = '') OR (scope_kind = 'user' AND length(owner_id) > 0))
) STRICT;

CREATE INDEX IF NOT EXISTS qq_memory_scope ON qq_memories (scope_kind, owner_id, updated_at DESC, id);

CREATE TABLE IF NOT EXISTS qq_effect_receipts (
  tool_task_id INTEGER PRIMARY KEY CHECK (tool_task_id > 0),
  turn_id INTEGER NOT NULL,
  attempt INTEGER NOT NULL,
  tool_name TEXT NOT NULL CHECK (tool_name IN ('memory_write', 'memory_update', 'memory_delete')),
  args_hash TEXT NOT NULL,
  outcome TEXT NOT NULL CHECK (outcome IN ('completed', 'failed')),
  result_json TEXT CHECK (result_json IS NULL OR json_valid(result_json)),
  created_at INTEGER NOT NULL,
  FOREIGN KEY (turn_id, attempt) REFERENCES qq_attempts(turn_id, attempt)
) STRICT;

CREATE INDEX IF NOT EXISTS qq_effects_by_attempt ON qq_effect_receipts (turn_id, attempt);

CREATE TABLE IF NOT EXISTS qq_tool_audit (
  turn_hash TEXT NOT NULL,
  task_hash TEXT NOT NULL,
  name TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('running', 'completed', 'failed')),
  arguments_meta_json TEXT NOT NULL CHECK (json_valid(arguments_meta_json) AND length(arguments_meta_json) <= 1000),
  result_meta_json TEXT CHECK (result_meta_json IS NULL OR (json_valid(result_meta_json) AND length(result_meta_json) <= 1000)),
  created_at INTEGER NOT NULL,
  completed_at INTEGER,
  PRIMARY KEY (turn_hash, task_hash)
) STRICT;

CREATE TABLE IF NOT EXISTS qq_turn_debug (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  turn_id INTEGER NOT NULL,
  attempt INTEGER NOT NULL,
  round INTEGER NOT NULL CHECK (round >= 0),
  event TEXT NOT NULL CHECK (event IN ('model_request', 'model_response', 'turn_error')),
  payload_json TEXT NOT NULL CHECK (json_valid(payload_json)),
  created_at INTEGER NOT NULL,
  FOREIGN KEY (turn_id, attempt) REFERENCES qq_attempts(turn_id, attempt)
) STRICT;

CREATE INDEX IF NOT EXISTS qq_debug_by_turn ON qq_turn_debug (turn_id, id);
`];

function migrateContinuousDeliverySchema(storage: DurableObjectStorage): void {
  const sql = storage.sql;
  const version = sql.exec<{schema_version:number}>("SELECT schema_version FROM qq_identity WHERE singleton=1").toArray()[0]?.schema_version;
  if (version !== undefined && version !== 1 && version !== 2) throw new Error("Unsupported QQ schema version");
  sql.exec(`CREATE TABLE IF NOT EXISTS qq_turn_finishes (
    turn_id INTEGER PRIMARY KEY REFERENCES qq_turns(id),
    termination TEXT NOT NULL CHECK (termination IN ('sent','silent')),
    created_at INTEGER NOT NULL
  ) STRICT;
  CREATE TRIGGER IF NOT EXISTS qq_finish_immutable_update BEFORE UPDATE ON qq_turn_finishes
  BEGIN SELECT RAISE(ABORT, 'finished turn cannot be changed'); END;
  CREATE TRIGGER IF NOT EXISTS qq_finish_immutable_delete BEFORE DELETE ON qq_turn_finishes
  BEGIN SELECT RAISE(ABORT, 'finished turn cannot be reopened'); END;`);
  if (sql.exec<{name:string}>("PRAGMA table_info(qq_deliveries)").toArray().some(column => column.name === "sequence")) {
    if (version === 1) {
      sql.exec(`INSERT OR IGNORE INTO qq_turn_finishes SELECT turn_id,CASE WHEN status='silent' THEN 'silent' ELSE 'sent' END,updated_at
        FROM qq_deliveries WHERE status IN ('planned','sent','outcome_unknown','silent')`);
      sql.exec("UPDATE qq_identity SET schema_version=2 WHERE singleton=1");
    }
    return;
  }

  // V1 used one immutable delivery per turn. Keep its final decision closed on upgrade.
  sql.exec(`INSERT INTO qq_turn_finishes SELECT turn_id,CASE WHEN status='silent' THEN 'silent' ELSE 'sent' END,updated_at
    FROM qq_deliveries WHERE status IN ('planned','sent','outcome_unknown','silent');`);
  const messageSequence = sql.exec<{seq:number}>("SELECT seq FROM sqlite_sequence WHERE name='qq_messages'").toArray()[0]?.seq ?? 0;
  const schema = SCHEMA_STATEMENTS[0]!;
  const deliveryDDL = schema.slice(schema.indexOf("CREATE TABLE IF NOT EXISTS qq_deliveries ("), schema.indexOf("CREATE TRIGGER IF NOT EXISTS qq_delivery_terminal_update"))
    .replace("qq_deliveries (", "qq_deliveries_v2 (")
    .replace("turn_id INTEGER PRIMARY KEY REFERENCES qq_turns(id),", "turn_id INTEGER NOT NULL REFERENCES qq_turns(id),\n  sequence INTEGER NOT NULL DEFAULT 1 CHECK (sequence BETWEEN 1 AND 3),")
    .replace("  CHECK ((action = 'silent')", "  PRIMARY KEY (turn_id, sequence),\n  UNIQUE (turn_id, tool_task_id),\n  CHECK ((action = 'silent')");
  const messageDDL = schema.slice(schema.indexOf("CREATE TABLE IF NOT EXISTS qq_messages ("), schema.indexOf("CREATE INDEX IF NOT EXISTS qq_pending_messages"))
    .replace("qq_messages (", "qq_messages_v2 (")
    .replace("delivery_turn_id INTEGER UNIQUE REFERENCES qq_deliveries(turn_id),", "delivery_turn_id INTEGER,\n  delivery_sequence INTEGER NOT NULL DEFAULT 1,")
    .replace("  UNIQUE (turn_id, batch_position)", "  UNIQUE (turn_id, batch_position),\n  UNIQUE (delivery_turn_id, delivery_sequence),\n  FOREIGN KEY (delivery_turn_id, delivery_sequence) REFERENCES qq_deliveries_v2(turn_id, sequence)");
  sql.exec(deliveryDDL);
  sql.exec(`INSERT INTO qq_deliveries_v2 (turn_id,action,status,tool_task_id,payload_hash,content,reply_to_message_id,quote_reference_id,platform_message_id,send_attempts,error_code,created_at,updated_at)
    SELECT turn_id,action,status,tool_task_id,payload_hash,content,reply_to_message_id,quote_reference_id,platform_message_id,send_attempts,error_code,created_at,updated_at FROM qq_deliveries`);
  // Abandoned plans cannot be retried; completion was recorded above.
  sql.exec("UPDATE qq_deliveries_v2 SET status='outcome_unknown',content=NULL,error_code='planned_recovery' WHERE status='planned'");
  sql.exec(messageDDL);
  sql.exec(`INSERT INTO qq_messages_v2 (id,direction,event_id,delivery_turn_id,platform_message_id,turn_id,batch_position,status,user_id,username,text,images_json,reply_required,reply_to_message_id,quote_reference_id,platform_timestamp,created_at)
    SELECT id,direction,event_id,delivery_turn_id,platform_message_id,turn_id,batch_position,status,user_id,username,text,images_json,reply_required,reply_to_message_id,quote_reference_id,platform_timestamp,created_at FROM qq_messages`);
  sql.exec(`DROP TABLE qq_messages; DROP TABLE qq_deliveries;
    ALTER TABLE qq_deliveries_v2 RENAME TO qq_deliveries;
    ALTER TABLE qq_messages_v2 RENAME TO qq_messages;`);
  for (const statement of SCHEMA_STATEMENTS) sql.exec(statement);
  sql.exec("INSERT INTO sqlite_sequence(name,seq) SELECT 'qq_messages',? WHERE NOT EXISTS(SELECT 1 FROM sqlite_sequence WHERE name='qq_messages')",messageSequence);
  sql.exec("UPDATE sqlite_sequence SET seq=MAX(seq,?) WHERE name='qq_messages'",messageSequence);
  sql.exec("UPDATE qq_identity SET schema_version=2 WHERE singleton=1");
}

// Earlier versions kept group settings among the last 20 optional notifications.
function migrateGroupSettings(sql: SqlStorage): void {
  const group = sql.exec<{chat_id:string}>("SELECT chat_id FROM qq_identity WHERE chat_kind='group'").toArray()[0];
  if (!group) return;
  const summaries = sql.exec<{event_id:string;summary_json:string}>("SELECT event_id,summary_json FROM qq_context_events ORDER BY rowid").toArray();
  for (const row of summaries) {
    if (applyGroupState(sql, {
      chatKind: "group", chatId: group.chat_id, eventId: row.event_id, summary: JSON.parse(row.summary_json),
    })) sql.exec("DELETE FROM qq_context_events WHERE event_id=?", row.event_id);
  }
}

export function initializeSchema(storage: DurableObjectStorage, identity?: ConversationIdentity): void {
  storage.transactionSync(() => {
    for (const statement of SCHEMA_STATEMENTS) storage.sql.exec(statement).toArray();
    migrateLegacyDatabase(storage,identity);
    migrateContinuousDeliverySchema(storage);
    migrateGroupSettings(storage.sql);
    const columns = storage.sql.exec<{name:string}>("PRAGMA table_info(qq_messages)").toArray();
    if (!columns.some(column => column.name === "own_ref_idx")) {
      storage.sql.exec("ALTER TABLE qq_messages ADD COLUMN own_ref_idx TEXT");
    }
    if (!columns.some(column => column.name === "qq_details_json")) {
      storage.sql.exec(`ALTER TABLE qq_messages ADD COLUMN qq_details_json TEXT
        CHECK (qq_details_json IS NULL OR (json_valid(qq_details_json) AND json_type(qq_details_json)='object'))`);
    }
    const version = storage.sql.exec<{schema_version:number}>("SELECT schema_version FROM qq_identity WHERE singleton = 1").toArray()[0]?.schema_version;
    if (version !== undefined && version !== 2) throw new Error("Unsupported QQ schema version");
  });
}

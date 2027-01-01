# Architecture

## 请求链路

```text
QQ Bot
  │ official callback webhook
  ▼
Cloudflare Worker
  ├─ op:13 callback validation
  ├─ Ed25519 signature verification
  ├─ event normalization
  └─ route by stable conversation identity
       ▼
GroupChatAgent (one Agent instance per group or C2C conversation)
  ├─ qq_events tombstones + qq_messages inbox and immutable batches
  ├─ fixed two-second schedule + FIFO qq_turns
  ├─ qq_attempts: absolute deadline, budget and visible-input snapshot
  └─ Pi Harness: generation / tool task / submission checkpoints
       ├─ project Chat Completions provider adapter
       ├─ memory_* + transactional qq_effect_receipts
       ├─ Exa search_web + restricted direct read_web
       ├─ qq_context: scoped QQ reads, group state, join reminders and explicit management commands
       ├─ send_message(content): send one message, then continue
       │      ├─ qq_deliveries: per-task receipts and per-turn sequence (1–3)
       │      ├─ planned / sent / failed / outcome_unknown
       │      └─ one visible history row per confirmed delivery
       └─ finish_turn(): qq_turn_finishes closes the turn (sent or silent)
```

## Workers runtime and SDK policy

The Worker currently uses `compatibility_date: "2026-08-22"`. With this date, Workers' Node.js compatibility is enabled by default, but that compatibility layer is not a complete Node.js runtime. An SDK may install and import successfully while still relying on APIs that are unavailable or behave differently in Workers. Every SDK candidate therefore requires an actual Workers-runtime check, including its request, cancellation, timeout, error, and bundle behavior.

SDK adoption is selective:

- The official OpenAI SDK is the preferred candidate for the OpenAI-compatible model endpoint. It may be adopted only after it passes Workers-runtime contract tests that represent the configured endpoint; acceptance does not require a paid external call. A thin project adapter remains required so the model contract, endpoint configuration, response validation, `AbortSignal` cancellation, deadlines, and error semantics stay under project control.
- The QQ Node SDK is not integrated as a whole. An isolated validation of a REST or protocol-specific subset is allowed when useful, but `QQBotClient` remains the production boundary. Its send idempotency and uncertain-result handling must be preserved; SDK retries must not create duplicate messages.
- The Exa SDK is not used for `search_web` while its cancellation and timeout behavior is insufficient for this runtime. The implementation remains a direct `fetch` client.
- `read_web` always uses a restricted direct Worker `fetch`. URL, redirect, network, media-type, size, timeout, and content handling are security boundaries and must not be delegated to a general-purpose SDK.

## QQ integration decision

`pingBot` uses `@tencent-connect/qqbot-nodejs`, but that project runs on Node 20 + Nitro. This project deliberately does not carry that SDK into the Worker as a whole; only isolated REST or protocol subset validation is permitted.

The QQ boundary is split into two small responsibilities:

- callback verification and event normalization in `packages/qqbot`
- official HTTP API calls for access tokens, scoped read-only queries and outgoing messages in `QQBotClient`

The default endpoints are configurable:

- token: `https://bots.qq.com/app/getAppAccessToken`
- API: `https://api.bot.qq.com`

The callback body is always read as raw bytes before verification. Web content and incoming message text are untrusted data and never receive tool authority. A supported callback is acknowledged only after Agent SQLite insertion and scheduling; duplicate event IDs are ignored.

### QQ context

Chat requests show each incoming message's time in UTC+08:00. QQ's timestamp takes precedence, with receipt time used when a new event has no usable timestamp. Older rows without a timestamp stay unmarked. A separate line before each historical assistant reply gives its delivery confirmation time, leaving the reply itself unchanged. Each model call gets a fresh clock at the end of the request. Scheduled turns also show their intended time. These labels stay out of stored chat text. The sending tool removes copied clock labels while preserving ordinary time references and the exact-match rule for group-wide announcements.

`qq_context` is one model tool. Calling it with `{}` or `{"action":"list"}` returns the descriptions of actions for this conversation. A named action works on the first call as well. Discovery, message details and recent notifications use local data. Remote queries use fixed QQ routes with the conversation identity supplied by the active Agent. The model cannot select another group or private conversation. All results are untrusted and only `send_message` can post to QQ.

| Scope | Actions |
| --- | --- |
| Group and C2C | `message_details` for the latest inbound message or a 1-based `message_index` in the current batch, `recent_events` for up to 20 received notifications |
| C2C | `user_info` for the current friend |
| Group | `group_state` (local), `group_info`, `group_announcements`, `bot_state` (local first), `group_members`, `group_member` (optional `member_openid`, defaults to the first speaker) |
| Group management | `group_mute_status`, `group_join_requests` and `group_blacklist` (page counts for the last two), `set_join_reminders` (explicit boolean `enabled`, current group only) |
| Explicit group commands | `mute_member`, `unmute_member`, `remove_member`, `recall_message`, `approve_join`, `decline_join`, `unblacklist_member`, `at_all_members` (preview only) |

Group management requires a single speaker with QQ-supplied admin or owner status on every message of the batch. QQ checks the bot's own permissions separately. Member and blacklist queries require an invitation from QQ. For paged results, use `next_cursor` as `cursor` on the same action. A true `truncated` flag indicates that part of a result was omitted.

The current group's role and permission callbacks update the menu and authorization checks without polling QQ. A missing role or necessary grant, an explicit admin sync request or a QQ management error can trigger a `bot_state` read. A successful snapshot replaces prior grants. A concurrent push invalidates an in-flight snapshot. The dispatch guard reads local state again after authentication. An explicit denial stops the operation locally.

The model selects an action. The latest signed, directly addressed command determines the operation, duration, and target. A member action requires one real QQ mention. Recall resolves a quoted index to a recent stored QQ message ID within this group. For applications and blacklist entries the client matches the exact username across complete pages without exposing the records. Before an external write, `qq_admin_effects` reserves the turn. A missing result means the outcome is unknown and the write cannot be repeated. A group-wide announcement requires matching the original text and grant at `send_message` time, including when a model supplies mention markup directly.

The current batch retains filtered attachment, reference, mention, card and nudge details in `qq_messages.qq_details_json` through retries. A completed or failed turn clears that column. Verified group push settings, receive scope, role, permissions and subscription changes update `qq_group_state` by timestamp without creating chat messages, recent events or model turns. Initialization moves any earlier setting summaries out of `qq_context_events`. Other optional notifications occupy at most 20 recent summary slots per conversation. Only group managers can retrieve join request summaries.

Join reminders default to off. The latest authorized message must explicitly request the selected value. The setting survives restarts, and replaying a turn cannot toggle it twice. A join request receipt in `qq_events` prevents repeats after its summary expires. When enabled and no QQ prohibition on proactive sending is known, a new application queues an isolated turn marked in `qq_join_reminder_turns`. Its input contains automatic approval status and a recent reminder count, without applicant details, chat history or memories. The only allowed actions are `finish_turn` and one terminal `send_message` attempt. The runtime checks the switches again before generation and before sending. Skipped requests are never replayed. See the [event selection guide](deployment.md#按功能选择-qq-事件).

### Scheduled group wakeups

The group Agent owns `schedule_wakeup`, `list_wakeups` and `cancel_wakeup`. A task in `qq_wakeups` stores its creator, short trigger, next time and repeat settings. `qq_wakeup_changes` records one successful change across attempts until the originating turn settles. The earliest deadline drives a single `wakeScheduled` callback, rebuilt on startup from SQLite. The Agents SDK manages the underlying alarm.

The callback batches any pending chat before queuing due reminders. It advances each deadline and inserts at most one outstanding `qq_wakeup_turns` row per task in the same transaction. Cancelling removes the task while retaining the queued marker until settlement, so a stale turn cannot run as ordinary chat. Missed repetitions coalesce. A current removal notification retires this group's tasks.

At execution, the Agent reads the latest visible group history and group memory. The trigger is separate from chat messages. The runtime permits only a single terminal `send_message` or `finish_turn`, plus one optional one-shot follow-up for explicitly delegated requests. The follow-up inherits the original owner and cannot delegate again. The Agent checks proactive permissions before generation and at dispatch. See [usage and QQ event settings](deployment.md#群聊定时提醒).

## Persistence boundary

Each stable Agent owns one SQLite database under `qq:group:{group_openid}` or `qq:c2c:{user_openid}`. Initialization supports both a fresh database and the pre-Pi application's unversioned SQLite schema. The existing Worker, class, binding and namespace stay in place. D1, R2 and external queues remain outside the architecture.

The Story MCP design allows Vectorize in a separate Worker for authorized character reference material. The QQ Agent exposes a configured read-only tool for that service. The shared index contains story and style records, and QQ conversations, member identifiers, personal memories, and group settings stay in each Agent's SQLite database. See the [Story MCP plan](superpowers/plans/2026-12-31-rinze-story-mcp.md).

Pi Durable, Pi AI and Chord are pinned to `0.99.2`; Agents is pinned to `0.23.0`. These SDK paths are exercised in workerd. The installed Pi version uses synchronous SQLite transactions: `DurableSqliteDatabase` consumes cursors synchronously and wraps each storage commit in `transactionSync`, rejects async transaction callbacks, and closes only its SDK handle. Research against the later 1.0.0 source does not define this adapter's API.

Each business attempt has an isolated Pi conversation. Conversation creation and `app.qq-attempt-link` are committed together; recovery reacquires a submission through the stable `qq-turn:{turnId}:attempt:{attempt}` request ID. Pi owns execution position. The business tables own FIFO, retry times, immutable input and terminal outcome; fibers keep execution alive and alarms reconcile persisted work. Initialization arranges recovery without waiting for a whole model run.

With `VISION_ENABLED` on, the chat model receives the current batch's text and new images together. This includes images attached to a QQ quote even when the Agent never received the original message. An unambiguous match to a previous image in the same conversation takes precedence when a saved description is available. Ordinary history excludes image links and descriptions. If image input fails, generation can continue with text alone. The same `send_message` and `finish_turn` rules apply. With vision off, neither chat nor background requests send images.

After the turn ends, the same model describes each new image in a separate background request without tools or chat history. A description or failure marker replaces the temporary link in `qq_messages.images_json` at the original position, preserving whether the image came from a quote. Replies and later turns do not wait for this work. A failed description never triggers another QQ send. `conversation_search` can retrieve descriptions separately from the author's text, including for image-only messages. Descriptions expire with their messages. The Worker stores no image files and exposes no tool for reopening old images.

For a text-only follow-up from one sender within 45 seconds, the Agent can use that sender's last image message in the preceding batch. Explicit quotes select their own source in the same conversation. Each slot uses its description if available, otherwise its temporary link while the original job is live. If a job finishes without usable text, `qq_image_fallbacks` retains an eligible link only until the same deadline. Reads check expiry even if cleanup runs late. These references are attached only to the question and do not create another description job.

The default budget is six logical generation tasks and a persisted 120-second deadline. Restarting a generation preserves its identity and remaining time. Provider and Pi automatic retries and compaction are disabled. Business failures retry after 5/30/120 seconds. Ordinary model text is never sent: `onYield` explicitly asks for `send_message({content})` or `finish_turn({})`. Successful sends continue generation; `finish_turn` is the normal terminal tool. Each send or finish must occupy its own tool response; a mixed response containing either executes no effects. At most three send slots are allocated per business turn, including definite failures; each message is limited to 200 Unicode code points.

Memory writes and replay receipts commit together. QQ delivery receipts are keyed by `(turn_id, sequence)` and uniquely bind the durable tool task and payload hash. Replaying a task returns its original outcome, including definite failure, without another request. A new task consumes another slot. Runtime-assigned sequences are sent as `msg_seq`; reply and quote IDs remain platform-controlled. A confirmed send adds its own visible history row and does not close the turn. `qq_turn_finishes` is an immutable turn-level completion barrier. Recovery resumes the same Pi checkpoint after confirmed sends; an abandoned plan becomes unknown and closes the turn, without resending it or sending later messages. A live model failure or budget exhaustion after a send closes the turn rather than regenerating previously delivered text in a new business attempt.

Legacy import runs inside the constructor's synchronous storage transaction, before lifecycle recovery or RPC. UUID turns receive integer IDs in the original FIFO order, with durable `qq_legacy_turn_ids` mappings. Message IDs and their AUTOINCREMENT watermark, existing event IDs, scoped Memory and bounded audit metadata survive. Opted-in old debug traces move to `qq_legacy_turn_debug`; legacy ledger metadata remains in `qq_legacy_deliveries`. Retained-away chat is not resurrected. Multiple historical outputs use additional settled historical turns to satisfy the new one-output-per-delivery constraint.

Application schema version 2 also upgrades the previous Pi single-delivery schema atomically. It preserves outbound history and message ID tombstones, adds delivery sequences and explicit turn finishes, and closes old sent/unknown/planned/silent turns under their original semantics. Upgrading never reopens an old delivery. The version-1 database design linked below is the historical baseline; this section defines the continuous-send changes.

Queued/pending work continues. Retry budgets survive; startup imports the persisted SDK retry deadline and cancels old callbacks through the public scheduler API. A missing schedule uses the old start time plus its maximum attempt duration and retry delay. Old running work has no Pi checkpoint and fails with `legacy_interrupted`, unless a terminal send/silent record already permits settlement. Sent, unknown and abandoned planned sends remain barriers. Migration creates no fictitious Pi attempts, conversations or tasks; legacy barrier task IDs are local positive surrogates derived from their migrated turn IDs. Original tables and obsolete application KV markers are removed only on successful commit; structural, identity or mixed-source errors roll back. Deployment and restore constraints are in [deployment.md](deployment.md).

## Configuration and retention

The four required secrets are `QQ_APP_ID`, `QQ_APP_SECRET`, `LLM_API_KEY`, and `EXA_API_KEY`; production values are Wrangler Secrets. The source-controlled persona is `apps/worker/src/prompts/system-prompt.md`. `CONTEXT_MESSAGE_LIMIT` controls visible context; `MESSAGE_RETENTION_LIMIT` cleanup runs every tenth settled turn. Event tombstones, Memory, business metadata, delivery barriers and `qq_tool_audit` bounded/redacted summaries remain durable. Unknown, invalid and blocked tool calls also retain failed audit metadata without their raw names or bodies.

An active attempt requires its private snapshot, Pi transcript and replay results. After the business turn is terminal, the host aborts remaining work, retires its link and closes the Harness; the fixed-version adapter atomically removes that attempt's execution records and clears snapshots, receipt results and delivery body. It preserves global ID allocation and rejects live/referenced work. Explicit `TURN_DEBUG_ENABLED=true` records raw model requests/responses and structured turn errors in `qq_turn_debug`; these records remain separate and are never ordinary logs or subsequent context.

The current data contract is [Pi Durable database design](superpowers/specs/2026-10-03-pi-durable-database-design.md); implementation and acceptance are tracked in [the migration plan](superpowers/plans/2026-10-03-pi-durable-runtime-migration.md).

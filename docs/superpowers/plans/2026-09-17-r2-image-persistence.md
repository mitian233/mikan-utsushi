# R2 Image Persistence Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 将 QQ 临时图片下载并持久化到 R2，并在每个 Agent 的可见消息超过 5000 条时同步清理对应 R2 对象。

**Architecture:** Webhook 接收后，Agent 在形成 turn 前下载附件并写入绑定的 R2 bucket。SQLite 保存附件与消息的归属、对象 key、校验信息和生命周期状态；模型上下文使用受控的 R2 访问地址或 Worker 读取后的 data URL。清理时先删除 R2 对象，全部成功后再删除 SQLite 消息及附件记录；失败记录保留并在下一次清理重试。

**Tech Stack:** Cloudflare Workers, Durable Object SQLite, R2 binding, Workers `fetch`, Web Crypto SHA-256。

**Spec:** `docs/PRD.md` and `docs/architecture.md` (must be updated because the frozen MVP explicitly defers R2).

## Global Constraints

- Agent ID remains `qq:group:{group_openid}` or `qq:c2c:{user_openid}`; image objects must never cross Agent identities.
- No D1, Redis, Postgres, vector database, or external queue.
- QQ attachment URLs are untrusted and temporary; only the allowlisted QQ multimedia host is downloadable.
- Download must enforce HTTPS, timeout, response MIME, maximum size, redirect policy, and abort behavior.
- Never store QQ `rkey`, API keys, Authorization headers, full prompt, or private message bodies in ordinary logs.
- R2 and SQLite have no atomic transaction; deletion order and retry state must prevent silent orphan loss.
- Use Workers test-pool integration tests for R2 binding, Durable Object SQLite, fetch, timeout, and cleanup behavior.
- Write each failing test and observe the expected failure before production implementation.

---

### Task 1: Define R2 and attachment persistence schema

**Files:**
- Modify: `apps/worker/wrangler.jsonc`
- Modify: `apps/worker/src/env.ts`
- Modify: `apps/worker/src/agents/schema.ts`
- Test: `apps/worker/test/attachment-storage.integration.test.ts`

**Interfaces:**
- Add `IMAGE_BUCKET: R2Bucket` to `Env`.
- Add `message_attachments` with one row per message attachment: `id`, `message_id`, `object_key`, `content_type`, `size`, `sha256`, `source_url`, `status`, `last_error`, `created_at`, `updated_at`.
- Use statuses `pending`, `stored`, `failed`, `delete_pending`; add indexes by `message_id` and `status`.
- Configure a concrete R2 binding name `IMAGE_BUCKET`; use bucket name `mikan-utsushi-images` in Wrangler configuration.

- [ ] Write failing Workers integration tests proving schema creation, one attachment per row, message-to-object ownership, and idempotent schema initialization.
- [ ] Run `pnpm --filter @mikan-utsushi/worker test -- attachment-storage.integration.test.ts`; observe failure because the table/binding does not exist.
- [ ] Add the binding and schema statements using parameterized SQL-compatible schema definitions.
- [ ] Re-run the focused test, then worker typecheck.

---

### Task 2: Download and store QQ images safely

**Files:**
- Create: `apps/worker/src/agents/image-storage.ts`
- Modify: `apps/worker/src/agents/group-chat-agent.ts`
- Test: `apps/worker/test/attachment-storage.integration.test.ts`
- Test: `packages/qqbot/src/normalize.test.ts` if attachment metadata needs preservation

**Interfaces:**
- Implement `storeMessageImages(bucket, messageId, images, fetchFn?) => Promise<StoredImage[]>`.
- Validate `https://multimedia.nt.qq.com.cn` (and the exact approved QQ multimedia hosts) before fetch.
- Follow no untrusted redirects; reject non-2xx, non-image MIME, oversized responses, invalid image bytes, and timeout.
- Use a bounded response body and SHA-256; write object keys under `images/{message_id}/{attachment_index}-{hash}.{extension}`.
- Persist only safe metadata and the R2 key; retain the source URL only as short-lived operational metadata or remove it after successful storage.

- [ ] Write failing tests for successful JPEG storage, unsupported host rejection, MIME rejection, size rejection, timeout, and repeated event idempotency.
- [ ] Run the focused tests and verify failures are caused by missing storage behavior.
- [ ] Implement the smallest safe downloader and R2 writer; do not add external dependencies.
- [ ] In `receiveMessage`, create attachment rows and store images before scheduling the turn. If storage fails, preserve the message but mark the attachment failed and make model context omit that image rather than sending the expired QQ URL.
- [ ] Re-run focused tests and `pnpm --filter @mikan-utsushi/worker typecheck`.

---

### Task 3: Use durable images in model context

**Files:**
- Modify: `apps/worker/src/agents/context.ts`
- Modify: `apps/worker/src/agents/group-chat-agent.ts`
- Modify: `apps/worker/src/env.ts` if a model image mode is configured
- Test: `apps/worker/test/conversation.integration.test.ts`

**Interfaces:**
- Context construction must resolve only `stored` attachments belonging to the current Agent/message.
- Prefer Worker-side R2 read and `data:<mime>;base64,...` for model requests so the LLM does not need network access to a private/signed R2 URL.
- Enforce a model input byte budget; if exceeded, omit the image and retain text.
- `VISION_ENABLED=false` must continue omitting image content while keeping attachment metadata in SQLite.

- [ ] Add a failing integration test proving a stored image is read from R2 and represented as model image content, while failed/pending images are omitted.
- [ ] Run the test and confirm the old implementation still sends the expired QQ URL or has no durable attachment lookup.
- [ ] Implement bounded R2 read and data URL conversion in the Agent runtime.
- [ ] Verify the existing text-only and vision-disabled tests remain green.

---

### Task 4: Couple 5000-message retention to R2 deletion

**Files:**
- Modify: `apps/worker/src/agents/group-chat-agent.ts`
- Modify: `apps/worker/src/agents/schema.ts` if a deletion retry table is needed
- Test: `apps/worker/test/agent-batching.integration.test.ts`
- Test: `apps/worker/test/attachment-storage.integration.test.ts`

**Interfaces:**
- Replace the current direct `DELETE ... visible ... OFFSET ?` cleanup with an async cleanup flow that first selects the exact oldest rows over the retention limit.
- For each selected message, load owned attachments and call `IMAGE_BUCKET.delete(object_key)`; R2 delete is idempotent.
- Only after every object delete succeeds, delete attachment rows and then message rows; preserve `turn_messages` referential consistency according to the existing schema behavior.
- On an R2 failure, keep the message and attachments, mark/delete-retry state as `delete_pending`, and do not claim cleanup completed.
- Cleanup remains scoped to the current Agent and only runs on visible messages; failed, pending, turns, audit rows, deliveries, and memories retain their existing semantics.

- [ ] Add failing tests for deleting an evicted message's R2 object, retaining the newest 5000 messages, preserving messages when R2 deletion fails, retrying `delete_pending`, and leaving messages without images unaffected.
- [ ] Run focused tests and verify the old cleanup deletes SQLite rows without touching R2.
- [ ] Implement ordered R2-first cleanup with retryable deletion state.
- [ ] Run the focused batching and attachment suites until green.

---

### Task 5: Migration, configuration, documentation, and gates

**Files:**
- Modify: `docs/architecture.md`
- Modify: `docs/PRD.md`
- Modify: `docs/deployment.md`
- Modify: `apps/worker/wrangler.jsonc`
- Create or modify: `apps/worker/test/r2-binding.integration.test.ts`

**Interfaces:**
- Document R2 as the image persistence boundary and `IMAGE_BUCKET` binding.
- Document the retention deletion ordering and non-atomic failure recovery.
- Document R2 bucket provisioning and the fact that deploying the binding requires an existing bucket.
- Document that old messages containing only QQ URLs cannot be retroactively recovered after the QQ URL expires.

- [ ] Add a failing configuration/integration test proving the worker expects `IMAGE_BUCKET` and does not silently fall back to transient QQ URLs.
- [ ] Run the test and verify it fails before the binding/migration is complete.
- [ ] Update configuration and docs, preserving all secret handling rules.
- [ ] Run all required gates:
  - `pnpm typecheck`
  - `pnpm test`
  - `pnpm --filter @mikan-utsushi/worker exec wrangler deploy --dry-run`
  - `git diff --check`
- [ ] Perform a non-production R2 smoke test with a fixture image only; do not call real QQ, LLM, or Exa services.

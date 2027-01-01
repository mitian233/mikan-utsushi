# 生产部署清单

本清单说明如何把 `mikan-utsushi` 部署到一个 Cloudflare 账号并连接一个 QQ 机器人。

当前支持直接覆盖旧项目：每个旧 SQLite Durable Object 首次加载新代码时自动、原子地升级业务表；休眠会话在下一次回调或 alarm 唤醒时升级。空库和已升级实例仍可正常启动。完整数据策略见 [数据库设计](superpowers/specs/2026-10-03-pi-durable-database-design.md)。

执行前请确认：**部署会使用真实凭据并对外提供回调端点**。请先完成本地冒烟测试，并确认你已获得部署授权。

## 独立 Story MCP

需要让机器人查阅角色的剧情和语气示例时，完成下方第 0、1 节后按本节操作。仅部署 QQ 聊天可跳过本节。所有命令都从本项目根目录执行。

### 从原始翻译构建语料

准备 Git、Python 3.10+ 和支持 FTS5 的 SQLite。脚本只用 Python 标准库，上传脚本依赖 `fcntl`，请使用 macOS、Linux 或 WSL。将原始数据、导出文件和上传进度都放在 Git 仓库外。

如果已完成[角色语料重建](../README.md#从原始数据重建角色语料)，保留原来的 `CORPUS_DIR`，直接继续「创建索引并上传」。长期维护时建议把 `export/` 和后续生成的 `upload-state.json` 一起存放在持久目录中。

以下命令从 [ShinyGroup/SCTranslationData](https://github.com/ShinyGroup/SCTranslationData) 下载指定版本的翻译数据，适用于首次构建。更换角色时请为 `CORPUS_DIR` 指定新的目录。已有对应版本的副本时可直接调整 `--source`。

```sh
CORPUS_DIR="$HOME/.local/share/mikan-utsushi/default-character"
mkdir -p "$CORPUS_DIR"
git init -q "$CORPUS_DIR/SCTranslationData"
git -C "$CORPUS_DIR/SCTranslationData" fetch --depth=1 https://github.com/ShinyGroup/SCTranslationData.git c5e46ddd7323bc2a84545de164c266bb107580bf
git -C "$CORPUS_DIR/SCTranslationData" checkout --detach FETCH_HEAD
python3 -B scripts/build_rinze.py --source "$CORPUS_DIR/SCTranslationData" --output "$CORPUS_DIR/output"
python3 -B scripts/ingest_rinze.py "$CORPUS_DIR/output/rinze_rag.db" --output "$CORPUS_DIR/export"
python3 -B scripts/upload_rinze.py "$CORPUS_DIR/export/manifest.json"
```

`ingest_rinze.py` 会同时读取同一次构建的 `rinze_rag.db` 和相邻的 `rinze_episodes.jsonl`。最后一条命令只校验本地文件，记下输出的 `verified_records`，用于核对云端数量。

### 创建索引并上传

确认有权使用这份语料，并将环境变量 `CLOUDFLARE_ACCOUNT_ID` 设为目标账号 ID。首次创建索引时执行以下命令。已有索引可跳过前三条，确认两个过滤字段均已生效后再上传。

```sh
pnpm exec wrangler vectorize create mikan-story-rinze --dimensions=1024 --metric=cosine
pnpm exec wrangler vectorize create-metadata-index mikan-story-rinze --property-name=kind --type=string
pnpm exec wrangler vectorize create-metadata-index mikan-story-rinze --property-name=category --type=string
pnpm exec wrangler vectorize list-metadata-index mikan-story-rinze
```

上传脚本通过环境变量读取 `RINZE_WORKERS_AI_TOKEN`（调用 Workers AI）和 `RINZE_VECTORIZE_TOKEN`（写入 Vectorize）。这两项由运行脚本的终端提供。加上 `--apply` 会消耗云端额度，默认先提交一批 16 条。

```sh
python3 -B scripts/upload_rinze.py "$CORPUS_DIR/export/manifest.json" \
  --apply --index mikan-story-rinze --state "$CORPUS_DIR/upload-state.json"
pnpm exec wrangler vectorize info mikan-story-rinze
```

新索引的 `vectorCount` 达到 16 后，使用同一进度文件上传剩余语料。中断后可重复执行。

```sh
python3 -B scripts/upload_rinze.py "$CORPUS_DIR/export/manifest.json" \
  --apply --index mikan-story-rinze --state "$CORPUS_DIR/upload-state.json" --max-batches 500
pnpm exec wrangler vectorize info mikan-story-rinze
```

`remaining` 为 0 表示所有批次均已提交。等待新索引的 `vectorCount` 与本地 `verified_records` 一致。以后更新语料时，脚本会跳过内容相同的记录，已从源数据中移除的记录需根据 `obsolete_ids_in_state` 另行清理。

### 部署服务并连接 QQ

为两个 Worker 准备同一个随机令牌，通过 `secret put` 的交互提示输入。Story MCP 缺少令牌时会拒绝访问。

```sh
pnpm --filter @mikan-utsushi/story-mcp test
pnpm --filter @mikan-utsushi/story-mcp exec wrangler deploy --dry-run
pnpm --filter @mikan-utsushi/story-mcp exec wrangler deploy
pnpm --filter @mikan-utsushi/story-mcp exec wrangler secret put MCP_AUTH_TOKEN
```

在部署输出的 HTTPS 地址后追加 `/mcp`。用支持 Streamable HTTP 的 MCP 客户端连接该地址，验证以下结果。

- 缺少 Bearer 令牌时，服务返回 HTTP 401。
- 携带正确令牌时，`tools/list` 列出 `recall_story` 和 `recall_style_examples`。
- 分别用 `{"query":"少女漫画"}` 和 `{"query":"演出后的感谢"}` 调用这两个工具，检查返回的剧情片段和语气示例。

完成第 3 节时，在主 Worker 的 `vars` 中加入 `STORY_MCP_URL`，值为刚验证过的完整 HTTPS 地址。回到仓库根目录，执行以下命令并输入同一令牌。

```sh
pnpm --filter @mikan-utsushi/worker exec wrangler secret put STORY_MCP_TOKEN
```

按第 4 节发布主 Worker，核对原有会话数据库绑定及迁移版本。若仅在云端设置了 `STORY_MCP_URL`，后续部署请使用 `pnpm exec wrangler deploy --keep-vars` 保留该变量。可在 QQ 中询问凛世的过往经历，并在 `qq_tool_audit` 中检查是否调用了 `recall_story`。

本项目首次接入的生产地址为 `https://mikan-story-mcp.mitian233.workers.dev/mcp`，当时 QQ Worker 保留了 `v9` 的会话数据库绑定。自行部署时使用自己账号下的地址和迁移版本。

## 0. 前置条件

- Cloudflare 账号，且已 `wrangler login`（本仓库不自动执行）。
- 一个 QQ 机器人应用，可获取 `AppID` 与 `AppSecret`。
- 一个 OpenAI-compatible Chat Completions 端点及其 API Key。
- 一个 Exa API Key（`search_web` 使用）。
- Node.js 与 pnpm 已按 `package.json` 的 `packageManager` 版本安装。

## 1. 安装依赖并运行门禁

首次部署请复制[配置模板](../apps/worker/wrangler.example.jsonc)，再按 [README](../README.md#本地使用) 设置 Worker 名称和模型。已有部署请沿用原配置和迁移记录。`cp -n` 会跳过已存在的文件。

```bash
pnpm install
cp -n apps/worker/wrangler.example.jsonc apps/worker/wrangler.jsonc
```

确认配置后执行以下检查。

```bash
pnpm typecheck
pnpm test
pnpm --filter @mikan-utsushi/worker exec wrangler deploy --dry-run
```

检查全部通过后再继续。

## 2. 配置本地开发凭据（可选）

本地调试时凭据放在 `apps/worker/.dev.vars`（不是仓库根目录）：

```bash
cp -n .dev.vars.example apps/worker/.dev.vars
```

`.dev.vars` 已被 `.gitignore` 忽略。放在根目录不会被 `pnpm dev` 加载，所有 Secret 会是 undefined。

本地调试可使用该文件覆盖 `QQ_API_BASE` 与 `QQ_TOKEN_URL` 指向 mock 服务；生产不要覆盖这两项。

## 3. 写入生产 Secret

四个必需值全部使用 Wrangler Secret，不要写进 `wrangler.jsonc`：

```bash
cd apps/worker
pnpm exec wrangler secret put QQ_APP_ID
pnpm exec wrangler secret put QQ_APP_SECRET
pnpm exec wrangler secret put LLM_API_KEY
pnpm exec wrangler secret put EXA_API_KEY
```

再按需设置非敏感变量（通过 `wrangler.jsonc` 的 `vars` 或 `--var`）：

| 变量 | 必填 | 默认 | 说明 |
| --- | --- | --- | --- |
| `LLM_CHAT_COMPLETIONS_URL` | 是 | 无 | 完整的 Chat Completions URL，含路径 |
| `LLM_MODEL` | 是 | 无 | 模型名 |
| `QQ_API_BASE` | 否 | `https://api.bot.qq.com` | 生产保持默认 |
| `QQ_TOKEN_URL` | 否 | `https://bots.qq.com/app/getAppAccessToken` | 生产保持默认 |
| `VISION_ENABLED` | 否 | `true` | 开启时结合图文回答，事后生成描述。关闭时不发送图片请求 |
| `CONTEXT_MESSAGE_LIMIT` | 否 | `30` | 自动注入模型上下文的最新可见聊天消息条数，正整数 |
| `CONTEXT_TOKEN_LIMIT` | 否 | `500000` | 每轮模型请求的上下文 token 预算，正整数 |
| `MESSAGE_RETENTION_LIMIT` | 否 | `5000` | 正整数，且 ≥ `CONTEXT_MESSAGE_LIMIT` |
| `MODEL_MAX_ROUNDS` | 否 | `6` | 单轮模型调用最大轮次，正整数 |
| `TURN_DEBUG_ENABLED` | 否 | `false` | 只能是 `true` 或 `false`；见下方「排查问题」 |
| `ADMIN_RETRY_SECRET` | 否 | 无 | 手动重试 turn 的管理接口 Secret；仅临时排障使用 |

`LLM_CHAT_COMPLETIONS_URL`、`LLM_MODEL` 是必填但没有默认值，若未设置，配置解析会在首个回调时抛错。建议与 Secret 一起通过 Wrangler 配置或 `--var` 明确设置。

每轮请求模型前，系统都会估算本次请求的 token 数，并预留 10% 的余量。按默认配置，估算超过 450000 个 token 时，系统会从最早的历史消息开始移除，直到请求符合预算。调整只影响本次请求，保留当前消息和工具结果，数据库中的记录不变。如果移除全部历史消息后仍超出预算，系统会保留必要内容，继续尝试请求模型。

### 图片处理与历史搜索

开启识图时，`LLM_MODEL` 需要同时支持图片地址和工具调用。机器人把本批次的新图片和文字一起交给模型，包括 QQ 随引用提供、此前未收到的图片。若引用能明确对应同一会话中的旧图，优先使用已保存的描述。图片读取出错时，机器人可改用纯文字继续对话。关闭识图时，聊天和后台都不会向模型发送图片。

本批次结束后，后台使用同一模型逐张生成描述，每张新图通常多一次请求。描述请求不携带聊天记录或工具，不占用聊天的 `MODEL_MAX_ROUNDS`。回复和后续批次都无需等待描述生成。后台处理失败不会重发 QQ 消息。

上一轮结束后的 45 秒内，如果下一批只有同一发言人的普通文字，机器人会关联这个人上一轮最后一条带图消息。用户明确引用消息时，以引用为准。每张图有描述就用描述，还在识别或未生成有效文字时，可直接把仍可用的图片链接随追问交给模型。这个期限从原消息所在轮次结束时算起，追问不会延长它。模型明确拒绝图片时，保留文字继续回答。

每张图片的描述最多 800 个字符。描述或未识别标记会替换原消息中临时保存的图片地址，随原消息一起清理。未生成描述时，备用链接最多保留到上述期限。普通历史不附图片链接。`conversation_search` 可按描述查找没有配文的图片。升级前只有旧链接、没有描述的记录不会自动补识别。

## 4. 部署

```bash
cd apps/worker
pnpm exec wrangler deploy
```

首次部署会自动创建 `GroupChatAgent` 的 SQLite-backed Durable Object（`migrations` 中已声明 `v1`）。

### 覆盖旧项目

1. 保持原 Cloudflare 账号、Worker 名称 `mikan-utsushi`、实际部署环境、`GROUP_CHAT_AGENT` binding、`GroupChatAgent` 类和既有 namespace；Agent 名称保持 `qq:group:*` / `qq:c2c:*`。这些配置改变可能指向其他数据库。本次是应用表迁移，无须改已有 `migrations.v1`、创建 namespace 或重设 Secret/QQ 回调。
2. 在发布前保留旧代码版本、记录升级前时间，并确认原 DO 的备份/PITR 可恢复。完成上述门禁后，部署包含本次迁移的版本；不要将不理解新表的旧版本长期混入流量，也不要清空旧库。部署命令仍是本节的 `pnpm exec wrangler deploy`，实际生产执行需要授权。
3. 每个会话在同一个 `transactionSync` 中完成身份检查、聊天/Memory/账本/审计导入与旧表移除。失败保留旧库，不确认失败回调；只有成功提交后才启动新队列。未启动的会话不会在部署时被全量扫描。
4. 检查 `qq_identity`、`qq_legacy_turn_ids`、聊天与 Memory、发送屏障和队列推进。旧 running 且没有终止证据的批次会以 `legacy_interrupted` 失败；它不会自动重跑。旧 planned 迁为 unknown，可能缺一条回复，但不会自动补发。
5. 升级不可通过单独回滚 Worker 代码撤销：成功后旧业务表已移除，旧代码会重新建空表。回滚必须配套恢复各 DO 升级前的数据库/备份，并处理恢复点之后已发生的 QQ 发送与新事件；数据库恢复不能撤销外部消息，不能无条件重放。

连续发言版本把应用 schema 升为 2：`qq_deliveries` 改为逐条记录，新增 `sequence` 和 `qq_turn_finishes`，旧版已发送、未知、在途及静默回合保持关闭。部署不需要新增 Cloudflare 类迁移或重设凭据。此升级同样不能只回滚旧代码，必须与相容的数据库版本一起恢复。

UUID 与整数 turn ID 可用 `SELECT legacy_id,turn_id FROM qq_legacy_turn_ids` 查询对应关系。历史原始调试记录在 `qq_legacy_turn_debug`（`attempt`、`payload_json`），当前新尝试的 debug 仍在 `qq_turn_debug`；两者均不进入普通日志或模型上下文。

Cloudflare 的[类迁移](https://developers.cloudflare.com/durable-objects/reference/durable-objects-migrations/)与应用 SQL 表升级是不同层次；[SQLite storage/PITR 文档](https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/)说明原子事务与恢复能力。本项目没有执行生产备份、部署或恢复操作。

## 5. 在 QQ 开放平台注册回调

把回调地址配置为：

```text
https://<你的 worker 域名>/webhooks/qq
```

该端点处理：

- `op 13` 验证握手（`plain_token` / `event_ts` → ed25519 signature，无需签名头）；
- `op 0` 的 `GROUP_AT_MESSAGE_CREATE` / `GROUP_MESSAGE_CREATE` 与 `C2C_MESSAGE_CREATE`。两者字段相同；QQ 也可能在未开全量时把 @ 消息推成 `GROUP_MESSAGE_CREATE`。只有确认圈了 bot 的群消息才会被动回复：`GROUP_AT_MESSAGE_CREATE`，或 `GROUP_MESSAGE_CREATE` 且 `mentions[].is_you === true`。发送时 `msg_id` 用 inbound `d.id`（被动权限，否则会变成主动消息/圈人），`message_reference.message_id` 用 `message_scene.ext` 里的 `msg_idx`（`REFIDX_...`，才会显示成回复到原消息）。

QQ 平台会先发起验证握手，因此部署完成后再注册回调。校验失败会返回 401。

### 按功能选择 QQ 事件

在 [QQ 开放平台的 Webhook 设置](https://bot.q.qq.com/wiki/develop/api-v2/dev-prepare/event-emit/webhook.html)按需选择监听事件。下表使用 QQ 的事件名，后台可选项以当前账号为准。程序不会替你开通任何推送。

**基础建议**　只需要群内 @ 回复和私聊时，选择下表前两项。需要机器人理解未 @ 它的群内对话时，再考虑全量群消息。全量模式会增加处理的消息量和模型调用开销。

| 需要的功能 | 选择的消息事件 | 说明 |
| --- | --- | --- |
| 在群内 @ 机器人 | [`GROUP_AT_MESSAGE_CREATE`](https://bot.q.qq.com/wiki/develop/api-v2/autogen/event/group_at_message_create.html) | 普通群聊入口 |
| C2C 私聊 | [`C2C_MESSAGE_CREATE`](https://bot.q.qq.com/wiki/develop/api-v2/autogen/event/c2c_message_create.html) | 只使用群聊时可不选 |
| 接收未 @ 机器人的群消息 | [`GROUP_MESSAGE_CREATE`](https://bot.q.qq.com/wiki/develop/api-v2/autogen/event/group_message_create.html) | 可选，实际范围还取决于群内接收设置 |

**以下查询无需额外推送。** 群资料、公告、机器人状态、成员、禁言、入群申请数量、黑名单数量和私聊好友资料由机器人按需查询。成员和黑名单查询需 QQ 内邀，禁言和入群申请查询需机器人有群管理员身份。查询当前消息的引用、@ 对象、语音转写、附件、分享卡片和戳一戳使用该条消息已携带的数据。

**入群申请提醒**　需要群内提醒时，勾选 [`GROUP_JOIN_REQUEST`](https://bot.q.qq.com/wiki/develop/api-v2/autogen/event/group_join_request.html)，并将机器人设为群管理员。建议同时勾选 `GROUP_BOT_PROACTIVE_MSG_CHANGE`，让机器人知道 QQ 是否允许发主动消息。仅查询入群申请数量无需勾选这两项。

提醒按群保存，默认关闭。群主或管理员在群里 @ 机器人说「开启入群申请提醒」或「关闭入群申请提醒」即可修改。问「入群申请提醒开了吗？」只查询当前设置。QQ 没有提供发言人身份、同一批消息中有多位发言人或在私聊中时，均不能修改。

开启后，每条新申请都会交给模型决定是否提醒和怎么说，最多发一条，不代为审批。机器人只收到申请是否已自动批准和近期提醒次数，不会收到申请人资料或验证内容。重复推送不会重复提醒。收到 QQ 禁止主动消息的通知后，提醒暂停，恢复时不补发期间的申请。关闭或暂停期间的申请不调用模型。

**群设置**　按需要勾选下表事件。这些变更只更新本群保存的状态，不写入聊天记录或最近事件，也不触发模型。用 `qq_context({"action":"group_state"})` 查询。没有收到变更的字段表示未知。需要群管理功能时，建议同时勾选角色和权限两项。

| 需要保存的状态 | 对应事件 |
| --- | --- |
| 机器人主动消息开关 | `GROUP_BOT_PROACTIVE_MSG_CHANGE` |
| 机器人接收群消息的范围 | `GROUP_BOT_RECV_SCOPE_CHANGE` |
| 机器人的群内角色及获任管理员时的权限 | `GROUP_MEMBER_ROLE_CHANGE` |
| 管理权限逐项变更 | `GROUP_BOT_PERMISSION_CHANGE` |
| 群订阅消息授权 | `SUBSCRIBE_MESSAGE_STATUS`，按模板保存授权状态，不保存订阅凭据 |
| 旧版群推送开关 | `GROUP_MSG_RECEIVE`、`GROUP_MSG_REJECT`，兼容旧推送。[QQ 已合并到接收范围变更](https://bot.q.qq.com/wiki/develop/api-v2/changelog.html)，无需另选 |

**其他可选通知**　使用定时提醒时建议同时勾选机器人入群和退群通知。其余通知按回看需要勾选。用 `qq_context({"action":"recent_events"})` 可查每个会话最近收到的 20 条摘要，包括仅群主或管理员可查的入群申请摘要。下表通知不会触发回复，未开通的事件不会补录。结果为空只表示没有收到记录。

| 希望回看的变化 | 对应事件 |
| --- | --- |
| 群成员加入或退出 | `GROUP_MEMBER_ADD`、`GROUP_MEMBER_REMOVE` |
| 机器人被拉入群或移出群 | `GROUP_ADD_ROBOT`、`GROUP_DEL_ROBOT` |
| 用户添加或删除机器人好友 | `FRIEND_ADD`、`FRIEND_DEL` |
| 私聊主动推送开关 | `C2C_MSG_RECEIVE`、`C2C_MSG_REJECT` |
| 私聊订阅授权数量变化 | `SUBSCRIBE_MESSAGE_STATUS` |
| 点赞、点踩等无需回应的互动 | `INTERACTION_CREATE`，仅记录类型 13、14、15、16、18、19。按钮和快捷菜单回调尚未接入 |

本项目不接收频道事件。

### 群聊定时提醒

在群里 @ 机器人，每条消息安排或取消一项提醒。默认按北京时间理解，其他时区请写明。机器人使用 Cloudflare Agents 自带的定时唤醒，无需配置 Cron Triggers 或新增服务。

| 想做的事 | 发给机器人的话 |
| --- | --- |
| 指定时间 | 明天晚上八点提醒大家讨论周末出游计划 |
| 延迟提醒 | 十分钟后提醒大家集合 |
| 周期提醒 | 每天早上八点提醒大家签到 / 每周五下午六点提醒大家交周报 |
| 固定间隔 | 每隔两小时提醒大家喝水 |
| 授权一次跟进 | 十分钟后提醒大家报名，到时你可以自行安排后续跟进 |
| 查看和取消 | 列出本群的定时提醒 / 取消编号 3 的提醒 |

群成员都能查看本群任务。普通成员只能取消自己的提醒，群主和管理员可以取消本群任何提醒。请用自己的话直接发给机器人，避免引用、转述或多人同时下达指令。私聊无法管理群提醒。固定间隔最短 60 秒。每天和每周分别按首次时间起算，每隔 24 小时和 7 天执行。一次性任务经明确授权后可由机器人再安排一次跟进，跟进不会继续创建新任务。

到点后，机器人读取此时本群最近可见的聊天内容（默认最多 30 条）和群记忆，在本群主动发出至多一条消息。若事项已取消或不宜发送，可以保持安静。排队和模型生成需要时间，实际发送可能稍晚。重复任务错过多次只处理一次。

请在 QQ 群内允许机器人主动发送消息，并建议订阅以下事件。

- `GROUP_BOT_PROACTIVE_MSG_CHANGE` 用于同步主动消息开关。收到关闭通知后跳过到期提醒，恢复后不补发。开关未知时会尝试发送，实际结果取决于 QQ。
- `GROUP_DEL_ROBOT` 和 `GROUP_ADD_ROBOT` 应成对订阅。收到移出通知后清除该群提醒，重新入群后可新建，旧提醒不会恢复。
- 需要参考未 @ 机器人的消息时，订阅 `GROUP_MESSAGE_CREATE` 并在群内开启接收所有消息。机器人只能使用自己收到的记录。

### 群管理指令

群主或管理员在群内 @ 机器人，每次发一条明确的指令。发令人的身份来自 QQ 随消息提供的群内角色。私聊、普通成员、转述、只有昵称却没有实际 @ 的成员操作，以及多人混在同一批的对话均不能执行管理操作。

机器人的权限按群保存。[群成员角色变更](https://bot.q.qq.com/wiki/develop/api-v2/autogen/event/group_member_role_change.html)会告知机器人是否为管理员，获任时通常附带完整授权。[管理员权限变更](https://bot.q.qq.com/wiki/develop/api-v2/autogen/event/group_bot_permission_change.html)只更新发生变化的项目。查询和执行优先使用这些记录，已知无权时直接拒绝。缺少判断所需的记录、QQ 返回管理操作错误，或管理员明确要求同步时，才查询[机器人群内状态](https://bot.q.qq.com/wiki/develop/api-v2/autogen/api/v2_groups_group_openid_bot_state.get.html)。更新权限不会重做失败的操作。

下表省略开头的 @机器人。示例中的 @小白 代表从群成员中实际选择一个人。

| 指令示例 | 执行条件 |
| --- | --- |
| 你有哪些群管理权限？ / 同步群管理权限 | 前者查看现有记录，后者主动更新 |
| 禁言 @小白 10分钟 / 把 @小白 的禁言改为 2小时 / 解除禁言 @小白 | [成员禁言](https://bot.q.qq.com/wiki/develop/api-v2/autogen/api/v2_groups_group_openid_restrict_chat_setting.post.html)只操作一名普通成员。时长用数字加秒、分钟、小时或天，最多 30 天 |
| 把 @小白 移出群聊 | 需开通[移除群成员](https://bot.q.qq.com/wiki/develop/api-v2/autogen/api/v2_groups_group_openid_batch_remove_members.post.html)并获得群主授权 |
| 引用目标消息后说「撤回这条消息」 | [限两分钟内](https://bot.q.qq.com/wiki/develop/api-v2/autogen/api/v2_groups_group_openid_messages_message_id.delete.html)。机器人必须收到并能匹配原消息，撤回普通成员的消息还需群主授权。只接收 @ 消息时，未收到的原消息无法撤回 |
| 同意小白的入群申请 / 拒绝小白的入群申请 / 拒绝小白的入群申请并拉黑 | [审批](https://bot.q.qq.com/wiki/develop/api-v2/autogen/api/v2_groups_group_openid_approval_join_request_member_openid.post.html)与申请提醒相互独立。只在明确要求时一并拉黑 |
| 将小白移出黑名单 | [群黑名单](https://bot.q.qq.com/wiki/develop/api-v2/autogen/api/v2_groups_group_openid_member_blacklist.post.html)需要 QQ 内邀权限 |
| 通知全体成员：今晚八点开会 | 须获群主授权，按提供的原文发送。[每群每自然日一次](https://bot.q.qq.com/wiki/develop/api-v2/server-inter/message/trans/text-chain.html#群聊) |

审批和移出黑名单按完整昵称匹配。名单最多核对 5 页，每页 50 条。没有匹配、重名或无法核对完整名单均不执行。申请人标识、申请编号、验证内容和黑名单明细不会发送给模型。网络中断导致执行结果不确定时，在 QQ 中核实结果后再决定是否发新指令。

## 6. 部署后验证

```bash
curl -s https://<你的 worker 域名>/health
```

期望：`{"ok":true,"service":"mikan-utsushi"}`。

然后在测试群/私聊中：

1. @机器人 发送一条文本，确认收到回复；
2. 连续快速发送两条，确认合并为一个处理回合（2 秒窗口）；模型可在这一回合内发送最多三条回复；
3. 确认日志中没有 `invalid signature` 或 `agent unavailable`。

## 7. 排查问题

机器人静默时，检查模型是否调用了 `send_message`，或直接调用 `finish_turn`。普通 assistant 文本不会发到 QQ，会触发纠正并继续生成，直到显式结束或达到轮数/超时预算。`send_message({content})` 成功后会继续模型循环；`finish_turn({})` 才正常结束，发送结果未知时运行时也会提前关闭。每轮最多三个发送名额；重复执行同一工具任务不会重发。

打开调试落表后，每个 turn 的模型往返都会写进该 Agent 的 `turn_debug` 表，可在 Durable Object 的 SQLite 控制台直接查询：

```bash
cd apps/worker
pnpm exec wrangler secret put TURN_DEBUG_ENABLED   # 输入 true
# 触发一条消息后，重新 deploy
pnpm exec wrangler deploy
```

```sql
-- 按时间顺序看某个 Agent 的全部调试记录
SELECT id, turn_id, attempt, round, event, payload_json, created_at
FROM qq_turn_debug ORDER BY id DESC LIMIT 50;

-- 只看模型每轮返回的原文
SELECT round, payload_json FROM qq_turn_debug
WHERE event = 'model_response' ORDER BY id DESC LIMIT 20;

-- 只看失败原因
SELECT payload_json, created_at FROM qq_turn_debug
WHERE event = 'turn_error' ORDER BY id DESC LIMIT 20;
```

`event` 取值：

| event | 含义 |
| --- | --- |
| `model_request` | 该轮发给模型的完整 messages（含 system prompt）与 tools |
| `model_response` | 模型该轮的原始返回，含 `content` 与 `toolCalls` |
| `turn_error` | turn 失败原因 |

字段：`turn_id`、`attempt`（第几次业务尝试）、`round`（逻辑 generation 轮数）、`event`、`payload_json`（JSON）、`created_at`。`turn_error` 保存结构化错误分类。

手动触发卡住的 turn（仅临时排障使用）：

```bash
cd apps/worker
pnpm exec wrangler secret put ADMIN_RETRY_SECRET
# 输入一个随机的临时 Secret
pnpm exec wrangler deploy

curl -X POST https://<你的 worker 域名>/admin/retry-turn \\
  -H 'Authorization: Bearer <临时 Secret>' \\
  -H 'Content-Type: application/json' \\
  -d '{"agentName":"qq:group:<group_openid>","turnId":"<turn_id>"}'
```

接口只接受 `POST`，成功表示已调用对应 Agent 的 `retryTurn`。恢复后应删除该 Secret 并重新部署；不要长期暴露此管理接口。

**安全警示**：开启后 `qq_turn_debug` 会持久化**未脱敏**的完整模型请求与回复，其中可能包含私聊正文、网页正文和 Memory 内容。此表与已脱敏的 `qq_tool_audit` 相互独立。仅在排查期间开启，完成后关闭并清理：

```sql
DELETE FROM qq_turn_debug;
```

关闭方式：`pnpm exec wrangler secret put TURN_DEBUG_ENABLED` 输入 `false`，然后按已批准的部署方案发布。`qq_turn_debug` 不参与 `MESSAGE_RETENTION_LIMIT` 自动清理，需手动删除。

## 8. 行为调整

人格与聊天行为来自源代码 `apps/worker/src/prompts/system-prompt.md`。修改后需要重新部署；没有 dashboard 或在线提示词编辑。

## 9. 回滚

Cloudflare 控制台可回滚到上一个部署版本。注意 Durable Object SQLite 状态不会随代码回滚，历史消息、Memory、turn 与 delivery 记录保留。

## 10. 清空全部聊天数据并重建数据库

发布新人格提示词时，如果不想让旧聊天记录和 Memory 继续被带进新上下文，可以清空全部 Durable Object 数据并重建空库：

```bash
pnpm db:purge            # 交互确认后执行
pnpm db:purge --yes      # 跳过确认
pnpm db:purge --dry-run  # 只打印将要新增的迁移和执行步骤
```

脚本做的事：先在 `wrangler.jsonc` 里追加一条 `deleted_classes` 迁移并临时去掉 `GROUP_CHAT_AGENT` 绑定部署一次（该 Durable Object 类下的所有群、所有私聊的聊天记录、Memory、队列和进行中的任务一起删除），再追加一条 `new_sqlite_classes` 迁移把同名类重建回来并部署一次（对象从空库开始）。迁移 tag 按现有 `vN` 自动递增。第二次部署会把新迁移写回本地 `wrangler.jsonc`。Git 已忽略该文件，请自行备份，换机器部署时沿用这份配置。

注意：

- 部署会发布当前工作区代码，包括还没提交的提示词改动。
- 两次部署之间有几秒 `GROUP_CHAT_AGENT` 绑定不存在，期间到达的 QQ 回调会报错，QQ 平台会重发消息。
- 数据删除不可恢复，所有群和私聊一起清空。
- 本地开发数据在 `apps/worker/.wrangler/state`，直接删掉该目录即可。

## 安全提醒

- 不要提交 `.dev.vars`、任何 Secret 或真实凭据。
- 不要在日志中输出 Authorization header、完整 prompt、完整网页正文或私聊正文。
- 只有 `send_message` 能产生 QQ 输出；普通 assistant 文本不发送。
- 网页内容一律视为不可信工具输出。

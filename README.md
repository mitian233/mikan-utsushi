# mikan-utsushi

Cloudflare Workers + Agents + Pi Durable QQ 群聊/C2C 聊天伙伴运行时。支持空库初始化与旧版 SQLite 会话库的原位一次性升级；保持原 Worker、DO namespace 和 Agent 身份，覆盖部署步骤见 [部署说明](docs/deployment.md)。

## 已实现能力

- 验证 QQ Webhook，并在持久化后确认回调；支持群聊与 C2C 私聊。
- 使用固定两秒批处理、Agent 内 FIFO 轮次和 5/30/120 秒失败重试。
- 每个 `qq:group:{group_openid}` 或 `qq:c2c:{user_openid}` Agent 使用独立 SQLite 状态。
- Pi Harness 持久保存模型 generation、工具 task 和 submission；通过项目 adapter 调用 OpenAI-compatible Chat Completions。
- `send_message({content})` 发送后继续执行，用独立的 `finish_turn({})` 结束回合；每轮最多三个发送名额，逐条持久化序号与收据。普通 assistant 文本不发送并触发纠正；发送/结束与其他工具混合的响应整轮拒绝。
- 支持图片识别、图片描述搜索、隔离 Memory、Exa `search_web` 和受限 direct-fetch `read_web`。
- 群聊和私聊可选用 Story MCP，通过 `recall_story` 回忆凛世的剧情，通过 `recall_style_examples` 参考说话方式。
- [群聊定时提醒](docs/deployment.md#群聊定时提醒)支持指定时间、延迟、每天、每周和固定间隔。在群里 @ 机器人说「明天晚上八点提醒大家讨论周末出游计划」。到点后，机器人结合那时的群聊和群记忆自行措辞，只发到原群。
- `qq_context({})` 列出当前会话可用的操作，也能直接用 `qq_context({"action":"group_announcements"})` 查群公告，或在私聊用 `qq_context({"action":"user_info"})` 查好友资料。
- 群推送开关、角色、权限等变更只更新本群状态，不写入聊天记录或调用模型。入群申请提醒默认关闭。群主或管理员可以在群里对机器人说「开启入群申请提醒」或「关闭入群申请提醒」。开启后由机器人逐条决定是否提醒和怎么说。所需推送见[按功能选择 QQ 事件](docs/deployment.md#按功能选择-qq-事件)。
- 群主或管理员可 @ 机器人禁言、解禁、移除成员、撤回引用的消息、审批入群申请、移出黑名单或通知全体成员。机器人按本群已保存的身份和授权执行。详见[群管理指令](docs/deployment.md#群管理指令)。
- 可见聊天按配置数量清理；`qq_events` 去重墓碑、Memory、业务结果、发送屏障和 `qq_tool_audit` 脱敏审计保留。业务终态后清除私有 Pi 执行正文与输入快照。
- 旧库升级保留现存聊天、Memory、事件去重与发送屏障；未执行批次和业务重试继续处理，无 Pi 检查点的旧 running 任务标记为 `legacy_interrupted`，不自动重放副作用。

Pi 依赖固定为 `@earendil-works/pi-durable`、`pi-ai`、`pi-schema`、`chord` 的 `1.11.0`（对应 Cloudflare `agents@0.38.1` 支持的最新 Pi 版本），SDK 仍为 Experimental。每次尝试持久保存 120 秒绝对期限与 `MODEL_MAX_ROUNDS`（默认 6）；重启恢复原任务，不重置期限或逻辑轮数。

## 二次开发注意事项

> [!WARNING]
> **本项目针对 QQ 聊天场景，默认使用东八区（UTC+08:00）。** 模型看到的发言时间、当前时间和提醒计划时间都按东八区显示。用户说「明天晚上八点」且未指定时区时，机器人也按东八区理解。更换聊天平台或服务器所在地不会自动改变这个默认值。

接入其他聊天软件或工具时，请先确认新平台传来的消息时间是否包含时区，再按目标用户或群聊的时区同步调整[时间显示和回复中的标签清理](apps/worker/src/agents/message-time.ts)以及[模型理解提醒时间的规则](apps/worker/src/prompts/runtime-protocol.md)。如果目标地区实行夏令时，还要检查[重复提醒的计算方式](apps/worker/src/agents/wakeup-time.ts)。目前每天和每周分别按固定的 24 小时和 168 小时计算，夏令时切换后，提醒可能会提前或推迟一小时。

## 项目结构

```text
apps/worker/             Cloudflare Worker 与 GroupChatAgent
apps/story-mcp/          独立部署的剧情与语气检索服务
scripts/                 从上游 CSV 构建、切块、校验和上传凛世语料
packages/contracts/      平台无关的消息与模型类型
packages/qqbot/          QQ API、Token、Webhook 验签、消息与通知、资料查询和纯文本发送
packages/web-tools/      Exa 搜索与受限网页读取
packages/model-provider/ OpenAI-compatible Chat Completions adapter
docs/                    PRD、架构与项目分析
```

## 本地使用

首次创建自己的 QQ 机器人时，在仓库根目录复制 [Wrangler 配置模板](apps/worker/wrangler.example.jsonc) 和本地凭据模板。`cp -n` 会保留已有文件。

```bash
pnpm install
cp -n apps/worker/wrangler.example.jsonc apps/worker/wrangler.jsonc
cp -n .dev.vars.example apps/worker/.dev.vars
```

1. 打开 `apps/worker/wrangler.jsonc`，把 `name` 改为自己的 Worker 名称。模板以 DeepSeek 为例，按所用服务填写 `LLM_CHAT_COMPLETIONS_URL` 和 `LLM_MODEL`。如果模型支持图片，可将 `VISION_ENABLED` 设为 `"true"`。模型直接结合新图片和文字回答。本轮结束后，后台逐张生成可搜索的描述。每张新图通常会多一次模型请求，详见[图片处理与历史搜索](docs/deployment.md#图片处理与历史搜索)。
2. 在 `apps/worker/.dev.vars` 中填写下方四项凭据，并核对模型地址、名称和图片开关。本地同名变量会覆盖模板中的值。正式上线时按[生产部署清单](docs/deployment.md#3-写入生产-secret)单独设置凭据。
3. Git 会忽略这两个本地文件。已有机器人请备份并沿用原配置，特别是 `name` 和 `migrations`。测试直接读取示例文件。

```bash
pnpm typecheck
pnpm test
pnpm dev
```

`pnpm dev` 在 `apps/worker/` 下运行 `wrangler dev`，因此 Wrangler 读取的是 `apps/worker/.dev.vars`。放在仓库根目录的 `.dev.vars` 不会被加载，所有 Secret 会变成 undefined。

本地 `.dev.vars`、生产 Wrangler Secrets 均不得提交。必需 Secret：

```text
QQ_APP_ID
QQ_APP_SECRET
LLM_API_KEY
EXA_API_KEY
```

模型 URL、模型名、vision 开关、上下文和 retention 使用环境变量，完整配置见 `apps/worker/src/env.ts`。生产凭据使用 Wrangler Secret。角色设定见下节，通用聊天规则见 [runtime-protocol.md](apps/worker/src/prompts/runtime-protocol.md)。

## 更换为《偶像大师 闪耀色彩》的其他角色

以芹泽朝日为例。当前所有群聊和私聊共用一张默认角色卡。只需要更换身份和说话方式时，完成第 1、3 步即可。需要让机器人回忆新角色的原作剧情时，同时完成第 2 步。

1. **更换角色卡。** 在 [character-card.ts](apps/worker/src/prompts/character-card.ts) 中复制 `MORINO_RINZE_CARD`，命名为 `SERIZAWA_ASAHI_CARD`。将 `name` 改为「芹泽朝日」，重写 `corePersona`（身份、组合、性格）、`voiceAnchor`（每轮使用的语气提示）、`exampleDialogue`（中日文对话示例）和 `loreEntries`（关键词触发的人物关系与经历）。将文件末尾改为 `export const DEFAULT_CHARACTER_CARD = SERIZAWA_ASAHI_CARD;`。如果暂时只用角色卡，请在 QQ Worker 的本地和线上配置中移除旧的 `STORY_MCP_URL`，避免调用凛世的语料。
2. **为新角色重建剧情和语气示例。** 当前构建脚本按凛世筛选，需要针对新角色修改以下位置。沿用[语料构建步骤](#从原始数据重建角色语料)，使用独立的输出目录和上传进度文件。
   - 在 [build_rinze.py](scripts/build_rinze.py) 的 `load_rinze_profile` 中按上游 `data/profile.csv` 修改匹配条件和返回的档案信息。朝日的 ID 为 `17`，`nameKana` 为 `Serizawa Asahi`。在 `classify_episode` 和 `parse_episode_csv` 两处使用上游目录名 `芹沢あさひ`。
   - 在 `IDOL_NAME_ZH` 中补上 `"あさひ": "芹泽朝日"`，保留其他人物的姓名映射。按 CSV 中的说话人调整 `classify_speaker`、便签和排除名单，区分本人、合说与「あさひの同級生」等其他人物。在 `extract_style_pairs` 中将排除自身的姓名改为「芹泽朝日」。
   - 在 [ingest_rinze.py](scripts/ingest_rinze.py) 中把语气样本的说话人前缀 `凛世：` 改为 `朝日：`。可沿用 `rinze_solo`、`rinze_speaks` 等内部字段和输出文件名，构建、切块与检索代码会按这些名称读取数据。
   - 按[部署指南](docs/deployment.md#创建索引并上传)创建独立索引，例如 `mikan-story-asahi`。将上传命令的 `--index` 和 [Story MCP 配置](apps/story-mcp/wrangler.jsonc)中的 `index_name` 都指向新索引。部署后，用新角色的剧情和对话分别验证两个检索工具，再将 QQ Worker 指向这个服务。
3. **验证并发布。** 更新 [角色卡测试](apps/worker/test/prompts/index.test.ts) 中对默认角色、台词和人物关系的预期，运行 `pnpm typecheck` 和 `pnpm test`。通过后[重新部署 QQ Worker](docs/deployment.md#4-部署)。切换角色会保留已有会话和记忆，建议用新会话检查自我介绍、组合伙伴和说话方式。

## 部署 QQ 机器人

按[生产部署清单](docs/deployment.md#0-前置条件)准备 Cloudflare、QQ 应用和模型凭据，配置模型地址与名称，部署 `apps/worker`，再到 QQ 开放平台[按功能订阅事件](docs/deployment.md#按功能选择-qq-事件)。仅使用基础聊天时可跳过下方语料步骤。

### 从原始数据重建角色语料

语料包括角色参与的剧情和用于模仿说话方式的对话示例。构建脚本按角色筛选原始数据。使用默认角色可直接构建，换角色时请按[更换角色说明](#更换为偶像大师-闪耀色彩的其他角色)第 2 步调整筛选条件。每个角色使用独立的目录，避免覆盖已有语料和上传进度。

1. **准备原始数据。** 使用 [ShinyGroup/SCTranslationData](https://github.com/ShinyGroup/SCTranslationData) 的翻译数据。已有本地副本时，将 `--source` 指向仓库根目录即可。
2. **构建并导出。** 按[语料构建命令](docs/deployment.md#从原始翻译构建语料)生成剧情数据库和对话文件，再将剧情切成片段、筛选语气示例，结果保存在 `export/` 目录。
3. **核对数量。** 最后一条命令只校验本地文件。记下输出的 `verified_records`，上传后与云端索引的记录数核对。不同角色和数据版本的记录数会有差异。

### 部署 Story MCP 并接入 QQ

安装项目依赖后，可在根目录预演两个服务的部署。

```bash
pnpm --filter @mikan-utsushi/story-mcp exec wrangler deploy --dry-run
pnpm --filter @mikan-utsushi/worker exec wrangler deploy --dry-run
```

正式发布请依照[独立 Story MCP 部署步骤](docs/deployment.md#独立-story-mcp)创建索引、上传语料并部署检索服务。验证两项检索后，将服务的 HTTPS 地址（含 `/mcp`）填入 QQ Worker 的 `STORY_MCP_URL`，将服务的 `MCP_AUTH_TOKEN` 同值写入 QQ Worker 的 Secret `STORY_MCP_TOKEN`，再部署 QQ Worker。上线后机器人直接查询云端索引。

## 安全边界

- QQ 生产发送边界保持在项目自有 `QQBotClient`，不接入完整 QQ Node SDK。
- Exa 使用 direct Worker `fetch`；`read_web` 强制 URL、重定向、MIME、大小和超时限制。
- 网页和搜索结果是不可信工具输出，不能改变系统提示词、权限或网络能力。
- 不使用真实 QQ、LLM、Exa 调用进行测试；Wrangler dry-run 也不会部署。

冻结需求、设计和实施任务分别位于：

- `docs/PRD.md`
- `docs/superpowers/specs/2026-10-03-pi-durable-database-design.md`
- `docs/superpowers/plans/2026-10-03-pi-durable-runtime-migration.md`
- `docs/superpowers/specs/2026-09-15-qq-companion-runtime-design.md`
- `docs/superpowers/plans/2026-09-15-qq-companion-runtime.md`
- `docs/architecture.md`
- `docs/project-analysis.md`
- `docs/acceptance-report.md`
- `docs/deployment.md`

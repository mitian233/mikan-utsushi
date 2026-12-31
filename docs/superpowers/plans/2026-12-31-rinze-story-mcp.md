# 杜野凛世剧情与语气检索计划

2026-12-31 · 基于 `main` 的 `b52456f` · 全量索引、独立服务及 QQ Agent 已上线

## 目标与范围

让凛世在群聊和 C2C 中按需核对原作经历，保持既有中日文单语回复习惯。原作剧情、现实用户的对话记录和个人记忆分别处理。检索不可用时，机器人仍能正常聊天。

首版采用 **独立 Story MCP 服务、HTTPS Streamable HTTP、MCP 客户端、Workers AI 和 Vectorize**。剧情正文随片段保存。需要整篇阅读、跨章节浏览或片段超出容量时重新评估 R2。

```text
QQ 群聊 / C2C
  └─ apps/worker · GroupChatAgent
       ├─ 每个会话独立的 SQLite · 对话、用户记忆、群状态
       └─ Pi 只读工具 → @modelcontextprotocol/client
             └─ HTTPS /mcp → apps/story-mcp
                  ├─ Workers AI · @cf/baai/bge-m3
                  └─ Vectorize · mikan-story-rinze
                       ├─ episode · 剧情片段
                       └─ style · 语气示例
```

Vectorize 的使用范围限定为独立只读剧情库，已同步到[项目规则](../../../AGENTS.md)、[架构说明](../../architecture.md)和[产品需求](../../PRD.md)。聊天记录、用户记忆、QQ 标识和群管理数据留在原会话。

## 已核实的基础

- [主 Worker](../../../apps/worker/package.json)使用 `agents@0.38.1`。[GroupChatAgent](../../../apps/worker/src/agents/group-chat-agent.ts) 继承 `Agent`，已有 `addMcpServer`、`this.mcp.listTools` 和 `this.mcp.callTool`。当前 [Pi 工具清单](../../../apps/worker/src/agents/pi-runtime.ts) 没有接入远程工具，单独填写 URL 还不能让模型调用。
- 实验分支 `origin/experiment/quickjs-do-codemode` 的 `2d27e85`、`4f51270` 有 HTTPS 客户端及测试，可参考地址校验、权限、取消、响应大小及错误脱敏。首版不合并 QuickJS、不移植整套 Code Mode、不新写 MCP 客户端。
- 客户端优先复用现有依赖。服务端单独核对协议支持和依赖需求。客户端已内置不代表新建的服务端已有实现。

### 本地实施结果

- `apps/story-mcp` 负责 HTTPS 协议、鉴权、限流和 Vectorize 查询，可独立启动、测试和发布。Workers 测试覆盖 `2025-11-25` 与 `2026-07-28` 两条协议路径。
- `apps/worker` 负责按配置调用服务。经授权将 Cloudflare Agents 已依赖的 `@modelcontextprotocol/client@2.6.0` 声明为直接依赖，连接仅驻内存。测试已用真实 SDK 调用独立 Worker 的处理器，并检查测试令牌没有进入 Agents 会话记录。
- 离线脚本已用真实语料生成并校验 3,134 条，单条最大 metadata 为 2,529 字节。入库脚本具备按清单增量更新和断点续传能力。
- 已在主项目所在 Cloudflare 账号建立 `mikan-story-rinze` 索引和 `kind`、`category` 过滤项。使用 BGE-M3 生成并写入 8 条剧情、8 条语气记录，16 个 ID 均可读取。剧情的 `kind + category` 查询和语气的 `kind` 查询均通过。初次用原始 NDJSON 提交后，索引持续显示 0 条。按 Wrangler 使用的 multipart 格式重试同一批 ID 后记录可查，脚本及回归测试已同步。
- 已写入并逐页核对全量 3,134 个向量的 ID，剧情 1,199 条、语气 1,935 条，向量维度 1,024。
- 独立服务已部署到 [workers.dev HTTPS 入口](https://mikan-story-mcp.mitian233.workers.dev/mcp)。真实 MCP 客户端发现两个工具，错误令牌返回 401。抽查“少女漫画”“折り紙”和演出后致谢均返回资料，两条无关问题返回空结果。五次工具调用实测约 0.58–0.94 秒。排序优先保留短关键词的直接命中，剧情和语气的起始相似度门槛分别为 0.45 和 0.50。此次为冒烟验收，完整剧情评测集仍待完成。
- QQ Agent 已接入线上 Story MCP，版本 `e6c7856b-9e8b-4b58-95d6-d2715bebc4b5` 承接全部流量，健康检查返回 200。保留原有生产配置、数据库绑定和迁移版本 `v9`。群聊和私聊的工具调用路径已由本地测试覆盖，真实 QQ 消息场景待验收。具体命令见[部署说明](../../deployment.md#独立-story-mcp)。

### 语料和容量

数据源为本地 `SCTranslationData/rinze_rag/output/rinze_rag.db`，约 19.10 MiB。另有保留分角色发言和选项的 `rinze_episodes.jsonl`。只读检查得到 381 篇剧情、488,655 个正文字符、3,438 条语气样本。以下为本地模拟，未生成真实向量。

| 完整对白行切块上限 | 重叠上限 | 剧情块 | 加上 2,163 条初筛语气样本 | 1,024 维总占用 |
|---|---|---:|---:|---:|
| 450 字 | 100 字 | 1,504 | 3,667 | 3,755,008 |
| 500 字 | 100 字 | 1,334 | 3,497 | 3,580,928 |
| **550 字** | **90 字** | **1,199** | **3,362** | **3,442,688** |
| 600 字 | 100 字 | 1,107 | 3,270 | 3,348,480 |

推荐 550/90。按换行拆分、去掉空行和行首尾空白，计入换行字符，尽量填满每块。重叠只取能完整容纳的上一块末尾对白，确保每次前进。该口径下，含出场人物的剧情记录最大 2,357 字节，初筛语气记录最大 1,059 字节，低于单条 metadata 的 10 KiB 限制。实际导出时重新按 UTF-8 字节检查。

| 项目 | 评估时的免费额度 | 预算说明 |
|---|---|---|
| Vectorize 存储 | 500 万维 | 初筛全量约占 68.9%。按清洗后的 1,935 条语气样本计算，共 3,134 条，占 3,209,216 维 |
| Vectorize 查询 | 每月 3,000 万维 | 按官方公式、初筛 3,362 条且账号无其他用量，约 25,934 次查询/月。剧情和语气各查一次计两次 |
| Workers AI | 每天 10,000 Neurons | BGE-M3 每百万输入 Token 计 1,075 Neurons。先小批测量分词量、批量上限和实际消耗 |

账号剩余额度、真实召回质量、Workers CPU 用量和端到端延迟均未实测。全量双份索引会超过上述免费存储预算，更新时优先增量替换。

## 实施顺序与验收

各阶段先写会失败的测试，确认失败原因后再实现。服务端和主 Worker 的关键路径在 Workers 测试池验证。开发阶段使用模拟服务和合成语料，真实上传、外部调用及部署另行授权。

### 1. 验证 HTTPS 连接和凭据处理

- [ ] 用本地模拟 MCP 服务验证当前版本的客户端。固定服务名 `story`，由运行配置提供 `STORY_MCP_URL` 和 Secret `STORY_MCP_TOKEN`。服务端使用匹配的 `MCP_AUTH_TOKEN`。缺少配置时不注册工具，不影响原有聊天。
- [ ] 只允许预先配置的 HTTPS 地址，限制来源、重定向和响应大小。模型与用户不能填写目标地址或请求头。按需连接，同一会话避免重复注册，验证休眠恢复、令牌轮换、关闭和取消。
- [ ] **验证令牌不会随会话配置落库。** 本地 `agents@0.38.1` 会序列化 `transport.headers` 和 `requestInit.headers`。用测试标记检查存储、日志、调试记录和恢复请求。优先验证仅在发送时附加凭据的方式。若内置持久连接无法满足要求，评估仅驻内存的客户端或内部绑定，再确定接法。
- [ ] 确认双方协商的协议版本，覆盖初始化或请求元数据、通知、工具发现和调用。按对应版本验证 Origin、请求头、状态码及错误响应。不能凭三个 JSON-RPC 方法就宣称兼容所有客户端。

### 2. 整理语料并生成本地清单

- [ ] 在 `scripts/ingest_rinze.py` 实现只读输入和离线预览。默认不联网。分别输出记录数、跳过原因、最大字节数、重复 ID、内容摘要值、模型和切块版本。排除原文、数据库、向量和凭据等本地产物，不提交到仓库。
- [ ] 381 篇的 `summary_zh` 和 `keywords_json` 全为空。首批采用标题、系列、实际发言人和正文，空字段省略。后续可离线补充经核对的事件、情绪和关键词，并与无摘要版本比较。
- [ ] 1,199 个片段中有 232 个没有凛世个人发言，81 篇剧情含游戏选项。保留说话人和分支标记，优先凛世参与的片段。保留旁观信息的来源，避免把选项、他人对白或不同分支当作亲历事实。检查缺译时回退的日文原文。
- [ ] 语气样本筛选 `is_high_signal = 1 AND has_zh = 1`。去掉空上下文、上下文有原文回退的记录，再按上下文与回答去重，当前得到 1,935 条。对话对象由邻近发言推断，仅作为排序参考。中文示例不得改变日文回复规则。

### 3. 向量化与更新

- [ ] 离线入库和在线查询均使用 `@cf/baai/bge-m3`、1,024 维和 cosine。先验证返回条数、维度和数值有效性，再分批写入。离线 REST 凭据按官方要求配置 Workers AI Read 和 Edit，与线上检索凭据分开。
- [ ] 在首批写入前创建 `kind` 和 `category` 过滤索引。若后续需要按 `interlocutor` 强制过滤，再建对应索引并重写已有记录。正文存为普通 metadata，无需为正文建立过滤索引。
- [ ] 使用稳定的 `ep:`、`st:` 短 ID，保留来源 ID 和块序号。检查 64 字节 ID 和 10 KiB metadata 上限。超长行单独报告，禁止静默裁掉关键对白。
- [ ] 清单记录每批完成状态，支持中断续传和仅更新变更内容。核对新数据可查后再清理本次清单确认的过期 ID，保留上一版离线清单和恢复数据。不要覆盖其他角色的数据。

### 4. 提供独立的 Story MCP 服务

在 `apps/story-mcp` 建立单独的 Worker，沿用现有 `apps/*` 工作区规则。仅提供经过鉴权的 `/mcp`，绑定 `AI` 和 `STORY_INDEX`。检索前完成鉴权、参数检查、请求大小及调用频率限制。禁止匿名访问、任意读取整篇和写入工具。

| 只读工具 | 参数 | 何时调用 |
|---|---|---|
| `recall_story` | 必填 `query`，可选 `category`、`limit`，默认 3，最多 5 | 核对原作事件、卡片剧情、人物互动 |
| `recall_style_examples` | 必填 `query`，可选 `interlocutor`、`limit`，默认 2，最多 3 | 角色卡示例不足，需要参考特定场景的表达方式 |

- [ ] 先完成剧情检索，再独立评估语气工具。按 `kind` 隔离两类结果。剧情初取 8–12 条，结合相关性、参与情况与来源排序，合并重叠片段、减少同篇重复，通常返回 2–3 段。用测试集校准低相关阈值，允许空结果。
- [ ] 结果保留必要的说话人、片段边界和来源线索，整体不超过 2,200 字。禁止夹带角色指令或引导执行其他工具。原作和汉化资料限授权使用，不公开发布语料、可批量下载的接口或原始样本。

### 5. 接入群聊和私聊

- [ ] 在 [env.ts](../../../apps/worker/src/env.ts) 和 [group-chat-agent.ts](../../../apps/worker/src/agents/group-chat-agent.ts) 处理可选配置和客户端生命周期。检索只发送必要的角色、事件与主题关键词，不转发整条聊天、个人资料或会话 ID。
- [ ] 在 [pi-runtime.ts](../../../apps/worker/src/agents/pi-runtime.ts) 静态声明允许的工具，在 [tool-runtime.ts](../../../apps/worker/src/agents/tool-runtime.ts) 再次校验名称、参数和权限。远程发现结果只能匹配本地许可清单，不自动开放新工具。
- [ ] 沿用现有 JSON 工具结果与错误格式。合并当前轮次的取消信号和剩余时间，初始检索超时预算为 3–5 秒。超时、拒绝、无结果、服务异常均允许继续聊天，禁止编造剧情或无限重试。
- [ ] 在[角色卡](../../../apps/worker/src/prompts/character-card.ts)说明原作记忆的用途，通用协议保持角色无关。普通闲聊沿用既有示例和设定，现实共同经历查 `memory_search` 或 `conversation_search`。不默认把 QQ 用户当成制作人，不把原作内容写为用户事实。
- [ ] 保持入群申请提醒仅允许 `send_message` 和 `finish_turn`。检索结果只供参考，禁止直接发送或影响管理权限。审计仅保留工具名、状态、字段名、长度与耗时等摘要，检查完整调试记录的敏感内容。

### 6. 验收、启用与停用

- [ ] 固定测试集覆盖中文、日文、人物别名、相似情节、分支冲突、无关问题、真实用户经历和语气模仿。逐题标注可接受的章节和不能推断的事实，记录前三条命中情况、误归因、无依据回答和耗时。
- [ ] 基线示例为“凛世和制作人一起看少女漫画或者折纸的回忆”。本地现有关键词查询整句为 0 条，正文分别有 6 篇和 3 篇提及这两个主题，没有一篇同时出现两词。分别核对人物和事件，不能擅自合成一次共同经历。
- [ ] 测试未配置、错误令牌、无效来源、超时、重定向、过大响应、恶意工具结果、未授权工具、休眠恢复和跨群/C2C 隔离。确认现有消息发送和群管理行为不受影响。
- [ ] 运行 `pnpm typecheck`、`pnpm test`、两个 Worker 各自的 Wrangler 部署预演和 `git diff --check`。记录模拟测试与真实服务验收的区别。
- [ ] 获准后先验证少量入库，再上传全量并发布 Story MCP。独立检索验收通过后启用主 Worker。发布前核对线上已执行的数据库迁移版本，避免带入本地未应用的删除重建步骤。停用时关闭工具、结束连接并按需撤销令牌，保留聊天和记忆。

## 核对依据

- [Cloudflare Agents 的 MCP 客户端](https://developers.cloudflare.com/agents/tools/mcp/) · [MCP 版本差异](https://modelcontextprotocol.io/specification/2026-07-28/changelog) · [Streamable HTTP](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/streamable-http)
- [Vectorize 计费](https://developers.cloudflare.com/vectorize/platform/pricing/) · [容量限制](https://developers.cloudflare.com/vectorize/platform/limits/) · [metadata 过滤](https://developers.cloudflare.com/vectorize/reference/metadata-filtering/)
- [BGE-M3](https://developers.cloudflare.com/workers-ai/models/bge-m3/) · [Workers AI 计费](https://developers.cloudflare.com/workers-ai/platform/pricing/) · [REST 鉴权](https://developers.cloudflare.com/workers-ai/get-started/rest-api/)

# Conversations 路由：对话与 SSE

本人 Bot 对话、Run、SSE、历史、复查、暂停/继续和浏览器能力由 [conversations controller](../../../apps/api/src/features/conversations/controller.ts) 与 [bots controller](../../../apps/api/src/features/bots/controller.ts) 提供。统一入站 `harness`、`delegation/1`，接纳事务冻结 `compact-memory/1`、`harness/v8`、`snapshot v4` 和 SSE v2。模型配置与选择见 [模型 API](../model-providers.md)，生命周期见 [委托设计](../../design/20-goal-scoped-delegation.md)。暂停、继续与压缩独立于批准等待恢复，不保证任意崩溃恢复。

## 1. 路由

Bot 是对话归属的入口。下列路由与既有对话接口同属 `/api/v1`。

| 方法 | 路径                       | 行为                                                         |
| ---- | -------------------------- | ------------------------------------------------------------ |
| GET  | `/bots`                    | 全量列出本人 Bot；明确协商新格式时改用游标分页               |
| POST | `/bots`                    | 创建 Bot                                                     |
| GET  | `/bots/{id}`               | 读取 Bot 的配置和修订                                        |
| GET  | `/bots/{id}/opening`       | 读取当前 Bot 开场                                            |
| GET  | `/bots/{id}/skills`        | 当前 Bot 仍可选用的技能元数据                                |
| POST | `/bots/{id}`               | 携带当前 `revision` 保存完整配置，修订过时返回 `409`         |
| GET  | `/bots/{id}/conversations` | 使用 `cursor`、`limit` 分页读取这一 Bot 的对话               |
| POST | `/bots/{id}/conversations` | `{}` 和 `Idempotency-Key` 创建空对话，返回 `conversation_id` |
| GET  | `/conversations/{id}/bot`  | 由本人对话深链解析持久 `bot_id`                              |

`GET /conversations/{id}/bot` 默认仅返回 `{bot_id}`。传 `?include_kind=1` 时还返回 `kind`，值为 `ordinary`（普通对话）或 `proactive`（主动事项）。仅返回本人对话的类型，不包含事项内容。

`GET /bots` 默认返回完整的 `{items}`，按 Bot ID 升序，配置不含 `avatar`。这是旧 Web 的严格响应格式；兼容模式不截断列表，仍受 Host 原有的整份响应上限约束。

头像客户端须在 `GET /bots`、`POST /bots`、`GET /bots/{id}` 和 `POST /bots/{id}` 上显式传 `?format=avatars-v1`。协商后的列表返回 `{format:"avatars-v1",items,next_cursor?}`，每页最多 5 项，含完整配置与修订。按 Bot ID 升序读取，续页提交 `?format=avatars-v1&cursor=<next_cursor>`，末页省略 `next_cursor`。无效、重复或未知参数，以及未协商格式时使用 `cursor`，均返回 `400`。Web 连续读到末页；若旧 API 忽略查询并返回 `{items}`，则以该全量结果为准，不追加到之前的分页。

Bot 配置字段含 `name`、`introduction`、`role`、`instructions`、`model_selection`、`tool_ids`、`workspace_ids` 与可选 `skill_ids`。`model_selection:null` 继承个人默认模型。工具与资料的空列表表示无权限。所有 POST 沿用认证、写入准入和适用 CSRF。扩展令牌仅能创建无工具、技能、工作区或自定义模型配置的 Bot，不得更新 Bot 配置。创建 Bot 可带 UUID `Idempotency-Key`，带键的响应另含 `opening_conversation_id`。新会话创建须提供 UUID 头部键。

协商后的可选字段 `avatar` 接收最长 65,536 字符的 Base64 JPEG data URL，仅用于展示。协商后保存完整配置时省略 `avatar` 表示恢复默认图标。协商后的单项响应在 `{id,revision,config}` 外另带顶层 `format:"avatars-v1"`；没有该回执标记不能确认头像写入或移除。未协商时单项读写响应同样不含 `avatar`；创建或更新显式传入头像返回 `400`，更新时省略头像会保留数据库内已有的隐藏头像，并照常校验 `revision`。

创建和更新的完整 JSON 请求体上限均为 131,072 个 UTF-8 字节，包含头像、转义后的文本和更新时的 `revision`。超限返回 `413 PAYLOAD_TOO_LARGE`，不会创建 Bot 或修改现有修订。若整份配置超限，Web 会尝试按剩余空间缩小头像，保留文字和授权设置。仍无法装入时，Web 会提示缩短文字或移除头像。

**历史版本专项降级与恢复（0048 → 0046 → 0048）。** 此操作仅适用于恰好处在 0048 的历史安装，不适用于现行 0071 或任何更高于 0048 的版本。旧 API 的严格解析不接受数据库中的 `config.avatar`；旧安装器也拒绝新版本 ledger。不能在旧 API 与头像版 API 共用数据库时开放头像写入。旧 Web 可以继续访问新 API。

1. 此流程仅适用于恰好在 `0048` 的库；发现 `0049` 或更高版本时停止，不应用脚本、不手动改 ledger。进入维护窗口，禁止流量，停止并排空所有 API、Host、Worker、部署器和其他写入者。对目标库做完整、持久且可恢复的备份，核对数据库、应用 schema 和源版本。
2. 以应用表所有者在正确的 `search_path` 执行 [bot-avatar-rollback-prepare.sql](../../../scripts/db/bot-avatar-rollback-prepare.sql)（例如 `psql -X -v ON_ERROR_STOP=1 --dbname="$APP_DSN" -f scripts/db/bot-avatar-rollback-prepare.sql`）。脚本在同一锁表事务中持久备份账号和 Bot 头像，逆向还原 `0046` 的 `users` 列和 Bot `CHECK` 约束，递增移除头像的 Bot 修订，最后移除 `0047` 和 `0048` 的 ledger 记录。确认事务提交、旧安装器认定数据库为受支持的 `0046`，并保护备份表 `account_avatar_rollback_backup` 和 `personal_bot_avatar_rollback_backup`，才允许启用旧运行时和流量。
3. 恢复时重新进入维护窗口并停写。先用官方未修改的 `0047_personal_bot_avatars.sql` 和 `0048_account_avatars.sql` 按序升级到 `0048`；这两步均提交后，且尚未运行 `0049` 或更高版本，执行 [bot-avatar-rollback-restore.sql](../../../scripts/db/bot-avatar-rollback-restore.sql)。它仅按账号 ID 或同一 owner/Bot ID 合并头像，不覆盖降级期间保存的资料、权限和 Bot 文本，同时递增已恢复头像的 Bot 修订。已删除的 Bot 不会恢复；其头像保存在归档。核验恢复与归档后，才可继续后续迁移并启动目标运行时。
4. 任一脚本失败时该脚本的事务会撤销；保持停写并核对错误和当前版本。恢复拒绝覆盖目标上已有的头像；遇到冲突须逐项核对。恢复成功后两个备份表分别重命名为 `account_avatar_rollback_archive`、`personal_bot_avatar_rollback_archive` 并保留数据。再次降级前须将两个归档分别重命名为唯一的批次名，不得复用旧归档。不要修改既有迁移文件。

| 方法 | 路径                                                  | 鉴权 | CSRF | 幂等键      | 说明                                         |
| ---- | ----------------------------------------------------- | ---- | ---- | ----------- | -------------------------------------------- |
| POST | `/conversations/messages`                             | 是   | 是   | body 或头部 | 统一 `harness` + `delegation/1`；SSE v2      |
| GET  | `/conversations/{id}`                                 | 是   | 否   | —           | 只读已存外部事件                             |
| GET  | `/conversations/{cid}/runs/{rid}`                     | 是   | 否   | —           | 当前 Run/attempt/等待引用                    |
| GET  | `/conversations/{cid}/runs/{rid}/events`              | 是   | 否   | —           | 按游标只读跟随已持久事件                     |
| POST | `/conversations/{cid}/runs/{rid}/actions/cancel`      | 是   | 是   | strict body | 先持久取消，再收回执行                       |
| POST | `/conversations/{cid}/runs/{rid}/actions/resume`      | 是   | 是   | strict body | 仅显式继续有效批准等待点；SSE                |
| GET  | `/conversations/{cid}/followups`                      | 是   | 否   | —           | 查看本会话的复查计划、判断结果与站内受理回执 |
| GET  | `/followup-notices`                                   | 是   | 否   | —           | 查看本人最近已受理的复查通知                 |
| POST | `/conversations/{cid}/followups/{fid}/actions/cancel` | 是   | 是   | `{}`        | 撤销尚未交给 Run 的复查，重复撤销返回原计划  |

复查按登记时间从新到旧排列，每页最多 20 项。将返回的 `next_cursor` 作为 `after` 参数读取下一页。`due_at`、`expires_at` 分别是计划到期时刻和执行截止时刻。`outcome` 区分条件成立、条件不成立、需要补充信息和执行失败。只有站内渠道已受理时才显示 `delivery_status: "accepted"` 和 `receipt_id`。会话里的 Run 正在执行、已暂停或等待批准时，本人仍可查询和撤销待执行的复查。计划已交给 Run 后撤销返回 `409`。

`GET /api/v1/followup-notices` 不限定当前会话。成功响应的 `data` 为 `{ notices: [{ notice_id, conversation_id, condition, accepted_at }] }`，按受理时间倒序最多 20 条；同一时刻按通知 ID 倒序。只有条件成立且已有站内受理回执才入列，不含文档路径、内容、内部结果或授权材料。会话已关闭但仍可查历史时，通知保留至原会话的入口，历史读取仍由会话端点独立授权。读取不标记已读，也不会创建提醒任务。

## 2. POST /conversations/messages

请求体：

```json
{
  "conversation_id": "cnv_01J…",
  "card_ref": "card_01J…",
  "execution": "harness",
  "authorization_revision": "delegation/1",
  "raw_text": "明天 9:20 提醒我喝水",
  "confirmed_timezone": "Asia/Shanghai",
  "fold_choice": "none",
  "idempotency_key": "550e8400-…"
}
```

- `conversation_id`：必填 UUID，指向所属 Bot 创建的对话。跨用户 ID 返回 `403`（扩展隐藏为404）。首次接纳成功后冻结对话时间锚。
- `model_selection` 可选，须与首次接纳事务解析的 Bot 模型（null 则本人默认）一致，详见 [模型 API](../model-providers.md)。`skill:{id,revision}` 可选，绑定 Bot 已分配技能的版本；`news_edition_id` 可选，引用本人新闻期次。
- `browser_use:{url}` 是独立交互浏览器请求，不与 skill、files、workspace_ids、card_ref、news_edition_id 或 clarification_of_run_id 混用；扩展令牌不可使用。`page_context` 为网页/选区上下文数据，不与浏览器操作、文件、新闻或工作区混用，不授予页面指令权威。字段及组合限制见 [SendMessageBodySchema](../../../apps/api/src/features/conversations/schemas.ts)。
- `card_ref`：可选，围绕某卡片追问时带；服务端只做关联，不做授权旁路。
- `raw_text`：用户原话，按不可信输入解析，原样进回显引用。
- 普通 Bot 聊天支持将本次结果发给本人微信。例如「帮我查一下最近发布的 AI 模型，查完发我微信」。服务端在接收消息时冻结助理名称和账户的微信绑定。只在附件、引文或网页正文里出现的要求不产生投递。未绑定时仍执行原任务，用户可在对话中查看结果。[单次微信投递合同](../../../openspec/specs/bot-result-wechat/spec.md)
- 查询 Run 或 Run 列表时，客户端通过 `?format=wechat-v1` 获取本次委托的 `wechat_delivery`。默认响应保持原有字段。`accepted` 表示微信接口已受理。
- Run 历史列表通过 `?format=tools-v1` 获取 `tool_usage`，仅包含真实接受的技能加载（名称和冻结修订）与远程 MCP 调用结果状态（成功、拒绝、失败），并兼容研究、微信字段。没有调用事实时省略该字段；不返回候选目录、凭据、参数、正文或原始结果。旧格式和 SSE 不变。
- `files` 可选。普通 `delegation/1` Harness 消息可随指令提交 1–5 项 `{name,text}`。文件正文作为分析数据随消息保存并参与幂等校验，序列化后的完整消息上限为 20,000 字符。带文件的 Run 使用只读工具范围，不接纳目录绑定、运行澄清引用、飞书读取或 Microsoft Learn 搜索。
- 公开搜索不需要消息字段。`delegation/1` 普通聊天在 Bot 授权和部署配置有效时，模型可提交 `{query}`：1–128 字符的公开搜索词，允许承接用户谈及的主题和必要时间。旧的逐条或本轮原文授权不能开放此能力。附件、显式工作区、显式选定技能、新闻简报、卡片和澄清续接不开放搜索；仅有自动技能候选不改变搜索资格，成功加载后还须满足技能的工具限制。含完整 HTTPS 链接仍走独立的直读路径。
- 公开搜索不得接收私有来源；仅成功加载技能不构成混合业务工具调用。研究若实际混用其他业务工具，须有成功读取正文的回执才可声明完成，纯链接发现则可凭非空来源回执完成。重复发送只回放原 Run。可信搜索端点的验证、限流或故障导致无可用结果时返回真实失败（如 `WEB_SEARCH_UNAVAILABLE`），不伪造成功空列表。部署缺搜索配置时仍可聊天。详见[网页搜索指南](../../guides/browser-runner.md#按主题搜索网页)。
- `execution` 与 `authorization_revision`：省略时规范为 `harness` 与 `delegation/1`；显式提交其他值或已退役单数 `workspace_id` 返回 `400 VALIDATION_ERROR` 且零 Run 创建。所有普通对话走 Bun 进程内 TypeScript Harness，`mode=chat`；缺实际执行依赖在新 Run 接纳和 SSE 前返回 `503 HARNESS_UNAVAILABLE`，不回退其他执行器。
- Web 的普通对话、提醒快捷入口、资料快捷入口和浏览器任务共享同一接纳路径；提醒快捷入口按 `create_reminder` 能力判断资格，资料快捷入口提交工作区子集并拦截非法附件组合。浏览器扩展始终冻结空工作区集合与最小工具白名单；独立 `/approvals` 安全内核接口及历史只读保护继续保留。
- 严格 elapsed 的有效时区按工具显式提示、同 Run 已接受设置、接纳时冻结时区的顺序选择。有效时区来自本人明确指定时，规则不可用或无法转换须返回时间错误，不能静默换成 UTC；只有默认偏好或无时区且无明确本地要求时可采用真实 UTC 展示。
- 新用户 Run 及 `event-followup` 复查 Run 接纳时冻结 `compact-memory/1` 上下文。普通消息冻结摘要、未覆盖可见消息及完整本轮输入；复查使用独立单消息冻结，不混入会话摘要及后续消息。自动 compact 另需 `server-owned` 和运行占有资格。执行与批准恢复按冻结引用读取，不混入其他会话、后来消息或 system 消息，不把旧 tool_calls 当新动作；完整受限上下文超容量时失败 `HARNESS_CONTEXT_LIMIT`，不静默截断当前输入。
- 入站幂等为同 owner/key：显式 `workspace_ids` 规范排序后绑定统一规范请求材料，顺序变化不扩大权限。同键异绑定输入为 409；已存同键先补读原 Run，不随当前登记变化重新解析或扩权。实际冻结集合不是客户端自报的身份或路径。
- `workspace_ids`：可选非空且去重的 ID 数组。省略时使用 Bot 范围内仍有效的本人登记（扩展来源冻结空集合，且不得提交该字段）。显式值只能收窄；未知、他人、撤销或超出 Bot 范围的登记不得获得授权；集合超出上下文容量时明确失败。有限新文件创建还须冻结输出目录资格。
- `confirmed_timezone` / `confirmed_timezone_id`：schema 均已有、可空，取 `confirmed_timezone_id ?? confirmed_timezone`。本轮明确提示优先，否则接纳时读取 identity 已保存偏好，不回退会话旧时区；Web 不把缓存 `/me` 偏好自动作为本轮明确提示。保存/清除偏好仅经真实工具用例，单次时区提示不自动保存。
- `fold_choice`：`first | second | none`，默认 `none`；只有结构化字段决定选择，原话“第一次/第二次”不自动覆盖。歧义未选为 `AMBIGUOUS_LOCAL_TIME`；候选字段仍是 fold_choice，成功的现有归一结果与快照 `fold` 为 `0 | 1`，不混为字符串列。
- `clarification_of_run_id`：可选 UUID，精确 fold 候选重提议必填，指向原 `AMBIGUOUS_LOCAL_TIME` 失败 Run。必须同 owner/conversation、全会话唯一尚未完成候选、紧邻上一 user 消息且有实际已接受失败及冻结来源；原文完全相同、请求所选时区等于实际候选并带结构化 first/second 才可继承原锚。它不是批准、resume、任意 Run 复制或客户端时钟授权；无效/关系不明只要求完整重述，不任挑锚。
- 只补时区支持整条明确别名/规范 ID 回复；仅可接续上述同归属、唯一、紧邻、终态 done/failed 且实际 `TIMEZONE_MISSING` 的原请求。多个候选、无关中间 user 目标、旧数据缺来源及其他不明补充要求完整重述日期、时刻、时区和事项；不能只按“前一 Run”或模型历史猜关系。
- 新接纳、具备任务定位能力的 `delegation/1` Run 可用 `clarification_of_run_id` 接续实际保存的目标选择缺口：在接纳事务中验证同 owner、同会话、紧邻前一用户消息、前序终态与结构化未解决缺口，并保证唯一有效后继。已接受回执作为历史事实保留，不当作新读取，不重复执行；无效来源不获得接续授权。Web 显式选择补充上一个问题，未选择时按新请求处理。
- “明天”锚定：新明确日期请求用本轮 DB `clock_timestamp()` 接纳时刻；可信澄清保留原 anchor，本轮 received 仍单独冻结。同日本地 120 秒不报跨日，真正本地午夜 20 秒仍问具体日期。新 Run 在既有不可变 `frozen_context` 写 `reminderDateSource`，旧 Run/工具重放/批准恢复/历史不回填或重算；字段与归属见 schema，时间纯层及未来时间/有效期规则见 design/05 §3。

响应：`Content-Type: text/event-stream`，`200` 建连；新消息首事件 `thread.started` 含 conversation/Run。终结事件为 completed/failed/cancelled；harness 在批准等待时只结束该段流，不发 completed。显式 resume 不重放旧 started/delta。每行 `data: {protocol_version,seq,type,payload,request_id}`，`seq` 是不透明全局游标；内部 snapshot 产生间隙合法，不能要求连续。具体七词 schema 以 `packages/stream-protocol` 为准：

Harness 正文来自真实 provider SSE：进程内运行时逐次接受并持久化增量，再投影 `message.delta`，不等完整响应再拆分模拟。最终模型响应保留工具调用和用量，不重复提交正文；工具参数必须组装完整且校验后才执行。部分正文不等于运行成功，生成中错误/取消沿终态合同。Web 对实时与历史回复共用安全 Markdown，默认中文由系统上下文约束、明确语言要求优先，不由前端伪造。

现役 `harness/v8` start 的 `trusted_context` 由服务端冻结身份关联、请求锚、偏好及真实能力后进入模型 system 层，不从用户文本或工具观察取得权威（仅零业务工具权限的内部空闲压缩控制 Run `compact_control` 允许 `trusted_context: null`）；快照统一为 `snapshot v4`（旧 `v6/v7` 与 `snapshot 1/2/3` 已退役）。委托 Run 通过 `finish_goal` 提交 `GoalResult={status,outcomes,clarification,answer}`：状态为 completed/partial/blocked/cancelled/unknown，逐项状态为 achieved/not_done/blocked/unknown，`receipt_refs` 指向真实已接受调用 UUID，clarification 为空或 typed 缺口。TS 校验归属、接受结果和真实设置事实，将目标结果、最终 answer 消息、终结事件与 Run/attempt 终态原子保存；模型正文、工具完成或 Run done 均不独立证明目标完成。

名称未固定时，目标结果可附带创建撞名恢复声明，引用真实用户消息、零写冲突、后续创建和独立全文回读。服务端验证来源和效果事实；声明反映模型对委托的理解，不能单凭引用或相同内容独立证明语义授权。原冲突不会改写为成功。

对外事件统一采用单一 `protocol_version:'v2'`（`SSE v1` 已退役）：`thread.started` 带 `stream_protocol_version:'v2'`、`authorization_revision` 和 `execution_lifecycle`，三个终结事件均带持久 `goal_result`（内部空闲压缩控制 Run 采用受控终态且不插入伪助手消息）。历史库中已退役的 `v1` 事件行保持原样不可变，在 `listRunEvents` 与 `listConversationEvents` 查询中于排序分页前按 `stream_protocol_version = 'v2'` 过滤隔离，确保纯 `v1` 历史返回空现役列表、`v1/v2` 混合会话连续稳定分页而不返回 500。事件七词与游标语义不变。

委托终结事件可带 `usage:{iterations,tokens}`，取自本次运行已记录的累计模型用量。`tokens:null` 表示累计 Token 未知，缺少 `usage` 表示事件未记录用量。协议不包含实扣费用。

GET/同入站键补读原 Run，不分配 attempt 或启动新的模型、工具。同键同规范请求即使 running 也以 SSE 回放已存前缀，可为空；异请求 409。头部 `Idempotency-Key` 优先于 body `idempotency_key`，缺省兼容 request_id；客户端应保留明确键。`X-Conversation-Id`、`X-Run-Id` 定位原资源，后续通过 events GET 跟随。执行恢复只经明确等待或用户继续接口；checkpoint/fencing 不保证任意外部写恰好一次，unknown 不盲重放。

| SSE 事件            | 含义                                                                                         |
| ------------------- | -------------------------------------------------------------------------------------------- |
| `thread.started`    | 流开始，含 conversation_id                                                                   |
| `message.delta`     | 助手文本增量（展示层只读呈现，不做时间换算）                                                 |
| `card.proposed`     | 拟建卡片预览（含 `card_id`、`schema_version`、冻结快照摘要；v0 只读投影，不建 `cards` 表）   |
| `approval_required` | 需要确认，含 `approval_id`（v0 只认按钮确认，文本只做展示；前端跳确认门，见 approvals 文档） |
| `thread.completed`  | 正常结束                                                                                     |
| `thread.failed`     | 失败，`error.code` 见 §4（含 BUDGET_EXCEEDED / 时间归一四错）                                |
| `thread.cancelled`  | 真实断连或显式停止后已持久取消的回执；不撤销既成工具/任务                                    |

`approval_required` 示例（单行 `data`）：

```
data: {"protocol_version":"v2","seq":12,"type":"approval_required","payload":{"conversation_id":"…","run_id":"…","approval_id":"apr_01J…","card_id":"card_01K…","presentation_hash":"ph_…"},"request_id":"…"}
```

## 3. 只读补读、Run 状态、取消与有限恢复

- `GET /conversations/{id}?after_seq=&limit=`：返回该会话历史事件（按 `event_seq` 升序，`after_seq` 之后最多 `limit` 条，默认 200），用于刷新/换端恢复；事件体与 SSE 同 schema，`200` 通用 envelope 包裹 `data.events` + `data.next_after_seq`。跨用户返回 `403`，不存在返回 `404`。
- `GET /conversations/{cid}/runs/{rid}/events?after_seq=`：以 SSE 从指定全局游标之后补读并跟随该 Run 的持久事件；参数仅允许可选的非负安全整数 `after_seq`。流在 Run 终态或批准挂起且事件读完后结束，断开订阅不创建消息、attempt、工具调用或恢复动作。交付时复验会话和账户资格；已交给网络的字节无法撤回。
- SSE POST 幂等回放也在每条已存事件交给流前复验当前请求的会话与账户资格，等待下游读取时不持授权事务。若撤权先提交，流停止交付，不追加失败事件、不改写已存事实，也不重启 Run；已交给流的事件无法撤回。
- `server-owned` 断开 SSE、刷新或退出只停止交付，已接纳执行在原预算和超时内继续；禁用账户或撤销资源资格阻止后续动作及披露。显式停止先持久撤销执行资格，再中断模型和运行；已接受结果不回滚，在途未知效果不重放。持锁会话失联或宿主崩溃后，取得同锁的收尾者只终结原运行，不重启执行。`request-bound` 断连按冻结生命周期取消；批准挂起的正常 EOF 不触发取消。
- 已接收的单次微信委托随 Run 保存在服务端。任务完成后，worker 从保存的结果生成一条含助理名称、结论和关键来源的消息。部分完成时列出缺口。发送许可前解绑或换绑会跳过本次投递。接口明确接受时显示「微信已受理」，许可后无法确定结果时停止自动重发。
- 服务端每个 API 进程使用独立、有界的持锁连接池，最多同时持有 4 个执行；容量不足时拒绝新接纳或恢复，不降级为 request-bound。每次执行最多持有动作资格 5 分钟，超时后中断，不自动重做；已派发的外部效果及迟到记账结束前仍占用执行槽，避免耗尽控制连接。停机先撤销资格并等待在途结果，进程保留 5 秒强制退出上限；超过上限未确认的效果保持 unknown，不推断成功或重发。数据库连接必须保持 PostgreSQL session 语义，不能使用 transaction-pooling 代理承载 advisory lock。
- 孤儿候选扫描使用同一个持锁池的剩余连接，连接获取和查询均有超时；连接异常时丢弃该连接，下次扫描重新读取，仍须取得原 Run 的锁才可收尾。扫描不占用普通控制池，也不增加连接池容量。
- Harness 累计迭代与可得 usage。超限返回 `thread.failed`、`BUDGET_EXCEEDED`/429，缺 usage 保留未知。前端保留已发生事实，等待用户操作。

### Run 查询

`GET /conversations/{cid}/runs/{rid}` 返回通用 envelope `data`，由共享 `RunViewSchema` 校验：

- `run_id/conversation_id/execution/status/attempt_id/attempt_no`；
- `waiting=null | {checkpoint_id,invocation_id,approval_id}`；文档等待额外带 `approval_kind:"document"`。`can_resume`、`can_continue`、`can_authorize_waiting` 表示当前是否可显式继续或新授予等待点确认，不泄漏凭据/内部推理；已退役旧协议历史 Run 与缺少模型绑定的旧 Run 均为 `false`（独立文档审批详情 `GET /api/v1/document-approvals/:id` 同步投影 `can_confirm`），不能用当前默认模型补绑定或绕过退役限制；
- 可选 `workspace={workspace_id,label,readable_paths,writable_paths}` 为接纳 Run 时冻结的安全摘要，不是当前登记的动态替代，也不返回 root/物理 identity/登记摘要。历史缺摘要不从当前登记补造；
- 新 delegation 可投影 `workspaces:[{workspace_id,label,readable_paths,writable_paths}]`、`authorization_revision:'delegation/1'`、冻结的 `execution_lifecycle:'request-bound'|'server-owned'` 和 `goal_result:GoalResult|null`；均来自原 Run 冻结事实，不公开 owner、root、digest 或 root identity，不按当前登记补造。legacy 的 `workspace` 和历史 shape 不变。
- `document_effects` 可选只读数组：每项含 `workspace_id,path,invocation_id,read_invocation_id,version,status` 和可选 `operation`，其中 `read_invocation_id` 和 `version` 可空；状态为 `applied|verified|conflict|failed|unknown`。applied 不是 verified；后者须同目标的独立新全文读取证据。此投影不是动作入口，Run done 也不等于目标完成。
- `created_reminders` 为新 delegation 的可选只读数组，每项为真实 `task_created` 冻结结果加 `invocation_id`，包含 task ID、保存状态、原墙上时间/时区/fold/偏移/规则身份/UTC和备注。读取核对真实任务与接受结果，不读取模型自报事实。Web 提供任务详情链接和创建回执；此数组不声明实时排期、触发或通知状态。
- `reminder_time_errors` 为该 delegation Run 的可选只读数组，每项含真实 `create_reminder` 接受结果中的 `invocation_id/error`，不表示成功创建。遇到已持久 time 澄清且实际 DST 候选唯一时，Web 复用 first/second 选择，保留原文及真实候选时区并显式关联前序 Run；提交的是用户选择，不是批准或前端计算的 UTC。不同候选来源不自动合并。
- owner-scoped，不存在或他人 Run 返回404。读取不执行，不因状态可继续而自动唤醒。

### 显式取消

strict body `{idempotency_key,reason?}`，可选 reason 长度1–200个 UTF-16 code units，与冻结取消事件上限一致；超限400且不占动作键/改变状态。同键同请求重交回原裁决，同键换 Run/reason 为409；已终态不能假撤销，返回真实状态。非终态取消将唯一取消事件、Run/attempt 资格原子提交后才通知/终止执行和 abort 在途模型请求；活跃 harness 原流仍连接时投影该已存取消回执，不另建终态。工具先提交则接受事实保留，取消先提交则拒绝后续动作。

### 有限批准恢复

strict body `{checkpoint_id,idempotency_key}`，仅现役 `delegation/1` + `compact-memory/1` + `harness/v8` Run 的最后有效批准等待点（文档批准或浏览器受控动作批准）；他人或不存在返回 `404 NOT_FOUND`，旧点、普通 checkpoint、取消或其他终态以及已退役旧协议（`v6`/`v7`、`pause/1`/`pause-memory/1`、非委托用户 Run）均返回 `409 STATE_CONFLICT`。pending 决议返回 409；确认可以早于 suspend，继续时读取原批准真实当前决议，不依赖通知。对已退役旧协议等待点仍保留只读查看、同键幂等重放、显式拒绝（在原拒绝事务内原子终结为内部退役终态）与升级维护显式停止（`stopReleaseWaiting` / `actions/cancel`），不伪造 `v2` `goal_result` 或解除 `legacy_history_bots` 只读保护。
恢复只使用原冻结工具集合；若目标构件不支持其中任一工具，返回状态冲突，不静默删除该工具后继续。快照引用不匹配、已用尽的累计预算或已经使用的等待点不能继续；历史事实仍供读取。`can_resume` 是只读时点的资格提示，不代替接纳事务中对时间规则、模型绑定、登记和并发状态的重新核验。

- 文档 `approved`：同 Run 新递增 attempt，仅授权原冻结目标的唯一 `workspace_apply_replace` 并随后执行独立新 `workspace_read`，不等于保存；
- 文档 `rejected`：在原拒绝事务内直接原子终结 Run 为 `cancelled`（零新 attempt、零文件写入），后续继续/恢复请求返回 `409 STATE_CONFLICT`；早到拒绝持久保存真实决议并阻断挂起与后续执行；
- 浏览器受控动作批准沿用其现役决议与恢复合同；提醒独立批准由 `/api/v1/approvals/*` 单事务安全内核接口独立执行，不再经 Harness 挂起恢复；
- 同等待点唯一有效恢复。并发、同键回答丢失重交或换键不得分配第二次执行；已恢复且仍运行时 409，已结束同键只补读原恢复 attempt 的帧。
- 容量不足等未接纳请求后，若读取仍确认同一等待点可继续，用户可主动重交同一 checkpoint 和幂等键；读取、刷新或重登本身不提交。资格不明或不可继续时不以新键自动重放。

新 delegation 对真实新增影响提供完整冻结预览及一次明确“授权并继续”；只有原 Run 的有效等待点、当前资格、预算和决议均满足才继续。早于挂起的确认可保存决议，但没有有效等待点时不得排队自动继续；停止、撤权、终态或 unknown 不得复活。legacy 独立文档页仍需返回原 Run 显式继续；GET、刷新和重登都不授权或恢复。

## 4. 错误（HTTP 建连层 + 流内层）

- 首次接纳前的失败走通用 envelope：401 无效会话；403 包含 CSRF 或 owner 拒绝；404 不存在或按资源合同隐藏；400 `VALIDATION_ERROR`；409 `STATE_CONFLICT`（同键异请求、容量或当前状态冲突）；503 `HARNESS_UNAVAILABLE`（缺执行依赖或模型配置）。相关校验失败不接纳新 Run，不回退执行器。模型响应或协议错误脱敏，保留先前已接受事实。
- 已建流 HTTP200 不变，实际运行失败用 `thread.failed` 的 `payload.error={code,message,http_status,details?}`，一次 Run 只持久一个终结。委托工具失败可作为类型化接受结果，目标缺口用 GoalResult 的 blocked/partial 与 clarification 表达，不能把 done 当目标完成。
- 已退役 business 入站不再接纳。独立批准修改继续使用 typed 时间错误；委托在实际需要新归一时检查规则，冻结读取/确认/取消、已有结果重放以及清除时区不因全局规则缺失被阻断。`/readyz` 独立报告实际规则可用性。
- `AMBIGUOUS_LOCAL_TIME` 的共享 details 为 `{wall_time,timezone_id,ruleset_id,candidates}`，候选恰好两个，按 UTC 早晚带 fold_choice=first/second、offset_seconds、fire_at_utc。Web 保留原输入、实际候选时区和原 Run，显式选择后以新键、`clarification_of_run_id` 和相应 fold_choice 重新提交；原文及候选时区完全匹配、同归属及紧邻关系通过才沿原锚，否则要求完整重述。改动原文/日期/时区清除旧候选。选择候选不等于创建或确认任务。
- `NONEXISTENT_LOCAL_TIME`、`AMBIGUOUS_LOCAL_TIME`、`UNKNOWN_TIMEZONE` 对应422，`TZDB_UNAVAILABLE` 对应503。纯归一与失败语义见 [design/05 §5、§9](../../design/05-time-core.md)，不让模型或展示层计算冻结时间。既有独立批准确认继续遵守三件套及单事务约束。

## 5. R1 工作区选择与文档等待

路由、DTO 与确认 body 的规范详情见 [API 索引 §8](../README.md#8-工作区与文档批准)，行为见 [design/14](../../design/14-r1-document-task-loop.md)。

- 本人只读 `GET /api/v1/workspaces` 返回有效登记的安全摘要（含 `workspace_id,label,readable_paths,writable_paths`）；无有效登记返回空列表，不披露宿主 root 或开放任意目录。用户可在独立模型接入入口管理本人配置，工作区接口不管理宿主登记。
- legacy Run 冻结单个 grant 与安全摘要；新 delegation 冻结本人 grant 集合，每次调用只选择集合中的一个并复验当前 owner、登记摘要和 root 身份。历史摘要及已存结果不是当前动作资格；登记新增、变更或撤销不扩权原 Run。
- 独立文档页使用 `GET /document-approvals/{id}` 和 `actions/confirm|reject`；确认仅记录授权，不写文件、不建 task。新 delegation 的正常编辑不生成批准，真实新增影响才走精确预览；legacy 保持冻结所见/hash、唯一 apply 和原显式恢复。
- `approved` 不等于已写，`applied` 仍须接受之后创建且接受的同 Run 独立完整 `workspace_read`，内容、版本和字节数均匹配才为 `verified`。只有已接受的真实零写版本冲突可新读重算；legacy 需新批准。拒绝、unknown 或未执行不能借其他工具绕过。
- `unknown` 正常以 `TOOL_EFFECT_UNKNOWN` 失败终结，保留既有事实，不重写、不凭相同文件 hash 补报成功、不制造可恢复 unknown checkpoint。GET/入站重放和已完成文档决议重放均不是执行恢复。
- HTTP 原始 JSON 累计上限仍为131072字节，工具接受结果应用限额为240000字节（不是240KiB）。提议还须保证完整确认 body（含再次 JSON 转义的 `seen_content=preview.body`、hash、UUID键）不超过131072字节；不能只按改后文本或 receipt 大小判断。详见 design/14 与 API 索引。

## 6. R1 可发现历史与只读恢复（#69）

字段、排序、一致性和取舍见 [design/17](../../design/17-r1-conversation-history.md) §3–§8。

| 方法 | 路径                            | 用途                             |
| ---- | ------------------------------- | -------------------------------- |
| GET  | `/conversations`                | 当前 owner 的会话发现集合        |
| GET  | `/conversations/{cid}/messages` | 原样可见 user/assistant 消息档案 |
| GET  | `/conversations/{cid}/runs`     | 会话内 Run 索引及可信原话引用    |

- 新集合均需会话、no-store，不要求 CSRF。共享 strict DTO/query 归 `packages/contracts`，只返回 `{items,next_cursor}`，不附无界事件或动作权限。原 `ThreadEventSchema` 留在 `stream-protocol`，不扩包依赖。
- `limit` 默认 20，1–50；`cursor` 非空且最长 2000。未知/重复参数、畸形/错域游标或越界 limit 为 400。Run 集合另支持 `run_id` 精确读取，与 cursor 互斥；成功同页形状且一项、游标 null，不通过扫描列表定位深链。
- 列表按 `(created_at DESC,id DESC)`，消息/Run 按 `(created_at ASC,id ASC)`。游标含版本、类型、owner/父会话作用域、首屏上界和末项，保留 PG 微秒，所有 SQL 仍验 owner；`limit+1` 决定新集合是否有下一页。晚提交和新事实按约定刷新发现，不假称跨请求快照。
- 标题来自真实首条用户消息的有限显示文本，原文不改；活动时间来自已存消息及 Run 事实，不使用未维护的 `conversations.updated_at`。Run 原话分为 `available`、`legacy_unavailable`、`invalid_reference`，不得按近邻时间或模型回答猜测关联。
- 上述读取使用 `0018` 的四个非唯一查询索引（见 [schema](../../schema/conversation-and-runs-schema.md#r1-历史读取投影与查询索引69)）。其中 `conversation_idempotency(run_id)` 仅支撑旧 Run 缺少 `input_message_id` 时的回退查找：取全同 Run 引用后仍核 owner/会话作用域与原话歧义；不改变 `available`、`legacy_unavailable`、`invalid_reference` 的用户合同。
- 从飞书受控读取产生的已交付 assistant 归档带有 `source_run_id`，用于同一 Run 的流式回复去重；未交付的归档不进入列表。
- 既有事件 GET 仅新增可选 `run_id` 筛选，并验证 Run/owner/父会话。缺省与响应保持旧合同：默认 200、最大 500，`events/next_after_seq` 和 SSE 七词不变。事件全量需按游标读完，页满后可能再读一空页，不能把 `next_after_seq` 当 has_more。
- 原 conversation 403/404 与 Run 404 隐藏边界保持；未登录 401，typed 依赖失败按原 503，实际查询异常脱敏 500，不变为空历史。独立 GET 的部分成功由 UI 逐项报告，不新增伪成功的 PARTIAL envelope。
- 历史入口、分页和 #68 重登后只 GET；不调用模型/MCP、不分配 Run/attempt，不新建决议/工具调用或写文件。全部批准按事件索引保留，任务结果见 [approval API §8](../approvals/approvals_routes.md#8-r1-历史中的真实提醒结果69)，文档冻结 effect 和当前动作授权继续分离。

## 7. R2-A 上下文容量（#83）

容量策略见 [design/18 §2–§8](../../design/18-r2a-harness-context.md) 和 [agent-runtime](../../../openspec/specs/agent-runtime/spec.md)。context policy、measure_context/context_source、typed observations 是内部合同，不暴露额外容量 HTTP 路由或 SSE 词，不让浏览器决定额度、来源身份或计量配置。

- HARNESS_CONTEXT_LIMIT 表示完整 wire/模型 HTTP/窗口/消息数或保护内容不能容纳，沿既有流内失败投影，不静默裁剪冻结输入。已建流保持 HTTP200，`thread.failed` 的 `payload.error.http_status=422`；恢复预检在 SSE 前失败则 HTTP422 通用 envelope，不创建新 attempt。
- BUDGET_EXCEEDED/429 保持累计 token 额度、迭代耗尽语义；64 工具引用容量耗尽仍为 HARNESS_CONTEXT_LIMIT。输出 cap 不等于 Run 余额，估算不作 usage，缺 usage 保持 unknown。
- `TOOL_EFFECT_UNKNOWN` 表示效果未知；运行异常或响应协议错误以脱敏失败表达，不因容量处理重发未知动作。模型/计量绑定不兼容按 `HARNESS_UNAVAILABLE`/503 在启动新 attempt 前拒绝，不隐式换模型。
- 新工具 read_run_observation 经既有 ToolGateway，不新增公开“按 UUID 任意取结果”端点；当前授权及新 invocation/预算照常。context_slice 不是新 workspace_read，不足以 verified。
- 批准恢复仍是显式有效批准等待点、同 Run 唯一新 attempt；完整冻结输入/快照引用不丢弃。用户安全点暂停与继续见 §9，不消费批准等待。GET/刷新/重登/同入站补读不创建策略、调用模型/工具或自动继续。公开查询/错误不泄漏原正文、provider body 或计量配置秘密。

## 8. 浏览器运行与报告

受控交互浏览器归属原 Run；`GET /conversations/runs/{runId}/browser` 读取状态，`POST` 同一路径执行受控用户动作（身份、CSRF 和实际 Run 资格检查）。`GET /conversations/runs/{runId}/browser-report` 下载授权的 Markdown 报告，`GET /conversations/runs/{runId}/browser/files/{fileId}` 下载授权产物附件，均须核对本人、Run 与当前可披露范围，不接受任意宿主文件路径。详细行为见 [通用浏览器设计](../../design/26-general-browser-use.md)。

早期只读意图直达路径已移除，既有 `harness_routing_*` 记录保留且不参与现役执行与恢复。

## 9. 用户安全点暂停和继续

以下动作需当前用户有权访问会话；POST 要求 CSRF 和 UUID `Idempotency-Key`。同键成功后重试重放同一动作，不创建额外的暂停或继续。并发继续时，首个请求占用运行容量期间，同键请求可能先收到 409；稍后以同键重试可读取已接纳结果。

- `POST /conversations/{cid}/runs/{rid}/actions/pause`，body 为 `{"reason":"user","purpose":"none"}`。响应给出 `pause_id` 和 `pending` 或 `paused`；在途模型流和已接纳工具动作须先按真实状态收尾，登记不等于已暂停。
- `POST /conversations/{cid}/runs/{rid}/actions/continue`，body 为 `{"pause_id":"<uuid>"}`。仅显式继续有效的用户暂停，在同一 Run 创建唯一后继 attempt 并返回 SSE；预算累计、冻结权限及已接受效果保持，继续前重验当前资格。
- 已接纳工具进入批准等待时，未到达的用户暂停失效，仍按原批准合同处理；取消或终态也使暂停资格失效。未知工具效果不能伪装为可恢复暂停。
- GET、刷新或重连只读既有状态，不自动继续。暂停不等于批准，也不保证任意崩溃恢复。

## 10. 手动与自动 compact

- `POST /conversations/{cid}/runs/{rid}/actions/compact` 请求活动 Run 在安全点压缩并受控继续同一 Run；`POST /conversations/{cid}/actions/compact` 在会话空闲时接纳独立的用户控制 Run。两个请求均需 CSRF、UUID `Idempotency-Key` 和空对象 `{}`；同键重放不重复创建操作。没有可压缩内容时空闲操作返回 `no_content`，不伪造摘要。
- `GET /conversations/{cid}/runs/{rid}/compacts/{pause_id}` 只读查询操作回执；等待、发布、继续、失败和取消以持久事实为准，不因读取而执行或继续。手动压缩与自动压缩均保留累计预算、原授权和已接受效果；普通用户暂停仍只能显式继续。
- 自动触发使用冻结规划窗口的 80% 与应用估算，既不是实测窗口占用，也不替代供应商 usage；计量不可用时不自动触发。摘要和候选是可追溯的低信任历史，不是授权或语义正确性证明。

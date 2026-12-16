# Conversations 路由：对话与 SSE

> 状态：对话与正式 Harness 用户合同，含 R1 工作区选择和文档批准等待。范围：消息 SSE、只读补读、Run 查询、显式取消与批准等待恢复。不包含：任意崩溃自动恢复；合同不代表真实模型/用户材料/产物验收通过。
>
> 蓝图引用：B06（对话→确认；“明天”=服务端首次接收时刻+已确认时区并冻结；06 喝水用例）；B03（实时对话 SSE；WS+ws-ticket P2 起；packages/stream-protocol 版本化 zod，事件名开工对照 thread-stream.schema.json）。
>
> 时间失败、有限真实规则与 Web 候选选择按 #30 合同；安全 spec Scenario 1.2 的 typed failed 不得改成 completed。合同与实际验收记录分开。

> 本人委托：所有普通对话入站（Web 全部四类入口、浏览器扩展与 HTTP API）统一按 `execution:'harness'`、`authorization_revision:'delegation/1'`、`execution_profile:'compact-memory/1'`、`harness/v8`、`snapshot v4` 与 `SSE v2` 接纳（HTTP 省略 `execution` 或 `authorization_revision` 时默认规范为上述值）；已退役的 `execution:'business'`、非 `delegation/1` 修订与单数 `workspace_id` 返回 `400 VALIDATION_ERROR`。合格新 Run 冻结本人登记集合与实际能力，允许可选 `workspace_ids` 子集；有限新文件创建须冻结输出目录资格；历史已退役 `v1` 事件与旧协议等待点保持只读隔离与显式停止边界，见 [design/20](../../design/20-goal-scoped-delegation.md)。

> 用户模型选择、请求意图幂等和 Run 历史 `model_selection` 投影见 [模型接入 API](../model-providers.md) 与 [design/22](../../design/22-model-provider-settings.md)；模型运行使用本人冻结的选择，不回退部署固定模型。

> R3（#144，Proposed）：[design/23](../../design/23-r3-short-term-memory-and-compact.md)拟增加与批准恢复分离的通用暂停/继续与手动 compact 控制；本表仍为现行接口，不以拟议能力改变 `/actions/resume` 的批准语义或声称新接口已存在。

## 1. 路由

Bot 是对话归属的入口。下列路由与既有对话接口同属 `/api/v1`。

| 方法 | 路径                       | 行为                                                         |
| ---- | -------------------------- | ------------------------------------------------------------ |
| GET  | `/bots`                    | 全量列出本人 Bot；明确协商新格式时改用游标分页               |
| POST | `/bots`                    | 创建 Bot                                                     |
| GET  | `/bots/{id}`               | 读取 Bot 的配置和修订                                        |
| POST | `/bots/{id}`               | 携带当前 `revision` 保存完整配置，修订过时返回 `409`         |
| GET  | `/bots/{id}/conversations` | 使用 `cursor`、`limit` 分页读取这一 Bot 的对话               |
| POST | `/bots/{id}/conversations` | `{}` 和 `Idempotency-Key` 创建空对话，返回 `conversation_id` |
| GET  | `/conversations/{id}/bot`  | 由本人对话深链解析持久 `bot_id`                              |

`GET /conversations/{id}/bot` 默认仅返回 `{bot_id}`。传 `?include_kind=1` 时还返回 `kind`，值为 `ordinary`（普通对话）或 `proactive`（主动事项）。仅返回本人对话的类型，不包含事项内容。

`GET /bots` 默认返回完整的 `{items}`，按 Bot ID 升序，配置不含 `avatar`。这是旧 Web 的严格响应格式；兼容模式不截断列表，仍受 Host 原有的整份响应上限约束。

头像客户端须在 `GET /bots`、`POST /bots`、`GET /bots/{id}` 和 `POST /bots/{id}` 上显式传 `?format=avatars-v1`。协商后的列表返回 `{format:"avatars-v1",items,next_cursor?}`，每页最多 5 项，含完整配置与修订。按 Bot ID 升序读取，续页提交 `?format=avatars-v1&cursor=<next_cursor>`，末页省略 `next_cursor`。无效、重复或未知参数，以及未协商格式时使用 `cursor`，均返回 `400`。Web 连续读到末页；若旧 API 忽略查询并返回 `{items}`，则以该全量结果为准，不追加到之前的分页。

Bot 配置字段为 `name`、`introduction`、`role`、`instructions`、`model_selection`、`tool_ids` 和 `workspace_ids`。`model_selection:null` 继承个人默认模型。工具与资料的空列表表示无权限。所有 POST 沿用认证、写入准入和 CSRF。

协商后的可选字段 `avatar` 接收最长 65,536 字符的 Base64 JPEG data URL，仅用于展示。协商后保存完整配置时省略 `avatar` 表示恢复默认图标。协商后的单项响应在 `{id,revision,config}` 外另带顶层 `format:"avatars-v1"`；没有该回执标记不能确认头像写入或移除。未协商时单项读写响应同样不含 `avatar`；创建或更新显式传入头像返回 `400`，更新时省略头像会保留数据库内已有的隐藏头像，并照常校验 `revision`。

创建和更新的完整 JSON 请求体上限均为 131,072 个 UTF-8 字节，包含头像、转义后的文本和更新时的 `revision`。超限返回 `413 PAYLOAD_TOO_LARGE`，不会创建 Bot 或修改现有修订。若整份配置超限，Web 会尝试按剩余空间缩小头像，保留文字和授权设置。仍无法装入时，Web 会提示缩短文字或移除头像。

**整版降级与恢复（0048 → 0046 → 0048）。** 旧 API 的严格解析不接受数据库中的 `config.avatar`；旧安装器也拒绝新版本 ledger。不能在旧 API 与头像版 API 共用数据库时开放头像写入。旧 Web 可以继续访问新 API。

1. 此流程仅适用于恰好在 `0048` 的库；发现 `0049` 或更高版本时停止，不应用脚本、不手动改 ledger。进入维护窗口，禁止流量，停止并排空所有 API、Host、Worker、部署器和其他写入者。对目标库做完整、持久且可恢复的备份，核对数据库、应用 schema 和源版本。
2. 以应用表所有者在正确的 `search_path` 执行 [bot-avatar-rollback-prepare.sql](bot-avatar-rollback-prepare.sql)（例如 `psql -X -v ON_ERROR_STOP=1 --dbname="$APP_DSN" -f docs/api/conversations/bot-avatar-rollback-prepare.sql`）。脚本在同一锁表事务中持久备份账号和 Bot 头像，逆向还原 `0046` 的 `users` 列和 Bot `CHECK` 约束，递增移除头像的 Bot 修订，最后移除 `0047` 和 `0048` 的 ledger 记录。确认事务提交、旧安装器认定数据库为受支持的 `0046`，并保护备份表 `account_avatar_rollback_backup` 和 `personal_bot_avatar_rollback_backup`，才允许启用旧运行时和流量。
3. 恢复时重新进入维护窗口并停写。先用官方未修改的 `0047_personal_bot_avatars.sql` 和 `0048_account_avatars.sql` 按序升级到 `0048`；这两步均提交后，且尚未运行 `0049` 或更高版本，执行 [bot-avatar-rollback-restore.sql](bot-avatar-rollback-restore.sql)。它仅按账号 ID 或同一 owner/Bot ID 合并头像，不覆盖降级期间保存的资料、权限和 Bot 文本，同时递增已恢复头像的 Bot 修订。已删除的 Bot 不会恢复；其头像保存在归档。核验恢复与归档后，才可继续后续迁移并启动目标运行时。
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

## 2. POST /conversations/messages [Required]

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

- `conversation_id`：必填，指向由所属 Bot 创建的对话。跨用户 ID 返回 `403`。首次接纳成功后冻结对话时间锚。
- `card_ref`：可选，围绕某卡片追问时带；服务端只做关联，不做授权旁路。
- `raw_text`：用户原话，按不可信输入解析，原样进回显引用。
- 普通 Bot 聊天支持将本次结果发给本人微信。例如「帮我查一下最近发布的 AI 模型，查完发我微信」。服务端在接收消息时冻结助理名称和账户的微信绑定。只在附件、引文或网页正文里出现的要求不产生投递。未绑定时仍执行原任务，用户可在对话中查看结果。[单次微信投递合同](../../../openspec/changes/add-bot-result-wechat/specs/bot-result-wechat/spec.md)
- 查询 Run 或 Run 列表时，客户端通过 `?format=wechat-v1` 获取本次委托的 `wechat_delivery`。默认响应保持原有字段。`accepted` 表示微信接口已受理。
- `files` 可选。普通 `delegation/1` Harness 消息可随指令提交 1–5 项 `{name,text}`。文件正文作为分析数据随消息保存并参与幂等校验，序列化后的完整消息上限为 20,000 字符。带文件的 Run 使用只读工具范围，不接纳目录绑定、运行澄清引用、飞书读取或 Microsoft Learn 搜索。
- 公开搜索不需要消息字段。`delegation/1` 普通聊天在 Bot 授权和部署配置有效时，模型可提交 `{query}`：1–128 字符的公开搜索词，允许承接用户谈及的主题和必要时间。旧的逐条或本轮原文授权不能开放此能力。附件、显式工作区、技能、新闻简报、卡片和澄清续接不开放搜索；含完整 HTTPS 链接仍走独立的直读路径。
- 搜索与其他业务工具互斥；重复发送只回放原 Run。可信搜索端点可以聚合多个来源，有可用来源则继续；无可用结果的上游验证、限流或故障返回 `WEB_SEARCH_UNAVAILABLE` 而不是成功空列表。部署缺配置时仍可聊天。详见[网页搜索指南](../../guides/browser-runner.md#按主题搜索网页)。
- `execution` 与 `authorization_revision`：省略时统一规范为 `execution:'harness'` 与 `authorization_revision:'delegation/1'`；显式提交已退役的 `execution:'business'`、非 `'delegation/1'` 修订或单数 `workspace_id` 一律返回 `400 VALIDATION_ERROR` 且零 Run 创建。所有普通对话走 Bun 进程内 TypeScript Harness，`mode=chat` 保持独立；缺实际依赖在新写入和 SSE 前返回 `503 HARNESS_UNAVAILABLE`，绝不回退其他执行器。
- Web 全部对话发送入口（普通对话、提醒快捷入口、资料快捷入口、浏览器任务）统一发送 `execution:'harness',authorization_revision:'delegation/1'`：提醒快捷入口按 `create_reminder` 能力判定可见性与发送资格，支持普通 `time`/`timezone` 澄清显式关联 `clarification_of_run_id` 及完整 DST 重提；资料快捷入口传 `workspace_ids:[workspaceId]` 并前置拦截与本地文件附件的非法组合，展示受管登记的 `output_directories`。浏览器扩展来源即使省略 `workspace_ids` 仍冻结空工作区集合与扩展最小工具白名单；独立 `/approvals` 页面与 `/api/v1/approvals/*` 单事务确认/修改/拒绝接口、历史只读查看及 `db/legacy-history.ts` 只读保护继续保留。
- 严格 elapsed 的有效时区按工具显式提示、同 Run 已接受设置、接纳时冻结时区的顺序选择。有效时区来自本人明确指定时，规则不可用或无法转换须返回时间错误，不能静默换成 UTC；只有默认偏好或无时区且无明确本地要求时可采用真实 UTC 展示。
- 所有新用户 Run（含 `request-bound` 与 `server-owned`）与 `event-followup` 复查 Run 统一在接纳事务内冻结 `compact-memory/1` R3 上下文（普通消息冻结会话摘要、未覆盖可见消息与完整本轮输入；`event-followup` 持久化独立单消息冻结，不读摘要也不混入后续会话消息；`auto_compact` 执行资格独立于 R3 冻结资格，仅具备 `server-owned` 占有与 `runDriver` 时启用）；旧 63+1 窗口已退役。执行和批准恢复按冻结引用读原文，不混入后来消息、其他会话或 system 消息，不把旧 tool_calls 作为待执行动作；完整窗口、工具定义与观察超 1MiB 时明确失败 `HARNESS_CONTEXT_LIMIT`，不截断当前输入。
- 入站幂等为同 owner/key：显式 `workspace_ids` 规范排序后绑定统一规范请求材料，顺序变化不扩大权限。同键异绑定输入为 409；已存同键先补读原 Run，不随当前登记变化重新解析或扩权。实际冻结集合不是客户端自报的身份或路径。
- `workspace_ids`：可选非空且去重的 ID 数组。省略时使用 Bot 范围内仍有效的本人登记（扩展来源始终冻结空集合）。显式值只能收窄；未知、他人、撤销或超出 Bot 范围的登记不得获得授权；集合超出上下文容量时明确失败。已退役单数 `workspace_id` 返回 `400 VALIDATION_ERROR`。
- `confirmed_timezone` / `confirmed_timezone_id`：schema 均已有、可空，取 `confirmed_timezone_id ?? confirmed_timezone`。本轮明确提示优先，否则接纳时读取 identity 已保存偏好，不回退会话旧时区；Web 不把缓存 `/me` 偏好自动作为本轮明确提示。保存/清除偏好仅经真实工具用例，单次时区提示不自动保存。
- `fold_choice`：`first | second | none`，默认 `none`；只有结构化字段决定选择，原话“第一次/第二次”不自动覆盖。歧义未选为 `AMBIGUOUS_LOCAL_TIME`；候选字段仍是 fold_choice，成功的现有归一结果与快照 `fold` 为 `0 | 1`，不混为字符串列。
- `clarification_of_run_id`：可选 UUID，精确 fold 候选重提议必填，指向原 `AMBIGUOUS_LOCAL_TIME` 失败 Run。必须同 owner/conversation、全会话唯一尚未完成候选、紧邻上一 user 消息且有实际已接受失败及冻结来源；原文完全相同、请求所选时区等于实际候选并带结构化 first/second 才可继承原锚。它不是批准、resume、任意 Run 复制或客户端时钟授权；无效/关系不明只要求完整重述，不任挑锚。
- 只补时区支持整条明确别名/规范 ID 回复；仅可接续上述同归属、唯一、紧邻、终态 done/failed 且实际 `TIMEZONE_MISSING` 的原请求。多个候选、无关中间 user 目标、旧数据缺来源及其他不明补充要求完整重述日期、时刻、时区和事项；不能只按“前一 Run”或模型历史猜关系。
- 新接纳、具备任务定位能力的 `delegation/1` Run 可用 `clarification_of_run_id` 接续实际保存的目标选择缺口：在接纳事务中验证同 owner、同会话、紧邻前一用户消息、前序终态与结构化未解决缺口，并保证唯一有效后继。已接受回执作为历史事实保留，不当作新读取，不重复执行；无效来源不获得接续授权。Web 显式选择补充上一个问题，未选择时按新请求处理。
- “明天”锚定：新明确日期请求用本轮 DB `clock_timestamp()` 接纳时刻；可信澄清保留原 anchor，本轮 received 仍单独冻结。同日本地 120 秒不报跨日，真正本地午夜 20 秒仍问具体日期。新 Run 在既有不可变 `frozen_context` 写 `reminderDateSource`，旧 Run/工具重放/批准恢复/历史不回填或重算；字段与归属见 schema，时间纯层及未来时间/有效期规则见 design/05 §3。

响应：`Content-Type: text/event-stream`，`200` 建连；新消息首事件 `thread.started` 含 conversation/Run。终结事件为 completed/failed/cancelled；harness 在批准等待时只结束该段流，不发 completed。显式 resume 不重放旧 started/delta。每行 `data: {protocol_version,seq,type,payload,request_id}`，`seq` 是不透明全局游标；内部 snapshot 产生间隙合法，不能要求连续。具体七词 schema 以 `packages/stream-protocol` 为准：

Harness 正文来自真实 provider SSE：原生逐次提交增量，TS 持久接受后才投影 `message.delta`，不等完整响应再拆分模拟。最终模型响应保留工具调用和用量，不重复提交正文；工具参数必须组装完整且校验后才执行。部分正文不等于运行成功，生成中错误/取消沿既有终态合同。Web 对实时与历史回复共用安全 Markdown，默认中文由原生系统上下文约束、明确语言要求优先，不由前端伪造。

现役 `harness/v8` start 的 `trusted_context` 由服务端冻结身份关联、请求锚、偏好及真实能力后进入模型 system 层，不从用户文本或工具观察取得权威（仅零业务工具权限的内部空闲压缩控制 Run `compact_control` 允许 `trusted_context: null`）；快照统一为 `snapshot v4`（旧 `v6/v7` 与 `snapshot 1/2/3` 已退役）。委托 Run 通过 `finish_goal` 提交 `GoalResult={status,outcomes,clarification,answer}`：状态为 completed/partial/blocked/cancelled/unknown，逐项状态为 achieved/not_done/blocked/unknown，`receipt_refs` 指向真实已接受调用 UUID，clarification 为空或 typed 缺口。TS 校验归属、接受结果和真实设置事实，将目标结果、最终 answer 消息、终结事件与 Run/attempt 终态原子保存；模型正文、工具完成或 Run done 均不独立证明目标完成。

名称未固定时，目标结果可附带创建撞名恢复声明，引用真实用户消息、零写冲突、后续创建和独立全文回读。服务端验证来源和效果事实；声明反映模型对委托的理解，不能单凭引用或相同内容独立证明语义授权。原冲突不会改写为成功。

对外事件统一采用单一 `protocol_version:'v2'`（`SSE v1` 已退役）：`thread.started` 带 `stream_protocol_version:'v2'`、`authorization_revision` 和 `execution_lifecycle`，三个终结事件均带持久 `goal_result`（内部空闲压缩控制 Run 采用受控终态且不插入伪助手消息）。历史库中已退役的 `v1` 事件行保持原样不可变，在 `listRunEvents` 与 `listConversationEvents` 查询中于排序分页前按 `stream_protocol_version = 'v2'` 过滤隔离，确保纯 `v1` 历史返回空现役列表、`v1/v2` 混合会话连续稳定分页而不返回 500。事件七词与游标语义不变。

原生委托终结事件可带 `usage:{iterations,tokens}`，取自本次运行已记录的累计模型用量。`tokens:null` 表示累计 Token 未知，缺少 `usage` 表示事件未记录用量。协议不包含实扣费用。

GET/同入站键是只读补读，既不分配 attempt 也不启动 native/工具。running 同键409；suspended 可回已存前缀而不恢复。执行恢复只经 §3 的明确等待接口；checkpoint/fencing 不保证任意外部写恰好一次，unknown 不盲重放。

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

## 3. 只读补读、Run 状态、取消与有限恢复 [Required]

- `GET /conversations/{id}?after_seq=&limit=`：返回该会话历史事件（按 `event_seq` 升序，`after_seq` 之后最多 `limit` 条，默认 200），用于刷新/换端恢复；事件体与 SSE 同 schema，`200` 通用 envelope 包裹 `data.events` + `data.next_after_seq`。跨用户返回 `403`，不存在返回 `404`。
- `GET /conversations/{cid}/runs/{rid}/events?after_seq=`：以 SSE 从指定全局游标之后补读并跟随该 Run 的持久事件；参数仅允许可选的非负安全整数 `after_seq`。流在 Run 终态或批准挂起且事件读完后结束，断开订阅不创建消息、attempt、工具调用或恢复动作。交付时复验会话和账户资格；已交给网络的字节无法撤回。
- SSE POST 幂等回放也在每条已存事件交给流前复验当前请求的会话与账户资格，等待下游读取时不持授权事务。若撤权先提交，流停止交付，不追加失败事件、不改写已存事实，也不重启 Run；已交给流的事件无法撤回。
- `server-owned` 断开 SSE、刷新或退出只停止交付，已接纳执行在原预算和超时内继续；禁用账户或撤销资源资格阻止后续动作及披露。显式停止先持久撤销执行资格，再中断模型和 native；已接受结果不回滚，在途未知效果不重放。持锁会话失联或宿主崩溃后，取得同锁的收尾者只终结原运行，不重启执行。旧 `request-bound`/legacy 断连仍按原合同取消；批准挂起的正常 EOF 不触发取消。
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

strict body `{idempotency_key,reason?}`，可选 reason 长度1–200个 UTF-16 code units，与冻结取消事件上限一致；超限400且不占动作键/改变状态。同键同请求重交回原裁决，同键换 Run/reason 为409；已终态不能假撤销，返回真实状态。非终态取消将唯一取消事件、Run/attempt 资格原子提交后才通知/终止 native 和 abort 在途模型请求；活跃 harness 原流仍连接时投影该已存取消回执，不另建终态。工具先提交则接受事实保留，取消先提交则拒绝后续动作。

### 有限批准恢复

strict body `{checkpoint_id,idempotency_key}`，仅现役 `delegation/1` + `compact-memory/1` + `harness/v8` Run 的最后有效批准等待点（文档批准或浏览器受控动作批准）；他人或不存在返回 `404 NOT_FOUND`，旧点、普通 checkpoint、取消或其他终态以及已退役旧协议（`v6`/`v7`、`pause/1`/`pause-memory/1`、非委托用户 Run）均返回 `409 STATE_CONFLICT`。pending 决议返回 409；确认可以早于 suspend，继续时读取原批准真实当前决议，不依赖通知。对已退役旧协议等待点仍保留只读查看、同键幂等重放、显式拒绝（在原拒绝事务内原子终结为内部退役终态）与升级维护显式停止（`stopReleaseWaiting` / `actions/cancel`），不伪造 `v2` `goal_result` 或解除 `legacy_history_bots` 只读保护。
恢复只使用原冻结工具集合；若目标构件不支持其中任一工具，返回状态冲突，不静默删除该工具后继续。快照引用不匹配、已用尽的累计预算或已经使用的等待点不能继续；历史事实仍供读取。`can_resume` 是只读时点的资格提示，不代替接纳事务中对时间规则、模型绑定、登记和并发状态的重新核验。

- 文档 `approved`：同 Run 新递增 attempt，仅授权原冻结目标的唯一 `workspace_apply_replace` 并随后执行独立新 `workspace_read`，不等于保存；
- 文档 `rejected`：在原拒绝事务内直接原子终结 Run 为 `cancelled`（零新 attempt、零文件写入），后续继续/恢复请求返回 `409 STATE_CONFLICT`；早到拒绝持久保存真实决议并阻断挂起与后续执行；
- 浏览器受控动作批准沿用其现役决议与恢复合同；提醒独立批准由 `/api/v1/approvals/*` 单事务安全内核接口独立执行，不再经 Harness 挂起恢复；
- 同等待点唯一有效恢复。并发、同键回答丢失重交或换键不得分配第二进程；已恢复且仍运行时 409，已结束同键只补读原恢复 attempt 的帧。
- 容量不足等未接纳请求后，若读取仍确认同一等待点可继续，用户可主动重交同一 checkpoint 和幂等键；读取、刷新或重登本身不提交。资格不明或不可继续时不以新键自动重放。

新 delegation 对真实新增影响提供完整冻结预览及一次明确“授权并继续”；只有原 Run 的有效等待点、当前资格、预算和决议均满足才继续。早于挂起的确认可保存决议，但没有有效等待点时不得排队自动继续；停止、撤权、终态或 unknown 不得复活。legacy 独立文档页仍需返回原 Run 显式继续；GET、刷新和重登都不授权或恢复。

## 4. 错误（HTTP 建连层 + 流内层）

- 建连失败走通用 envelope：`401` / `403`（含CSRF不符、他人conversation）/ `404`（conversation不存在）/ `400 VALIDATION_ERROR`（zod 失败）/ `409 STATE_CONFLICT`（幂等键复用但请求体不同，或同键原 run 仍在执行；后者 `details` 带 `run_id`，客户端改用 GET `after_seq` 补全）。
- 启动时模型配置或固定可执行产物检查不满足，新 harness 在开流前503 `HARNESS_UNAVAILABLE`，不占幂等键或写新事实。运行库/进程/协议等后续异常明确失败并脱敏，不回退到其他执行器；进程错误用 `HARNESS_PROTOCOL_ERROR/HARNESS_EXITED`。开流后只持久一次 failed，不把 raw stderr/provider body 写入响应，不覆盖已提交取消/挂起/终态。
- [Required · #30] legacy/business 拟作新时间归一时，认证、CSRF、结构及既有 owner/幂等只读边界在先；规则不可用在任何新 conversation/message/run/attempt/幂等写入与 SSE 头之前返回 HTTP503 envelope（顶层 `code=400006`、`data=null`、`error.code=TZDB_UNAVAILABLE`）。同键已存结果重放不新归一；新 delegation 不为保存/清除偏好预先归一整句，而冻结实际可空规则能力，保存工具再验所需规则，清除可独立完成，readyz 的规则故障仍如实报告。
- [Required] 已建流仍为 HTTP200。以下 legacy 时间归一错误沿原冻结合同：`NONEXISTENT_LOCAL_TIME / AMBIGUOUS_LOCAL_TIME / UNKNOWN_TIMEZONE` 为 `thread.failed`，`payload.error.http_status=422`，不是 delta+completed；普通缺信息澄清可 completed 但不建 approval。新 delegation 目标缺口则由结构化 GoalResult 的 blocked/partial 与 clarification 表达，不把 Run done 当目标完成；工具失败不得伪造成功回执。
- [Required · #30] 已建流之后发现 `TZDB_UNAVAILABLE`（包括支持zone但所需目标/锚点范围外），以 `thread.failed`、`http_status=503` 终结；不改外层200，不写JSON envelope到SSE。时间失败run恰好一个终结，解释delta可有，不能再completed/cancelled或发新approval。GET恢复重放相同帧；失败审计允许保留conversation/message/run/checkpoint/tool_calls，但approval/task/task_events/outbox/notification及发送调用为零；预检拒绝则连新审计run都没有。
- [Required · #30] AMBIGUOUS必须带 `error.details={wall_time,timezone_id,ruleset_id,candidates}`，候选恰好两个，按UTC早晚给 `fold_choice=first|second`、`offset_seconds`、`fire_at_utc`，唯一形状见design/05 §9.1。2026-11-01 01:30纽约分别为05:30Z/-14400、06:30Z/-18000；不得只拼中文文本或让客户端造候选。
- [Required · #30/#92] Web保留原输入、原失败 Run ID 与服务端 wall_time/timezone_id，展示两候选+数值偏移；点击 first/second 只以新幂等键、新请求、`clarification_of_run_id=原失败Run` 和相应 fold_choice 重提议。原文须完全一致、请求时区须等于实际候选，保留纽约不能回退 `/me` 上海；输入/日期/时区修改须清除旧候选及来源引用。服务端核验唯一未完成来源和紧邻关系后沿原锚/本地午夜规则重归一，缺来源只要求完整重述，不接受客户端 UTC 作为权威；成功 pending 后仍须按钮三件套确认，选择候选不等于建 task。
- 时间归一由服务端 time-core 纯函数执行，LLM 不算时间，展示层不换算 [Required]。真实三zone/2026–2027有限覆盖、未知用户时区与缺规则区分、readyz/DB及D7兼容见design/05 §5；真实回归/部署缺失取证见§10，不把mock故障当部署演练。

## 5. R1 工作区选择与文档等待 [Required]

路由、DTO 与确认 body 的规范详情见 [API 索引 §8](../README.md#8-r1-工作区与文档批准-required)，行为见 [design/14](../../design/14-r1-document-task-loop.md)。

- 本人只读 `GET /api/v1/workspaces` 返回 `{items:[{workspace_id,label,readable_paths,writable_paths}]}`；无有效登记返回空列表，不披露宿主 root 或开放任意目录。普通用户只选已登记工作区，不配置 provider/BYOK。
- legacy Run 冻结单个 grant 与安全摘要；新 delegation 冻结本人 grant 集合，每次调用只选择集合中的一个并复验当前 owner、登记摘要和 root 身份。历史摘要及已存结果不是当前动作资格；登记新增、变更或撤销不扩权原 Run。
- 独立文档页使用 `GET /document-approvals/{id}` 和 `actions/confirm|reject`；确认仅记录授权，不写文件、不建 task。新 delegation 的正常编辑不生成批准，真实新增影响才走精确预览；legacy 保持冻结所见/hash、唯一 apply 和原显式恢复。
- `approved` 不等于已写，`applied` 仍须接受之后创建且接受的同 Run 独立完整 `workspace_read`，内容、版本和字节数均匹配才为 `verified`。只有已接受的真实零写版本冲突可新读重算；legacy 需新批准。拒绝、unknown 或未执行不能借其他工具绕过。
- `unknown` 正常以 `TOOL_EFFECT_UNKNOWN` 失败终结，保留既有事实，不重写、不凭相同文件 hash 补报成功、不制造可恢复 unknown checkpoint。GET/入站重放和已完成文档决议重放均不是执行恢复。
- HTTP 原始 JSON 累计上限仍为131072字节，工具接受结果应用限额为240000字节（不是240KiB）。提议还须保证完整确认 body（含再次 JSON 转义的 `seen_content=preview.body`、hash、UUID键）不超过131072字节；不能只按改后文本或 receipt 大小判断。详见 design/14 与 API 索引。

## 6. R1 可发现历史与只读恢复（#69）

本节为 Required 合同；字段、排序、一致性和取舍以 [design/17](../../design/17-r1-conversation-history.md) §3–§8 为真源。既有 §1–§5 保持其有效合同。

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

[Required] 设计真源为 [design/18 §2–§8](../../design/18-r2a-harness-context.md)，行为真源见 [agent-runtime](../../../openspec/specs/agent-runtime/spec.md)，分级证据见 [归档清单](../../../openspec/changes/archive/2026-10-30-manage-harness-context/tasks.md)。不新增公开 HTTP 路由、请求字段、RunView 字段或 SSE 词；新 context policy、measure_context/context_source、typed observations 为内部 wire/存储合同，不让浏览器选择额度、来源身份或 provider。

- HARNESS_CONTEXT_LIMIT 表示完整 wire/模型 HTTP/窗口/消息数或保护内容不能容纳，沿既有流内失败投影，不静默裁剪冻结输入。已建流保持 HTTP200，`thread.failed` 的 `payload.error.http_status=422`；恢复预检在 SSE 前失败则 HTTP422 通用 envelope，不创建新 attempt。
- BUDGET_EXCEEDED/429 保持累计 token 额度、迭代耗尽语义；64 工具引用容量耗尽仍为 HARNESS_CONTEXT_LIMIT。输出 cap 不等于 Run 余额，估算不作 usage，缺 usage 保持 unknown。
- TOOL_EFFECT_UNKNOWN、HARNESS_EXITED、HARNESS_PROTOCOL_ERROR 保留原义及脱敏规则；不因容量处理重发未知动作。模型/计量绑定不兼容按 HARNESS_UNAVAILABLE/503 在启动新 attempt 前拒绝，不隐式换模型。
- 新工具 read_run_observation 经既有 ToolGateway，不新增公开“按 UUID 任意取结果”端点；当前授权及新 invocation/预算照常。context_slice 不是新 workspace_read，不足以 verified。
- 批准恢复仍是显式有效批准等待点、同 Run 唯一新 attempt；完整冻结输入/快照引用不丢弃。用户安全点暂停与继续见 §9，不消费批准等待。GET/刷新/重登/同入站补读不创建策略、调用模型/工具或自动继续。公开查询/错误不泄漏原正文、provider body 或计量配置秘密。

## 8. R2-B 只读路由的公开边界（已由 #314 退役）

- [Retired · #314] 原 R2-B 首步只读路由已整体下线，不再作为活跃运行时合同。新接纳的 Harness Run 统一沿正式 Harness 模型与工具网关执行，不再冻结或写入 `harness_routing_*` 检查点，也不再暴露路由直达路径。
- 历史兼容边界：`0020_conversation_readonly_routing.sql` 历史迁移及库内既有 `harness_routing_*` 行保留不变；GET、历史补读、同入站键重放、批准恢复与用户安全点继续均安全忽略这些历史行。`delegation/1`、R2-A 上下文策略及现有取消/批准语义保持不变。
- 原 R2-B 历史设计留档见 [design/19](../../design/19-r2b-readonly-intent-routing.md)。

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

# Conversation & Runs Schema

对话、Run、attempt 和事件存档由 conversations 与 agent 运行层协作；调用身份与接受结果归 tools，记忆归 memory。生产 Harness 在 Bun/TypeScript 进程内运行。持久事件重放不是通用执行恢复；允许继续的运行必须有当前协议的有效等待/暂停点和实际授权。DDL 见[数据地图](README.md)，行为见 [运行时](../design/09-agent-runtime-and-checkpoint.md)、[委托授权](../design/20-goal-scoped-delegation.md) 与 [运行 API](../api/conversations/conversations_routes.md)。

## `conversations` / `messages`

0002 建立会话与消息底座；`conversations` 按 owner 保存标题、`open/closed`、历史会话时间锚与先前确认时区。0042 后会话必须绑定同 owner 的 `bot_id`（复合 FK），归属和 Bot 建后不可改。历史迁移保留原会话 ID 和时间，见 Bot 小节。

`messages` 归属会话（RESTRICT FK），保存 `role=user/assistant/system`、原话或最终回复、可空唯一 `request_id` 及建立时间。SSE 增量通过事件账而不是每个 delta 一条消息。后续迁移扩展了独立来源字段：

| 字段/关系                         | 语义                                                                                                                                             |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `source_run_id`（0041）           | 同 owner Run 的私密来源；相关助手回复仍可历史展示，但不作为以后普通提示、摘要或记忆来源                                                          |
| `skill`（0045）                   | 消息实际选择的技能，旧消息不回填                                                                                                                 |
| `opening_display_content`（0063） | Bot 开场的完整本人展示文本；`content` 只保留实际展示且可供提示继承的公共问题                                                                     |
| `reply_run_id`（0069）            | 同 owner/会话的助手回复来源；与隔离私密内容的 `source_run_id` 独立                                                                               |
| `message_page_contexts`（0071）   | 按 `message_id` 主键单条绑定 owner、会话、显式网页/选区模式、标题、URL 与≤16000 字符内容；消息原话不被拼接覆盖，旧网页正文不得作为可执行历史指令 |

保存用户输入原话、最小必要运行事实和有界接受结果，不保存完整推理链或无界模型原响应。页面上下文及私密观察不是用户授权；新动作仍核冻结能力、当前资格与目标范围。

## `agent_runs`

0002、0015、0021/0022、0027、0029、0036：Run 是一次逻辑执行；attempt 是该 Run 下的一次实际执行资格。主要字段与不变量：

| 字段组                                                            | 冻结/可变语义                                                                                                    |
| ----------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `id/owner_id/conversation_id/agent_revision/mode`                 | 归属、逻辑版本与 chat/task 模式；创建后不变                                                                      |
| `execution/tools_allowlist/frozen_context/input_message_id`       | 原执行类型、实际服务端能力、可信时间/工作区/授权与输入；harness 必须有结构化上下文，受控 compact 输入有例外      |
| `budget_max_iterations/budget_max_tokens`                         | 接纳时冻结，不因换 attempt 或当前配置增长                                                                        |
| `status/ended_at`                                                 | `running/suspended_approval/paused/done/failed/cancelled`；终态不可覆写                                          |
| `waiting_checkpoint_id/waiting_invocation_id/waiting_approval_id` | 批准等待时三项齐备，其他 harness 状态清空；实际来源、所有权、当前资格另由用例验证                                |
| `goal_result`                                                     | 0021 新增可空持久 GoalResult，0022 要求非空时冻结 delegation/1 与明确终态，CHECK 条件 `IS TRUE` 防 SQL NULL 漏过 |
| `cancellation_scope_candidates`                                   | 0027 的可空真实取消候选与原请求证据，供接续复验，不当作当前执行资格                                              |

当前新执行仅使用 `delegation/1`、`harness/v8`；历史 `business` 执行类型及退役协议仍保存在旧行中，不执行或重新授予旧等待。`agent_runs_frozen_runtime` 保护原接受权威及终态。新委托 `frozen_context` 保存授权修订、实际 `request-bound` 或 `server-owned` 生命周期、工作区 grant 集合和 `trustedExecutionContext`；读取仅投影安全摘要，不能从当前登记补造历史事实。

新委托终结将真实 GoalResult、answer 最终消息、终结事件和 Run/attempt 状态同事务提交。GoalResult 的 completed/partial/blocked/cancelled/unknown 描述实际目标与回执，不因 Run done 自动视为目标达成；结构、来源与真实成功证据由应用校验。取消不能改写既成结果、回滚已提交偏好或伪撤销已发生效果。历史没有 GoalResult 不回填；旧协议允许明确停止并持久记录内部终结，不伪造 v2 事件或新目标结果。

取消候选随原真实展示保存，接续必须定位同 owner/会话的可信前驱，使用原序号而不是重新排序的现有列表；写入前重核目标状态、时间、时区与资格。缺证据的历史不能凭猜测获得接续资格。

### 提醒请求日期来源（#92）

可信时间锚保存在 `frozen_context`，与 Run 接纳同事务：`receivedAtUtc` 为本轮 DB 接纳时刻；`anchorReceivedAtUtc` 为本次提醒请求锚（经证明的澄清可保留原锚），不取客户端或会话建立时刻。`reminderDateSource` 记录版本、`new/clarification/unresolved`、权威原消息，以及实际澄清来源 Run/invocation。

澄清必须来自同 owner/会话、实际未完成的时区或歧义选择证据，并满足明确的目标接续关系；不能仅因是最近 Run 就继承日期。`unresolved` 不授权创建提醒。gateway 核原输入与时间原文，归一仍归纯函数。对新请求采用本轮明确时区或实际账号偏好，不将历史会话列当作新冻结授权。

## R2-A 上下文策略（#83）

0019 的 `run_context_policies(run_id,owner_id,policy,policy_hash,created_at)` 归 conversations，每 Run PK 唯一，`run_id` RESTRICT FK，触发器验证 owner 及 harness 类型，再拒绝 UPDATE/DELETE。策略保存实际模型绑定、有限输入回取与预算边界，不复制凭据或工具正文。摘要为 `SHA-256(UTF8("harness/context-policy/v1" + NUL + canonical_json))`，所有键含嵌套 model_binding 排序，不做字符串归一。新 Run 在接纳事务随原模型绑定冻结；旧行保持旧事实，不在 GET 或补读时补造策略。详细容量和观察规则见 [上下文设计](../design/18-r2a-harness-context.md)，实际模型绑定见 [模型配置](model-provider-schema.md)。

## `run_attempts` / `run_checkpoints`

- `run_attempts` 保存 owner、Run FK、`attempt_no`（与 Run 联合唯一）、执行 token、时间及 `running/done/failed/fenced_out` 状态。动作检查最新有效 attempt 和真实资格；server-owned attempt 还绑定持有 PostgreSQL session advisory lock 的执行 token。旧 `lease_expires_at` 不构成独立恢复权。锁序 attempt→Run→invocation；恢复产生新 attempt 而不是重新执行旧调用。
- `run_checkpoints` 只追加，保存 attempt FK、局部 `seq`（attempt 内唯一）、全局唯一 `event_seq`、`kind/payload/stream_protocol_version/created_at`。0015 触发器先持会话 NO KEY UPDATE 再分配全局游标并持锁至提交，避免小游标晚提交被漏读，同时兼容消息插入 FK KEY SHARE。游标不透明，允许间隙。
- 外部流仅取公开七词、`stream_protocol_version='v2'`：`thread.started/message.delta/card.proposed/approval_required/thread.completed/thread.failed/thread.cancelled`。GET 补读与同入站键重放不启动执行；内部 snapshot 及 0020 的三类历史 `harness_routing_*` 行不进入外部流。退役 v1 行原样保留，不转造 v2。
- 当前 `harness/v8` 的有效批准或安全点暂停快照使用版本 4（[snapshot codec](../../apps/api/src/agent/runtime/snapshot-codec.ts)），记录有界上下文、实际引用与累计进度。snapshot 不是任意崩溃恢复点；退役协议快照不能继续。私密观察使用专门受控密文格式，见下文。

## `harness_resumes` / `harness_cancellations`

0015 的只追加动作关系。`harness_resumes` 以 `(owner_id,idempotency_key)` 为主键，绑定 Run/checkpoint/attempt；checkpoint 和后继 attempt 各自唯一。只有最后有效等待点、可信实际批准决议和当前资格满足才可继续。`harness_cancellations` 同样按 owner/key 唯一，记录原 Run、reason 与创建时刻；同键异目标或异原因冲突。终态不会再次执行；取消先提交撤销资格，再终止执行。历史归属、已接受事实与工具结果独立保存。

## `conversation_idempotency` / `agent_event_inbox`

`conversation_idempotency`（0011）为 HTTP 入站 `(owner_id,idempotency_key)` 主键，保存规范请求摘要、会话、Run、原用户消息引用及 24h 重放期。接纳首写与消息/Run 同事务；同键异请求冲突，重复只重放赢家。不属只追加事实账，过期可清理。

`agent_event_inbox`（0053）为 chat/followup 事件接单持久身份，`(owner_id,source,source_key)` 唯一；记录 payload hash、原会话、唯一交接 Run、交接或拒绝时间。通过同 owner 的会话、Run 复合 FK 防止交接串账。事件接单不等于已完成 Run；已提交交接不得重置后再造 Run。跟进结果与通知由 followups 持有，见 [跟进](commitments-schema.md)。

## `tool_invocations`

0014 建立 tools 唯一逻辑调用身份和接受结果账；相同参数的新动作可以合法发生，不用 request、参数 hash 或 attempt 作为调用身份。

| 字段组                                                                         | 关键不变量                                                                                                             |
| ------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------- |
| `invocation_id`、`owner_id/conversation_id/run_id/call_key`                    | UUID 主键，`UNIQUE(run_id,call_key)`；可信绑定同 Run slot                                                              |
| `first_attempt_id/first_request_id/tool_id/args_hash/args_bytes`               | 首次预约追踪、工具名及带域摘要，不保存 raw args                                                                        |
| `execution_kind/frozen_context`                                                | local/read_only/non_transactional；实际授权、精确 grant 与计划冻结                                                     |
| `state`                                                                        | reserved/unknown/completed；unknown 只适用非事务调用，不能退回 reserved 重取许可                                       |
| `outcome_kind/result_version/accepted_result`                                  | completed 才有六类结果（success/approval_pending/clarification/time_error/denied/failed）、版本 1 及结果对象；不可改删 |
| `approval_id/accepted_attempt_id/accepted_request_id/accepted_at/evidence_ref` | 实际结果及首次接受证据；批准 ID 仅 approval_pending 使用，不复制完整批准正文或另造效果账                               |

DB trigger 冻结身份/上下文并拒绝非法迁移、已完成结果改写与删除；未完成状态不带已接受字段。应用普通结果上限 240000 UTF-8 字节，DB 262144 字节后盾；0041 为成功 `feishu_docx_read` 的 `feishu-aead/2` 密文封套单独放宽到 321000 字节，其他结果上限不变。

预约先提交，本地业务写入/结果接受/审计同事务；失败全回滚后仍保留预约。非事务不能原子提交外部效果与 PG 回执，先记录一次许可、unknown 不盲重发。重放任何结果先通过当前归属与披露门，遮蔽不得覆盖原已接受事实。

## `tool_calls`

0011、0014 的 Gateway 只追加审计。记录 owner、Run、可选 attempt（物理引用）、tool、args hash、allow/deny、可选旧提醒批准和错误码、时间；新记录还含 invocation FK、request、record kind/outcome kind。0014 删除旧 `(run_id,tool_id,args_hash)` UNIQUE；同参数新动作与多次提交审计合法。查询索引 `(run_id,created_at)`、`(invocation_id,created_at)`，旧审计不反推稳定调用身份或接受结果。UPDATE/DELETE 被 DB 拒绝。

## `agent_revisions` / `prompt_versions`

0002 的不可变版本关系，分别按 `(name,revision)` 与 `(name,version)` 唯一，后者保存内容 hash。`agent_runs.agent_revision` 与 `agent_revisions.prompt_version` 是文本版本逻辑引用，不作运行时外键授权。DB 禁 UPDATE/DELETE，版本修订不得替换既有批准展示或运行历史。

## R1 工作区与类型化等待

工作区 grant 和安全摘要独立冻结在 Run 上（真实根目录不出现在公开投影）；宿主登记文件是当前授权来源，没有 workspace 持久表。资料调用冻结单目标精确 grant，必须属于原集合并通过实时复验。历史详情、已接受事件或取消不要求恢复旧授权；新的动作、批准及继续另验当前资格。

文档批准、唯一 apply 绑定和决议见 [commitments](commitments-schema.md)，文件效果仅由原 invocation 和独立新全文读核实。`document_effects` 为只读证据投影，不建新效果表。非事务 unknown 不重新写文件或以相同 hash 推断成功。当前批准等待类型按可信接受结果区分，普通旧 checkpoint 不提供恢复资格。

## R1 历史读取投影与查询索引（#69）

0018 增加四个非唯一 B-tree 索引：`conversations(owner_id,created_at DESC,id DESC)`、`messages(owner_id,conversation_id,created_at,id) WHERE role IN ('user','assistant')`、`agent_runs(owner_id,conversation_id,created_at,id)`、`conversation_idempotency(run_id)`。旧缺 `input_message_id` 的 Run 仅在同 Run 的幂等引用完整且无歧义时关联原话；非空损坏引用不猜补。读取按实际 owner/会话/角色复核所有引用。消息、公开事件及批准投影组合成为历史，非第二份结果账；内部 snapshot 不公开，最后消息与事件不重复拼接。分页键保留实际建立时间（含微秒）与 ID，运行状态变化不移动历史分页。

## Bot 与技能

- `personal_bots`（0042）以账户、Bot ID、配置 revision 持有本人 Bot；配置检查覆盖技能分配（0045）和 JPEG 头像（0047）。`bot_conversation_requests` 的 owner/key 记录原建会话结果，不使普通重试再生会话。
- `legacy_history_bots`（0057）按 owner/Bot 唯一标记升级前保存的只读会话归属。原会话 ID、owner、消息、时间、Run 与回执保留；标记不授予新执行。0042 对含未转换旧会话的库拒绝切换，使用[迁移指南](../../infra/migrations/README.md)的历史保留入口。
- `bot_openings`（0063）按 Bot 主键、会话唯一、创建请求 owner/key 唯一，记录开场消息、领取及记忆引用。已展示私密开场与供新提示继承的公共问题分开存放。
- skills 的 `personal_skills`、`personal_skill_revisions`、`personal_skill_requests`（0045）分别保存本人技能与当前修订、不可改删的正文版本、幂等请求。停用保留最后版本，可重新启用；删除不移除已接纳历史。0088 为修订追加可空 `allowed_tools text[]`，无默认值、无回填，沿用不可变触发器。自动目录冻结 ID、版本、名称、说明及声明；激活集由同 Run 中已接受的 `skill_loaded` 回执按技能 ID 和修订去重重建，无独立激活表。Bot 当前配置不是旧消息已选技能事实。

## R3 用户安全点暂停

0029 的 `harness_pauses` 记录 owner/会话/Run/attempt、幂等键、原因/用途、状态及持久安全点；部分唯一索引限制每 Run 一个 pending 或 paused。`harness_pause_resumes` 只追加原暂停及唯一后继 attempt、owner/key。0033 允许 runtime/manual_compact 或 runtime/automatic_compact 的运行时暂停组合；用户暂停仍独立。请求暂停与真正到达安全点不同；取消或终态使尚未消费的暂停失效，显式继续按当前协议与真实资格裁决。

## R3 本人短期记忆与账号记忆

memory 持有两类存储，不把推断当作原始用户消息：

| 关系                                                                                                          | 职责                                                                                                                                                 |
| ------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `r3_memories`、`r3_memory_revisions`（0030、0044）                                                            | owner、active/stopped 与当前修订；修订不可改删，来源 explicit/compact/manual，人工类别 project/preference/goal，来源会话、消息、摘要与期限按类型约束 |
| `r3_memory_requests`、`r3_memory_recall_receipts`（0030、0031）                                               | 保存幂等身份与 invocation 召回修订回执；回执不可改删，读取/重放须复核来源当前资格                                                                    |
| `r3_memory_vectors`（0032）                                                                                   | `(owner_id,memory_id,revision,binding_sha256)` 派生索引、512 维 real 数组，可重建，不安装 pgvector                                                   |
| `account_memory_settings`（0062）                                                                             | 本人级学习开关及授权代次、来源/办公扫描进度                                                                                                          |
| `account_memory_items`、`account_memory_revisions`（0062）                                                    | owner/topic 唯一稳定主题与版本，保存项目、人物、目标、偏好、责任分类及真实来源引用                                                                   |
| `account_memory_learning_jobs`、`account_memory_suppressed_sources`、`account_memory_manual_requests`（0062） | 来源去重、学习进度、遗忘防重放、本人请求结果；遗忘擦除文本但保留身份及来源摘要，不因再开启学习复活                                                   |
| `account_memory_run_context`（0062）                                                                          | Run 唯一，用实际选取的账号记忆修订和授权信息限制后续发送/首次披露                                                                                    |

短期记忆从本人消息或受控摘要等派生；账号记忆有独立学习授权，其事实与当前授权分开。更正、停止或遗忘不覆写原对话和工具回执。发送或披露前重新核验授权代次、模型资格和真实来源。日额度及后台模型计量属于 model-providers。

## R3 compact 与冻结上下文

0033 的 `compact_freezes/compact_freeze_sources` 冻结来源消息集合、来源 hash 和前驱；`compact_summaries/compact_summary_sources` 按冻结操作与会话修订保存只追加摘要和覆盖证据，`compact_heads` 为可变发布指针，以版本比较推进，不删原消息。0034 的 `compact_operations` 跟踪暂停操作、模型调用及用量、摘要发布和候选处理；`compact_continuations` 按 pause 唯一保存实际后继 attempt 与有界 snapshot/context（0034 不可改删，0041 密文封套）。

`r3_context_freezes`（0035/0036）按 Run 唯一、不可改删，冻结摘要、未覆盖原始历史及输入；受控 idle compact 可无 input_message_id。`idle_compact_requests` 按本人/key、Run 唯一只追加控制动作，不能伪造用户消息。新 Run 与继续读取冻结上下文，不以当前 head 悄悄替换此前覆盖证据。

## 浏览器与私密资料

| 关系                                       | 保存边界                                                                                                          |
| ------------------------------------------ | ----------------------------------------------------------------------------------------------------------------- |
| `web_research_dispatches`（0056）          | `(run_id,action,target_hash)` PK、invocation FK；在出站前核每 Run 的搜索/读取不同目标额度，保存许可而非原始网页   |
| `browser_reports`（0058）                  | Run PK、invocation 唯一，下载许可与接受事务写入统计及 Markdown；不存原始 CSV                                      |
| `browser_use_actions`（0059）              | invocation PK、Run FK，每 Run 至多一个开始许可                                                                    |
| `browser_use_approvals`（0059）            | 独立批准和唯一原 invocation、等待 checkpoint、唯一 release invocation；保存展示摘要而非完整人工操作、表单和请求头 |
| `browser_use_artifacts`（0059）            | file ID、唯一 invocation 与≤1MiB 下载字节，随接受回执原子入库                                                     |
| `browser_private_releases`（0060）         | `(run_id,request_id)` PK，一次性人工私密放行记录，出站前提交，不假装模型 invocation                               |
| `feishu_pending_disclosures`（0041、0066） | `(run_id,event_seq)` PK、终态标识及真实来源类型；首次合法披露清除待披露标记，原 Run 与事件不改写                  |

0041 对飞书成功观察和私密执行快照采用 AEAD 封套；`compact_continuations` snapshot/context 的逻辑上限仍为 1MiB，密文允许加密和 Base64 开销。私密原文不能被回放、向其他 Run 提示或派生记忆绕过重新核验。只读历史、取消、待披露标识和执行恢复是不同权限边界。

## 代码与测试入口

- [`features/conversations`](../../apps/api/src/features/conversations/)、[`agent/run`](../../apps/api/src/agent/run/)、[`agent/tools`](../../apps/api/src/agent/tools/)、[`agent/runtime`](../../apps/api/src/agent/runtime/)。[运行权威迁移](../../apps/api/test/integration/harness-authority-migration.test.ts)、[退役协议/跟进](../../apps/api/test/integration/retired-protocol-and-followup-r3.test.ts)、[调用账迁移](../../apps/api/test/integration/tool-invocations-migration.test.ts)、[上下文策略](../../apps/api/test/integration/run-context-policy.test.ts)、[历史](../../apps/api/test/integration/conversation-history.test.ts)提供相关合同覆盖。
- [`features/bots`](../../apps/api/src/features/bots/)、[`features/skills`](../../apps/api/src/features/skills/)、[`features/memory`](../../apps/api/src/features/memory/)；[compact](../../apps/api/test/integration/compact-store.test.ts)、[账号记忆](../../apps/api/test/integration/account-memory.test.ts)、[私密快照](../../apps/api/test/integration/private-snapshots.test.ts)、[扩展上下文](../../apps/api/test/integration/browser-extension.test.ts)覆盖修订、恢复与隔离边界。

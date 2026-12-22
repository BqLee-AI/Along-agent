# Commitments Schema

提醒批准、任务状态与事件、调度和通知由不同模块拥有；跟进、主动事项、常事有独立生命周期，不复用固定提醒的状态机。DDL 见[数据地图](README.md)对应迁移；行为见 [确认门](../design/06-approvals-confirmation-gate.md)、[事件账](../design/07-task-events-ledger.md)、[调度与投递](../design/08-scheduler-and-delivery.md)、[委托授权](../design/20-goal-scoped-delegation.md)。

## `approvals`

0003、0011、0013、0025、0068：`approvals` 归 approvals，冻结 `owner_id/conversation_id`、原话、触发与展示快照、`presentation_hash/presentation_version`、有效期及批准目标。`kind` 分 `create_task` / `cancel_task`，后者必须指向 `target_task_id` 并保存提议时的 `expected_state_version`；确认按当前状态机判定，不能以提议时版本拒绝所有后续调度变化。`consumed_task_id` 非空唯一，取消批准不填写创建任务 ID。`decided_at` 是实际新决定的时间，未知旧决定保留 NULL。

- 状态仅 `pending → consumed | rejected | expired | superseded`；已消费不可改。旧批准仅本人明确确认可消费，禁止由模型、调度员或重放事件自动确认。确认门锁内验 owner、有效期、冻结 `presentation_hash`，消费与创建任务、`created` 事件及 schedule outbox 同一事务；取消分支调用 tasks 公共取消事务，同样原子提交。即使收到重复确认也不创建第二条任务。
- 批准有效期 24h，GET 只读投影过期；确认、拒绝、修改检查真实 DB 时钟。表允许空原话，但没有凭空删除批准及幂等链的清理流程。冻结 wall 时间的偏移、fold、时区及规则版本一并保存，严格 UTC elapsed 目标的取消快照可在 0025 约束内保留空 `tzdb_version`，不伪造规则。
- `PRESENTATION_MISMATCH` 停在核对门，显示不重算冻结时间或修改原话。`(owner_id,state)`、`expires_at`、`(owner_id,kind)` 支持读取与有效期检查。

## 审批修改持久化

0013 建立 `approvals_supersedes_approval_id_uniq`（非空前驱唯一），修改仅替换本人的有效 pending 创建批准。新批准指旧批准，旧项原子转 `superseded`，不得循环、自指或从会话猜前驱。不写 task、事件、通知或 outbox。

`approval_revision_requests` 属于 approvals：

| 冻结身份或结果               | 约束与作用                                       |
| ---------------------------- | ------------------------------------------------ |
| `(owner_id,idempotency_key)` | 复合主键，目标不在主键内，同键异目标或异请求冲突 |
| `target_approval_id`         | RESTRICT FK，原修改目标                          |
| `request_hash`               | 64 位小写 hex SHA-256，规范请求摘要，不复制正文  |
| `anchor_received_at_utc`     | 首次短事务预约的 DB 时刻，重试不重新解析相对日期 |
| `successor_approval_id`      | 可空、唯一、RESTRICT FK；非空即原提交结果        |

先验身份、请求和 owner，短事务预约后再按预约→目标的锁序处理；完成项直接重放，未完成项归一并重验有效期，插入新批准、更新旧状态和填写后继同事务。失败只回滚后续事务，已预约的同键锚保留。发现已到期的目标提交过期收尾再返回错误。GET 不补预约，后继映射不因重启或另一次修改而改变。

## `tasks`

0004、0023、0026、0087：正式提醒实例归 tasks，`kind=notify_only`、`occurrence=once`。`owner_id` 与批准为逻辑关联；`source_invocation_id` 是 UNIQUE、RESTRICT FK。新建或显式更新来源时要求批准、调用、序列三个来源恰有一个非空，历史无来源行不回填，仍可正常更新状态。直接调用、批准分支及重复提醒的实例共用 `createTaskWithinTransaction`，写同一组 saved task、created 事件及 schedule outbox；直接工具的接受结果/审计、批准消费或序列进度也须随调用方事务提交。owner、来源、冻结时间与原文、前驱和序列身份不得改写。

| 关键字段/约束                                                                                    | 作用                                                                                                    |
| ------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------- |
| `fire_at_utc`、`wall_time`、`timezone_id`、`fold`、`resolved_utc_offset_seconds`、`tzdb_version` | 触发瞬间与独立展示快照建后冻结，墙上时间改动必须新建任务                                                |
| `time_basis`、`display_version`                                                                  | elapsed 记录可信 UTC 锚、秒数、来源消息及 `elapsed/1` 版本；严格 UTC elapsed 允许空 tzdb；wall 两列为空 |
| `recreated_from_task_id`                                                                         | 非空唯一、单向原任务引用；重约不继承授权，不修改旧触发点                                                |
| `state/state_version/schedule_receipt`                                                           | 当前状态、递增版本、实际登记回执；状态与事件同事务                                                      |
| `UNIQUE(id,fire_at_utc)`                                                                         | 落实 `UNIQUE(task_id,fire_at)` 合同                                                                     |

`tasks` 状态：`saved → pending_schedule → scheduled → fired | missed`；未排期任务过窗也可 `missed`。活跃分支允许 `cancel_pending → cancelled`。必须有登记回执才可 scheduled、有撤销回执才可 cancelled；取消提交即作废排队重试，不等外部撤销完成。超过 15min 不补发，按真实回执及窗口收尾；查询对账不制造回执。`(owner_id,state)`、`fire_at_utc`、`(owner_id,fire_at_utc)` 为扫描索引。冻结时间不因旅行、时区配置或规则更新而重算。

## 重复提醒序列与例外

0087 新增 tasks 所有的 `recurring_reminder_series`（owner、规则、note、修订、原槽游标、当前实例、状态、阻断原因及可选创建工具调用）和 `recurring_reminder_exceptions`（原槽例外）。序列为 `active|paused|stopped|completed|schedule_error`；停止不可逆，后续规则错误不等于自然结束。创建调用只绑定序列，不复制到实例。

- `tasks.series_id/series_revision/series_slot_key` 三列同时空或非空；复合 owner FK 关联序列。`UNIQUE(series_id,series_slot_key)` 防同修订同原槽同代次重复物化；`recreated_from_task_id` 保证撤下后重建的直接后继唯一。旧任务时间和身份保持冻结。
- 例外主键为 `(series_id,series_revision,original_slot_wall_time)`，保存 `skip|override|restore`、`pending|materialized|settled`、改后当地时刻、fold、前驱、下一代次及当前例外任务。未核销改期独立于普通槽游标，按有效 UTC 与普通槽合并；只有匹配的实际当前实例终结才核销。暂停及被挤出后仍需安排的原槽保存重建前驱和代次，不事后改变旧任务。
- `recurring_reminder_requests` 以 `(owner_id,idempotency_key)` 唯一绑定已接受命令及结果；同键同请求回放原结果，异请求冲突。写者按 owner 创建范围、序列、task、outbox 顺序加锁；实例进度、取消、例外、后继任务及对应事件/命令同事务提交。
- 三张序列表启用并强制 owner RLS；同 owner 外键保护实例、前驱及调用关联。应用仅获管理所需写权限，worker 仅获推进所需权限，均不授历史删除。已物化任务使用原有 outbox、租约和通知接收事实，不新增事件词。

## `task_events`

0005 的只追加任务事实账，含 `owner_id`、`task_id`（RESTRICT FK）、`state_version`、`recorded_at_utc`、`evidence_ref`。`task_events_no_update_delete` 拒绝普通 UPDATE/DELETE。持久状态与对应事件同事务；`(task_id,state_version)`、`(owner_id,recorded_at_utc DESC)` 支持回放。

事件词封闭：`created/scheduled/fired/missed/cancel_requested/cancelled/reconciliation_run`。ACK_UNKNOWN 等派发结果只属 outbox，不新增任务事件词。无外部凭据时证据引用为本机记录，不冒充渠道回执。

## `outbox`

0006、0010、0012：任务异步命令可靠持久化。`task_id` 为 RESTRICT FK，`idempotency_key` 唯一；冻结 `command/expected_state_version/owner_id/task_id`。`status` 限 `pending/dispatched/acked_unknown/superseded/failed_deadline`；调度器维护 `attempt_no`、`updated_at`、`last_attempt_at`、`ack_check_no`（0..3）、`provider_receipt_id`、`last_error` 与 status。

- 派发先核对 task 当前 version 与资格；版本改变的旧命令失效。可重试的明确失败复用同一幂等键，不为不确定结果分配新身份。
- 本地 inapp 发送前持久化 `acked_unknown` 一次许可；可能已调用不等于已接收。30s/2min/5min 核对、最多三次核对计数，之后保留不确定并递延，不盲重发；按超窗和真实接收事实收尾。退避与实际触发条件以 [scheduler policy](../../apps/api/src/features/tasks/scheduler/policy.ts) 为准。
- 按 `(status,created_at)`、`(status,last_attempt_at)`、`task_id` 检索。业务命令不随失败改写，错误摘要不含秘密及私密原文。

## `notifications`

0007、0012：通知模块独立保存 `inapp` 接收、标题正文、唯一幂等键、`pending/sent/failed` 与创建/发送时间；`task_id` RESTRICT FK。新协议接收绑定 `fire_at_utc` 与 `expected_state_version`（同空或同非空、版本为正）；旧记录不回填绑定。

接收在 notifications 自有连接/事务保存真实 sent 及接收绑定，回执 `inapp:<id>`；核验 owner、task、send key、fire/version、status、sent_at。旧无绑定记录不能证明新协议的接收。worker 持 task 的 `FOR NO KEY UPDATE` 与接收 FK `KEY SHARE` 兼容，但仍能阻止取消状态写；task/fired/outbox 另作原子收尾。通知只表示系统实际记录的步骤，不承诺必达、不声称用户已读。

## `task_leases`

0008：`task_id` 主键并 RESTRICT FK，`owner_id`、`expected_state_version`、`lease_owner`、`lease_expires_at` 为认领围栏。认领与 task 行锁同事务，派发时验 scheduled、当前版本及有效 lease；取消不能因旧租约仍在而绕过。

## `security_events`

0009：取消后触发数破零的独立安全证据，`type=cancel_breach`，记录 owner、可选 task 逻辑引用、时间与证据号。不随 task 删除，不保存内容原文；一年保留是安全内核的治理要求，不等于数据库自动清理。

## R1 文档批准与决议

0016 的 `document_approvals`、`document_approval_decisions` 属 approvals；与提醒批准分开，无 task 消费、有效期、调度字段。

- 批准冻结 owner/conversation/Run、精确 `workspace_grant`、相对路径、基线全文读 invocation 和 SHA-256、完整新内容及新 SHA-256、`document_replace.v1` 预览、展示哈希。BOM、CRLF、空格都属于原文，不偷偷归一。
- 状态 `pending → approved | rejected`，禁止反转。`apply_invocation_id` 唯一，一旦绑定不可换；`replaces_approval_id` 唯一且自引用 RESTRICT，必须是同 owner/会话/Run/工作区/grant/目标的已批准且已绑定前驱。除决定及一次绑定外全部不可变，禁止删除。
- 后继还须经公共用例核验真实 accepted conflict、`zero_write=true` 及之后新建并接受的全文读；unknown 不允许靠新批准绕过。
- 决议 `(owner_id,idempotency_key)` 主键，固定 `target_approval_id` FK、`action=confirm|reject`、规范请求 SHA-256、`decision=approved|rejected` 与创建时间；只追加。摘要按固定字段的 UTF-8 JSON，不 trim 或 Unicode 归一，同键不同目标/动作/body 冲突；同请求可重放已完成决定但不能授予新执行资格。
- 绑定在调用预约事务建立，非事务文件写入前再次核验授权、持久化未知许可。`effect` 是 `not_started/reserved/unknown/failed/conflict/applied/verified` 公共证据投影，不另建效果账；verified 需要真实 accepted apply 和之后独立全文 read 的精确目标、版本、内容及字节数一致。409/unknown 或缺回执不能冒充实际效果。
- 完整普通工具结果应用上限 240000 UTF-8 字节；确认 JSON 须满足 HTTP 131072 原始字节上限，不能截断预览生成无法确认的批准。相关字段见 [0016](../../infra/migrations/0016_document_approvals.sql)、[工具结果账](conversation-and-runs-schema.md#tool_invocations)。

## 到期跟进

0054–0055 的 followups 数据不是固定提醒：

- `agent_followups` 保存原 Run（唯一）、同 owner/会话/Bot、原消息、冻结工作区 grant、相对资料目标、判定条件、到期与过期时间、payload hash。状态 `scheduled/queued/cancelled/expired`。到期按唯一来源入站，不因队列重试复制计划。
- `agent_followup_results` 按 followup 唯一，绑定唯一交接 Run 和可选实际读取 invocation；`condition_met/condition_not_met/needs_input/failed` 与通知受理状态分开。`agent_followup_notices` 通过唯一 followup FK 保存真实站内受理回执。缺回执不补报成功。

## 主动事项与行迹

`proactive-service` 的 0064、0066、0068 数据：

| 表                           | 事实                                                                                                                   |
| ---------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `proactive_service_settings` | 本人开关、设置 revision/consent、模型绑定、微信绑定与扫描进度                                                          |
| `proactive_matters`          | `(owner_id,id)`、唯一来源/事项键、同 owner Bot 和独立会话，事项状态、期限、可见级别与版本                              |
| `proactive_drafts`           | `(owner_id,matter_id,revision)`，独立版本的私密草稿字节（1..65536）与 SHA-256，生成后下载不能串换版本                  |
| `proactive_feedback`         | 同事项反馈 ID/授权代次与处理结果，命令和回复去重；三次模型校验未通过取消该条回复处理，本人可另提交                     |
| `proactive_deliveries`       | 同事项版本唯一、绑定当前设置 revision/渠道、许可与重试时间、`pending/sending/accepted/failed/unknown/skipped` 独立记录 |
| `proactive_assessments`      | `quiet/revoked/unverifiable/failed/skipped` 静默核对或拦截事实及记录时间                                               |

`oversight` 的 `account_background_pauses` 按账户保存开始、到期、显式恢复及更新时间；不是前台 Run 的暂停。行迹组合各业务已有投影、真实收据和时间，不建立一份可覆盖原账的活动状态。0068 保留原批准及后台调用，仅记录可靠的历史时间或发出事实；缺失表示未知。

## 常事

0069 的 `standing-tasks` 不把重复工作伪装成一组固定提醒。

| 表                                    | 键及不变量                                                                                                                                               |
| ------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `standing_tasks`                      | `(owner_id,id)`，固定节律定义与冻结委托、revision/generation、`active/paused/stopped`；active 只允许下一触发时间或调度错误之一，其他状态均无下一触发时间 |
| `standing_task_receipts`              | `(owner_id,request_id)`，32 字节请求摘要及原响应，与用户请求效果原子提交，包括受限试跑                                                                   |
| `standing_task_runs`                  | `(owner_id,id)`，冻结任务 revision/generation、计划槽位或独立 trial；`(standing_task_id,slot_at)` 唯一                                                   |
| `standing_task_handoffs`              | 每次 Run 一次 durable handoff，lease 到期仅可收尾而非再次接单                                                                                            |
| `standing_task_results`               | 每次 Run 一个终结事实（silent/draft/blocked/budget/failed/interrupted/missed）及可选依据 SHA-256                                                         |
| `standing_task_drafts`                | 与结果同 owner/Run 绑定，私密字节（1..65536）、32 字节摘要、授权及证据                                                                                   |
| `standing_task_deliveries`            | 每次有草稿的 Run 至多一个投递，channel 为 conversation/brief/wechat，分别记录应投、发出许可、最近状态与时间；不以投递成功替代 Run 结果                   |
| `extension_standing_prefills`（0071） | 本人、Bot、唯一 SHA-256 引用、标题/URL/目标输出、15min 到期；仅供预填，不代表创建或授权常事                                                              |

常事定义可更新；收据、Run、handoff、结果、草稿由 0069 触发器禁止更新和直接删除，任务禁止直接删除，声明的账号级联保留例外。投递状态单独维护。暂停、更新、停止、授权代次改变等均须由领域用例裁决后续执行与披露资格；旧 Run 和草稿不能因此恢复授权。模型移除重加由 `grant_revision` 区分，邮箱连接及各文件夹也有独立代次。

## 代码与测试入口

- [`features/approvals`](../../apps/api/src/features/approvals/)、[`features/tasks`](../../apps/api/src/features/tasks/)、[`features/notifications`](../../apps/api/src/features/notifications/)；[创建来源测试](../../apps/api/test/integration/task-creation.test.ts)、[审批修改测试](../../apps/api/test/integration/approvals-revise.test.ts)、[调度恢复测试](../../apps/api/test/integration/scheduler-recovery.test.ts)、[文档批准测试](../../apps/api/test/integration/document-approvals.test.ts)。
- [`features/followups`](../../apps/api/src/features/followups/)、[`features/proactive-service`](../../apps/api/src/features/proactive-service/)、[`features/oversight`](../../apps/api/src/features/oversight/)、[`features/standing-tasks`](../../apps/api/src/features/standing-tasks/)；[跟进](../../apps/api/test/integration/followups.test.ts)、[主动事项](../../apps/api/test/integration/proactive-service.test.ts)、[行迹](../../apps/api/test/integration/assistant-oversight.test.ts)、[常事](../../apps/api/test/integration/standing-tasks.test.ts)、[常事授权](../../apps/api/test/integration/standing-authority.test.ts)测试覆盖相关业务边界。

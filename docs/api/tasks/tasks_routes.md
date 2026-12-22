# Tasks 路由：任务与事件账

任务查询、取消与事件账由 [tasks controller](../../../apps/api/src/features/tasks/controller.ts) 提供。一次性提醒创建通过独立确认或委托 `create_reminder` 进入同一安全事务；重复提醒另有本人明确管理入口，不伪造批准。调度、触发与通知分别用实际回执说明，取消提交后无触发，无撤销回执不进入取消终态。

## 1. 路由

路径相对 `/api/v1`；均须有效 actor，POST 还需适用 CSRF。扩展令牌无本领域直接路由权。

| 方法 | 路径                         | 约束                                |
| ---- | ---------------------------- | ----------------------------------- |
| GET  | `/tasks`                     | 本人列表                            |
| GET  | `/tasks/{id}`                | 本人详情与通知只读投影              |
| POST | `/tasks/{id}/actions/cancel` | 必填 body 幂等键                    |
| GET  | `/tasks/{id}/events`         | 只追加事件账分页                    |
| GET  | `/recurring-reminders`       | 签名会话、本人序列列表              |
| POST | `/recurring-reminders`       | 签名会话、CSRF、Origin、body 幂等键 |

## 2. GET /tasks 与 GET /tasks/{id}

列表 query：`status=saved|pending_schedule|scheduled|fired|missed|cancel_pending|cancelled|all`（默认 all），`cursor/limit`（默认20，上限50）。过滤掉重复提醒实例后，仅对本人一次性记录按 `fire_at_utc` 升序分页。返回 `{items,next_cursor}`；字段以 [task model](../../../apps/api/src/features/tasks/model.ts) 为准。按 ID 查询仍可读取本人已物化实例，标明序列归属。

列表项含 task_id、state、冻结的 fire_at_utc/fire_at_local/timezone_id、fold、resolved_utc_offset_seconds、tzdb_version、time_basis、display_version、source_approval_id、source_invocation_id 和 schedule_receipt。详情另含 kind、state_version、recreated_from、created_at 与 notifications。`kind=notify_only` 的提醒调度不依赖模型；有真实登记回执才为 scheduled，无回执显示待排期。列表/详情均不重新换算冻结时间。

来源字段均可 null，新任务恰有一个真实来源：已消费的独立批准、已接受的工具 invocation 或所属重复提醒序列。历史缺来源只读保留，不回填。严格经过时长 `time_basis` 含可信 anchor_utc、duration_seconds、source_message_id、revision，`display_version:elapsed/1`，严格 UTC 可无 tzdb_version。历史 wall 任务的这两个字段为 null。任务详情不存在/非 UUID 返回 404，跨 owner 返回 403 或隐藏为 404。读取失败不转换为成功空态。

### 2.1 任务详情通知数组

`GET /api/v1/tasks/{id}` 成功响应的 `data.notifications` 必有且为只读数组；列表不增加该字段。没有持久记录时为 `[]`，不根据 fired 事件补造通知。每项仅包括：

| 字段      | 类型                          | 含义                     |
| --------- | ----------------------------- | ------------------------ |
| `id`      | UUID 字符串                   | notifications.id         |
| `title`   | 字符串                        | 已存标题                 |
| `body`    | 字符串                        | 已存正文原文，不重算时间 |
| `status`  | `pending` / `sent` / `failed` | 存储的发送状态           |
| `sent_at` | ISO 8601 字符串或 null        | 已存发送时间，无则 null  |

详情先验 task owner，再经 notifications 公共 service 查询同 owner/task 的记录，不让 tasks 或 Web 直接查询通知表。GET 不发送、重试、标记已读或写入事件/outbox。查询失败不能伪装为 `[]`。Web 直接展示存储值与“暂无站内通知记录”；sent 与 sent_at 不表示设备送达、响铃或用户已读。通知无独立公开路由，生产发送仍以 `send:<taskId>:<fireAtIso>` 幂等写入。通知字段源于 `0007_commitments_notifications.sql` 及 [schema](../../schema/commitments-schema.md)。

## 3. POST /tasks/{id}/actions/cancel

请求 body `{reason?:string,idempotency_key:UUID}`，reason 最多 2000 字符，不用 header 补缺。成功 200，`data={task_id,state,duplicate}`。

- `saved|pending_schedule|scheduled → cancel_pending → cancelled`；取消请求、事件和持久命令同事务，旧排队操作被 supersede。若同一事务取得真实 PG 队列撤销回执可直接返回 cancelled，否则继续停 cancel_pending，worker 按合同收尾。
- `fired|missed` 为终态，返回 409 `STATE_CONFLICT`、`details.current_state`，不存在/非 UUID 为404，跨 owner 为403，CSRF 错误为403 `FORBIDDEN`（`details.reason:CSRF_MISMATCH`）。
- 幂等键空间为 owner、task、key。重复取消读取原目标当前状态，`duplicate:true`；仍 cancel_pending 时可推进实际撤销记账，新键可补持久取消命令。已 cancelled 重复取消恒返回 duplicate:true，不重新触发。
- `cancel_pending` 表示已接受取消请求、拦截后续触发，不宣称外部排期已撤掉。只有真实撤销回执支持 cancelled，取消后触发数为零是一级指标。已发生效果不抹去。

委托中的 `list_tasks`/`get_task` 提供本人真实 ID、事项与冻结时间；`cancel_reminder` 同时核对目标资料与已接受用户原话的范围，不能从模型自报的目标绕过授权。同名任务或不明范围须显式澄清；多个未解决来源不默认选择最近一个。明确批量取消按真实列表逐项裁决，不保证全局原子或覆盖并发新增对象。HTTP 直接取消要求用户明确选择资源，同样使用公共取消事务。[委托设计](../../design/20-goal-scoped-delegation.md)。

若目标是重复提醒的当前实例，此入口仅跳过该次原槽，且撤销、例外及后继安排同事务提交。陈旧实例不会被解释为后续实例或整组取消；已接受请求重放仍返回原目标。整组停止只能经序列管理入口明确指定。

## 4. GET /tasks/{id}/events

按 `recorded_at_utc` 升序的只读分页（cursor/limit，默认20，上限50），响应 `{items,next_cursor}`。每行 `{event_id,type,recorded_at_utc,state_version,evidence_ref}`。DB 禁 UPDATE/DELETE；凭据引用来自已有事实，无引用为本机记录。

`type` 封闭集：`created | scheduled | fired | missed | cancel_requested | cancelled | reconciliation_run`；outbox 的 `ACK_UNKNOWN`、`FAILED_DEADLINE_WINDOW`、`SUPERSEDED` 不进入此账。超15分钟 missed 不补发；读到的事实与当前实际回执不一致时按维护及对账合同处理，不创设新事件词。见 [事件账设计](../../design/07-task-events-ledger.md)、[调度与投递](../../design/08-scheduler-and-delivery.md)。

## 5. 重复提醒 `/recurring-reminders`

GET 返回 `data:{items:RecurringReminder[]}`，仅本人序列；签名会话须在读取事务中复验，不展开未来槽、不推进。`current` 为已物化实例的冻结时间与状态或 null；`error` 是实际阻断原因，`exceptions` 为本修订仍相关的原槽例外。尚未安排不等于所有未来提醒完成。

POST 提交 [RecurringCommandSchema](../../../packages/contracts/src/recurring-reminders.ts) 并返回一个 `RecurringReminder`；请求必须具备本人的签名会话、`X-CSRF-Token`、实际 `APP_ORIGIN` 及 UUID `idempotency_key`。支持以下明确操作：

- `create`：提交 `note` 与 `rule`。规则冻结起算当地日期 `start_local_date`、`time`（HH:mm）、`timezone_id`、节律 `frequency`；可选间隔、周一至周日的 `weekdays`（1…7）、月日 `day`、次数 `count` 或含当日截止 `until_local_date`、夏令时 `fold:ask|first|second` 与明确 `skip_nonexistent`。字段限制以共享契约为准。
- `replace`：按 `series_id` 与所见 `revision` 提交新 `note`、`rule`；验证后整组替换并递增修订，旧修订例外不再影响新安排。
- `pause`、`resume`、`stop`：均指定 `series_id` 与 `revision`；恢复只排未来，停止不可逆。
- `skip`、`override`：除序列及修订外，须指定原槽 `original_slot_wall_time`（当地 `YYYY-MM-DDTHH:mm:ss`）；改期另提交新的 `wall_time`，遇重复时刻可明确 `fold:first|second`。不接受客户端计算的 UTC。改期不增加次数；改后日期不得越过当地截止日。

同 owner 同键同请求返回原接受结果，异请求或陈旧修订 409；跨 owner 不披露详情（403/404）。错误规则或不明确时间不留下半套变更；时间错误沿用 422/503 和真实候选。每个实例仍按一次性提醒事件账及排期、撤销回执核验，不保证设备收到通知。客户端读取冻结字段，不重算时刻。

# 07. 只追加事件账（task_events）

## 0. 设计结论

`task_events` 是一次性提醒的业务证据层，由 tasks 模块拥有。状态和对应事件在同一事务提交，DB 禁 UPDATE/DELETE；错误不能抹掉旧账。它记录已完成的领域步骤，不能单凭自己写的一行事件证明真实外部调用或设备实收。迁移 `0005_commitments_task_events.sql` 采用 BEFORE UPDATE OR DELETE 触发器，即使普通表 owner 执行修改也会被拒绝；不是对可停用触发器、TRUNCATE 的特权本机管理员提供防篡改保证。独立只读核验及 D5/D9 安全门用于防止假证据。

## 1. 事件词汇（封闭集合）

| type                 | 事实                                         |
| -------------------- | -------------------------------------------- |
| `created`            | 确认或明确委托的创建事务提交                 |
| `scheduled`          | 登记调度回执已持久化                         |
| `fired`              | 符合原发送窗口的实际接收已核验，完成触发收尾 |
| `missed`             | 超过 15min 且无有效接收事实，不补发          |
| `cancel_requested`   | 取消请求已提交，旧工作失去资格               |
| `cancelled`          | 撤销回执已核验，取消终态                     |
| `reconciliation_run` | 保留的对账记录词                             |

`ACK_UNKNOWN`、`FAILED_DEADLINE_WINDOW`、`SUPERSEDED` 属于 outbox 结果语义，不能作为事件 type（状态实际存储为 `acked_unknown`、`failed_deadline`、`superseded`）。事件包含 `id`（API `event_id`）、owner_id、task_id、state_version、type、recorded_at_utc 和 evidence_ref；有回执则引用回执，本地步骤使用 `local`。真实 DDL 见 [承诺数据模型](../schema/commitments-schema.md)。

## 2. 写规则

`features/tasks/task-event-ledger.ts#appendTaskEvent` 由各状态用例持有的事务调用；版本在状态更新时原子递增。创建与 created/outbox、登记与 scheduled、触发收尾与 fired/missed、取消与 cancel_requested/cancelled 绑定。独立站内接收与 worker 的 fired 收尾属于两个事实，不要求同时可见（[08 §8](08-scheduler-and-delivery.md)）。仅 `saved/pending_schedule` 未登记、排队或持有一次发送许可不表示已触发。

DB 保证 tasks 的 `(id, fire_at_utc)` 调度身份与 `recreated_from_task_id` 唯一；重新委托新任务不改原 task 的冻结时间，也不继承旧授权。不能通过清理旧事件制造另一段历史。

## 3. 取消优先

取消已提交以 `cancel_pending` 的 COMMIT 为计时点（包括同事务已获撤销回执的情形）。状态及版本变化使原排期、lease、send/retry 失效；没有真实撤销回执保持 cancel_pending。已进入调用的 worker 持有任务锁，取消不得先提交后容许旧调用；fired/missed 后再取消为 409，取消先提交则不得产生新的 provider 调用或 fired。保留取消之前真实已接收的记录，不用删除记录掩饰历史。

一级指标：取消已提交后实际触发请求数为零；数的是 provider 调用，不是通知或 fired 行数。不能厘清先后时按违规核对，不直接断定已在取消后调用。异常破零记录独立 `security_events.cancel_breach`，不存内容，不随任务级联；规范要求一年留存、人复核。真实撤销与一次许可边界见 [08 §7–§8](08-scheduler-and-delivery.md)。

## 4. 只读活动投影

`GET /api/v1/tasks/{id}/events` 按记录时间与 ID 顺序分页，只读本人任务事件，不从当前状态倒造旧事件。`/activity` 行迹由各功能公共读模型聚合真实事实，不新增平行写账本。

`features/tasks/read/activity.ts` 在只读一致快照中展示任务事件、notifications 公开接收记录和 outbox 的排队/未知事实。已有站内记录与按完整 send 绑定核验接收区分；旧未绑定通知只表示站内记录。已派发但无接收回执为待处理或未知；超窗仍未知时保留真实不确定性。没有接收端证据不宣称设备实收或用户已读。`missed` 给出重新安排的语义，不自动补发。跨领域行迹见 [主动服务与行迹](proactive-and-oversight.md)。

## 5. 对账与回归

对账核对冻结任务、事件、排期/撤销回执、outbox 与独立接收；无记录只能说明未观察到，对不上需核验，不以心跳推断具体通知效果。现役 worker 进行持久 ACK_UNKNOWN 核对与超窗终结；读取活动页不启动写对账或生成 `reconciliation_run`，该词仍保留在封闭集合。

`apps/api/test/integration/tasks-read.test.ts` 覆盖本人顺序投影、跨 owner 错误与通知无副作用；`scheduler-fault.test.ts`、`scheduler-recovery.test.ts` 覆盖取消破零告警、版本栅栏、一次触发与独立接收恢复。只追加与词汇拒绝保留 D5 数据库门禁；完整取消和真实调用证据要求见 [安全规范](../../openspec/specs/v0-safety-contract/spec.md)。

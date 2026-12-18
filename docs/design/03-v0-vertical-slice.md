# 03. 一次性提醒闭环

一次性提醒是 Along-agent 的核心确定性业务闭环：今日简报、对话委托、任务创建、调度、站内通知和行迹。它不依赖模型计算时间或执行调度，所有承诺和回执均由领域用例持久化。

## 0. 安全内核

- 完整明确的本人委托经统一 `delegation/1` 直接执行；缺关键事实先澄清，新增未授权影响才请求批准。已有独立提醒批准严格遵守按钮、冻结快照及单事务消费规则，不自动消费、不模拟按钮。
- 时间由服务端 `time-core` 纯函数裁决；展示只读冻结字段，不猜、不重算。
- task、created、schedule outbox 与调用接受结果原子提交；独立 task 批准的消费与对应创建/取消同事务。只读投影和同步公共用例不强制入队。
- `task_events` 只追加；取消提交后触发请求数必须为零；无登记、撤销或接收事实不得推进对应状态。
- 超过原触发时刻 15min 不补发；结果未知只核对，不盲重试。口径只报告有凭据的步骤，不承诺必达。

## 1. 责任与边界

Postgres 保存唯一业务事实，API 与 worker 可在同一 Bun 进程或不同角色运行。`features/brief` 负责只读今日聚合，`agent/` 负责委托和工具接受，`features/time` 装配真实时间规则，`features/tasks` 拥有创建、撤销、事件、调度及 outbox，`features/notifications` 独立记录站内接收。详见 [模块边界](02-modular-monolith-and-split-triggers.md) 与 [委托授权](20-goal-scoped-delegation.md)。

## 2. 端到端流程

1. `GET /brief` 从本人 task/approval 投影聚合今日简报；按明确浏览时区的 UTC 半开日区间查询，不以任务冻结时区相等筛选。读取与点卡本身不建承诺，卡片只是对话上下文。
2. `POST /conversations/messages` 接受并持久化新用户消息、Run/attempt 和冻结上下文，通过 SSE 回流。认证、CSRF、参数、资源与幂等门禁先于新 Run；统一使用 `harness` 与 `delegation/1`。
3. `create_reminder` 在本次可信委托内调用服务端时间用例；明确壁钟时间和严格 elapsed 各自归一（[05](05-time-core.md)）。缺字段、歧义、无真实规则或已过触发时间不得创建相应提醒；同 Run 已接受的独立设置不因后续时间失败而撤销。
4. 时间唯一且仍未来时，通过 `tasks/create.ts#createTaskWithinTransaction` 创建正式 task，追加 `created`，写 schedule outbox；直接调用的 accepted result 与审计同事务提交。不创建旧式 pending/consumed 批准。独立存续的提醒批准按 §6 单事务确认创建或取消。
5. worker 消费排期命令，事务内持久化登记回执与 `scheduled`；无回执不称已排期。
6. 到点 lease 认领，核对 owner、状态、版本、时间、回执与窗口；持久化一次调用许可后再严守栅栏调用站内 provider。
7. 通知模块独立提交真实接收记录，worker 核对该记录后才写 `fired`；无事实不伪造 fired，超过窗口标 `missed`，不补发。取消使陈旧工作失去资格，有撤销回执才标 `cancelled`（[08](08-scheduler-and-delivery.md)）。
8. 详情、事件账与行迹只读真实任务、通知和事件事实。持久创建结果仅证明创建步骤，不代表后续排期或投递已完成。

## 3. 入口与读取

主要入口均位于 `/api/v1`：`/brief`、`/conversations/messages`、`/approvals` 及其 confirm/reject/revise 操作、`/tasks` 及详情、events、cancel 操作。HTTP、幂等、SSE 和 Run 生命周期见 [API 索引](../api/README.md)、[任务 API](../api/tasks/tasks_routes.md) 和 [运行时](09-agent-runtime-and-checkpoint.md)。文档产出、常事等领域拥有各自事实，不占用一次性提醒事件账。

### 3.1 任务详情的站内通知投影

`GET /api/v1/tasks/{id}` 的 `data.notifications` 为必有数组，无已持久化记录则为 `[]`，不能从 `fired` 合成通知。每项仅投影：

| 字段             | 含义                                                 |
| ---------------- | ---------------------------------------------------- |
| `id`             | 已持久化通知的 UUID                                  |
| `title` / `body` | 存储的标题、正文原文                                 |
| `status`         | `pending` / `sent` / `failed`，不是 task/outbox 状态 |
| `sent_at`        | 已记录的发送时间 ISO 8601 字符串，或 `null`          |

tasks 先校验任务与 owner，再调用 notifications 公共用例 `getTaskNotifications`；查询同时限定 owner_id、task_id。跨 owner 为 403，不存在或非法 UUID 为 404，未认证为 401；通知查询失败不伪装成成功空态。Web 原样展示冻存文本和记录状态，不从 UTC 或当前浏览器时区重造文案。`sent` 仅说明站内记录，并非设备实收、响铃或用户读回执。GET 不发送、不重试、不标为已读；列表无此字段，也无独立通知 HTTP 路由。

### 3.2 七步 smoke 与安全合同

[闭环 smoke](../demo/v0-slice-smoke.md) 贯穿简报、对话、创建、排期、触发、通知与事件页；取消竞争遵循 [安全规范](../../openspec/specs/v0-safety-contract/spec.md) Requirement 5 和 [07 §3](07-task-events-ledger.md)。验收取消时，以 `cancel_pending` 提交为计时点，单独取证之后的实际 provider 调用数；零通知、零 fired 只能作辅助证据，不能替代调用证据。闭环 smoke 不替代 A2 批准替代竞争、A3 真实进程死亡与恢复、A4 时间错误和规则装载故障的独立验收。

## 4. 任务与状态

任务绑定唯一 owner、不可复用 ID、单次触发 UTC、冻结 `wall_time` / `timezone_id` / `fold` / `resolved_utc_offset_seconds` / `tzdb_version`；壁钟归一使用真实规则版本，elapsed 可冻结 UTC 和空 tzdb_version，并额外保存 `time_basis` / `display_version`。来源是 `source_approval_id` 或 `source_invocation_id`，详见 [数据所有权](../schema/commitments-schema.md)。状态版本用于 fencing，冻结字段不随当前设置改变。

```text
saved / pending_schedule -> scheduled（登记回执） -> fired（接收事实）
                          -> missed（越过宽限且无可核验接收）
saved / pending_schedule / scheduled -> cancel_pending -> cancelled（撤销回执）
```

排期事务可以直接从 saved 进入 scheduled，不要求制造 pending_schedule 事件。已建提醒不原地改时间；重新委托是新任务，已有 `recreated_from_task_id` 唯一约束不转移旧授权。

## 5. 独立提醒批准

`pending -> consumed | rejected | expired | superseded`。仅指定有效本人 pending 创建批准可完整修改并生成唯一后继，需要重新读取并按钮确认；旧项不自动转入新提醒。详见 [06](06-approvals-confirmation-gate.md)。

## 6. 受控单事务

独立 confirm 锁定本人批准、检查状态/实际有效期、比较冻结 hash 与所见内容，再执行创建 + created + outbox + consumed；取消分支经同一冻结门调用 tasks 公共取消用例，状态、事件、旧工作失效、取消命令与消费原子提交。重复确认返回原目标。直接明确委托复用相同创建/取消公共用例，与工具接受结果和审计原子提交。任一步失败不提交部分承诺；消费或创建回执均不代替调度与投递回执。

## 7. 类型化失败

回显不符 `PRESENTATION_MISMATCH 409`，批准过期 `APPROVAL_EXPIRED 410`，已替代 `APPROVAL_SUPERSEDED 409`，壁钟三类输入错误为 422，规则无法使用 `TZDB_UNAVAILABLE 503`，预算超限 `BUDGET_EXCEEDED 429`。错误语义和数值码见 [API 设计](10-api-and-stream-design.md)。

## 8. 回归入口

`apps/api/test/integration/` 中 `task-creation.test.ts`、`direct-reminder.test.ts`、`tasks-read.test.ts`、`approvals-confirm.test.ts`、`scheduler-fault.test.ts` 和 `scheduler-recovery.test.ts` 分别覆盖创建原子性、时间与取消委托、只读投影、按钮事务以及调度故障恢复。实际部署和使用场景验收遵循安全规范与 D1–D10 门禁。

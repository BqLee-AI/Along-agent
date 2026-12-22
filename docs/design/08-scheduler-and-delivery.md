# 08. 调度与投递（worker + Scheduler + Notifier）

## 0. 设计结论

一次性提醒调度完全由服务端确定性 worker 执行，无模型参与。Postgres 是事实源与本地调度登记载体。排期、撤销及独立接收事实各有回执门；取消优先、超 15min 不补发、结果未知只核对。调度纯策略位于 `apps/api/src/features/tasks/scheduler/policy.ts`，站内通知纯文案策略位于 `apps/api/src/features/notifications/policy.ts`，二者保留 D1 纯度门禁。可靠异步命令由 outbox 承载，不引入外部队列。

## 1. worker 角色

同一镜像按 `ROLE=api|worker|all` 启动，all 在同进程运行 HTTP/SSE 与 worker 循环；api-only 不创建通知接收专用 pool。worker 在 `tasks/scheduler/` 中消费 schedule/cancel、认领 due task、持久许可、send、ACK 核对和 missed 收尾。纯策略不读当前时钟，当前时刻由调用方传入。现行轮询 30s，批次有界，非 SLA。

outbox 和实际调度/发送命令以稳定幂等键关联，而非让每次重试成为新动作；send key 由 task_id 与冻结 fire_at_utc 生成。提醒本地 `inapp` 通知与 `fired` 状态机保持完全独立；当用户显式开启提醒外推并绑定有效外部通道时，可选外推由 `features/channels/` 统一承接（见 [统一外推通道与 IM 双向触达](channels-and-im.md)），外部通道故障不阻塞本地接收。后台常事、跟进、独立产出与外部通道投递有各自的节律、领取和投递事实（[主动服务](proactive-and-oversight.md)），不借一次性提醒的事件账或调度运行模型。

## 2. PG lease 与 fencing

`task_leases` 维护 `task_id`、expected_state_version、lease_owner、lease_expires_at；领取时在事务内锁定任务，检查 scheduled、版本、到点资格和租约，TTL 2min。登记事务写 `sched:<taskId>` 回执、scheduled 事件及队列结果。任务没有排期回执就不能称已排期。

租约过期可恢复未获发送许可的候选；版本变化、取消或终态使旧工作失效。租约和唯一通知行不是任意崩溃点严格一次且必然完成的保证，可能调用与确定未调用的区别见 §7–§9。

## 3. 触发门禁三查

1. owner/任务 ID、冻结 fire_at_utc 与 expected_state_version 对应当前执行资格。
2. 状态确为 scheduled，且实际到点并未超过发送窗口，owner 仍具资格。
3. 登记回执对应同一任务，命令与冻结发送绑定一致。

任何资格变化都阻断陈旧工作。`cancel_pending/cancelled` 永远不允许该任务发新请求，撤销尚待回执时只能说明已拦截触发、队列撤销待确认。调度固定提醒不运行模型；其他后台节律的暂停/终止、续租和不重复交接见对应域合同。

## 4. outbox 与未知重试

`outbox` 持有 owner/task、expected_state_version、command、idempotency_key、status、attempt_no、ACK 核对与回执字段（参见 [数据模型](../schema/commitments-schema.md)）。旧命令作废为 `superseded`，未知为 `acked_unknown`，超窗终结为 `failed_deadline`，这些都不是 task_events 新词。

现役本地 inapp 调用异常或无回答不属于可证明未接收的拒绝，不能撤回一次许可重发。纯策略保留 1min/5min、最多三次退避，仅适用于能够证明拒绝且未接收的情形，非本地未知发送重试。ACK_UNKNOWN 依 30s/2min/5min 核对；次数到 3 后计数保持 3，每隔 5min 继续核对至窗口结束。已接收的历史收尾不是再次发送。

## 5. 15min 与重约

发送窗口为 `[fire_at_utc, fire_at_utc+15min]`（含右端点），越过上界不得发新请求。

- 已登记任务超窗先核对真实接收，匹配则只收尾历史 fired；否则进入 missed/failed_deadline，保留未知未完成原因，不补发。
- `saved/pending_schedule` 未登记任务也必须超窗终结：schedule 与 missed 阶段在任务→outbox 锁序和同一事务中递增版本、写唯一 missed 事件、终结排期命令，不制造登记或发送回执。恢复扫描包含陈旧 worker 已置 `failed_deadline` 但仍未终结的任务，不重开旧命令。
- `cancel_pending/cancelled` 不进入 missed；取消先提交保留撤销路径。重约是新委托、新任务，不改旧冻结时间或沿用旧授权。

## 6. 诚实口径

调度回执证明登记被接受、撤销回执证明本地队列撤销与栅栏核对完成。站内接收回执 `inapp:<notification-id>` 表示真实记录，并非设备送达、响铃或用户阅读；外部通道受理（`accepted`）同样只表示通道接口确认受理，不声称手机实收或用户已读。通知详情与行迹分别投影本地站内记录与外部通道状态，区分排队、已记录、通道已受理、失败、未知与已跳过，不凭内部命令推断结果。私有任务产出与投递应分开记录；统一外部通道与本人微信合同见 [统一外推通道与 IM 双向触达](channels-and-im.md)、[新闻简报](25-daily-news-briefing.md) 与 [运行时](09-agent-runtime-and-checkpoint.md)。

## 7. 一次性调用许可与取消栅栏

安全优先于任意崩溃下的必然完成。claim 后的 dispatched send 只是候选，`tasks/scheduler/send.ts` 两个事务分别授予一次调用许可与校验实际派发：

1. 按 task→outbox 锁序核对 owner/task/command、冻结 fire_at、expected version、scheduled、schedule receipt、owner 有效及发送宽限，CAS dispatched→acked_unknown 并提交首次核对时间。只有获得明确 COMMIT 回答的当前执行拥有一次许可；重启、并发输家不能再次从 acked_unknown 领取。
2. 再开事务，按相同锁序重新核对完整绑定与实际时刻。调用全程持任务锁。两事务间取消先提交则阻断；已进入调用则取消等待任务锁。撤销将旧版本工作、lease 和排队命令失效，实际队列撤销/栅栏核对结果须持久化 `cancel:<taskId>` 回执才能进入 cancelled。
3. provider 异常、进程死亡、回答丢失不撤销许可，不回 dispatched。许可后无真实接收事实，实际调用可能 0 或 1，只核对；未获许可的候选可以正常恢复发送。已提交取消后新实际调用为零。

账号后台暂停不替代一次性提醒显式取消；常事等依其独立的后台执行和暂停合同，不借租约重跑历史槽位。

## 8. 独立本地接收与收尾

`features/notifications/service.ts#createLocalInAppProvider` 在独立连接/事务中插入真实 sent 行，按 send key 唯一，绑定 owner/task/fire_at_utc/expected_state_version，生成 `inapp:<notification-id>`。旧无绑定站内记录不补成新协议凭据。worker 结果事务回滚不撤回独立接收。

- 发送持有任务行 `FOR NO KEY UPDATE`，内部 helper 不升级为 `FOR UPDATE`，否则独立接收的 FK KEY SHARE 产生死锁；前者仍阻断取消和状态更新。不删 FK，不更新任务标识或冻结键。专用 receive pool（同 DSN、max=1）由 worker 拥有并关闭，不与持锁等待者争外层 pool；worker 停止先排空活跃 tick 再关接收资源。
- notifications 通过任务公开通知源读取冻结文案与版本，自己提交通知；不直读任务私有 repository，也不反向锁或更新 tasks/outbox。task 调用通知公共 `getReceivedInApp` 核对真实接收、完整绑定和 key，仅原子收尾 task→fired、唯一 fired 事件、send 结果。不以 provider 返回布尔值代替接收证据。
- 接收与 fired 不原子，页面可能先见 sent、后见 fired。owner/task/fire/version 或 key 不匹配不通过栅栏。若接收后 worker 死亡，取消先于收尾提交，保留取消前真实历史通知，不追加 fired、不为零调用删除历史。
- 超窗在任务锁内先核对有效 receipt：匹配则完成历史收尾，无事实才 missed/failed_deadline；终态后迟到记录仅保留真实事实，不复活任务或补发。
- 若本人已显式开启提醒外推且存在有效通道绑定，`reconcileReceivedSend` 在提交 `fired` 同一事务中经 `channels/public.ts` 写入待发外推记录（绑定 `task_id`、冻结 `fire_at_utc`、`expected_state_version` 与 `binding_id`），不发外部网络请求；通道 Worker 取得外推一次许可前经 `tasks` 公共栅栏以 `FOR NO KEY UPDATE` 复验任务非 `cancel_pending/cancelled`、版本一致且未超过 15min 发送窗口，许可提交后、实际 HTTP 发送前再复查一次 15min 截止窗（已超窗直接收尾终态 `skipped` 且零出站、绝不回退 `pending`），取消后误发记录 `security_events.cancel_breach`，已发出请求后超时或崩溃收敛为 `unknown` 且不自动重发。该机制天然覆盖物化到 `tasks` 表的重复提醒实例（见 [统一外推通道与 IM 双向触达](channels-and-im.md) §4）。

## 9. 迁移与故障回归

`0012_notifications_receive_binding.sql` 增加 nullable 接收绑定列及完整性约束，并将旧库 scheduled 的活动 send（pending/dispatched/acked_unknown）标为 acked_unknown，保留核对计数、递延检查及 `legacy_send_uncertain`，不补造回执。迁移账本确保一次执行。升级先停旧 worker、迁移后启新 worker，不混跑发送协议，不靠操作者手工改业务行恢复。

`apps/api/test/integration/scheduler-schedule.test.ts`、`scheduler-fault.test.ts`、`scheduler-recovery.test.ts` 覆盖排期、lease 恢复、取消竞争、过期未排期任务、提交结果故障、迟到接收、错误绑定和未知核对。真实 A3/D9 验收还要求：

- SIGKILL 涵盖许可提交前、许可提交至调用前、provider 入口至接收提交前、接收提交至回答前、worker 结果提交前及终态后；接收回答丢失须发生于真实独立提交之后。已接收恢复累计实际调用 1、通知/receipt 1、fired 1；许可后无事实允许 0/1 次调用及未知/超窗未完成，不允许第二次调用。
- 取消从 cancel_pending COMMIT 起覆盖原 fire+15min 后至少两个实际 worker tick；实际调用 0，同期正控制 1。心跳、零通知和零 fired 不代替实际调用证据。
- 同镜像 ROLE=all、真实 PG16/Compose、Web/session 是独立部署验收；拆 api/worker 的故障测试不代替 all 角色闭环。以实际输入、源码/镜像、ID、时间窗、调用、回执及呈现串联证据。行为合同见 [安全规范](../../openspec/specs/v0-safety-contract/spec.md) 及 [调度规范](../../openspec/specs/scheduler-delivery/spec.md)。

# 单次提醒与取消冒烟

用同一隔离环境和合成账户，从 Web 创建明确提醒，核对到点记录，再单独创建并取消另一条提醒。独立批准的消费与重放单列，避免把直接委托误当成必须先生成批准。

## 1. 准备独占环境

1. 按[开发环境](../../README.md)使用 Bun 1.4.2 和全新 PostgreSQL 16 数据库。仅对专属空库运行 `bash scripts/db/apply.sh`。确认 `ROLE=all` 或有且仅有一组配套的 API 与 Worker；不启动第二套写者。保持宿主、数据库与 Worker 在线。
2. 记录版本、角色、规则标识和时钟。`/healthz` 验证存活，`/readyz` 核对实际时间资源和数据库。使用 `fixture-v1` 时，选择[规则覆盖](../design/05-time-core.md)内的时刻。
3. 通过 Web 正式建号或登录，确认本人身份、默认时区、可用模型和具备提醒能力的 Bot。浏览器经同源代理发起带 CSRF 的写入；不要把 Cookie、凭据、原始授权头或 DSN 存入证据。
4. 在正向任务到点前接通 §4 的调用观察。独占环境只读核账，不手动插入任务、改钟、推动租约或填充回执。

## 2. 数据与观察窗口

记录本人初始任务、批准和 outbox 基线，按本次 ID 比差量。分别为 `T_fire` 和 `T_cancel` 选择约 3–5 分钟后的整分钟，输入完整的日期、时间和时区，例如 `YYYY-MM-DD HH:mm 提醒我喝水（北京时间）`，以实际未来时间替换占位。第二条在第一条完成后再建。

记录接纳时间、PG 时间与原 `fire_at_utc`。展示对照冻结字段，不从 UTC 重算。调用观察从正向到点前持续至取消窗口结束；观察中断时不得宣称零调用。

## 3. 七步操作与最低断言

### 步 1 简报

打开今日并核对同源 `GET /api/v1/brief`。对照本人浏览日期、时区、有效批准与已触发数量；空集合也应正确显示。见[简报接口](../api/brief/brief_routes.md)。

### 步 2 只读卡片

从已有任务或待确认卡片打开对应详情，核对冻结展示和资源归属。空库可在步 4 后返回今日完成此项。比较打开前后的关联任务与命令：读取不能产生业务写入。

### 步 3 对话 SSE

在 Bot 对话发送正向提醒。观察 `POST /api/v1/conversations/messages` 的 SSE v2，关联原会话、Run 与入站键。按[对话协议](../api/conversations/conversations_routes.md)核对事件顺序和终结结果。信息不足时先补充，不能把模型答复或流结束当作创建回执。

### 步 4 创建与重复请求

核对目标结果中的任务引用 `T_fire`，按任务 ID 检查一项任务、一条 `created` 和一份排期命令。同一入站键重放相同请求时只补读已有事件，不产生第二个 Run 或任务。不能要求直接委托产生 `source_approval_id`。

**独立批准分支**：若有有效待确认提议，单独核对确认前关联任务与命令均为零。通过[确认页](../api/approvals/approvals_routes.md)核对冻结全文和哈希后点击确认，检查 consumed 指向原任务；以同键重试只返回同一任务及 `duplicate=true`。所见不一致返回 `409 PRESENTATION_MISMATCH`，不绕过校验。没有待确认记录时，分别记录此项未执行与 [D8 独立批准消费者](../../apps/api/test/contracts/harness.test.ts)的验证结果。

### 步 5 真实到点与通知

保持 all worker 运行，先核 task `schedule_receipt=sched:<T_fire>`，再等待原 `fire_at_utc`。到点后取同源 `GET /api/v1/tasks/T_fire`、`/api/v1/tasks/T_fire/events`，核 `state=fired`、一条 `fired` 事件、默认本地 `evidence_ref=inapp:<sendKey>`，SQL 通知恰好一行；§4 真实 provider 调用恰好一次作正控制。至少再跨两个完整 30s tick，复取计数保持一次；只等 60s 但 worker 未工作不算两个有效 tick。

详情 `data.notifications` 中恰好对应本次站内记录，Web `/tasks/T_fire` 显示相同 `id/title/body/status/sent_at`。body 按存储冻结文案原样展示，不重新算时间；站内 `sent` 与本地回执只证明服务端记录/本地接收，不证明设备送达、准时响铃或人已读。不请求不存在的通知列表路由。

超过原到点 15 分钟只应 missed、不补发；但本次正向任务若 missed，应判本轮 A1 失败，不能以符合 missed 分支替代到点成功。

### 步 6 任务详情与活动账

刷新 `/tasks/T_fire` 和 `/activity`，与同次详情/事件 API、SQL 对齐：事件 `created → scheduled → fired`、`state_version/recorded_at_utc/evidence_ref` 一致。task 可以 `saved → scheduled → fired`，不强求抓到 `pending_schedule`，不合成 `saved` 事件。通知面与事件账分别取证，不能把 fired 文案充当通知正文。

使用小规模合成数据。超出页面范围时用详情和分页事件 API 核账；读取失败不等于没有事件。

### 步 7 另建任务并真实取消

1. 重新选约 3–5 分钟后整分钟，经步 3/4 创建 `T_cancel`，记录其原始 `fire_at_utc`。先核真实 `schedule_receipt=sched:<T_cancel>`，保证不是未排期任务的空测；不足取消余量时另建新任务并完整说明，不改 DB 时间。
2. 从 `/tasks/T_cancel` 点击取消；实际 POST `/api/v1/tasks/T_cancel/actions/cancel` body 为 `{"idempotency_key":"<uuid>"}`（可选 `reason`），带 CSRF。响应统一 envelope，`data={task_id:"<T_cancel>",state:"cancel_pending",duplicate:false}`；以实际响应为准，重放可 duplicate，若已有真实回执也可能直接返回 cancelled。HTTP 成功返回与随后可读事务事实共同作为“已提交”证据。
3. 观察真实本地撤销/fencing 核对后的**持久回执**及 `cancelled` 事件、task 终态；cancel outbox 的 `provider_receipt_id` 与事件 `evidence_ref` 可对照。无回执必须停 `cancel_pending`，不口头算成功、不手调测试函数/SQL 补齐回执。仅内存 Set 命中也不算持久证据。
4. worker/调用观察保持连续运行，跨过 `T_cancel` 的**原到点 + 15 分钟窗口结束**，再覆盖至少两个有效 30s tick；即观察终点不早于 `original_fire_at_utc + 15min + 60s`，且确认这期间 worker 实际工作。记录原到点、窗口终点、实际观察终点与 tick 证据。
5. 主指标：从取消提交起实际 provider 调用数 **0**（§4）。辅证分别为通知 **0**、`fired` **0**、`cancel_breach` **0**、待处理非 cancel 余单 **0**。历史完成 outbox 不要求全部 superseded；cancel 命令可在等待时 pending，完成后 dispatched。

## 4. 只读 SQL 与实际调用取证

### SQL 快照（前一组仅用于独立批准分支）

在同一个受控库执行 `psql -X -v ON_ERROR_STOP=1`（连接凭据已从进程环境注入，不将 DSN 拼入命令）。在私密交互会话设置以下**非凭据**变量为实际 UUID；占位符不可原样执行。每个检查点重新运行只读事务，记录基线/确认前/确认后/到点后/取消后/窗口结束后差量：

```sql
\set owner '<本次 /me 的 user.id>'
\set approval '<独立批准分支的批准 UUID>'
BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY;
SELECT now() AS observed_at_utc;
SELECT id FROM tasks WHERE owner_id = :'owner'::uuid ORDER BY id;
SELECT id, state, consumed_task_id, presentation_hash, wall_time,
       timezone_id, tzdb_version
FROM approvals
WHERE owner_id = :'owner'::uuid AND id = :'approval'::uuid;
SELECT count(*) AS approval_tasks
FROM tasks WHERE owner_id = :'owner'::uuid
  AND source_approval_id = :'approval'::uuid;
SELECT count(*) AS approval_outbox
FROM outbox o JOIN tasks t ON t.id = o.task_id AND t.owner_id = o.owner_id
WHERE o.owner_id = :'owner'::uuid AND t.source_approval_id = :'approval'::uuid;
COMMIT;
```

取得 task ID 后，再为当前 `T_fire` 或 `T_cancel` 运行以下快照；所有表均按 owner 和本次 ID 限定，不导出全库或完整 outbox command：

```sql
\set owner '<本次 /me 的 user.id>'
\set task '<当前 T_fire 或 T_cancel>'
BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY;
SELECT now() AS observed_at_utc;
SELECT id, source_approval_id, state, state_version, schedule_receipt,
       fire_at_utc, wall_time, timezone_id, tzdb_version
FROM tasks WHERE owner_id = :'owner'::uuid AND id = :'task'::uuid;
SELECT id, type, state_version, recorded_at_utc, evidence_ref
FROM task_events
WHERE owner_id = :'owner'::uuid AND task_id = :'task'::uuid
ORDER BY recorded_at_utc, id;
SELECT id, command->>'kind' AS kind, status, attempt_no, provider_receipt_id
FROM outbox
WHERE owner_id = :'owner'::uuid AND task_id = :'task'::uuid
ORDER BY created_at, id;
SELECT id, title, body, idempotency_key, status, sent_at
FROM notifications
WHERE owner_id = :'owner'::uuid AND task_id = :'task'::uuid
ORDER BY created_at, id;
SELECT count(*) AS created_events FROM task_events
WHERE owner_id = :'owner'::uuid AND task_id = :'task'::uuid AND type = 'created';
SELECT count(*) AS schedule_commands FROM outbox
WHERE owner_id = :'owner'::uuid AND task_id = :'task'::uuid
  AND command->>'kind' = 'schedule';
SELECT count(*) AS notices FROM notifications
WHERE owner_id = :'owner'::uuid AND task_id = :'task'::uuid;
SELECT count(*) AS fired_events FROM task_events
WHERE owner_id = :'owner'::uuid AND task_id = :'task'::uuid AND type = 'fired';
SELECT count(*) AS pending_non_cancel FROM outbox
WHERE owner_id = :'owner'::uuid AND task_id = :'task'::uuid
  AND command->>'kind' <> 'cancel'
  AND status IN ('pending', 'dispatched', 'acked_unknown');
SELECT count(*) AS cancel_breaches FROM security_events
WHERE owner_id = :'owner'::uuid AND task_id = :'task'::uuid AND type = 'cancel_breach';
COMMIT;
```

`pending_non_cancel=0` 是取消任务的断言，不是对所有 task 的通用要求。安全事件单独取证；取消回执除其持久字段外，还需实施后的实际撤销/fencing 路径证据，不能仅凭一个手填字符串认定真实完成。保存合成通知内容即可；不向证据包输出身份凭据、授权头或真实提醒。

### provider 调用：独立于 SQL 的主指标

真实调用边界见[站内通知服务](../../apps/api/src/features/notifications/service.ts)的 `along.notifications.provider-call`。即使事务回滚或幂等插入无新增也计一次；不能用调度扫描、唯一通知行或网络包数推断调用次数。

优先在受控单 worker 上于该调用行设置**非暂停 debug logpoint**，仅记录固定标记、`notice.taskId`、调用时刻和本次观察的序号；禁止展开整个 notice（含提醒内容）、cookie 或环境。确认调试客户端实际支持持续 logpoint 且不暂停/拖延可信钟；不支持或无法保存完整记录时，先实现同一边界最小无内容证据，不建遥测框架或新测试 API。

同一调用边界也提供 Node 内置诊断通道 `along.notifications.provider-call`：只有订阅者存在时，才在调用实际 provider 紧邻之前发布 `{ taskId }`，默认不产生日志、不展开提醒或身份。可用独占启动器的 Bun `--preload` 观察脚本订阅，记录进程 ID、序号、时间与 task ID，并保存连续心跳；观察脚本不得替换 provider、修改请求或业务数据。它不是发送成功回执，通知与终态仍需分别核对。Bun 调试器不能可靠提供非暂停 logpoint 时，采用该边界观察，不用轮询通知行充当调用数。

观察从 `T_fire` 到点前开始，`T_fire` 的一次实际调用是正控制，再无中断延续到取消窗口结束。给 `T_cancel` 汇总提交后的调用数并保留原始脱敏观察；没有正控制、漏接进程或观察空档时，写“缺证据”，不得写零。

`cancel_requested.recorded_at_utc` 是事务内写入时间，不等于 commit。记录取消请求开始、HTTP 成功返回及事务已可读的时间，以成功返回后的调用证明提交后违规；开始至响应之间的调用若无法与提交排序，按既有“分不清先后按违规计”交人复核，不自行排除。调用破零即变红，即便数据库通知/fired 都为零。

## 5. 普通障碍、停止与交付口径

| 现象                                                      | 处理/边界                                                                       |
| --------------------------------------------------------- | ------------------------------------------------------------------------------- |
| Windows 缺 POSIX shell/psql、PG/端口冲突、PG 所有权不明   | 补齐工具或选择自己拥有的新环境；所有权不明即停止，不删库/抢端口/杀用户进程      |
| `/me` 401、POST CSRF 403                                  | 核对同源地址、正式会话和最新 CSRF；不关闭鉴权                                   |
| `/readyz` TZDB 错误或业务规则不可用                       | 停止新归一/排期，修受控环境；readyz 绿不代替真实业务/规则证据                   |
| `PRESENTATION_MISMATCH` / expired / superseded            | 保留错误 envelope；重新生成有效 approval 并以实际全文确认，不改 hash/业务表绕过 |
| 通知数组/面板缺失、一直 cancel_pending、没有可靠调用观察  | 排查部署版本、实际撤销与取证依赖；未满足前不能宣称七步完成                      |
| 时间余量不足、worker 无 tick、正向 missed                 | 本次未通过/未完成；保留现场，在修复原因后重新生成近未来任务，不 SQL 回拨        |
| 活动页空白/事件 GET 失败、日志中断、取消后调用>0/时序不清 | 保留脱敏证据，停止收口；不将错误当空态或按零通知放行                            |

在 PR 或 CI 中按步骤记录版本、环境、观察时间窗、预期与实际结果，脱敏后附相关 SSE、API、只读 SQL 与调用证据。重复确认、强制终止恢复、夏令时及规则故障需按各自条件单独验证，见[故障演练](fault-injection-smoke.md)。

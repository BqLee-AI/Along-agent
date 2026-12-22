# 以序列决定下一次，以任务证明这一次

## 时间与身份

`nextWallOccurrence` 已按显式 UTC 下界和规则计算每天、每周单日、每月的下一次。扩展输入时保留常事的单星期与错误语义；序列另传固定起算日、结束条件、已处理位置和例外，按 `docs/design/05-time-core.md` §11 选取严格未来的最早有效瞬间。不能把重启日期当新锚，也不能依赖上一条消息或模型继续推进。

`features/tasks` 拥有 `recurring_reminder_series`（owner、委托来源、规则、修订、原槽游标、当前实例及阻断原因）和 `recurring_reminder_exceptions`。后者按 `(series_id, series_revision, original_slot_wall_time)` 唯一，只为单次例外或待重建的槽保存状态。原槽取冻结时区的原当地日期和时刻，不取改后时间、设备时间或 UTC。整组换规则前展示将失效的未来例外；替换后旧修订的记录不套到新规则，历史仍可追溯。

`tasks` 仍为 `notify_only/once`。`series_slot_key` 由规则修订、原槽位和该槽的物化代次确定。`UNIQUE(series_id, series_slot_key)` 防止同代重建；改期或撤后重建不改旧键，新实例用唯一 `recreated_from_task_id` 指向同一原槽的直接前驱，不指向时间上相邻的另一期。

## 追加迁移与冻结守卫

- 保留 `0004` 的 `UNIQUE(id, fire_at_utc)`（D3）和单后继约束。`series_id`、`series_revision`、`series_slot_key` 以 `CHECK` 保证全空或全非空，按 `(owner_id, series_id)` 关联本人序列。创建调用唯一绑定序列，不复制到每一期，不伪造批准。
- 不改 `0023`：在新迁移中将 `tasks_source_xor_check` 扩为批准、调用、序列三者至多一个，保留历史无来源行。更新 `tasks_require_creation_source()` 并重建 `tasks_creation_source_required` 为 `BEFORE INSERT OR UPDATE OF source_approval_id, source_invocation_id, series_id ON tasks`，新建或显式更新来源必须恰有一个，否则仍报 `23514` 和原约束名。仅替换函数不能覆盖只更新 `series_id` 的路径。
- 另以数据库更新守卫拒绝改写 owner、创建来源、序列三列、前驱、冻结时间事实与原文；来源互斥校验先于改写拒绝，历史无来源行仍能更新调度状态、版本和回执。实例插入时由 `createTaskWithinTransaction` 一次写齐，不事后补关联。
- 序列、例外及其他新增业务表逐表设置 `owner_id`、同 owner 外键、`ENABLE ROW LEVEL SECURITY` 和 `FORCE ROW LEVEL SECURITY`。沿用 `0074` 的 `owner_isolation`，`USING` 与 `WITH CHECK` 均匹配 `app.current_owner_id`。按角色存在性单独 `GRANT`：`along_app` 仅获管理所需查询、插入和更新，`along_worker` 仅获推进所需查询与进度、例外状态写权限，不授删除；发现候选后仍须按 owner 复核。

## 单次取消的入口与锁序

1. `requestCancel`（含幂等重放）和 `runCancelReminder` 先按 owner、task ID 无锁探查 `series_id`，共用 tasks 的事务内路由。探查不授予资格。一次性任务走原流程；序列实例必须先 `lockTaskCreationScope`，再锁序列、task、outbox，禁止先走旧重放分支锁 task。锁后核验本人、`series_id` 未变、修订、当前指针和原槽；陈旧目标冲突，不改投新实例。已接受的重放只返回原任务及撤销进度。
2. 单实例入口只代表跳过该次。对话仍核对原文、时间、时区和委托范围；批量或同名推断不能代替明确的单次授权，范围不清先澄清。写 `skip`、撤当前、选取后继和工具接受同事务。原 `cancel_reminder` 的保存点覆盖完整变更，失败不能留下例外。已触发或错过的实例返回冲突。
3. `cancelTaskWithinTransaction` 只做底层取消，不查找或反向锁序列。序列调用方必须已持有创建范围与序列锁，传入来自已锁序列的 `expectedSeriesId`，不能取客户端自报值。原语锁 task 后、任何重放或写入前比对 `series_id`，非空而缺断言、值不匹配或一次性任务收到序列断言均拒绝。旧 `cancel_task` 批准只允许一次性目标，创建时排除序列，确认时仍受原语断言保护，不在批准锁下转入序列流程。

## 跨期例外与物化代次

- **两路取最早。** 原槽游标只按规则顺序推进，`count` 只数原槽。一路取未被例外替代的普通槽；另一路独立取本修订全部未核销的 `override` 和待恢复原槽，按有效 UTC 合并。已提前执行的例外仍保留原槽占位，游标经过时只计数、不再排；已延期的例外即使游标越过原槽也继续参选。`skip` 只占原槽。有效瞬间冲突先澄清，不任意吞并。
- **边界。** 原槽必须在规则范围内。改期重新归一，须严格未来，且在冻结时区的当地日期不得晚于含当日的 `until_local_date`；越界返回 422，旧实例、例外和截止日不变。`count` 用尽只关闭普通槽生成，不能吞掉已合法延期的最后一次。普通槽耗尽、无待处理例外且无待结账实例才自然结束；时间规则受阻记 `schedule_error`，不能当作结束。
- **撤下不等于核销。** 例外记录区分 `skip`、`override` 和按原时间重建的 `restore`。首次物化代次为 1。因改期、提前例外挤占或暂停撤下仍需安排的实例时，在同一事务按其原槽保存 `predecessor_task_id`（实际撤下的 task ID）、`next_generation`（其代次加一）和有效时刻，置 `pending`。被挤出的是已有改期则保留 `override`，普通槽用 `restore`。未曾物化的改期无前驱；待排期间再次编辑不增加代次。明确跳过则直接核销，不重建。
- **领取与核销。** 当待排槽胜出，按所存代次与前驱插入 task、事件及命令，并在同事务将该记录置 `materialized`、绑定 task ID；在途不再参选。只有当前所绑实例的 `fired` 或 `missed` 才核销该次，撤下旧实例的迟到回执不得核销替代项。再次撤下以最新实例为前驱。未物化且有效时刻已过的槽按错过核销，不补建；已物化者先按原窗口结账。核销记录保留到原槽不可能再入选，不能以改后日期推进游标。

## 一次变更，一个提交点

1. 新请求绑定本人、目标、范围、所见修订及幂等键；同键同请求返回原关联，异参或陈旧目标冲突。所有序列写者沿用上述锁序，用锁后 DB `clock_timestamp()` 选下一次。同一序列至多一个仍有触发资格的实例。最早项变化时先按原语撤旧，再建实际最近一期；旧撤销待回执不占有效名额。
2. `createTaskWithinTransaction` 保留写前、阻塞写后未来检查和 `saved`、`created`、schedule outbox 原子性。工具接受结果和审计同事务。插入失败或目标在等待中已过则整笔回滚，不留下半次改期。已接受的跳过不能因计算下一期遇 DST 或坏包而丢失：同事务留阻断，不排错误槽。
3. 整组修改先验证新规则，再递增修订、撤旧、失效旧修订例外，按新锚建下一次。暂停撤当前未触发实例，恢复重新选未来。停止写不可逆 `stopped`，撤当前并终止余下例外；暂停和停止不依赖新规则可用。当前已触发仍可停止后续各期。

## 查询与委托边界

- `GET /api/v1/tasks` 的 `listTasks`、对话 `list_tasks` 的 `readToolTaskList`（含游标目标）、`readActiveSameNoteTasks` 和 `readRepeatedNotesMentioned` 在分页、分组和候选消歧前过滤 `series_id IS NULL`。重复提醒由序列列表展示，不混入一次性批量取消。`get_task`、任务详情与 `readCancelTaskCandidate` 仍按本人和具体 ID 读取实例，带序列归属；不能在共享点查中滤掉取消路由所需信息。
- `/brief` 与 `read_brief_cards` 继续按浏览日窗口展示已物化且非 `cancelled` 的任务事实，标明序列归属，保留 `cancel_pending` 真实状态和原 task ID。只读冻结值，不另建序列卡、不展开未物化日期、不驱动推进。
- `list_recurring_reminders` 与 `list_tasks` 同为 `executionKind: 'read_only'`，纳入 #397 L0 只读并行类；创建、修改、取消为 `local` 串行写。`revocable_private` 下禁止借创建或修改将受限材料及其派生内容写入提醒、通知或外推，重试或摘要不解除限制。

## 推进、故障与兼容

沿用 `task_leases`、`notifications` 和 `docs/design/08-scheduler-and-delivery.md` §2–8。已有实例正常调度仍有含右端的 15 分钟窗口。暂停跨过的槽不触发；跨多期停机时旧实例只核对真实接收并按原超窗规则收尾，不为中间期建任务。已获许可的未知效果不重发。tasks 有界扫描找出当前实例已终结或待恢复的序列，另起事务按上述锁序复核指针、修订和状态后推进，不在持 task 锁的发送路径反向锁序列。终态与推进之间崩溃仍能恢复；迟到旧工作不能推进新修订。显式待选不由巡检代选。

#401 只消费已物化的 owner、task ID、冻结 `fire_at_utc`、`expected_state_version` 和取消资格，不枚举序列或自行算时。站内回执独立，不等待其他通道。

升级先停旧写者并备份，追加迁移，按新旧一次性数据及并发场景验收后启用。回退先停序列写入与推进，按原取消门处理活动实例，保留账本和未知接收核对；禁止让不识别序列的旧写者接管活动实例。修复后从持久指针恢复，不回填旧任务。

Issue: #400

# 让重复提醒按本人确认的当地时间生效

## Why

单次提醒只有一个冻结瞬间；常事每期要核对资料并可能运行模型。工作日提醒、隔周多日和只改其中一次都不该靠批量创建一次性任务或启用常事来模拟。按明确需求重开 `docs/prd/04-acceptance-open-questions.md` 的「通用重复提醒」。

## What Changes

- `v0-safety-contract`：按当地日历、冻结时区及明确的夏令时选择推进；定义截止、规则越界与冻结展示。
- `tasks-ledger`、`scheduler-delivery`：序列只物化下一有效未来实例。单次跳过或改期与整组改动分别生效；取消、发送窗口和回执沿用单次提醒内核，恢复不补跑。
- `tool-gateway`：本人可在对话委托或任务页管理序列，缺实质信息才追问。计算、推进与发送均不运行模型。

Spec：`docs/design/05-time-core.md` §1–5、§7–9、§11；`docs/design/06-approvals-confirmation-gate.md` §4–6、§10；`docs/design/07-task-events-ledger.md` §1–3；`docs/design/08-scheduler-and-delivery.md` §1–8；`docs/design/20-goal-scoped-delegation.md` §1–4、§6–8。

## 非目标 / Deferred

不实现通用日历规则语言、节假日调休或随设备漂移的时区。不重写历史、不改旧迁移、不新增事件词、不改变常事、新闻订阅或独立批准。对外推送与 IM 归 #401；外部行动另见 `add-connector-action-loop`。本提案不启用运行时能力。

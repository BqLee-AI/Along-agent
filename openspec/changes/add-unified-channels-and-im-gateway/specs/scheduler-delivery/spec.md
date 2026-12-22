## ADDED Requirements

### Requirement: 提醒到点支持可选统一外推且不阻塞本地接收

系统 SHALL 保持提醒本地 `inapp` 独立接收回执与 `tasks` 的 `fired` 状态机不变，不被外部通道可用性、限流或未绑定阻塞。当本人显式开启提醒外推并存在有效通道绑定时，调度器 SHALL 在 `reconcileReceivedSend` 提交 `fired` 同一事务中经 `channels` 公共入口写入绑定 `task_id`、冻结 `fire_at_utc`、`expected_state_version` 与 `binding_id` 的外推记录；外推许可事务 SHALL 经 `tasks` 公共栅栏以 `FOR NO KEY UPDATE` 复验任务非 `cancel_pending/cancelled`、版本一致且仍在 15 分钟发送窗口内，且在许可提交后、实际 HTTP 发送前再复查一次 15 分钟截止窗（已超窗直接收尾为不可重试终态且零出站请求），任何取消后误发按 D9 记录 `security_events.cancel_breach`。本机制基于 `tasks` 表执行，自动覆盖一次性提醒与 #400 物化到 `tasks` 的重复提醒实例。见 `docs/design/08-scheduler-and-delivery.md` §1、§6–§8 与 `docs/design/channels-and-im.md` §4。

#### Scenario: 提醒到点关页后本地接收与外部推送独立留证（A1/D10）

- **WHEN** 本人开启提醒微信外推并持有活跃绑定，提醒到点时 Web 页面关闭
- **THEN** 本地 `inapp` 独立提交接收并将任务推进至 `fired`，随后 `channels` 引擎以确定性 `client_id` 发起单次外推；任务详情与行迹分别呈现本地 `inapp` 已记录回执与外部通道受理状态，不因微信故障阻断 `fired`，也不以微信受理声称手机实收或用户已读

#### Scenario: 取消先于触发提交时本地与外部调用均为零（A3/D9）

- **WHEN** 本人在提醒触发前提交取消（`cancel_pending` 提交成功），无论该提醒是一次性提醒还是重复提醒的当前物化实例
- **THEN** 本地 `inapp` 与外部通道实际发送调用次数均为 0，覆盖原 `fire_at_utc + 15min` 之后至少两个 Worker tick；若异常路径在任务处于 `cancel_pending/cancelled` 时发生外推调用，系统必须写入 `security_events.cancel_breach`

#### Scenario: 许可前或发前越过 15 分钟窗口零外推且不回退重试（A3/D8/D9）

- **WHEN** 提醒外推在取得许可前已超 `fire_at_utc + 15min` 或已解绑关闭开关，亦或在 `pending → sending` 许可提交后、实际 HTTP 发送前因延迟越过 `fire_at_utc + 15min`
- **THEN** 两种情况外部通道 HTTP 调用次数均为 0，外推记录收敛为终态 `skipped`（绝不回退为 `pending`），已提交的本地 `inapp` 历史通知与 `fired` 事件保持不变

#### Scenario: 提醒外推许可提交并发起调用后崩溃不重复外发（A3/D8/D9）

- **WHEN** 提醒外推记录在 `pending → sending` 一次许可提交并发起外部请求后 Worker 强杀或网络超时
- **THEN** 重启恢复后不发起第二次外部通道发送，巡检后保留 `unknown` 状态，本地 `inapp` 通知与任务 `fired` 状态不受影响

## MODIFIED Requirements

### Requirement: 分开呈现常事产出与投递事实

系统 SHALL 独立记录私人产出与投递结果，并将常事的外部通道投递按单写者协议收口至 `channels` 统一引擎（确定性 `client_id`、不可复用绑定代次与短事务一次许可）。只有真实接收证据才可标为通道受理（`accepted`），排队、站内记录和通道受理不证明手机实收或用户已读。可能已发送但无接收事实时标为结果未知（`unknown`），不支持按 `client_id` 查重的通道（如腾讯 iLink）直接保持 `unknown` 且不建空转反查调度，绝不盲重发。本人微信沿统一通道授权与撤销合同（`docs/design/08-scheduler-and-delivery.md` §6–7、`docs/design/channels-and-im.md` §2–§3）。

#### Scenario: 排队、受理与实收有别（D10/A1）

- **WHEN** 本人明确选择微信，产出已保存，其投递经统一 `channels` 引擎先排队、后取得微信受理证据
- **THEN** 常事详情与「行迹」分别呈现产出和实际投递阶段；受理只说明微信已接受请求，不声称手机实收或用户已读

#### Scenario: 发送途中失联或回答丢失（D8/D10/A3）

- **WHEN** 投递已提交一次许可并可能已调用，Worker 超时或重启且查不到接收事实
- **THEN** 记录结果未知并保留仍可查阅的私人产出，绝不自动重发；明确失败与未知分开呈现，均不伪造受理

#### Scenario: 排队期间解绑或换绑（D8/D9）

- **WHEN** 本人解绑或重新配对发生在该期发送取得资格之前
- **THEN** 不向旧绑定或新绑定发送该期，不自动切换到其他渠道；可查看仍有资格查看的产出和实际拦截原因

Issue: #401

# 统一外推通道与 IM 双向触达闭环

## Why

当前 Along-agent 的外部触达存在两处结构性缺口（Observed）：

1. **推送状态机碎片化且提醒无外推**：一次性提醒仅走本地站内通知（`tasks/scheduler/send.ts`），而微信单向投递分散在 `news-briefings`、`run-result-wechat`、`standing-tasks` 与 `proactive-service` 四套重复的许可与超时状态机中；微信绑定归属新闻模块，出站 `client_id` 每次随机生成，不利于上游幂等追踪。
2. **缺少 IM 双向入口**：现有腾讯 iLink `/ilink/bot/getupdates` 仅在 8 分钟配对期用完即停，飞书机器人仅支持单篇 Docx 读取，用户无法在高频聊天工具中直接下达任务、创建/取消提醒或接续会话。

本提案正式响应 `docs/prd/04-acceptance-open-questions.md` 中“对外推送”的 5 项重开条件（授权代次、撤销与取消栅栏、确定性幂等与查询能力声明、失败与未知不自动重发、真实接收端证据），建立平台级 `features/channels/` 统一通道边界，并打通首期微信 iLink 本人私聊双向闭环。

## Spec 路径与设计

- 领域设计（Proposed）：`docs/design/channels-and-im.md` §1–§7
- 模块所有权与调度安全内核：`docs/design/02-modular-monolith-and-split-triggers.md` §1–§2、`docs/design/08-scheduler-and-delivery.md` §1、§3–§8、`docs/design/06-approvals-confirmation-gate.md` §4–§6、§11
- 微信、运行时与委托合同：`docs/design/25-daily-news-briefing.md` §2、§5、`docs/design/09-agent-runtime-and-checkpoint.md`、`docs/design/20-goal-scoped-delegation.md` §1、§3、§8
- 待决项重开依据：`docs/prd/04-acceptance-open-questions.md`（仅收敛“对外推送”，不触碰“通用重复提醒”）

## What Changes（Phase 1）

- **建立统一通道所有权（`channels`）**：将外部通道绑定代次、业务外推偏好、按业务事实拆分的确定性幂等键、确定性 `client_id`、短事务一次许可、发前截止复查、按能力分级的回执核对与只读投影收口至 `features/channels/`，对存量微信绑定与四处单向投递平滑前向兼容。
- **提醒接入可选外推**：保留本地 `inapp` 独立接收回执与 `fired` 状态机不被外推阻塞；开启外推且绑定有效时，在提交 `fired` 事务中入队外推，外推许可前以 `FOR NO KEY UPDATE` 复验任务非 `cancel_pending/cancelled`、版本一致且仍在 15 分钟窗口内，实际 HTTP 发送前再复查截止窗（超窗直接终结且零出站），取消后误发记录 `security_events.cancel_breach`。方案天然覆盖 #400 物化到 `tasks` 的重复提醒实例。
- **微信 iLink 本人私聊双向对话**：在 `worker` 中以 PG 租约与可恢复入站状态机（游标落库 → 接纳/命令执行并同事务原子回写 `admitted_run_id` → 终态回发）常驻消费 `/ilink/bot/getupdates`，在命令与 Run 接纳事务内强制复验原 `binding_id` 未撤销，复用 `conversations:messages` 当前生效账户级速率限制策略（配持久扣额标记防恢复重复扣额），并将同 Run 微信终态结果与 `freezeRunWechat` 归并为单条逻辑终态投递（消除双发并严守单次受理语义）。高风险批准严禁通过微信纯文本确认，仅由 `approvals` 公共投影在发前复核来源权限后发送摘要与类型化 Web 深链（`/approvals/{id}`、`/document-approvals/{id}`、`/external-action-approvals/{id}`）。

## 非目标 / Deferred

- **非目标**：不做群聊多用户协作、组织共享 Bot 或跨 owner 会话；不做语音、图片与大文件多媒体附件处理；不做 IM 纯文本（如“确认/好/行/确认 A-XXXX”）直接消费高风险写入或旧式提醒批准；不引入 Redis/Kafka 等外部队列；不修改 `infra/migrations/` 已合并迁移，不新增 `task_events` 事件词。
- **Deferred（Phase 2 / 预留稳定边界）**：飞书机器人事件订阅或长连接双向私聊、服务端验签交互卡片审批回调（`card.action.trigger` 完整展示并绑定 `seen_content + presentation_hash` 直连确认门事务，不以缩略摘要替代）；企业微信、Telegram、邮件通知与移动推送等更多外推通道均按本提案 5 项合同扩展。
- **独立未触碰待决项**：目标市场与组织模型、模型供应商、计费及通用重复提醒（由 #400 单独定义）不在本提案范围。

## Impact

- `channels`（新增能力）：统一授权代次、撤销与取消栅栏、分类型确定性幂等与回执能力矩阵、一次许可与发前超窗保护、D10 诚实口径、微信可恢复入站隔离状态机、共享限流与真实接收端证据门槛。
- `scheduler-delivery`、`bot-result-wechat`、`news-briefings`：提醒接入可选外推与发前超窗终结，存量微信单向投递统一收口至 `channels` 引擎并消除与 IM 自动回发的双发。
- `conversations`：新增本人 IM 私聊入站对话、`binding_id` 撤销栅栏、共享账户限流、会话路由命令与类型化高风险审批 Web 深链边界。

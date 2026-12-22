Issue: #401

# 统一外推通道与 IM 双向触达闭环

## Why

当前 Along-agent 的外部触达存在两处结构性缺口（Observed）：

1. **推送状态机碎片化且提醒无外推**：一次性提醒仅走本地站内通知（`tasks/scheduler/send.ts`），而微信单向投递分散在 `news-briefings`、`run-result-wechat`、`standing-tasks` 与 `proactive-service` 四套重复的许可与超时状态机中；微信绑定归属新闻模块，出站 `client_id` 每次随机生成，不利于上游幂等追踪。
2. **缺少 IM 双向入口**：现有腾讯 iLink `/ilink/bot/getupdates` 仅在 8 分钟配对期用完即停，飞书机器人仅支持单篇 Docx 读取，用户无法在高频聊天工具中直接下达任务、创建/取消提醒或接续会话。

本提案正式响应 `docs/prd/04-acceptance-open-questions.md` 中“对外推送”的 5 项重开条件（授权代次、撤销与取消栅栏、确定性幂等与查询能力声明、失败与未知不自动重发、真实接收端证据），建立平台级 `features/channels/` 统一通道边界，以逐业务单写者切流收口 4 套存量微信投递，并在显式授权前提下打通首期微信 iLink 本人私聊双向闭环。

## Spec 路径与设计

- 领域设计（Proposed）：`docs/design/channels-and-im.md` §1–§8
- 模块所有权与调度安全内核：`docs/design/02-modular-monolith-and-split-triggers.md` §1–§2、`docs/design/08-scheduler-and-delivery.md` §1、§3–§8、`docs/design/06-approvals-confirmation-gate.md` §4–§6、§11
- 微信、运行时与委托合同：`docs/design/25-daily-news-briefing.md` §2、§5、`docs/design/09-agent-runtime-and-checkpoint.md`、`docs/design/20-goal-scoped-delegation.md` §1、§3、§8
- 待决项重开依据：`docs/prd/04-acceptance-open-questions.md`（仅收敛“对外推送”，不触碰“通用重复提醒”）

## What Changes（Phase 1，按 4 个独立增量交付）

- **增量 1（统一绑定、平台密钥归属与发送原语）**：建立 `features/channels/`、复合租户外键 `(owner_id, channel_kind, binding_id)`、通用密钥装载归属 `platform/crypto`、按业务事实拆分的确定性幂等键、确定性 `client_id`、短事务一次许可与发前截止复查。
- **增量 2（逐业务单写者切流存量 4 套微信投递）**：依次将新闻简报、Bot 结果、常事、主动服务单写者切流至统一引擎（`pending` 移交、`sending` 原路径收尾或收敛 `unknown`、终态不重发），完成后停用旧扫描器并退出兼容双写。
- **增量 3（提醒可选外推与类型化审批通知）**：保留本地 `inapp` 独立接收回执与 `fired` 状态机不被外推阻塞；提交 `fired` 同事务按偏好入队，许可前 `FOR NO KEY UPDATE` 复验及发前 15 分钟复查（超窗零出站终结），取消后误发记 `cancel_breach`，自然覆盖 #400 重复提醒实例；审批通知仅由 `approvals` 公共投影生成，发前复核失权一律 `skipped` 零发送。
- **增量 4（显式开启的微信 iLink 本人私聊双向入站）**：新增显式「双向入站启用」授权（绑定当前 `binding_id` 与本人 Bot），存量单向微信绑定迁移后保持单向、不静默升级，换绑不继承；入站采用两阶段可恢复状态机、单事务原子限流扣额（复用 `http/access.ts` 抽出的完整 `conversations:messages` 生效策略）、`startConversationRun`（含重放/冲突恢复）与取消用例公共事务回调原子校验绑定并记录入站事实，严守跨通道锁序；高风险批准严禁纯文本确认，仅发类型化 Web 深链。

## 非目标 / Deferred

- **非目标**：Phase 1 不建插件注册中心、不建独立 IM Gateway 服务、不为 iLink 不支持的 `client_id` 反查建空转恢复调度；不做群聊多用户协作、组织共享 Bot 或跨 owner 会话；不做语音、图片与大文件多媒体附件；不做 IM 纯文本消费高风险写入或旧式提醒批准；不引入 Redis/Kafka；不修改 `infra/migrations/` 已合并迁移，不新增 `task_events` 事件词。
- **Deferred（Phase 2 / 预留稳定边界）**：飞书机器人事件订阅或长连接双向私聊、服务端验签交互卡片审批回调（完整呈现并绑定 `seen_content + presentation_hash` 直连确认门事务）；企业微信、Telegram、邮件通知与移动推送等更多外推通道均按本提案 5 项合同扩展。
- **独立未触碰待决项**：目标市场与组织模型、模型供应商、计费及通用重复提醒（由 #400 单独定义）不在本提案范围。

## Impact

- `channels`（新增能力）：统一授权代次、复合租户外键、显式双向入站授权、撤销与取消栅栏、分类型确定性幂等、一次许可与发前超窗保护、D10 诚实口径、可恢复入站与原子限流及真实接收端证据门槛。
- `scheduler-delivery`、`bot-result-wechat`、`news-briefings`：存量微信单向投递单写者切流至 `channels` 引擎，提醒接入可选外推并消除与 IM 自动回发的双发。
- `conversations`：新增显式授权的本人 IM 私聊入站对话、事务内 `binding_id` 撤销栅栏、原子共享限流、`/new`/`/bot`/`/stop` 与类型化高风险审批 Web 深链边界。

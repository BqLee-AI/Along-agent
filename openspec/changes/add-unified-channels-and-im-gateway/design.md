# 设计方案：统一外推通道与 IM 双向触达闭环（#401）

## 0. 结论与阶段边界

本方案新增平台级业务模块 `apps/api/src/features/channels/`，以 PostgreSQL 为唯一事实源与租约/游标载体，收敛碎片化的单向微信投递，为提醒（含 #400 重复提醒物化实例）提供不阻塞本地接收的可选外推，并在 `worker` 层打通首期微信 iLink 本人私聊双向对话闭环。

阶段划分明确如下：

- **现在实现（Phase 1）**：`features/channels/` 统一绑定代次与外推引擎、提醒可选外推及取消优先栅栏（含许可后发前超窗复查）、存量 4 处单向微信投递收口、微信 iLink 常驻入站可恢复状态机与本人私聊双向对话（含 `binding_id` 撤销栅栏、账户级共享限流、与 `freezeRunWechat` 的单次归并）、高风险审批类型化 Web 深链与发送前披露资格复核，以及真实微信接收端取证。
- **现在保留边界（Phase 2）**：`channel_kind` 与 `ChannelAdapter` 预留 `feishu_bot` 双向私聊及服务端验签交互卡片审批（`card.action.trigger` 直连批准确认事务且仍须完整展示并绑定 `seen_content + presentation_hash`），以及按同一 5 项合同接入更多外推通道。
- **等待证据（Deferred）**：多媒体附件双向处理、群聊多用户协作、以及按 `docs/design/02-modular-monolith-and-split-triggers.md` §3 触发条件才评估的独立网关进程拆分。

## 1. 现状与根因（Observed）

核对当前主干代码与迁移可得以下事实：

1. **提醒仅限站内本地接收**：`apps/api/src/features/tasks/scheduler/send.ts`（L132）只调用本地 `deliverInApp`；`tasks` 调度状态机不依赖外部网络，靠独立 receive pool 落库 `notifications` 后经 `reconcileReceivedSend` 提交 `fired`。
2. **微信投递存在四套重复状态机**：`news-briefings/worker.ts`、`run-result-wechat/public.ts`、`standing-tasks/delivery.ts`、`proactive-service/delivery.ts` 各自维护一套 `pending → sending → accepted/failed/unknown/skipped` 与 5 分钟超时转 `unknown` 的巡检 SQL，并共享归属于 `news-briefings` 的 `news_wechat_bindings`（`0043_daily_news.sql`）。
3. **出站缺乏确定性幂等标识**：`news-briefings/wechat-provider.ts`（L237）在调用 `/ilink/bot/sendmessage` 时使用 `client_id: along-${randomUUID()}`，每次调用生成随机值，无法与持久投递记录建立稳定映射。
4. **入站拉取用完即停且接纳边界在 HTTP 层**：
   - `wechat-provider.ts`（L132–161）已实现 `/ilink/bot/getupdates` 拉取与 `get_updates_buf` 游标读取，但仅在 8 分钟配对激活期内轮询一次「绑定」文本；配对结束后 `context_token` 不再刷新，也无常驻入站对话；
   - `agent/run/admit-message.ts` 持有独立接纳事务（`withRunTransaction`），其中非扩展入口仅校验 `isActiveOwner`（L175–180）而不校验通道绑定代次，`conversation_idempotency` 有效期为 24 小时（L612），且对匹配“查完发我微信”的消息会自动调用 `freezeRunWechat`（L396–405、L610–611）；
   - `conversations:messages` 账户级速率限制（`apps/api/src/platform/rate-limit/api-rate-limit.ts` L84，受全局环境开关与倍率配置约束）当前仅在 HTTP 入口执行，Worker 直接调用 `startConversationRun` 会绕过该限流。
5. **模块边界门禁约束**：`.dependency-cruiser.cjs` 自动扫描 `apps/api/src/features/*` 强制跨模块只能走 `public.ts`，同时 `feature-no-agent-implementation` 规则（L129–137）明确禁止 `features/` 直接导入 `agent/`。因此 IM 入站不能在 `features/channels/` 内部直接调用 `agent/run/public.ts`，而必须由 `apps/api/src/worker/` 组装层桥接。

## 2. 统一外推通道合同：响应 PRD 5 项重开条件（Proposed）

本节定义 `docs/prd/04-acceptance-open-questions.md` 中“对外推送”重开必须满足的 5 项平台级不变量，所有既有与新增外推通道均受此约束：

### 2.1 授权与不可复用绑定代次（Binding & Generation）

- 每条通道绑定对应 `channel_bindings` 中的唯一不可复用代次 `id`（`binding_id`），绑定 `owner_id`、`channel_kind`（`wechat_ilink | feishu_bot`）、`platform_user_id`、`credential_ciphertext`（沿用 `model-providers/public.ts#credentialKey` 加密并接入 `rotateCredentialTable` 密钥轮换）与 `revoked_at`。
- 部分唯一索引保证：同一 `(owner_id, channel_kind)` 至多一条活跃绑定（`revoked_at IS NULL`）；同一 `(channel_kind, platform_user_id)` 至多一条活跃绑定，防止两个 Along 账户绑定同一微信/飞书接收身份。
- **通道绑定与业务外推偏好分离**：拥有微信绑定不等于默认开启提醒外推、新闻订阅或主动事项外推。提醒外推由 `channel_notification_preferences`（按 `owner_id`、`source_kind` 与 `channel_kind` 记录显式开关及绑定的目标 `binding_id`）独立授权；换绑产生新 `binding_id`，既有尚未取得许可的 `channel_deliveries` 绑定旧代次，绝不自动转投新绑定。

### 2.2 撤销与取消优先栅栏（Revocation & Cancel-Wins Fencing）

在出站一次许可提交（`pending → sending`）前的同一短事务中，必须全部通过以下栅栏，任一不满足即原子置 `skipped` 且零外部网络调用：

1. **账户有效**：`identity/public.ts#isActiveOwner(client, ownerId, { lock: 'share' })` 为真。
2. **绑定代次未撤销**：对 `channel_bindings` 匹配 `(owner_id, id = delivery.binding_id, revoked_at IS NULL)` 加 `FOR SHARE`，与解绑/换绑写锁串行化。
3. **业务来源资格有效**：
   - **提醒外推**：经 `tasks/public.ts` 公共栅栏校验目标任务（详述见 §4），严守 `cancel_pending/cancelled` 零触发、版本一致及 15 分钟窗口，**不因账户后台暂停（`oversight`）替代显式提醒取消**（对齐 `docs/design/08-scheduler-and-delivery.md` §7）。
   - **审批通知（`approval_notice`）**：经 `approvals/public.ts` 公共投影复核该批准仍为 `pending`、未过期，且底层来源权限与披露资格（文档工作区登记或 #400 外部连接 `grant_revision`/来源授权）未撤销；来源已撤权时置 `skipped`（或仅发不含任何敏感元数据的纯站内提示，不披露撤权来源摘要）。
   - **后台类来源（新闻简报、Bot Run 结果、常事、主动事项）**：除各自来源资格外，继续检查 `oversight/public.ts#isBackgroundOpportunitySkipped`，后台暂停拦截未获许可的投递并记 `skipped`。

### 2.3 按业务事实拆分的确定性幂等键、出站 `client_id` 与能力分级核对

- 每条 `channel_deliveries` 持有全局唯一业务 `idempotency_key`，按业务事实类型拆分，避免同 Run 多事件相互吞并并兼容无 IM 来源的后台审批：
  - 提醒外推：`reminder:<task_id>:<fire_at_utc>:<channel_kind>`
  - 每日新闻简报：`news:<edition_id>:<channel_kind>`
  - 非 IM 发起的 Bot Run 结果外发：`bot_run:<run_id>:<channel_kind>`
  - 常事外发：`standing:<run_id>:<channel_kind>`
  - 主动事项外发：`proactive:<matter_id>:<revision>:<channel_kind>`
  - 审批待确认摘要通知（覆盖 IM 发起与常事/后台发起的无 IM 来源批准）：`approval_notice:<approval_kind>:<approval_id>:<channel_kind>`（其中 `approval_kind` ∈ `reminder | document | external_action`）
  - IM Run 终态回发：`im_run_reply:<run_id>:<channel_kind>`
  - IM 轻量命令或即时拒收/提示回复：`im_cmd_reply:<inbound_message_id>:<channel_kind>`
- 出站时由持久 `delivery_id` 确定性派生 `client_id = along-dlv-${delivery_id}`（替代 `wechat-provider.ts` L237 随机 UUID），并持久化到 `channel_deliveries.client_id`，支撑上游去重与问题排查。
- 每个通道 Adapter 显式声明不可假造的能力矩阵 `ChannelCapabilities`：
  - `supportsClientIdDedup: boolean`
  - `supportsReceiptLookup: boolean`
  - `supportsInteractiveCard: boolean`
  - `supportsInboundPolling: boolean`
- **核对钩子语义**：当投递进入 `unknown` 且通道 `supportsReceiptLookup === true` 时，恢复任务可按 `(binding_id, client_id)` 调用只读查重接口核对真实受理事实；当 `supportsReceiptLookup === false`（如腾讯 iLink 协议当前不提供按 `client_id` 反查回执接口）时，核对钩子显式返回 `unsupported`，投递保持 `unknown` 且**绝不通过重发试探结果**。

### 2.4 一次发送许可、发前截止复查、失败与 `unknown` 边界及 D10 口径

```text
pending --[短事务 CAS + 全量栅栏]--> sending --[发前截止窗复查]--> (未超窗) --[事务外调用通道]--> accepted | failed | unknown
   |                                    |                                 |
   +--[栅栏不通过/解绑/取消/超窗]--> skipped  +--[5min 巡检超时/崩溃]--> unknown   +--[已超窗且未发 HTTP]--> skipped (failure_code=past_fire_window_after_permit，零出站、绝不回退 pending)
```

- **短事务一次许可**：仅 `pending → sending` 明确 COMMIT 成功的当前执行栈拥有唯一一次网络发送权；严禁持 PG 行锁跨越外部 HTTP 调用。
- **发前截止时间二次复查（D9 保护）**：对带 `expires_at`（如提醒 15 分钟发送窗口）的投递，在提交 `sending` 之后、真正发起 HTTP 请求写入套接字之前的最后一刻，必须再复查一次当前时刻是否已超过 `expires_at`；若因进程停顿/调度延迟此时已超窗，**绝不发起外部 HTTP 请求**，直接将 `sending` 收尾为终态 `skipped`（记 `failure_code = 'past_fire_window_after_permit'`），绝不回退为 `pending` 供重试。
- **失败与未知严格分离**：
  - 明确 4xx 或上游 JSON 返回非零 `ret`/`errcode`（可证明上游拒收）记 `failed`；仅当通道 Adapter 明确判定属于**可证明未受理**且仍在有效期内的瞬时拒收（如明确的 `429 Too Many Requests` 且未产生消息 ID）时，才允许在有限次数和截止窗内安排下一次退避（仍受全部撤销、取消与发前截止栅栏约束）；若无法证明未受理，一律按 `unknown` 处理。
  - HTTP `408`、`5xx`、网络超时、连接中断、响应体解析失败、缺失有效成功码与 `message_id`，或 Worker 在 `sending` 后崩溃超过 5 分钟巡检阈值，均转入 `unknown` 且**绝不自动重发**。
- **D10 诚实口径天花板**：面向用户的任务详情、行迹、简报与 IM 提示严格区分「待发送」「发送中」「通道已受理」「发送失败」「投递结果未知」「已跳过」；`accepted` 仅表示上游接口确认受理，不声称手机实收或用户已读。

### 2.5 真实接收端证据门槛

新增或上线任一外部通道前，除单元与 PG16 故障注入测试外，必须提供基于真实接收端账号的串联验收证据（见 `tasks.md` §5），覆盖：真实配对、双向消息闭环、关页后真实外推实收、解绑阻断、取消零触发与断网 `unknown` 零重发。

## 3. 模块所有权、数据边界与前向兼容迁移

### 3.1 模块职责与依赖方向（满足 D1）

- **`apps/api/src/features/channels/`**：
  - `public.ts`：对外唯一窄入口，暴露绑定状态与 `lockActiveChannelBinding` 事务锁、偏好读写、统一投递入队与只读投影、入站游标与可恢复入站消息状态机、会话路由读写与凭据轮换（`rotateChannelCredentials`）。
  - `controller.ts`：承接并完全向后兼容既有 `/api/v1/channels/wechat`（`GET`/`DELETE`/`POST /pair`/`POST /poll`/`POST /test`），新增本人提醒外推偏好与 IM 默认 Bot 绑定配置端点（沿用签名会话 + CSRF + Origin 门禁）。
  - `providers/wechat-ilink.ts`：封装 iLink 扫码、`getupdates`、确定性 `client_id` 的 `sendmessage` 与 `trustedOrigin` 域名白名单。
  - `providers/types.ts`：定义 `ChannelAdapter` 与 `ChannelCapabilities`（Phase 2 预留 `feishu_bot` 实现）。
- **严格零越界**：
  - `features/channels/` 不导入 `apps/api/src/agent/`，也不直读 `tasks`、`approvals`、`news_editions`、`agent_runs`、`standing_tasks`、`proactive_matters` 的私有表；
  - `tasks`、`approvals`、`news-briefings`、`run-result-wechat`、`standing-tasks`、`proactive-service` 仅通过 `channels/public.ts` 协作；`agent/run/admit-message.ts` 通过 `channels/public.ts#lockActiveChannelBinding` 与 `markInboundMessageAdmitted` 在接纳同一事务内执行 IM 绑定撤销栅栏并原子回写 `admitted_run_id`；
  - `apps/api/src/worker/` 新增通道投递与入站编排器，将 `agent/run/public.ts#startConversationRun` / `cancelConversationRun`、`consumeApiRateLimit`、`tasks/public.ts` 提醒栅栏、`approvals/public.ts` 批准摘要与资格复核以及 `prepareRunWechatResult` 注入执行，完整守住 `.dependency-cruiser.cjs` 的 `feature-no-agent-implementation` 与 `no-circular` 门禁。

### 3.2 新增持久化表与 RLS（不修改已合并迁移）

新迁移按 `infra/migrations/` 顺序追加，所有新表启用与 `0074_rls_roles_and_policies.sql` 一致的 owner 级 RLS 策略：

- `channel_bindings`：`(id PK, owner_id, channel_kind, platform_user_id, credential_ciphertext, status, created_at, updated_at, revoked_at)`；活跃唯一约束 `(owner_id, channel_kind)` 与 `(channel_kind, platform_user_id)` WHERE `revoked_at IS NULL`。
- `channel_pairings`：`(owner_id, channel_kind) PK`，承载限时扫码/激活态加密上下文与轮询租约。
- `channel_notification_preferences`：`(owner_id, source_kind, channel_kind) PK`，保存显式外推开关（如 `reminder` 外推默认关闭，启用时绑定目标 `binding_id`）及修订号。
- `channel_deliveries`：`(id PK, owner_id, channel_kind, binding_id, source_kind, source_id, idempotency_key UNIQUE, client_id UNIQUE, status, payload_text, metadata_json, provider_receipt_id, failure_code, eligible_at, expires_at, permitted_at, created_at, updated_at)`；按 `(status, eligible_at)` 与 `(status, permitted_at)` 建部分索引支撑公平扫描与 5 分钟 `unknown` 巡检。
- `channel_inbound_cursors`：`(binding_id PK, owner_id, channel_kind, cursor_token, lease_owner, lease_expires_at, backoff_until, last_error_code, updated_at)`；由 PG 租约保证同一活跃绑定同时至多一个 Worker 拉取。
- `channel_inbound_messages`：`(id PK, owner_id, channel_kind, binding_id, external_message_id, idempotency_key UNIQUE, message_kind, payload_ciphertext, status, failure_reason, rate_limit_charged_at, processing_lease_owner, processing_lease_expires_at, admit_deadline_at, route_conversation_id, admitted_run_id, reply_delivery_id, received_at, updated_at)`；唯一约束 `UNIQUE(channel_kind, binding_id, external_message_id)` 保障重启或上游重推零重复入账。`rate_limit_charged_at` 记录该消息已扣减账户限流配额，防止扣额后、接纳前崩溃恢复时重复扣额；待处理期间文本以 `credentialKey()` 加密存于 `payload_ciphertext`（接入统一轮换），一旦进入 `admitted` / `handled` / `rejected` / `ignored` / `expired` 即清空 `payload_ciphertext`，原文权威归属 `conversations.messages`。
- `channel_conversation_routes`：`(owner_id, channel_kind, binding_id) PK`，记录 `default_bot_id` 与当前活动 `active_conversation_id`。

### 3.3 存量微信绑定、四处投递的前向兼容与 IM/Bot-Result 归并

- 迁移事务内将既有 `news_wechat_bindings`（含历史已撤销行）按原 `id` 无损回填到 `channel_bindings(channel_kind = 'wechat_ilink')`，保持 `news_subscriptions`、`news_editions`、`bot_run_wechat_deliveries` 既有外键与活跃代次连续。
- 过渡期内通过 `channels` 统一写入绑定/解绑并同步维护 `news_wechat_bindings` 兼容行，四处既有微信投递（新闻简报、Bot Run 结果、常事、主动事项）分步迁移至 `channels/public.ts`，保持既有 API 返回形状（含 `wechat-v1`）兼容。
- **IM 自动回发与 `freezeRunWechat` 逻辑投递归并规则**：当某 Run 由微信 iLink 入站接纳（`authKind === 'channel_im'` 且 `channel_kind === 'wechat_ilink'`），即便用户文本同时包含“查完发我微信”等当次委托子句，`admit-message.ts` 也**不**另行入队独立的 `bot_run:<run_id>:wechat_ilink` 投递记录，而是让 `bot_run_wechat_deliveries`（供 `wechat-v1` 投影）关联该 Run 在统一通道中的**唯一 1 条逻辑终态投递**（规范键 `im_run_reply:<run_id>:wechat_ilink`）。由此消除两条投递记录导致的双发，同时 Web 端与 `wechat-v1` 客户端仍可读到一致的投递状态；该唯一投递的受控外发严格遵循 §2.4 单次受理语义（仅对明确可证明未受理且无消息 ID 的 429 瞬时拒收在有限次数/有效期内退避重试，一旦进入 `accepted` 或 `unknown` 即绝对停发）。

## 4. 提醒外推与取消优先栅栏（覆盖一次性提醒与 #400 重复提醒）

### 4.1 本地 `inapp` 与外部通道的因果解耦

- `tasks/scheduler/send.ts` 的本地 `inapp` 独立接收回执与 `fired` 状态机完全不变；外部通道不可用、未绑定或限流绝不阻塞本地通知与 `fired` 提交。
- **关键竞态消除（以 `fired` 为外推入队与许可前提）**：
  - 本地 `inapp` 在 `send.ts` 第二事务中全程持 `tasks FOR NO KEY UPDATE` 行锁，保证 `cancel_pending` 与 `fired` 严格互斥（见 `v0-safety-contract` 场景 5.1）。
  - 在 `reconcileReceivedSend` 将 `task` 从 `scheduled (V)` 原子推进到 `fired (V + 1)` 的同一事务内，若用户已显式开启提醒外推且存在活跃绑定，经 `channels/public.ts#enqueueReminderDelivery` 写入 `channel_deliveries`（`status = 'pending'`、`idempotency_key = reminder:<task_id>:<fire_at_utc>:<channel_kind>`、冻结 `expected_state_version = V + 1`、`fire_at_utc`、`expires_at = fire_at_utc + 15min` 与冻结通知文案）。此写入纯属本地 PG 事务，零网络开销。
  - 若取消先于 `fired` 提交，则 `fired` 不发生、零外推入队、零外部调用；一旦 `fired` 提交，后续取消接口必然返回 `409`，从而从协议上关闭“外推提交 `sending` 释放锁、网络在途时取消提交”导致的 `cancel_breach` 竞态窗口。
- **外推许可事务的二次强制栅栏 + 发前超窗复查**：
  - 通道 Worker 在将提醒类 `channel_deliveries` 从 `pending` CAS 为 `sending` 的同一短事务内，必须调用 `tasks/public.ts#verifyReminderExternalPushFence`：以 `FOR NO KEY UPDATE` 锁定 `tasks` 目标行，复验 `task.state === 'fired'`（严格排除 `cancel_pending / cancelled / missed`）、`task.state_version === expected_state_version`、`task.fire_at_utc === delivery.fire_at_utc` 且 `clock_timestamp() <= fire_at_utc + interval '15 minutes'`；同时复验账户有效、提醒外推偏好开启且 `binding_id` 未撤销（`FOR SHARE`）。任一不满足即置 `skipped` 且零出站。
  - 许可 COMMIT 释放锁后、真正发起 HTTP 发送前，再次比对当前时间与 `expires_at`（`fire_at_utc + 15min`）：若此时已超窗，**直接中止发送（零 HTTP 调用）**并将该 `sending` 行收尾为终态 `skipped`（`failure_code = 'past_fire_window_after_permit'`），绝不回退 `pending`。
  - 发送返回写回执时，若防御性复查发现目标任务为 `cancel_pending/cancelled`（例如故障测试直接注入异常行），按 D9 写入 `security_events.cancel_breach`。
- **与 #400 通用重复提醒的无缝对接假设**：
  - 按 Issue #400 设计，重复提醒序列通过滚动单实例物化写入现有 `tasks` 表（带可空 `series_id / series_revision / series_slot_key`），每个物化实例复用同一套 `tasks → outbox → notifications → fired` 状态机与 `cancelTaskWithinTransaction`。
  - 因此本方案基于 `tasks` 的提醒外推天然自动覆盖 #400 的重复提醒物化实例，无需对重复提醒增加特殊外推分支；单次跳过/取消或整序列停止在 `cancel_pending` 提交后自然阻断对应实例外推。

## 5. 微信 iLink 常驻入站可恢复状态机与双向对话闭环

### 5.1 租约拉取、强身份隔离与两阶段可恢复接纳

为避免游标提交与 `startConversationRun` 跨事务崩溃导致消息永久丢失，且彻底规避 `conversation_idempotency` 仅 24 小时有效期带来的跨日重放风险，入站拆分为持久化可恢复状态机：

```text
getupdates 响应
  --[Tx1: 游标推进 + 身份/代次初验 + 去重落库]--> received (payload_ciphertext, admit_deadline_at = now + 15min)
  --[Tx2: 领取 processing 租约 + 账户/binding_id 活跃复验]--> processing
      |--[轻量命令 / 非文本提示 / 限流 / 撤销拦截]--> handled | rejected | ignored (清空 payload_ciphertext，必要时入队 im_cmd_reply)
      |--[startConversationRun 同事务验 binding_id 并原子写回 admitted_run_id]--> admitted (清空 payload_ciphertext)
      |                                                                           |
      |                                                                           +--[Run 终结且入队 im_run_reply]--> replied
      +--[超过 admit_deadline_at 且从未接纳]--> expired (清空 payload_ciphertext，绝不延后接纳)
```

关键规则如下：

1. **阶段 1（游标与入站落库，Tx1）**：Worker 持 `channel_inbound_cursors` 租约（释放 DB 连接后调用 `/ilink/bot/getupdates`）；收到响应后在单一 owner 事务中推进 `get_updates_buf`、校验发件人仅本人私聊（`message_type === 1`、`group_id` 为空、`from_user_id === active_binding.platform_user_id`、`revoked_at IS NULL`、`isActiveOwner`），合法消息加密刷新 `context_token` 并按 `UNIQUE(channel_kind, binding_id, external_message_id)` 写入 `channel_inbound_messages(status = 'received', payload_ciphertext, admit_deadline_at = clock_timestamp() + interval '15 minutes')`。群聊、陌生人或已撤销代次静默丢弃并写入脱敏安全审计，不回复发件人。遇 `-14` 标记绑定需重连并停止无效轮询。
2. **阶段 2（崩溃可恢复处理与 `binding_id` 撤销栅栏，Tx2）**：
   - 独立入站处理器扫描 `status = 'received'` 或 `status = 'processing' AND processing_lease_expires_at <= clock_timestamp()` 的行，领取短处理租约。若在 Tx1 提交后、Tx2 执行前发生进程崩溃，重启后立即恢复该 `received` 行，**绝不丢消息**。
   - **已终结/已接纳永不重放（超 24h 幂等合同）**：凡已进入 `admitted` / `replied` / `handled` / `rejected` / `ignored` / `expired` 的行均直接跳过，绝不再次调用 `startConversationRun`。
   - **同事务原子回写 `admitted_run_id`（彻底消灭双事务缺口与跨 24h 误判）**：`admit-message.ts` 在 `authKind === 'channel_im'` 的 `withRunTransaction` 内，将 `agent_runs` 创建、`conversation_idempotency` 写入与 `channels/public.ts#markInboundMessageAdmitted(client, ownerId, inboundMessageId, runId)`（原子更新 `status = 'admitted'`、`admitted_run_id = runId` 并清空 `payload_ciphertext`）置于**同一数据库事务**提交或回滚。因此不存在“Run 已提交但 `channel_inbound_messages` 缺失 `admitted_run_id`”的中间态：若事务回滚，记录仍保持 `received/processing` 并在 `admit_deadline_at`（15 分钟，严格短于 24h）内安全重试；若事务提交，跨 24 小时后即便 `conversation_idempotency` 已清理，`channel_inbound_messages` 仍确定处于 `admitted` 且持有真实 `admitted_run_id`，绝不误判为 `expired`、绝不丢失终态回发，也绝不重复创建 Run。
   - **全路径 `binding_id` 撤销栅栏**：无论执行轻量命令（`/new`、`/bot`、`/stop`）还是调用 `startConversationRun`，都必须在提交事务内调用 `channels/public.ts#lockActiveChannelBinding(client, ownerId, bindingId)` 加 `FOR SHARE` 校验原绑定代次仍未撤销（`admit-message.ts` 对 `authKind === 'channel_im'` 与 `viewer.channelBindingId` 在 `withRunTransaction` 内执行该校验，与解绑/换绑写锁串行化）。若解绑先提交，则未接纳消息转为 `rejected(failure_reason = 'binding_revoked')`，零 Run、零 `/new`/`/bot`/`/stop` 副作用；若 Run 接纳已先提交，原 Run 作为本人服务端任务继续留存，但其外发回执在出站栅栏因 `binding_id` 失效被置为 `skipped`。

### 5.2 账户级共享速率限制、会话路由与 Run 编排

- **复用 `conversations:messages` 生效账户级限流策略与扣额幂等**：对首次进入处理、非重复回放的普通入站文本，Worker 在调用 `startConversationRun` 前复用 `conversations:messages` 的当前生效限流策略（经公共策略解析器读取，完整继承全局限流环境开关与倍率配置，不硬编码阈值），调用 `consumeApiRateLimit` 与 Web/HTTP/扩展共享同一账户固定窗口配额。由于 `consumeApiRateLimit` 在独立短事务提交扣额，Worker 仅在 `channel_inbound_messages.rate_limit_charged_at IS NULL` 时执行扣额，扣额成功后立即持久化 `rate_limit_charged_at = clock_timestamp()`；由此保证重复 `external_message_id` 回放、扣额后接纳前崩溃恢复以及 `admitted` 后恢复均**绝不重复扣减配额**。命中 `429 RATE_LIMITED` 时将该消息置为 `rejected(failure_reason = 'rate_limited')`，经 `im_cmd_reply:<inbound_message_id>:<channel_kind>` 回发简短限流提示且零 Run 创建。
- **默认 Bot 与轻量命令**：`channel_conversation_routes` 按 `(owner_id, channel_kind, binding_id)` 绑定本人可用 Personal Bot（拒绝 `legacy_history_bots`）与活动 `conversation_id`。服务端确定性拦截三条命令（每次命令事务同样校验 `lockActiveChannelBinding`）：
  - `/new`：在当前绑定 Bot 下创建新对话并切换活动会话，入队 `im_cmd_reply:<inbound_message_id>:<channel_kind>` 确认；
  - `/bot` 或 `/bot <序号或名称>`：列出本人可用 Bot 或切换目标 Bot 并开启新会话（跨 owner 或历史 Bot 拒绝）；
  - `/stop`：向当前活动会话运行中 Run 调用 `agent/run/public.ts#cancelConversationRun` 并据实回发取消状态。
- **普通文本执行与单次终态回发**：经 `worker` 注入回调调用 `startConversationRun`（`execution: 'harness'`、`authorization_revision: 'delegation/1'`、`execution_lifecycle: 'server-owned'`、`authKind: 'channel_im'`、`channelBindingId: binding_id`、稳定 `idempotency_key = im_in:<channel_kind>:<binding_id>:<external_message_id>`），完整复用 `OWNER_CONCURRENT_RUN_LIMIT`、预算、工具网关与澄清接续。Run 终结（`done` / `failed` / `cancelled`）后，独立回发扫描以 `im_run_reply:<run_id>:<channel_kind>` 幂等入队一条精简脱敏回复（复用 `wechat-summary.ts` 的受控公开来源与私密隔离规则，并与 `freezeRunWechat` 归并避免双发），随后将入站消息置 `replied`。

### 5.3 类型化审批深链、来源撤权复核与审批红线（安全内核第 1 条）

- **严禁纯文本消费批准**：微信纯文本回复（含“确认”“同意”“好/行”“确认 A-XXXX”）**绝不**触发任何 `pending` 批准的消费或外部写入。
- **类型化审批引用与 Web 深链（与 #400 对齐）**：统一按 `approval_kind` 区分三类独立批准及其 Web 精确详情路径：
  - `approval_kind = 'reminder'`（旧式提醒批准）→ `/approvals/{id}`
  - `approval_kind = 'document'`（精确文档替换批准）→ `/document-approvals/{id}`
  - `approval_kind = 'external_action'`（#400 外部写入批准）→ `/external-action-approvals/{id}`
- **公共投影生成摘要 + 发前来源权限复核**：批准待确认通知以 `approval_notice:<approval_kind>:<approval_id>:<channel_kind>` 入队，同时覆盖 IM 发起的 Run 与常事/后台发起的无 IM 来源批准。摘要正文必须由 `approvals/public.ts` 的公共投影生成（禁止模型拼装或 `channels` 直读批准私表）；在出站一次许可提交（`pending → sending`）前，必须经 `approvals/public.ts` 重新核验批准仍为 `pending` 未过期且底层来源权限/披露资格（工作区登记或 #400 连接 `grant_revision` 及来源授权）尚未撤销——若已撤销或不再 `pending`，则拦截置 `skipped`（绝不向微信泄露已撤权来源的标题、收件人或摘要片段）。
- **Phase 2 飞书交互卡片边界**：未来接入飞书交互卡片（`card.action.trigger`）时，回调须经服务端验签、发件人绑定校验，并携带 `approval_kind`、`approval_id`、`presentation_hash`、`seen_content` 完整绑定与 `idempotency_key` 直连同一确认门事务；卡片本身必须完整呈现冻结 `seen_content`，不得以缩略摘要替代完整所见核对，超出卡片承载上限时强制降级为仅发 Web 详情深链。

## 6. 取舍与替代方案

| 候选方案                                                               | 覆盖能力                                                               | 当前复杂度与风险                                                                           | 结论                             |
| ---------------------------------------------------------------------- | ---------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ | -------------------------------- |
| A. 在 `news-briefings` 内继续扩展提醒外推与入站轮询                    | 短期少建一个目录                                                       | `tasks` / `standing-tasks` / `proactive-service` / `worker` 反向耦合新闻领域，D1 边界混乱  | 放弃                             |
| B. 新建 `features/channels/` 统一通道所有权，由 `worker/` 桥接 `agent` | 完整覆盖 PRD 5 项合同、可恢复入站状态机、提醒外推与微信双向，零破坏 D1 | 新增 1 个功能模块与 7 张轻量表，需平滑兼容 `news_wechat_bindings` 与 `bot_run_wechat` 投影 | **推荐**                         |
| C. 独立 IM 网关微服务 + Redis/Kafka 队列                               | 理论上可独立扩缩                                                       | 违背“PG 唯一事实源、不引入外部队列”硬约束，跨进程引入新一致性成本，当前无负载证据          | 推迟（达到 `design/02` §3 再评） |

## 7. 验证与安全验收

- **D1**：`bun run depcruise` 验证 `features/channels/` 公共入口隔离、`features/` 零导入 `agent/`、零循环依赖；`tasks` / `approvals` / `news-briefings` / `standing-tasks` / `proactive-service` / `run-result-wechat` 仅经 `channels/public.ts` 协作。
- **D8**：消费者合同测试覆盖：入站两事务间（游标提交后、`startConversationRun` 前强杀；以及 `startConversationRun` 内 `admitted_run_id` 原子提交/回滚）零丢消息、跨 24h 绝不误判 `expired` 或丢失终态回发；解绑与入站接纳/轻量命令并发竞争；Web 与 IM 混合触发 `conversations:messages` 生效限流策略（继承环境开关与倍率）且扣额后接纳前崩溃恢复/重复消息绝不重复扣费；微信含“查完发我微信”归并为单条逻辑投递（并严守 429 有限退避与 `unknown`/受理停发语义）；同 Run 多次批准与终态回复按独立幂等键不互吞；审批通知发前撤权复核不泄摘要；微信纯文本“确认 A-XXXX / 同意发送”消费批准数为 0。
- **D9 / A3**：提醒外推故障注入测试验证：`cancel_pending` 提交后本地与外部调用均为 0；许可前超 15 分钟窗口零新外推；`pending → sending` 许可提交后、实际 HTTP 发送前时钟越过 15 分钟窗口时直接终结 `skipped`（`past_fire_window_after_permit`）、零 HTTP 出站且绝不回退 `pending`；已发出请求后强杀重启转 `unknown` 且实际外部调用 <= 1；异常取消态触发写 `security_events.cancel_breach`。
- **D10**：`scripts/scan-copy-claims.mjs` 全量通过，所有状态与回复模板严守“已记录 / 通道已受理 / 失败 / 结果未知 / 已跳过”。
- **真实接收端证据**：真实微信账号配对 → 微信私聊创建提醒与普通问答 → 关页实收外推提醒 → 解绑拦截、取消零触发、断网 `unknown` 重启零重发，串联记录于 PR Verification。

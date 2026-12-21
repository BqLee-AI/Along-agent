# 统一外推通道与 IM 双向触达

本设计定义 `apps/api/src/features/channels/` 的平台级通道所有权、提醒可选外推栅栏与首期微信 iLink 本人私聊双向闭环，正式承接 [待决事项与重开条件](../prd/04-acceptance-open-questions.md) 中“对外推送”的 5 项门槛。行为验收契约见 [`add-unified-channels-and-im-gateway`](../../openspec/changes/add-unified-channels-and-im-gateway/proposal.md)。

## 1. 设计结论与所有权边界

- **唯一通道事实源**：`features/channels/` 持有全部外部通道的绑定代次、配对状态、业务外推偏好、出站投递账本、入站游标与可恢复入站消息账本以及 IM 会话路由。PostgreSQL 是唯一持久化与租约/游标载体，不引入 Redis、Kafka 等外部队列。
- **严守单体依赖门禁（D1）**：跨模块仅经 `channels/public.ts` 协作。`features/channels/` 不导入 `apps/api/src/agent/`，也不直读 `tasks`、`approvals`、`news_editions`、`agent_runs`、`standing_tasks`、`proactive_matters` 的私有表；IM 入站对话执行由 `apps/api/src/worker/` 组装层将 `agent/run/public.ts`、`consumeApiRateLimit` 与 `approvals/public.ts` 回调注入，完整遵守 `.dependency-cruiser.cjs` 的 `feature-no-agent-implementation` 与 `no-circular` 规则。
- **阶段边界**：Phase 1 实现 `channels` 底座、提醒可选外推（自动覆盖一次性提醒及物化到 `tasks` 的重复提醒实例）、存量四处单向微信投递收口与微信 iLink 本人私聊双向对话；Phase 2 沿同一 `ChannelAdapter` 与 5 项合同接入飞书机器人双向私聊、服务端验签交互卡片审批回调及其他推送通道。

## 2. 统一外推通道 5 项合同

### 2.1 授权与不可复用绑定代次

- `channel_bindings` 为每次激活的外部连接分配不可复用的 `binding_id`（UUID），记录 `owner_id`、`channel_kind`（`wechat_ilink | feishu_bot`）、`platform_user_id`、`credential_ciphertext` 与 `revoked_at`。凭据沿用 `model-providers` 加密体系并接入统一密钥轮换（`rotateChannelCredentials`）。
- 活跃部分唯一索引同时约束 `(owner_id, channel_kind)` 与 `(channel_kind, platform_user_id)`（`WHERE revoked_at IS NULL`），确保一个账户在同一通道至多一条活跃绑定，且同一外部接收身份不能同时归属多个活跃账户。
- **通道绑定与业务外推偏好分离**：`channel_notification_preferences` 独立保存业务级开关（如提醒外推默认关闭，启用时显式绑定当前 `binding_id`）。换绑生成全新 `binding_id`，原未获许可的待发投递固定引用旧代次，绝不自动转投新绑定。

### 2.2 撤销与取消优先栅栏

外推一次许可提交前的同一短事务必须全部核验通过，任一不满足即原子置 `skipped` 且零外部网络调用：

1. **账户有效**：通过 `identity/public.ts#isActiveOwner(..., { lock: 'share' })`。
2. **绑定代次未撤销**：对目标 `channel_bindings` 活跃行加 `FOR SHARE`，与解绑/换绑串行裁决。
3. **业务来源资格**：
   - 提醒外推经 `tasks/public.ts` 公共栅栏校验任务状态、版本、冻结时刻与 15 分钟窗口（见 §4），**账户后台暂停不替代提醒显式取消**（对齐 [调度与投递](08-scheduler-and-delivery.md) §7）。
   - 审批通知（`approval_notice`）经 `approvals/public.ts` 公共投影复核批准仍为 `pending` 未过期且底层来源权限/披露资格未撤销；来源已撤权时拦截置 `skipped`，不向微信披露撤权来源摘要。
   - 新闻简报、Bot Run 结果、常事与主动事项等后台来源，同时受各自业务资格与 `oversight` 后台暂停（`isBackgroundOpportunitySkipped`）约束。

### 2.3 分类型确定性幂等键、出站 `client_id` 与能力分级核对

- 每条 `channel_deliveries` 按业务事实类型绑定全局唯一 `idempotency_key`，避免同 Run 多事件相互吞并并覆盖无 IM 来源的后台审批：
  - 提醒外推：`reminder:<task_id>:<fire_at_utc>:<channel_kind>`
  - 每日新闻：`news:<edition_id>:<channel_kind>`
  - 非 IM 发起的 Bot Run 结果：`bot_run:<run_id>:<channel_kind>`
  - 常事：`standing:<run_id>:<channel_kind>`
  - 主动事项：`proactive:<matter_id>:<revision>:<channel_kind>`
  - 审批待确认摘要通知：`approval_notice:<approval_kind>:<approval_id>:<channel_kind>`（`approval_kind` ∈ `reminder | document | external_action`）
  - IM Run 终态回发：`im_run_reply:<run_id>:<channel_kind>`
  - IM 轻量命令或即时提示回复：`im_cmd_reply:<inbound_message_id>:<channel_kind>`
- 通道发送使用由持久 `delivery_id` 派生的确定性 `client_id`（`along-dlv-${delivery_id}`），取代随机 UUID，持久化留证以支持上游去重与排障。
- 每个通道适配器显式声明 `ChannelCapabilities`（`supportsClientIdDedup`、`supportsReceiptLookup`、`supportsInteractiveCard`、`supportsInboundPolling`）。进入 `unknown` 时，仅当 `supportsReceiptLookup === true` 才通过只读查重钩子核对上游受理；腾讯 iLink 当前不提供按 `client_id` 反查回执接口（`supportsReceiptLookup = false`），核对钩子显式保持 `unknown`，禁止以重发试探结果。

### 2.4 短事务一次许可、发前截止复查、失败与 `unknown` 边界及 D10 口径

- Worker 在短事务内通过 CAS 将 `channel_deliveries` 从 `pending` 更新为 `sending`（写 `permitted_at`），COMMIT 并释放锁后再发起外部 HTTP 调用，绝不持数据库锁跨外部网络 I/O。
- **发前截止时间二次复查**：对带 `expires_at`（如提醒 15 分钟窗口）的投递，在提交 `sending` 之后、真正发起 HTTP 发送前须再次复查当前时刻是否已超 `expires_at`；若此时已超窗，直接中止出站（外部调用为 0）并收敛为终态 `skipped`（`failure_code = 'past_fire_window_after_permit'`），绝不回退 `pending`。
- 明确 4xx 或上游返回非零业务码（可证明未受理）记为 `failed`；仅对可证明上游未受理且仍在有效期内的明确瞬时拒收（如无消息 ID 的 429 限流）允许有限退避，退避重发前仍须重新通过全量栅栏与发前截止复查。
- 408、5xx、超时、断连、响应无法解析、缺失有效成功码/消息 ID，以及 `sending` 滞留超过 5 分钟的崩溃恢复巡检，一律收敛为 `unknown` 且**绝不自动重发**。
- 面向用户的任务详情、行迹与状态投影严格区分「待发送」「发送中」「通道已受理」「发送失败」「投递结果未知」「已跳过」；`accepted` 只表示通道接口确认受理，不声称手机实收或用户已读。

### 2.5 真实接收端证据门槛

新增通道或上线外推闭环前，必须附带真实接收端账号的端到端证据（真实配对、双向消息、关页外推实收、解绑阻断、取消零触发与断网 `unknown` 重启零重发），不以 mock 单测替代真实验收。

## 3. 存储表、前向兼容与存量收口

新增前向迁移（不触碰已合并迁移），全部新表启用 owner 级 PG RLS：

- `channel_bindings`、`channel_pairings`、`channel_notification_preferences`、`channel_deliveries`、`channel_inbound_cursors`、`channel_inbound_messages`（含加密待处理正文 `payload_ciphertext`、`rate_limit_charged_at` 扣额幂等标记、处理租约与 `admit_deadline_at`，终结或接纳后清空密文）、`channel_conversation_routes`。
- 迁移事务内将存量 `news_wechat_bindings`（含已撤销历史代次）按原 `id` 无损回填至 `channel_bindings(channel_kind = 'wechat_ilink')`，保持既有新闻订阅、期次及 Bot Run 微信投递的外键与活跃代次连续。
- `/api/v1/channels/wechat`（`GET`、`DELETE`、`POST /pair`、`/poll`、`/test`）接口路径与签名会话/CSRF/Origin 门禁保持向后兼容。
- `news-briefings`、`run-result-wechat`、`standing-tasks` 与 `proactive-service` 保留各自的领域前置授权检查（及 `wechat-v1` 返回形状），将通道绑定校验、一次许可、确定性 `client_id` 发送、5 分钟超时巡检与状态投影统一委托给 `channels/public.ts`。
- **IM 终态回发与 `freezeRunWechat` 单条逻辑投递归并**：当微信 iLink 入站接纳的 Run 同时匹配“查完发我微信”等当次委托子句时，`bot_run_wechat_deliveries` 关联同一条 `im_run_reply:<run_id>:wechat_ilink` 逻辑投递记录（消除产生两条投递记录导致的双发），其受控外发严格遵循 §2.4 单次受理语义（仅明确可证明未受理的 429 在有限次数/有效期内退避重试，一旦进入 `accepted` 或 `unknown` 即绝对停发），同时保持 `wechat-v1` 投递状态投影完整。

## 4. 提醒可选外推与取消优先栅栏

- **本地 `inapp` 独立不阻塞**：[调度与投递](08-scheduler-and-delivery.md) 的本地 `inapp` 独立接收与 `tasks` 的 `fired` 状态机完全不变；外部通道故障、限流或未绑定绝不影响站内通知与 `fired` 结账。
- **在 `fired` 事务入队，消除在途取消竞态**：本地 `inapp` 接收与 `fired` 在任务行 `FOR NO KEY UPDATE` 锁下与取消严格互斥。`reconcileReceivedSend` 提交 `task → fired`（`state_version = V + 1`）的同一本地事务中，若本人已开启提醒外推且持有活跃绑定，经 `channels/public.ts` 插入 `pending` 态 `channel_deliveries`（冻结 `task_id`、`fire_at_utc`、`expected_state_version = V + 1`、`binding_id`、`expires_at = fire_at_utc + 15min` 与冻结通知文案）。一旦 `fired` 提交，后续取消必返回 `409`，从协议上关闭“外推提交 `sending` 释放锁后取消成功提交”的竞态窗口；若取消先于 `fired` 提交，则零入队、零外推。
- **许可前二次强制栅栏 + 发前超窗复查**：通道 Worker 将提醒投递从 `pending` CAS 为 `sending` 前，调用 `tasks/public.ts` 公共栅栏函数以 `FOR NO KEY UPDATE` 锁目标任务行，复验 `state === 'fired'`（绝非 `cancel_pending/cancelled/missed`）、`state_version` 与冻结 `fire_at_utc` 一致且未超过 `fire_at_utc + 15min`，同时复验账户有效、偏好仍开启、绑定代次未撤销；任一不通过即置 `skipped`。许可提交后、实际 HTTP 发送前再次复查 `fire_at_utc + 15min`，已超窗则零 HTTP 出站并收尾终态 `skipped`（`past_fire_window_after_permit`），绝不回退 `pending`。回执阶段若防御性复查发现任务为取消态，按 D9 记录 `security_events.cancel_breach`。
- **自动覆盖重复提醒实例**：通用重复提醒（#400）按单实例滚动物化写入 `tasks` 表，复用同一套 `tasks → outbox → notifications → fired` 状态机与取消事务，因此本外推机制无需特例分支即可自动覆盖一次性提醒与重复提醒实例。

## 5. 微信 iLink 常驻入站可恢复状态机与本人私聊双向对话

### 5.1 两阶段可恢复状态机、强身份隔离与 `binding_id` 撤销栅栏

- **阶段 1（租约拉取与入站落库，Tx1）**：`worker` 独立消费循环按活跃 `wechat_ilink` 绑定领取 `channel_inbound_cursors` PG 租约，释放数据库连接后调用 `/ilink/bot/getupdates`。返回后在单事务内推进 `get_updates_buf`、校验仅本人私聊（`message_type === 1`、`group_id` 为空、`from_user_id === active_binding.platform_user_id`、绑定未撤销且账户活跃）、按原 `binding_id` 加密刷新 `context_token`，并按 `UNIQUE(channel_kind, binding_id, external_message_id)` 写入 `channel_inbound_messages(status = 'received', payload_ciphertext, admit_deadline_at = now + 15min)`。群聊、陌生人或已撤销代次静默丢弃并写入脱敏安全审计；遇 `-14` 标记绑定需重连并停止无效轮询。
- **阶段 2（可恢复接纳、同事务回写与撤销栅栏，Tx2）**：独立入站处理器领取 `received` 或租约过期的 `processing` 行继续处理，彻底避免游标提交后、调用 `startConversationRun` 前崩溃丢消息；`admit-message.ts` 在 `authKind: 'channel_im'` 接纳同一数据库事务内调用 `channels/public.ts#markInboundMessageAdmitted` 原子写回 `status = 'admitted'`、`admitted_run_id` 并清空 `payload_ciphertext`（彻底消除 Run 提交与入站关联的双事务缺口，跨 24 小时绝不误判 `expired` 或丢失终态回发）；未接纳记录超过 15 分钟 `admit_deadline_at`（严格短于 24 小时会话幂等窗）时收敛为 `expired`，已进入 `admitted` / 终态的记录跨 24 小时永不重调接纳。
- **全路径 `binding_id` 撤销栅栏**：轻量命令（`/new`、`/bot`、`/stop`）与 `startConversationRun`（`authKind: 'channel_im'`）均在提交事务内调用 `channels/public.ts#lockActiveChannelBinding` 加 `FOR SHARE` 校验原 `binding_id` 未撤销，与解绑/换绑写锁串行裁决。解绑先提交则旧消息阻断置 `rejected`（零 Run、零命令副作用）；若接纳已先提交，原 Run 留存但外发回执在出站栅栏被拦断。

### 5.2 共享速率限制、会话路由与审批红线

- **复用生效账户级限流策略与扣额幂等**：对首次处理的非重复入站文本，Worker 在接纳前复用 `conversations:messages` 当前生效限流策略（完整继承全局环境开关与倍率配置，不硬编码阈值），调用 `consumeApiRateLimit` 与 Web/HTTP/扩展共享同一计数窗口；通过 `channel_inbound_messages.rate_limit_charged_at` 持久化扣额标记（仅在 `NULL` 时扣额并立即记录），确保扣额后接纳前崩溃恢复及重复 `external_message_id` 回放绝不重复扣额。
- **路由与命令**：`channel_conversation_routes` 按 `(owner_id, channel_kind, binding_id)` 绑定本人可用 Personal Bot（拒绝 `legacy_history_bots`）与活动 `conversation_id`。服务端确定性拦截 `/new`、`/bot`、`/stop` 并通过 `im_cmd_reply:<inbound_message_id>:<channel_kind>` 回发结果。
- **执行与脱敏回发**：普通文本经 `worker` 回调调用 `agent/run/public.ts#startConversationRun`（`delegation/1` + `server-owned`），复用 `OWNER_CONCURRENT_RUN_LIMIT`、预算、工具网关与澄清接续。Run 终结后经 `im_run_reply:<run_id>:<channel_kind>` 回发脱敏结论与公开来源链接（与 `freezeRunWechat` 归并为 1 条逻辑终态投递并遵循 §2.4 单次受理语义），不泄露工具日志、凭据或受限私有正文。
- **类型化审批深链与红线（安全内核第 1 条）**：微信纯文本回复（含“确认”“同意”“好/行”“确认 A-XXXX”）严禁消费任何 `pending` 批准。待确认批准通知以 `approval_notice:<approval_kind>:<approval_id>:<channel_kind>` 入队，摘要由 `approvals/public.ts` 生成并在出站许可前复核来源权限未撤权，按类型发送精确 Web 深链：
  - `reminder` → `/approvals/{id}`
  - `document` → `/document-approvals/{id}`
  - `external_action`（#400）→ `/external-action-approvals/{id}`
    本人须回 Web 核对完整 `seen_content + presentation_hash` 后按钮确认。

## 6. Phase 2 预留边界

- **飞书机器人双向私聊与验签交互卡片**：复用 `features/channels/`（`channel_kind = 'feishu_bot'`）与既有 `feishu_bot_connections` 接入事件订阅或长连接私聊对话；交互卡片按钮回调（`card.action.trigger`）走独立验签入口，校验事件签名、绑定身份、`approval_kind`、`approval_id`、`presentation_hash`、`seen_content` 完整绑定与 `idempotency_key` 后直连同一批准确认单事务，不经自然语言解析。卡片必须完整呈现冻结 `seen_content`，禁止用缩略摘要替代完整所见核对，超限时强制降级为仅发 Web 详情深链。
- **其他外推通道**：企业微信、Telegram、邮件通知或移动推送均须实现统一 `ChannelAdapter` 并通过 §2 全部 5 项合同与 D10 口径校验，不得在业务模块中复制投递表。

## 7. 安全与验证要点

- **密钥与脱敏**：`bot_token`、`context_token`、待处理入站密文与凭据密文仅加密落库并接入统一轮换，绝不进入应用日志、审计详情或前端公开投影。
- **验收门禁**：覆盖 D1（`depcruise` 零跨模块私导入、零 `features -> agent`、零循环）、D8（入站两事务崩溃恢复与超 24h 幂等、解绑竞争、Web+IM 混合限流、与 `freezeRunWechat` 归并单发、分类型审批通知与发前撤权复核、命令合同）、D9/A3（取消后本地与外部调用均为 0、许可前及发前超 15 分钟零外发且绝不回退 `pending`、发后崩溃恢复转 `unknown` 且最多 1 次调用）、D10（`scan-copy-claims.mjs` 全绿）及真实微信接收端闭环取证。

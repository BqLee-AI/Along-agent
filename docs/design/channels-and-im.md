# 统一外推通道与 IM 双向触达

本设计定义 `apps/api/src/features/channels/` 的平台级通道所有权、存量 4 套微信投递单写者切流、提醒可选外推栅栏与显式授权的微信 iLink 本人私聊双向闭环，正式承接 [待决事项与重开条件](../prd/04-acceptance-open-questions.md) 中“对外推送”的 5 项门槛。行为验收契约见 [`add-unified-channels-and-im-gateway`](../../openspec/changes/add-unified-channels-and-im-gateway/proposal.md)。

## 1. 设计结论与所有权边界

- **唯一通道事实源**：`features/channels/` 持有全部外部通道的绑定代次、配对状态、业务外推偏好、显式双向入站授权、出站投递账本、入站游标与可恢复入站消息账本。PostgreSQL 是唯一持久化与租约/游标载体，不引入 Redis、Kafka 等外部队列。
- **平台能力归位与严守单体依赖门禁（D1）**：通用凭据密钥装载与轮换编解码归属 `apps/api/src/platform/crypto/`（`channels` 不再依赖 `model-providers/public.ts#credentialKey`）；完整生效的 `conversations:messages` 限流策略（含 `API_RATE_LIMIT_ENABLED` 与 `API_RATE_LIMIT_MULTIPLIER`）及接受既有 `PoolClient` 的原子扣额原语归属 `apps/api/src/platform/rate-limit/`。跨模块仅经 `channels/public.ts` 协作；`features/channels/` 不导入 `apps/api/src/agent/`，也不直读其他业务私有表；`apps/api/src/worker/` 负责编排并注入 `agent/run/public.ts`、`tasks/public.ts`、`approvals/public.ts` 与所有者外部披露投影回调。
- **阶段边界与克制收敛**：Phase 1 按 4 个独立增量交付（① 统一绑定与发送原语 → ② 逐业务单写者切流 4 套存量微信投递并退出双写 → ③ 提醒可选外推与类型化审批通知 → ④ 显式开启的微信双向入站与真实接收端证据）。Phase 1 不建插件注册中心、不建独立 IM Gateway 服务、不为腾讯 iLink 不支持的 `client_id` 回执反查建设空转恢复调度。Phase 2 沿同一 5 项合同接入飞书机器人双向私聊、服务端验签交互卡片审批回调及其他推送通道。

## 2. 统一外推通道 5 项合同

### 2.1 授权与不可复用绑定代次及显式双向入站授权

- `channel_bindings` 为每次激活的外部连接分配不可复用的 `binding_id`（UUID），记录 `owner_id`、`channel_kind`（`wechat_ilink | feishu_bot`）、`platform_user_id`、`credential_ciphertext`（由 `platform/crypto` 加密并接入统一密钥轮换）与 `revoked_at`。
- 声明复合候选键 `UNIQUE (owner_id, id)` 与 `UNIQUE (owner_id, channel_kind, id)`；活跃部分唯一索引同时约束 `(owner_id, channel_kind)` 与 `(channel_kind, platform_user_id)`（`WHERE revoked_at IS NULL`），确保一个账户在同一通道至多一条活跃绑定，且同一外部接收身份不能同时归属多个活跃账户。
- **通道绑定、业务外推偏好与双向入站授权三者分离**：
  - `channel_notification_preferences` 独立保存业务级开关（如提醒外推默认关闭，启用时显式绑定当前 `binding_id`）。换绑生成全新 `binding_id`，原未获许可的待发投递固定引用旧代次，绝不自动转投新绑定。
  - `channel_inbound_authorizations` 保存显式「双向入站启用」授权（绑定当前 `binding_id` 代次、本人非历史 `default_bot_id` 与活动会话）。存量单向 `news_wechat_bindings` 迁移后**保持单向外推**，不静默升级为双向执行入口；换绑生成新 `binding_id` 后**不继承**旧代次入站授权，须由本人经签名会话 + CSRF + Origin 重新显式开启。

### 2.2 撤销与取消优先栅栏

外推一次许可提交前的同一短事务必须全部核验通过，任一不满足即原子置 `skipped` 且**零外部网络调用**：

1. **账户有效**：通过 `identity/public.ts#isActiveOwner(..., { lock: 'share' })`。
2. **绑定代次未撤销**：对目标 `channel_bindings` 活跃行加 `FOR SHARE`，与解绑/换绑串行裁决。
3. **业务来源资格**：
   - 提醒外推经 `tasks/public.ts` 公共栅栏校验任务状态、版本、冻结时刻与 15 分钟窗口（见 §4），**账户后台暂停不替代提醒显式取消**（对齐 [调度与投递](08-scheduler-and-delivery.md) §7）。
   - 审批通知（`approval_notice`）经 `approvals/public.ts` 公共投影复核批准仍为 `pending` 未过期且底层来源权限/披露资格未撤销；**任何失权、撤权或批准失效无条件置 `skipped` 零发送**（不发替代提示）。
   - 新闻简报、Bot Run 结果、常事与主动事项等后台来源，同时受各自业务资格与 `oversight` 后台暂停（`isBackgroundOpportunitySkipped`）约束。

### 2.3 分类型确定性幂等键、出站 `client_id` 与能力边界

- 每条 `channel_deliveries` 按业务事实类型绑定全局唯一 `idempotency_key`：
  - 提醒外推：`reminder:<task_id>:<fire_at_utc>:<channel_kind>`
  - 每日新闻：`news:<edition_id>:<channel_kind>`
  - 非 IM 发起的 Bot Run 结果：`bot_run:<run_id>:<channel_kind>`
  - 常事：`standing:<run_id>:<channel_kind>`
  - 主动事项：`proactive:<matter_id>:<revision>:<channel_kind>`
  - 审批待确认摘要通知：`approval_notice:<approval_kind>:<approval_id>:<channel_kind>`（`approval_kind` ∈ `reminder | document | external_action`）
  - IM Run 终态回发：`im_run_reply:<run_id>:<channel_kind>`
  - IM 轻量命令或即时提示回复：`im_cmd_reply:<inbound_message_id>:<channel_kind>`
- 通道发送使用由持久 `delivery_id` 派生的确定性 `client_id`（`along-dlv-${delivery_id}`），取代随机 UUID，持久化留证以支持上游去重与排障。
- 腾讯 iLink 当前不支持按 `client_id` 反查回执，进入 `unknown` 后直接保持 `unknown`，不建设空转反查调度，禁止以重发试探结果；仅当后续通道确实支持只读查重时再提供定向核对实现。

### 2.4 短事务一次许可、发前截止复查、失败与 `unknown` 边界及 D10 口径

- Worker 在短事务内通过 CAS 将 `channel_deliveries` 从 `pending` 更新为 `sending`（写 `permitted_at`），COMMIT 并释放锁后再发起外部 HTTP 调用，绝不持数据库锁跨外部网络 I/O。
- **发前截止时间二次复查**：对带 `expires_at`（如提醒 15 分钟窗口）的投递，在提交 `sending` 之后、真正发起 HTTP 发送前再次复查当前时刻是否已超 `expires_at`；若此时已超窗，直接中止出站（外部调用为 0）并收敛为终态 `skipped`（`failure_code = 'past_fire_window_after_permit'`），绝不回退 `pending`。
- 明确 4xx 或上游返回非零业务码（可证明未受理）记为 `failed`；仅对可证明上游未受理且仍在有效期内的明确瞬时拒收（如无消息 ID 的 429 限流）允许有限退避，退避重发前仍须重新通过全量栅栏与发前截止复查；一旦进入 `accepted` 或 `unknown` 即绝对停发。
- 408、5xx、超时、断连、响应无法解析、缺失有效成功码/消息 ID，以及 `sending` 滞留超过 5 分钟的崩溃恢复巡检，一律收敛为 `unknown` 且**绝不自动重发**。
- 面向用户的任务详情、行迹与状态投影严格区分「待发送」「发送中」「通道已受理」「发送失败」「投递结果未知」「已跳过」；`accepted` 只表示通道接口确认受理，不声称手机实收或用户已读。

### 2.5 真实接收端证据门槛

新增通道或上线外推闭环前，必须附带真实接收端账号的端到端证据（真实配对、显式开启双向入站、双向消息、关页外推实收、解绑阻断、换绑不继承入站、取消零触发与断网 `unknown` 重启零重发），不以 mock 单测替代真实验收。

## 3. 存储表、复合租户外键、单写者切流与披露投影

- **表与复合租户外键**：新增前向迁移（不触碰已合并迁移），全部新表启用 owner 级 PG RLS。`channel_bindings` 持 `UNIQUE (owner_id, id)` 与 `UNIQUE (owner_id, channel_kind, id)`；全部子表（`channel_notification_preferences`、`channel_deliveries`、`channel_inbound_authorizations`、`channel_inbound_cursors`、`channel_inbound_messages`）均配置 `FOREIGN KEY (owner_id, channel_kind, binding_id) REFERENCES channel_bindings(owner_id, channel_kind, id)`。`/api/v1/channels/wechat` 接口路径与签名会话/CSRF/Origin 门禁保持向后兼容。
- **4 套存量微信投递逐业务单写者切流与退出双写**：
  - 迁移事务将存量 `news_wechat_bindings` 按原 `id` 无损回填至 `channel_bindings`（不开启入站授权），过渡期由 `channels` 同步维护兼容镜像行；
  - 按 `news-briefings` → `run-result-wechat` → `standing-tasks` → `proactive-service` 顺序逐业务切换：停用该业务旧 `pending` 扫描器后，将存量 `pending` 移交 `channel_deliveries` 由统一 Worker 独占消费；存量 `sending` 仅由原路径收尾或收敛 `unknown`，绝不重入队；既成 `accepted`/`failed`/`unknown`/`skipped` 保留原只读事实绝不重发；
  - 4 个业务全部切流完成且旧表无活跃 `pending`/`sending` 行、升级回归全绿后，移除旧扫描器并退出 `news_wechat_bindings` 兼容双写（旧表保留只读以保历史外键完整性）。
- **所有者提供外部披露投影与 IM/Bot-Result 单条逻辑投递归并**：外部回复文本由 `agent` / 数据所有者提供的受控外部投递投影生成，`channels` 不维护工具名黑名单。当微信 iLink 入站接纳的 Run 同时匹配“查完发我微信”等当次委托子句时，`bot_run_wechat_deliveries` 关联同一条 `im_run_reply:<run_id>:wechat_ilink` 逻辑投递记录（消除双记录双发），其外发严格遵循 §2.4 单次受理语义，同时保持 `wechat-v1` 投递状态投影完整。

## 4. 提醒可选外推与取消优先栅栏

- **本地 `inapp` 独立不阻塞**：[调度与投递](08-scheduler-and-delivery.md) 的本地 `inapp` 独立接收与 `tasks` 的 `fired` 状态机完全不变；外部通道故障、限流或未绑定绝不影响站内通知与 `fired` 结账。
- **在 `fired` 事务入队，消除在途取消竞态**：`reconcileReceivedSend` 提交 `task → fired`（`state_version = V + 1`）的同一本地事务中，若本人已开启提醒外推且持有活跃绑定，经 `channels/public.ts` 插入 `pending` 态 `channel_deliveries`（冻结 `task_id`、`fire_at_utc`、`expected_state_version = V + 1`、`binding_id`、`expires_at = fire_at_utc + 15min` 与冻结通知文案）。一旦 `fired` 提交，后续取消必返回 `409`；若取消先于 `fired` 提交，则零入队、零外推。
- **许可前 `FOR NO KEY UPDATE` 二次栅栏 + 发前超窗复查**：通道 Worker 将提醒投递从 `pending` CAS 为 `sending` 前，调用 `tasks/public.ts` 公共栅栏函数以 `FOR NO KEY UPDATE` 锁目标任务行，复验 `state === 'fired'`（绝非 `cancel_pending/cancelled/missed`）、`state_version` 与冻结 `fire_at_utc` 一致且未超过 `fire_at_utc + 15min`，同时复验账户有效、偏好仍开启、绑定代次未撤销；任一不通过即置 `skipped`。许可提交后、实际 HTTP 发送前再次复查 `fire_at_utc + 15min`，已超窗则零 HTTP 出站并收尾终态 `skipped`（`past_fire_window_after_permit`），绝不回退 `pending`。回执阶段防御性复查见取消态按 D9 记录 `security_events.cancel_breach`。
- **自动覆盖重复提醒实例**：通用重复提醒（#400）按单实例滚动物化写入 `tasks` 表，复用同一套 `tasks → outbox → notifications → fired` 状态机与取消事务，无需特例分支即可自动覆盖。

## 5. 显式授权的微信 iLink 双向入站、原子限流与跨通道锁序

### 5.1 两阶段可恢复状态机、单事务原子限流与公共事务回调

- **阶段 1（租约拉取与入站落库，Tx1）**：`worker` 仅扫描同时存在活跃 `channel_bindings` 与显式启用 `channel_inbound_authorizations` 的绑定，领取 `channel_inbound_cursors` 租约后调用 `/ilink/bot/getupdates`。返回后单事务推进 `get_updates_buf`、复验绑定代次、入站启用状态与本人私聊身份（`message_type === 1`、`group_id` 为空、`from_user_id === active_binding.platform_user_id`、账户活跃）、按原 `binding_id` 加密刷新 `context_token`，并按 `UNIQUE(channel_kind, binding_id, external_message_id)` 落库 `received`（含 `payload_ciphertext` 与 15 分钟 `admit_deadline_at`）。群聊、陌生人、未启用入站或已撤销代次静默丢弃并写入脱敏安全审计；遇 `-14` 标记绑定需重连并停止无效轮询。
- **阶段 2a（单事务原子限流扣额）**：对首次处理的普通入站文本，Worker 在**单一短事务**内锁定 `channel_inbound_messages FOR UPDATE` → 确认 `rate_limit_charged_at IS NULL` → 复用从 `http/access.ts` 抽出的 `conversations:messages` 完整生效限流策略（含 `API_RATE_LIMIT_ENABLED` 与 `API_RATE_LIMIT_MULTIPLIER`）→ 在同一 `PoolClient` 调用 `consumeApiRateLimitWithClient(client, ...)` 并同事务写入 `rate_limit_charged_at`（或命中 429 时同事务置 `rejected` 并入队 `im_cmd_reply`），彻底消除崩溃或重复消息导致的重复扣额。
- **阶段 2b（`startConversationRun` 与 `cancelConversationRun` 公共事务回调）**：
  - `admit-message.ts#startConversationRun` 在其 `withRunTransaction` 既有锁内通过类型化 `channelSource` 回调复验 `lockActiveInboundAuthorization` 与 Bot 范围，并在**正常创建、幂等重放、唯一冲突恢复三分支**下均同事务调用 `channels/public.ts#markInboundMessageAdmitted` 原子写回 `admitted_run_id` 与清空 `payload_ciphertext`（跨 24h 绝不误判 `expired` 或丢失终态回发）；
  - `run-actions.ts#cancelConversationRun`（`/stop`）在其 `withLatest` 锁内经同类回调原子复验 `lockActiveInboundAuthorization` 并写回 `handled` 与入队 `im_cmd_reply`（不跨三事务、不让 `channels` 直改 Run 表）；`/new`、`/bot` 同理。
  - 解绑或关闭入站先于提交则阻断置 `rejected`（零 Run、零命令副作用）；若 Run 接纳已先提交，原 Run 留存但外发在出站栅栏置 `skipped`。

### 5.2 显式跨通道锁序

全系统明确区分 `model-providers#lockOwner`（运行/后台账户锁）与通道绑定写锁（`channel-binding:<owner_id>` / 兼容过渡期 `news-wechat:<owner_id>`），强制执行全局无环偏序：

1. **业务聚合锁**：`tasks (FOR NO KEY UPDATE) → outbox`，或 `model-providers#lockOwner → personal_bots / conversations / agent_runs`；
2. **通道队列行锁**：`channel_deliveries (FOR UPDATE SKIP LOCKED)` 或 `channel_inbound_messages (FOR UPDATE)`；
3. **通道绑定/入站授权叶子锁**：`channel-binding:<owner_id>`（仅绑定/解绑/配对/开关写事务持排他锁）→ `channel_bindings` → `channel_inbound_authorizations`。

严禁持有通道绑定排他写锁反向进入需要模型 owner、Run、Bot 或任务锁的业务操作；业务与投递事务仅在持前序锁后对叶子表取 `FOR SHARE` 串行裁决解绑。

### 5.3 类型化审批深链与红线（安全内核第 1 条）

- 微信纯文本回复（含“确认”“同意”“好/行”“确认 A-XXXX”）严禁消费任何 `pending` 批准。
- 待确认批准通知以 `approval_notice:<approval_kind>:<approval_id>:<channel_kind>` 入队，摘要由 `approvals/public.ts` 生成并在出站许可前复核批准仍 `pending` 未过期且来源权限未撤权（失权无条件置 `skipped` 零发送），按类型发送精确 Web 深链：
  - `reminder` → `/approvals/{id}`
  - `document` → `/document-approvals/{id}`
  - `external_action`（#400）→ `/external-action-approvals/{id}`

## 6. Phase 2 预留边界

- **飞书机器人双向私聊与验签交互卡片**：复用 `features/channels/`（`channel_kind = 'feishu_bot'`）与既有 `feishu_bot_connections` 接入事件订阅或长连接私聊对话；交互卡片按钮回调（`card.action.trigger`）走独立验签入口，校验事件签名、绑定身份、`approval_kind`、`approval_id`、`presentation_hash`、`seen_content` 完整绑定与 `idempotency_key` 后直连同一批准确认单事务，不经自然语言解析。卡片必须完整呈现冻结 `seen_content`，禁止用缩略摘要替代完整所见核对，超限时强制降级为仅发 Web 详情深链。
- **其他外推通道**：企业微信、Telegram、邮件通知或移动推送均须实现统一发送合同并通过 §2 全部 5 项合同与 D10 口径校验，不得在业务模块中复制投递表。

## 7. 安全与验证要点

- **密钥与脱敏**：`bot_token`、`context_token`、待处理入站密文与凭据密文由 `platform/crypto` 加密落库并接入统一轮换，绝不进入应用日志、审计详情或前端公开投影。
- **验收门禁**：覆盖 D1（`depcruise` 零私有导入、零 `features -> agent`、零 `channels -> model-providers` 密钥耦合、零循环）、D8（存量单向不升级、换绑不继承入站、4 套投递单写者切流五态、三分支同事务回写与跨 24h 闭环、单事务原子限流、`/stop` 与解绑竞争零死锁、与 `freezeRunWechat` 归并单条逻辑投递、审批通知发前失权零发送）、D9/A3（取消后本地与外部调用均为 0、许可前及发前超 15 分钟零外发且绝不回退 `pending`、发后崩溃恢复转 `unknown` 且最多 1 次调用）、D10（`scan-copy-claims.mjs` 全绿）及真实微信接收端闭环取证。

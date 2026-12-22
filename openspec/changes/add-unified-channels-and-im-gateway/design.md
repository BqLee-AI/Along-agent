# 设计方案：统一外推通道与 IM 双向触达闭环（#401）

## 0. 结论与阶段边界

本方案新增平台级业务模块 `apps/api/src/features/channels/`，以 PostgreSQL 为唯一事实源与租约/游标载体，收敛 4 套重复的单向微信投递，为提醒（含 #400 重复提醒物化实例）提供不阻塞本地接收的可选外推，并在**本人显式开启双向入站授权**的前提下于 `worker` 层打通首期微信 iLink 本人私聊双向闭环。

阶段与工程收敛边界明确如下：

- **现在实现（Phase 1，按 4 个独立可验收增量交付）**：
  1. 统一通道绑定、平台密钥归属（`platform/crypto`）与确定性发送原语；
  2. 逐业务单写者切流存量 4 套微信投递（新闻 → Bot 结果 → 常事 → 主动服务）并退出兼容双写；
  3. 提醒可选外推（含 `FOR NO KEY UPDATE` 与发前 15min 复查）与类型化审批通知；
  4. 显式开启的微信 iLink 双向入站（可恢复状态机、单事务原子限流、接纳与 `/stop` 公共事务回调及跨通道锁序）与真实接收端取证。
- **明确收缩（Phase 1 不做空泛框架）**：不建通道插件注册中心或动态加载体系；不建独立 IM Gateway 服务；不为腾讯 iLink 协议本身不支持的 `client_id` 回执查询建设空转恢复调度器（`unknown` 直接保持 `unknown`）。
- **现在保留边界（Phase 2）**：`channel_kind` 与轻量 `ChannelAdapter` 类型边界预留 `feishu_bot` 双向私聊与服务端验签交互卡片审批（`card.action.trigger` 直连确认门事务且须完整展示并绑定 `seen_content + presentation_hash`），以及按同一 5 项合同接入更多外推通道。
- **等待证据（Deferred）**：多媒体附件双向处理、群聊多用户协作、以及达到 `docs/design/02-modular-monolith-and-split-triggers.md` §3 触发条件才评估的独立网关进程拆分。

## 1. 现状与根因（Observed）

核对当前主干代码与迁移可得以下事实：

1. **提醒仅限站内本地接收**：`apps/api/src/features/tasks/scheduler/send.ts`（L132）只调用本地 `deliverInApp`；`tasks` 调度状态机不依赖外部网络，靠独立 receive pool 落库 `notifications` 后经 `reconcileReceivedSend` 提交 `fired`。
2. **微信投递存在四套重复状态机**：`news-briefings/worker.ts`、`run-result-wechat/public.ts`、`standing-tasks/delivery.ts`、`proactive-service/delivery.ts` 各自维护一套 `pending → sending → accepted/failed/unknown/skipped` 与 5 分钟超时转 `unknown` 的巡检 SQL，并共享归属于 `news-briefings` 的 `news_wechat_bindings`（`0043_daily_news.sql`）。
3. **凭据密钥归属倒挂与随机 `client_id`**：`platform/crypto/` 已持有 `activeCredentialKey` / `sealEnvelope` / `openEnvelope` / `rotation.ts`，但 `wechat-provider.ts` 仍从 `features/model-providers/public.ts` 导入 `credentialKey`；`wechat-provider.ts`（L237）在调用 `/ilink/bot/sendmessage` 时使用 `client_id: along-${randomUUID()}`，无法与持久投递建立稳定映射。
4. **入站拉取、限流与 Run 事务边界**：
   - `wechat-provider.ts`（L132–161）的 `/ilink/bot/getupdates` 仅用于 8 分钟配对激活期；存量微信绑定仅被用户授权用于单向接收，**并未授权**双向执行入口；
   - `http/access.ts`（L56–69）读取 `API_RATE_LIMIT_ENABLED` 与 `API_RATE_LIMIT_MULTIPLIER` 并调用 `consumeApiRateLimit`（其内部自开独立 `withSystemClient`，而底层 `platform/rate-limit/fixed-window.ts#chargeFixedWindow` 原生接收 `PoolClient`）；Worker 直接调用 `startConversationRun` 会绕过 HTTP 层 `conversations:messages` 限流，且若先独立扣额再另开事务写扣额标记，崩溃仍会重复扣额；
   - `agent/run/admit-message.ts` 非扩展入口仅校验 `isActiveOwner`（L175–180）而不校验通道绑定代次，且包含正常创建、幂等重放、唯一冲突恢复三条路径；`agent/run/run-actions.ts#cancelConversationRun`（L247）内部自开 `withLatest` 不接收外部 `PoolClient`；
   - `news-briefings/wechat-bindings.ts`（L32）使用 `news-wechat:<owner>` 事务咨询锁，而 `admit-message` / `oversight` / 后台投递使用 `model-providers/run-binding.ts#lockOwner` 咨询锁，两者是不同锁域，必须定义严格的全局锁序避免死锁。
5. **模块边界门禁约束**：`.dependency-cruiser.cjs` 自动扫描 `apps/api/src/features/*` 强制跨模块只能走 `public.ts`，同时 `feature-no-agent-implementation`（L129–137）禁止 `features/` 直接导入 `agent/`，但允许 `agent/` 导入 `features/*/public.ts`。

## 2. 统一外推通道合同：响应 PRD 5 项重开条件（Proposed）

本节定义 `docs/prd/04-acceptance-open-questions.md` 中“对外推送”重开必须满足的 5 项平台级不变量：

### 2.1 授权与不可复用绑定代次（Binding & Generation）及显式双向入站授权

- 每条通道绑定对应 `channel_bindings` 中的唯一不可复用代次 `id`（`binding_id`），绑定 `owner_id`、`channel_kind`（`wechat_ilink | feishu_bot`）、`platform_user_id`、`credential_ciphertext`（直接使用 `platform/crypto` 通用密钥装载与 `rotateCredentialTable` 轮换，不再依赖 `model-providers/public.ts#credentialKey`）与 `revoked_at`。
- 部分唯一索引保证：同一 `(owner_id, channel_kind)` 至多一条活跃绑定（`revoked_at IS NULL`）；同一 `(channel_kind, platform_user_id)` 至多一条活跃绑定，防止两个 Along 账户绑定同一外部接收身份。
- **通道绑定与业务外推偏好分离**：拥有微信绑定不等于默认开启提醒外推、新闻订阅或主动事项外推。提醒外推由 `channel_notification_preferences` 独立授权；换绑产生新 `binding_id`，既有未获许可的待发投递固定引用旧代次，绝不自动转投新绑定。
- **存量单向绑定不静默升级为双向执行入口**：新增独立的「双向入站启用」授权事实（持久化于 `channel_inbound_routes` / `channel_inbound_authorizations`，包含显式 `inbound_enabled`、绑定当前 `binding_id` 代次、本人非历史 `default_bot_id` 与 `enabled_at`，并受复合外键 `(owner_id, channel_kind, binding_id)` 约束）。
  - 存量 `news_wechat_bindings` 迁移回填到 `channel_bindings` 后**保持单向外推**，不自动创建或开启双向入站授权，常驻入站轮询器不会拉取未显式开启入站的绑定；
  - 只有本人在 Web 设置页经签名会话 + CSRF + Origin 显式开启双向对话并选定默认 Bot 后，才对当前 `binding_id` 生效；
  - **换绑不继承旧入站授权**：解绑或重新扫码产生新 `binding_id` 后，旧代次入站授权失效，新绑定默认保持单向，须由本人重新显式开启。

### 2.2 撤销与取消优先栅栏（Revocation & Cancel-Wins Fencing）

在出站一次许可提交（`pending → sending`）前的同一短事务中，必须全部通过以下栅栏，任一不满足即原子置 `skipped` 且**零外部网络调用**：

1. **账户有效**：`identity/public.ts#isActiveOwner(client, ownerId, { lock: 'share' })` 为真。
2. **绑定代次未撤销**：对 `channel_bindings` 匹配 `(owner_id, channel_kind, id = delivery.binding_id, revoked_at IS NULL)` 加 `FOR SHARE`，与解绑/换绑写锁串行化。
3. **业务来源资格有效**：
   - **提醒外推**：经 `tasks/public.ts` 公共栅栏校验目标任务（见 §4），严守 `cancel_pending/cancelled` 零触发、版本一致及 15 分钟窗口，**不因账户后台暂停（`oversight`）替代显式提醒取消**（对齐 `docs/design/08-scheduler-and-delivery.md` §7）。
   - **审批通知（`approval_notice`）**：经 `approvals/public.ts` 公共投影复核该批准仍为 `pending`、未过期，且底层来源权限与披露资格（文档工作区登记或 #400 外部连接 `grant_revision`/来源授权）未撤销；**任何失权、撤权或批准非 `pending` 均无条件置 `skipped`、零发送**（不发送任何替代提示或摘要片段）。
   - **后台类来源（新闻简报、Bot Run 结果、常事、主动事项）**：除各自来源资格外，继续检查 `oversight/public.ts#isBackgroundOpportunitySkipped`，后台暂停拦截未获许可的投递并记 `skipped`。

### 2.3 按业务事实拆分的确定性幂等键、出站 `client_id` 与能力声明

- 每条 `channel_deliveries` 持有全局唯一业务 `idempotency_key`，按业务事实类型拆分，避免同 Run 多事件相互吞并并兼容无 IM 来源的后台审批：
  - 提醒外推：`reminder:<task_id>:<fire_at_utc>:<channel_kind>`
  - 每日新闻简报：`news:<edition_id>:<channel_kind>`
  - 非 IM 发起的 Bot Run 结果外发：`bot_run:<run_id>:<channel_kind>`
  - 常事外发：`standing:<run_id>:<channel_kind>`
  - 主动事项外发：`proactive:<matter_id>:<revision>:<channel_kind>`
  - 审批待确认摘要通知（覆盖 IM 发起与常事/后台发起的无 IM 来源批准）：`approval_notice:<approval_kind>:<approval_id>:<channel_kind>`（`approval_kind` ∈ `reminder | document | external_action`）
  - IM Run 终态回发：`im_run_reply:<run_id>:<channel_kind>`
  - IM 轻量命令或即时拒收/提示回复：`im_cmd_reply:<inbound_message_id>:<channel_kind>`
- 出站时由持久 `delivery_id` 确定性派生 `client_id = along-dlv-${delivery_id}`（替代 `wechat-provider.ts` L237 随机 UUID），并持久化到 `channel_deliveries.client_id`，支撑上游去重与问题排查。
- 通道适配器以静态常量声明能力边界（如 `supportsReceiptLookup: false` 于腾讯 iLink）。**Phase 1 不为不支持反查的通道建立空转恢复调度或巡检队列**：腾讯 iLink 进入 `unknown` 后直接保持 `unknown`，绝不通过重新发送试探上游结果；仅当 Phase 2 接入确实支持按幂等键只读查重的通道时，再为该通道提供定向核对实现。

### 2.4 一次发送许可、发前截止复查、失败与 `unknown` 边界及 D10 口径

```text
pending --[短事务 CAS + 全量栅栏]--> sending --[发前截止窗复查]--> (未超窗) --[事务外调用通道]--> accepted | failed | unknown
   |                                    |                                 |
   +--[栅栏不通过/解绑/取消/超窗]--> skipped  +--[5min 巡检超时/崩溃]--> unknown   +--[已超窗且未发 HTTP]--> skipped (failure_code=past_fire_window_after_permit，零出站、绝不回退 pending)
```

- **短事务一次许可**：仅 `pending → sending` 明确 COMMIT 成功的当前执行栈拥有唯一一次网络发送权；严禁持 PG 行锁跨越外部 HTTP 调用。
- **发前截止时间二次复查（D9 保护）**：对带 `expires_at`（如提醒 15 分钟窗口）的投递，在提交 `sending` 之后、真正发起 HTTP 请求写入套接字前的最后一刻，再复查当前时刻是否已超过 `expires_at`；若此时已超窗，**绝不发起外部 HTTP 请求**，直接收尾为终态 `skipped`（`failure_code = 'past_fire_window_after_permit'`），绝不回退为 `pending`。
- **失败与未知严格分离**：
  - 明确 4xx 或上游 JSON 返回非零 `ret`/`errcode`（可证明上游拒收）记 `failed`；仅对可证明上游未受理且仍在有效期内的明确瞬时拒收（如无消息 ID 的 429 限流）允许有限次数退避重试（重试前仍须重新通过全量栅栏与发前截止复查）；一旦进入 `accepted` 或 `unknown` 即绝对停发。
  - HTTP `408`、`5xx`、超时、断连、响应体解析失败、缺失有效成功码与 `message_id`，或 Worker 在 `sending` 后崩溃超过 5 分钟巡检阈值，均收敛为 `unknown` 且**绝不自动重发**。
- **D10 诚实口径天花板**：面向用户的任务详情、行迹、简报与 IM 提示严格区分「待发送」「发送中」「通道已受理」「发送失败」「投递结果未知」「已跳过」；`accepted` 仅表示上游接口确认受理，不声称手机实收或用户已读。

### 2.5 真实接收端证据门槛

新增或上线任一外部通道前，除单元与 PG16 故障注入测试外，必须提供基于真实接收端账号的串联验收证据（见 `tasks.md` 增量 4），覆盖：真实配对、显式开启双向入站、私聊指令闭环、关页后真实外推实收、解绑阻断、取消零触发与断网 `unknown` 零重发。

## 3. 模块所有权、复合租户外键、单写者切流与外部披露边界

### 3.1 模块职责、平台密钥归属与依赖方向（满足 D1）

- **通用密钥归属 `platform/crypto/`**：将通用凭据密钥装载与信封编解码（含 rollout 期 `MODEL_PROVIDER_ENCRYPTION_KEY` 回退与 `activeCredentialKey()` 主路径及 `credentialRotationCodec`）下沉至 `apps/api/src/platform/crypto/`；`features/channels/` 与 `features/model-providers/` 同级引用 `platform/crypto/`，消除 `channels` 对 `model-providers` 的非必要业务依赖。
- **统一限流策略与同事务扣额原语归属 `platform/rate-limit/`**：从 `http/access.ts` 抽出 `resolveEffectiveApiRateLimitPolicy`（完整读取并校验 `API_RATE_LIMIT_ENABLED`、`API_RATE_LIMIT_MULTIPLIER`、owner 维度与窗口），并在 `platform/rate-limit/api-rate-limit.ts` 暴露接受既有 `PoolClient` 的 `consumeApiRateLimitWithClient(client, ...)`（直接复用 `fixed-window.ts#chargeFixedWindow(client, ...)`），供 HTTP 与 IM 入站共用同一策略与计数表。
- **`apps/api/src/features/channels/`**：
  - `public.ts`：对外唯一窄入口，暴露绑定状态、显式入站授权读写、`lockActiveChannelBinding` / `lockActiveInboundAuthorization` 事务栅栏、统一投递入队与只读投影、入站游标与可恢复入站消息状态机、`markInboundMessageAdmitted` / `markInboundCommandHandled` 事务回写与凭据轮换（`rotateChannelCredentials`）。
  - `controller.ts`：向后兼容既有 `/api/v1/channels/wechat`（`GET`/`DELETE`/`POST /pair`/`POST /poll`/`POST /test`），新增本人提醒外推偏好与显式双向入站授权/默认 Bot 开关接口（沿用签名会话 + CSRF + Origin 门禁）。
  - `providers/wechat-ilink.ts`：封装 iLink 扫码、`getupdates`、确定性 `client_id` 的 `sendmessage` 与 `trustedOrigin` 域名白名单。Phase 1 不设动态插件注册中心，直接按 `channel_kind` 静态分派。
- **严格零越界**：`features/channels/` 不导入 `apps/api/src/agent/`，也不直读其他业务模块私有表；`apps/api/src/worker/` 负责编排并注入 `agent/run/public.ts`、`tasks/public.ts`、`approvals/public.ts` 与外推授权投影回调。

### 3.2 持久化表与复合租户外键（不修改已合并迁移）

新迁移按 `infra/migrations/` 顺序追加，所有新表启用 owner 级 PG RLS，并按租户隔离规范在父子关系强制复合候选键与复合外键：

- `channel_bindings`：`(id PK, owner_id, channel_kind, platform_user_id, credential_ciphertext, status, created_at, updated_at, revoked_at)`；声明复合候选键 **`UNIQUE (owner_id, id)`** 与 **`UNIQUE (owner_id, channel_kind, id)`**；活跃部分唯一索引 `(owner_id, channel_kind)` 与 `(channel_kind, platform_user_id)` WHERE `revoked_at IS NULL`。
- `channel_pairings`：`(owner_id, channel_kind) PK`，承载限时扫码/激活态加密上下文与轮询租约。
- `channel_notification_preferences`：`(owner_id, source_kind, channel_kind) PK`，含 `enabled`、`binding_id`、`revision`，复合外键 `FOREIGN KEY (owner_id, channel_kind, binding_id) REFERENCES channel_bindings(owner_id, channel_kind, id)`（启用时 `binding_id IS NOT NULL`）。
- `channel_deliveries`：`(id PK, owner_id, channel_kind, binding_id, source_kind, source_id, idempotency_key UNIQUE, client_id UNIQUE, status, payload_text, metadata_json, provider_receipt_id, failure_code, eligible_at, expires_at, permitted_at, created_at, updated_at)`；复合外键 `FOREIGN KEY (owner_id, channel_kind, binding_id) REFERENCES channel_bindings(owner_id, channel_kind, id)`；部分索引覆盖 `(status, eligible_at)` 与 `(status, permitted_at)`。
- `channel_inbound_authorizations`（含会话路由）：`(owner_id, channel_kind, binding_id) PK`，保存显式双向入站授权 `enabled`（默认仅用户显式开启才建行或置真）、`default_bot_id`、`active_conversation_id`、`enabled_at`、`revoked_at`；复合外键 `FOREIGN KEY (owner_id, channel_kind, binding_id) REFERENCES channel_bindings(owner_id, channel_kind, id)`，保证换绑产生新 `binding_id` 后旧授权绝不隐式延续。
- `channel_inbound_cursors`：`(binding_id PK, owner_id, channel_kind, cursor_token, lease_owner, lease_expires_at, backoff_until, last_error_code, updated_at)`；复合外键 `FOREIGN KEY (owner_id, channel_kind, binding_id) REFERENCES channel_bindings(owner_id, channel_kind, id)`。
- `channel_inbound_messages`：`(id PK, owner_id, channel_kind, binding_id, external_message_id, idempotency_key UNIQUE, message_kind, payload_ciphertext, status, failure_reason, rate_limit_charged_at, processing_lease_owner, processing_lease_expires_at, admit_deadline_at, route_conversation_id, admitted_run_id, reply_delivery_id, received_at, updated_at)`；复合外键 `FOREIGN KEY (owner_id, channel_kind, binding_id) REFERENCES channel_bindings(owner_id, channel_kind, id)`；唯一约束 `UNIQUE(channel_kind, binding_id, external_message_id)`。待处理文本以 `platform/crypto` 加密存于 `payload_ciphertext`（接入轮换），终结或接纳后立即清空。

### 3.3 存量 4 套微信投递的单写者切流与退出双写方案

为避免新旧 Worker 并发抢发、漏发或双发，存量 4 套单向微信投递（`news-briefings` → `run-result-wechat` → `standing-tasks` → `proactive-service`）按以下**逐业务单写者协议**分步切换：

1. **绑定兼容过渡（仅在切流完成前存在）**：迁移事务将存量 `news_wechat_bindings`（含已撤销行）按原 `id` 无损回填到 `channel_bindings(channel_kind = 'wechat_ilink')`（**不创建** `channel_inbound_authorizations`，维持单向）；切流过渡期内由 `channels` 绑定/解绑事务同步维护 `news_wechat_bindings` 镜像行，保证尚未切流的旧表外键连续。
2. **逐业务单写者切换四态处置**：每切流一个业务模块时，在同一次发布中停用该模块旧的 `pending` 微信投递扫描器，并由一次性切流迁移/启动交接将各状态按严格规则处置：
   - **`pending`**：移交领取权，按其冻结的 `binding_id` 与确定性业务 `idempotency_key` 写入 `channel_deliveries(status = 'pending')`，由统一 `channels` Worker 独占消费（新旧 Worker 绝不同时扫描同一 `pending` 集合）；
   - **`sending`**：**绝不重新入队**到 `channel_deliveries`，仅由原路径或 5 分钟超时巡检收尾为终态或收敛为 `unknown`；
   - **`accepted` / `failed` / `unknown` / `skipped`**：保留原历史表只读事实与对外状态投影，**绝不重发**；
   - 新产生投递直接走 `channels/public.ts` 写入 `channel_deliveries`，原领域 API 返回形状（含 `wechat-v1`）保持向后兼容投影。
3. **停用旧扫描器与退出双写的明确退出条件**：当 4 个业务模块全部完成单写者切流，且线上/升级库确认旧投递表已无活跃 `pending`/`sending` 行、全部集成与历史升级测试通过后，移除 4 处旧微信发送扫描器，并停止对 `news_wechat_bindings` 的兼容双写（旧表保留只读以维持历史外键完整性，不修改已合并迁移）。

### 3.4 外部回复披露授权投影与 IM/Bot-Result 逻辑投递归并

- **外部披露由数据/执行所有者授权，而非 `channels` 黑名单工具名**：`features/channels/` 不检查、也不维护任何工具名黑名单。外部回复文本由 `agent` / 数据所有者提供的受控外部投递投影生成（例如 `agent/execution/result/wechat-summary.ts` 演进为统一的 `ExternalReplyProjection`，`approvals/public.ts` 提供 `ExternalApprovalNoticeProjection`），在所有者侧完成私有内容隔离、来源筛选与脱敏裁决；`channels` 仅负责长度裁切保护、D10 口径校验与投递执行。
- **IM 自动回发与 `freezeRunWechat` 逻辑投递归并**：当某 Run 由微信 iLink 入站接纳（`authKind === 'channel_im'` 且 `channel_kind === 'wechat_ilink'`），即便用户文本同时包含“查完发我微信”等当次委托子句，`admit-message.ts` 也**不**另行入队独立的 `bot_run:<run_id>:wechat_ilink` 投递记录，而是让 `bot_run_wechat_deliveries`（供 `wechat-v1` 投影）关联该 Run 在统一通道中的**唯一 1 条逻辑终态投递**（规范键 `im_run_reply:<run_id>:wechat_ilink`）。由此消除两条投递记录导致的双发，同时 Web 端与 `wechat-v1` 客户端仍可读到一致的投递状态；该唯一投递严格遵循 §2.4 单次受理语义（仅对明确可证明未受理且无消息 ID 的 429 在有限次数/有效期内退避重试，一旦进入 `accepted` 或 `unknown` 即绝对停发）。

## 4. 提醒外推与取消优先栅栏（覆盖一次性提醒与 #400 重复提醒）

- **本地 `inapp` 独立不阻塞**：`tasks/scheduler/send.ts` 的本地 `inapp` 独立接收回执与 `fired` 状态机完全不变；外部通道不可用、未绑定或限流绝不阻塞本地通知与 `fired` 提交。
- **在 `fired` 事务入队，消除在途取消竞态**：`reconcileReceivedSend` 将 `task` 从 `scheduled (V)` 原子推进到 `fired (V + 1)` 的同一本地事务内，若本人已显式开启提醒外推且存在活跃绑定，经 `channels/public.ts#enqueueReminderDelivery` 写入 `channel_deliveries(status = 'pending')`（冻结 `expected_state_version = V + 1`、`fire_at_utc`、`expires_at = fire_at_utc + 15min`、`binding_id` 与冻结通知文案）。若取消先于 `fired` 提交，零入队、零外推；一旦 `fired` 提交，后续取消必返回 `409`，关闭在途取消竞态窗口。
- **许可前 `FOR NO KEY UPDATE` 二次栅栏 + 发前超窗复查**：通道 Worker 在 `pending → sending` 同一短事务内经 `tasks/public.ts` 以 `FOR NO KEY UPDATE` 锁目标 `tasks` 行，复验 `state === 'fired'`（非 `cancel_pending/cancelled/missed`）、版本与冻结 `fire_at_utc` 一致、未超 15 分钟窗口，同时复验账户有效、提醒外推偏好开启与 `binding_id` 未撤销（`FOR SHARE`）；任一失败置 `skipped`。提交 `sending` 释放锁后、实际发起 HTTP 发送前再次复查 `expires_at`，已超窗则零 HTTP 出站并收尾终态 `skipped`（`past_fire_window_after_permit`），绝不回退 `pending`。回执阶段防御性复查见取消态按 D9 写 `security_events.cancel_breach`。
- **与 #400 通用重复提醒对接**：#400 重复提醒滚动物化单实例写入现有 `tasks` 表，复用同一状态机与取消事务，本外推机制无需特例自动覆盖。

## 5. 显式授权的微信 iLink 双向入站、原子限流与跨通道锁序

### 5.1 两阶段可恢复状态机与入站显式授权复验

```text
getupdates 响应（仅扫描存在活跃 channel_inbound_authorizations 的绑定）
  --[Tx1: 游标推进 + 绑定/入站启用/私聊身份初验 + 去重落库]--> received (payload_ciphertext, admit_deadline_at = now + 15min)
  --[Tx2a: 单事务原子限流扣额（锁入站行 + rate_limit_charged_at IS NULL + chargeFixedWindow + 标记）]--> processing
  --[Tx2b: 接纳或 /stop 等命令（在目标事务既有锁内经类型化 IM 回调复验绑定+入站授权+Bot 并原子回写状态）]
      |--[轻量命令 / 非文本提示 / 限流 / 撤销拦截]--> handled | rejected | ignored (清空 payload_ciphertext)
      |--[startConversationRun（创建/重放/冲突恢复三分支均同事务回写）]--> admitted (admitted_run_id，清空 payload_ciphertext)
      |                                                                      |
      |                                                                      +--[Run 终结且入队 im_run_reply]--> replied
      +--[超过 admit_deadline_at 且从未接纳]--> expired (清空 payload_ciphertext)
```

1. **阶段 1（游标与入站落库，Tx1）**：Worker 仅扫描同时满足 `channel_bindings.revoked_at IS NULL`、`channel_inbound_authorizations.enabled = true AND revoked_at IS NULL` 且 owner 活跃的绑定，领取 `channel_inbound_cursors` 租约后调用 `/ilink/bot/getupdates`。返回后在单一 owner 事务内推进 `get_updates_buf`，核验 `message_type === 1`、`group_id` 为空、`from_user_id === binding.platform_user_id`、绑定未撤销且显式入站授权仍有效，加密刷新 `context_token` 并按 `UNIQUE(channel_kind, binding_id, external_message_id)` 落库 `received`。群聊、陌生人、未启用入站或已撤销代次静默丢弃并写入脱敏审计，不回复发件人；遇 `-14` 标记绑定需重连并停止轮询。
2. **阶段 2a（单事务原子限流扣额）**：对普通入站文本，Worker 开启**单一短事务**：锁定 `channel_inbound_messages FOR UPDATE` → 复验状态仍待处理且 `rate_limit_charged_at IS NULL` → 使用 `resolveEffectiveApiRateLimitPolicy` 读出 `conversations:messages` 当前生效策略（完整继承 `API_RATE_LIMIT_ENABLED`、`API_RATE_LIMIT_MULTIPLIER`、owner 维度与窗口）→ 若启用则在**同一 `PoolClient` 事务内**调用 `consumeApiRateLimitWithClient(client, ...)` →
   - 若放行：同事务写入 `rate_limit_charged_at = clock_timestamp()` 并提交；
   - 若命中 `429 RATE_LIMITED`：同事务提交固定窗口拒收计数并将入站消息置 `rejected(failure_reason = 'rate_limited')`、清空 `payload_ciphertext`、入队 `im_cmd_reply:<inbound_message_id>:<channel_kind>`。
     由于扣额与 `rate_limit_charged_at` 在同一数据库事务原子提交或回滚，崩溃恢复或重复消息**绝无重复扣额窗口**。
3. **阶段 2b（`startConversationRun` 与 `cancelConversationRun` 公共事务接口）**：
   - **`startConversationRun`（覆盖三分支）**：接收类型化可选 `channelSource` 回调（`channelKind`、`bindingId`、`inboundMessageId`），在其 `withRunTransaction` 既有锁内：
     1. 校验 `lockActiveInboundAuthorization(client, ownerId, channelKind, bindingId)`（对 `channel_bindings` 与 `channel_inbound_authorizations` 加 `FOR SHARE`）及目标会话/Bot 范围有效；
     2. 无论走**正常创建**、**幂等重放（`findIdempotency` 命中）**还是**唯一冲突恢复（`23505` 回放）**三条分支中的哪一条，都在提交前同事务调用 `channels/public.ts#markInboundMessageAdmitted(client, ownerId, inboundMessageId, runId)` 原子写回 `admitted_run_id`、`status = 'admitted'` 并清空 `payload_ciphertext`！由此彻底消灭双事务缺口，跨 24h 绝不误判 `expired` 或丢失终态回发。
   - **`cancelConversationRun`（`/stop` 命令）**：不让 `channels` 直接修改 `agent_runs`，也不拆成三事务；`run-actions.ts#cancelConversationRun` 接收同类类型化可选 `channelSource` 回调，在其 `withLatest` 锁定目标 Run 的同一事务内，先调用 `lockActiveInboundAuthorization(client, ownerId, channelKind, bindingId)` 校验绑定与入站授权仍有效，再执行取消逻辑并同事务调用 `channels/public.ts#markInboundCommandHandled(client, ownerId, inboundMessageId, ...)` 写回 `handled` 与入队 `im_cmd_reply`。
   - **其他轻量命令（`/new`、`/bot`）**：在各自 `conversations` / `bots` 公共用例与 `channel_inbound_authorizations` 更新的同一事务内遵循相同锁序并校验 `lockActiveInboundAuthorization`。
   - **解绑竞争语义**：若解绑或关闭入站授权先提交，未接纳消息或未执行命令在事务栅栏中被拦断置 `rejected`（零 Run、零 `/new`/`/bot`/`/stop` 副作用）；若 Run 接纳已先提交，原 Run 留存但外发回执在出站栅栏置 `skipped`。

### 5.2 显式跨通道锁序（防死锁不变量）

主干中 `model-providers/run-binding.ts#lockOwner`（账户级运行/后台协调锁）与通道绑定写锁（`channel-binding:<owner_id>` / 兼容过渡期 `news-wechat:<owner_id>` 咨询锁）是**两把独立锁**。全系统强制遵守如下偏序，禁止任何逆序加锁：

```text
层级 1（业务聚合锁，按各域既有顺序）：
  - 提醒域：tasks (FOR NO KEY UPDATE) -> outbox
  - 对话/运行/后台域：model-providers#lockOwner -> personal_bots / conversations / agent_runs
层级 2（投递与入站消息行锁）：
  - channel_deliveries (FOR UPDATE SKIP LOCKED) / channel_inbound_messages (FOR UPDATE)
层级 3（叶子锁 —— 通道绑定与入站授权）：
  - channel-binding:<owner_id> (仅绑定/解绑/配对写事务持排他锁) -> channel_bindings (FOR SHARE / FOR UPDATE) -> channel_inbound_authorizations (FOR SHARE / FOR UPDATE)
```

- **硬禁令**：任何持有通道绑定排他写锁（`channel-binding:<owner_id>` / `news-wechat:<owner_id>` 或 `channel_bindings FOR UPDATE`）的事务（如配对完成、解绑、换绑、开关入站授权），**严禁反向进入**需要 `model-providers#lockOwner`、`tasks`、`personal_bots`、`conversations` 或 `agent_runs` 锁的业务操作；
- 接纳、取消、后台暂停、外推许可等业务事务仅在层级 1→2 锁已取得后，再对层级 3 `channel_bindings` / `channel_inbound_authorizations` 取 `FOR SHARE` 串行裁决解绑，保证全局锁图严格无环。

### 5.3 类型化审批深链与红线（安全内核第 1 条）

- 微信纯文本回复（含“确认”“同意”“好/行”“确认 A-XXXX”）**绝不**触发任何 `pending` 批准的消费或外部写入。
- 统一按 `approval_kind` 区分三类独立批准及 Web 精确详情路径：
  - `reminder` → `/approvals/{id}`
  - `document` → `/document-approvals/{id}`
  - `external_action`（#400）→ `/external-action-approvals/{id}`
- 审批通知以 `approval_notice:<approval_kind>:<approval_id>:<channel_kind>` 入队，正文由 `approvals/public.ts` 公共投影生成；出站一次许可前复核批准仍 `pending` 未过期且底层来源权限/披露资格未撤销，**任一失效无条件置 `skipped`、零发送**。
- **Phase 2 飞书交互卡片边界**：`card.action.trigger` 回调须经服务端验签、绑定身份校验，并完整呈现与绑定冻结 `seen_content + presentation_hash` 与 `idempotency_key` 直连同一确认门事务；严禁以缩略摘要替代完整所见核对，超限时强制降级为仅发 Web 详情深链。

## 6. 取舍与替代方案

| 候选方案                                                                               | 覆盖能力                                                                          | 当前复杂度与风险                                                                    | 结论                             |
| -------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- | -------------------------------- |
| A. 在 `news-briefings` 内继续扩展提醒外推与入站轮询                                    | 短期少建一个目录                                                                  | `tasks` / `standing-tasks` / `proactive-service` 反向耦合新闻域，4 套状态机继续漂移 | 放弃                             |
| B. 新建 `features/channels/` 统一所有权 + 静态分派 + 逐业务单写者切流 + `worker/` 桥接 | 完整覆盖 PRD 5 项合同、显式双向授权、原子限流、单写者切流与跨通道锁序，无空泛框架 | 新增 1 个功能模块与 7 张表，按 4 个独立增量渐进交付并退出兼容双写                   | **推荐**                         |
| C. 独立 IM 网关微服务 + 插件注册中心 + Redis/Kafka 队列                                | 理论上可独立扩缩                                                                  | 违背 PG 唯一事实源约束，引入额外跨进程一致性与运维成本，当前无负载证据              | 推迟（达到 `design/02` §3 再评） |

## 7. 验证与安全验收

- **D1**：`bun run depcruise` 验证 `features/channels/` 公共入口隔离、`features/` 零导入 `agent/`、`channels` 直接引用 `platform/crypto` 与 `platform/rate-limit`、零循环依赖。
- **D8**：消费者合同测试覆盖：存量微信绑定迁移后默认不开启入站、换绑不继承入站授权；入站游标落库后接纳前强杀恢复及 `startConversationRun` 三分支（创建/重放/冲突恢复）同事务写回 `admitted_run_id` 与跨 24h 零丢失/零重复；`/stop` 与解绑并发竞争及全路径锁序压测无死锁；单事务原子限流（继承 `API_RATE_LIMIT_ENABLED`/`API_RATE_LIMIT_MULTIPLIER`）与扣额后崩溃零重复扣额；4 套存量投递逐业务单写者切流（`pending` 移交、`sending` 不重入队、终态不重发）；微信“查完发我微信”归并为单条逻辑投递；审批通知发前失权一律 `skipped` 零发送；纯文本确认消费批准数为 0。
- **D9 / A3**：提醒外推故障注入测试覆盖 `cancel_pending` 提交后本地与外部调用均为 0；许可前及许可后实际发前越过 15 分钟窗口均零出站、终结 `skipped` 且绝不回退 `pending`；已发出请求后强杀重启转 `unknown` 且最多 1 次调用；异常取消态写入 `security_events.cancel_breach`。
- **D10**：`scripts/scan-copy-claims.mjs` 全量通过，状态与模板严守“已记录 / 通道已受理 / 失败 / 结果未知 / 已跳过”。
- **真实接收端证据**：真实微信账号配对 → 显式开启双向入站并选定默认 Bot → 微信私聊创建提醒与普通问答 → 关页实收外推提醒 → 解绑阻断、换绑不继承入站、取消零触发、断网 `unknown` 重启零重发，串联记录于 PR Verification。

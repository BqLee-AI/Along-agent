# #401 任务清单：统一外推通道与 IM 双向触达闭环

设计真源见 [design.md](design.md) 与 [docs/design/channels-and-im.md](../../../docs/design/channels-and-im.md)。本方案按 4 个独立可评审、可单独验证交付的实施增量推进，勾选仅代表该块已完成验证。

## Stage 1：OpenSpec 与设计文档（本 PR）

- [x] S1.1 完成 `openspec/changes/add-unified-channels-and-im-gateway/`（`proposal.md`、`design.md`、`tasks.md` 及 `channels`、`scheduler-delivery`、`bot-result-wechat`、`news-briefings`、`conversations` 五份规范增量），完整覆盖 PRD“对外推送”5 项重开条件及架构审核全部收敛项。
- [x] S1.2 同步更新 `docs/prd/04-acceptance-open-questions.md`（仅收敛“对外推送”，不触碰“通用重复提醒”）、`docs/design/channels-and-im.md`、`docs/design/02-modular-monolith-and-split-triggers.md`、`docs/design/08-scheduler-and-delivery.md`、`docs/design/25-daily-news-briefing.md` 与 `docs/README.md`。
- [x] S1.3 通过 `openspec validate add-unified-channels-and-im-gateway --strict`、`bun scripts/check-docs-links.mjs` 与 `bun run format:check`。

## 增量 1：统一通道绑定、平台密钥归属与确定性发送原语

- [ ] 1.1 将通用凭据密钥装载与轮换编解码从 `features/model-providers` 下沉至 `apps/api/src/platform/crypto/`（保留 rollout 期 `MODEL_PROVIDER_ENCRYPTION_KEY` 回退与 `activeCredentialKey()` 主路径），并从 `http/access.ts` 抽出 `resolveEffectiveApiRateLimitPolicy` 与接收 `PoolClient` 的 `consumeApiRateLimitWithClient` 至 `platform/rate-limit/`。
- [ ] 1.2 新增前向迁移（不修改已合并迁移），建立 `channel_bindings`（含 `UNIQUE (owner_id, id)` 与 `UNIQUE (owner_id, channel_kind, id)` 复合候选键）、`channel_pairings`、`channel_notification_preferences`、`channel_deliveries`、`channel_inbound_authorizations`、`channel_inbound_cursors`、`channel_inbound_messages`（含加密 `payload_ciphertext`、`rate_limit_charged_at`、处理租约与 `admit_deadline_at`），全部子表配置复合租户外键 `(owner_id, channel_kind, binding_id)` 与 owner 级 RLS；无损回填存量 `news_wechat_bindings` 原 `id` 代次且**不开启**双向入站授权。
- [ ] 1.3 实现 `apps/api/src/features/channels/`（`public.ts`、`controller.ts`、`providers/wechat-ilink.ts`、`rotation.ts`），保持 `/api/v1/channels/wechat/*` 向后兼容、不建插件注册中心、不为 iLink 建空转回执查重调度；实现 `lockActiveChannelBinding` / `lockActiveInboundAuthorization`、确定性 `client_id`（`along-dlv-${delivery_id}`）、短事务一次许可、发前截止复查、5 分钟超时收敛 `unknown` 与 `rotateChannelCredentials`。
- [ ] 1.4 **增量 1 验收（D1/D3/D8/D10）**：验证 `bun run depcruise` 零私有导入与零 `channels -> model-providers` 密钥依赖；验证复合租户外键阻止跨 owner 或错 `channel_kind` 引用；验证一次许可崩溃转 `unknown` 零重发、存量绑定迁移后默认仅单向。

## 增量 2：逐业务单写者切流存量 4 套微信投递与退出双写

- [ ] 2.1 按 `news-briefings` → `run-result-wechat` → `standing-tasks` → `proactive-service` 顺序执行单写者切流：每个模块停用旧 `pending` 扫描器，将存量 `pending` 移交 `channel_deliveries`（冻结原 `binding_id` 与业务 `idempotency_key`），存量 `sending` 仅由原路径收尾或收敛 `unknown` 绝不重入队，终态行保留只读事实绝不重发；保留各模块原有前置授权检查与 `wechat-v1` 等响应格式兼容。
- [ ] 2.2 统一外部回复由 `agent` / 数据所有者产出受控外部投递投影（`channels` 不维护工具名黑名单），并实现 IM 接纳 Run 与 `freezeRunWechat` 归并为 1 条逻辑终态投递（`im_run_reply:<run_id>:wechat_ilink`，严格遵循单次受理与 429 有限退避语义）。
- [ ] 2.3 满足退出条件（4 模块全部切流、旧表无活跃 `pending`/`sending` 行、升级回归全绿）后，删除 4 处旧微信发送扫描器并退出 `news_wechat_bindings` 兼容双写（旧表保留只读）。
- [ ] 2.4 **增量 2 验收（D3/D8/D10）**：历史升级夹具验证 4 套存量投递在 `pending`/`sending`/`accepted`/`failed`/`unknown` 五态下的单写者切流零双发、零漏发、零重发历史终态；验证解绑/后台暂停先于许可拦截。

## 增量 3：提醒可选外推与类型化审批通知

- [ ] 3.1 在 `tasks/public.ts` 提供提醒外推公共栅栏函数（`FOR NO KEY UPDATE` 复验 `fired`、版本、冻结 `fire_at_utc`、15 分钟窗口与非 `cancel_pending/cancelled`，违例记录 `security_events.cancel_breach`），在 `reconcileReceivedSend` 提交 `fired` 同事务按偏好经 `channels/public.ts` 入队外推（不阻塞本地 `inapp` 接收），并在提交 `sending` 后、实际 HTTP 发送前复查 15 分钟截止窗（超窗零出站直接终结 `skipped`、绝不回退 `pending`）。
- [ ] 3.2 在 Web 设置、任务详情与行迹提供本人提醒外推开关与通道外推只读投影，与本地 `inapp` 通知分开呈现，严守 D10 文案口径。
- [ ] 3.3 实现类型化审批通知（`approval_notice:<approval_kind>:<approval_id>:<channel_kind>`）：摘要由 `approvals/public.ts` 公共投影生成，按类型输出 `/approvals/{id}`、`/document-approvals/{id}`、`/external-action-approvals/{id}` 深链，在出站一次许可前复核批准仍 `pending` 未过期且底层来源权限/披露资格未撤销（任一失效无条件置 `skipped` 零发送）。
- [ ] 3.4 **增量 3 验收（D9/D10/A3）**：提醒外推故障注入覆盖 `cancel_pending` 提交后本地与外部调用均为 0；许可前及许可后实际发前越过 15 分钟窗口零出站终结 `skipped`；已发后强杀转 `unknown` 且最多 1 次调用；异常取消态记 `security_events.cancel_breach`；审批通知发前失权一律 `skipped` 零发送；`scan-copy-claims.mjs` 通过；如 #400 已合入，同步覆盖重复提醒物化实例单次取消/停止零外推。

## 增量 4：显式开启的微信 iLink 双向入站、真实接收端证据与归档收口

- [ ] 4.1 实现显式「双向入站启用」设置（Web 签名会话 + CSRF + Origin 绑定当前 `binding_id` 与本人非历史默认 Bot；换绑不继承）及 `worker/` 常驻两阶段可恢复入站消费器（仅拉取已显式启用入站的活跃绑定；Tx1 推进游标、校验本人私聊并加密落库 `received`；Tx2a 单事务锁入站行 + `consumeApiRateLimitWithClient` + 写 `rate_limit_charged_at` 原子限流扣额）。
- [ ] 4.2 在 `admit-message.ts`（覆盖正常创建、幂等重放、唯一冲突恢复三分支）与 `run-actions.ts#cancelConversationRun`（`/stop`）的既有事务锁内接入类型化 `channelSource` 回调，严格遵守「业务聚合锁 → 投递/入站行锁 → 通道绑定/入站授权叶子锁」全局锁序，原子复验 `lockActiveInboundAuthorization` 并写回 `admitted_run_id` / `handled` 与清空入站密文；同步实现 `/new`、`/bot` 确定性命令、终态脱敏回发（`im_run_reply`）及严禁微信纯文本消费任何批准的红线。
- [ ] 4.3 **增量 4 安全与竞争验收（D8/A2/A3）**：
  - 验证存量绑定迁移后默认不开启入站、换绑后不继承入站授权；
  - 验证 Tx1 提交后接纳前强杀恢复、三分支同事务回写 `admitted_run_id` 与跨 24h 不误判 `expired`/不丢终态回发/不重复建 Run；
  - 验证单事务原子限流继承 `API_RATE_LIMIT_ENABLED`/`API_RATE_LIMIT_MULTIPLIER`、Web 与 IM 混合触发、扣额后崩溃与重复消息零重复扣额；
  - 验证解绑/关闭入站与待处理接纳、`/new`、`/bot`、`/stop` 并发竞争（解绑先赢零副作用，全路径跨通道锁序压测零死锁）；
  - 验证微信“查完发我微信”归并 1 条逻辑投递且 `wechat-v1` 完整；微信纯文本回复“确认 A-XXXX / 同意发送”消费批准数为 0。
- [ ] 4.4 **全量回归与 PRD 重开真实接收端证据（A1/A2/A3/D1–D10）**：通过 `bun run verify`、`bun run test:contracts`、`bun run test:integration`、`bun run test:scheduler`；使用真实微信账号完成 iLink 配对 → 显式开启双向入站并选定默认 Bot → 微信私聊创建提醒与普通问答并收到可读回复 → 关页实收外推提醒且站内行迹同步显示 → 实测解绑阻断、换绑不继承入站、取消提醒零触发、发送断网记 `unknown` 重启零重发，将完整时间窗、绑定代次、`delivery_id`/`client_id` 与回执串联附入 PR Verification。
- [ ] 4.5 **OpenSpec 归档收口**：全部 4 个增量实现、CI 门禁、独立代码评审与真实接收端证据齐全后，执行 `bunx --bun --no-install openspec archive add-unified-channels-and-im-gateway` 并在收口 PR 写 `Closes #401`。

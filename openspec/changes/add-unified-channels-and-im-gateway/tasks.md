# #401 任务清单：统一外推通道与 IM 双向触达闭环

设计真源见 [design.md](design.md) 与 [docs/design/channels-and-im.md](../../../docs/design/channels-and-im.md)。每块交付须独立可评审并附实际验证证据，勾选仅代表该块已完成验证。

## 1. Stage 1：OpenSpec 与设计文档（本 PR）

- [x] 1.1 完成 `openspec/changes/add-unified-channels-and-im-gateway/`（`proposal.md`、`design.md`、`tasks.md` 及 `channels`、`scheduler-delivery`、`bot-result-wechat`、`news-briefings`、`conversations` 五份规范增量），完整覆盖 PRD“对外推送”5 项重开条件及交叉评审 7 项安全/一致性约束。
- [x] 1.2 同步更新 `docs/prd/04-acceptance-open-questions.md`（仅收敛“对外推送”，不触碰“通用重复提醒”）、`docs/design/channels-and-im.md`、`docs/design/02-modular-monolith-and-split-triggers.md`、`docs/design/08-scheduler-and-delivery.md`、`docs/design/25-daily-news-briefing.md` 与 `docs/README.md`。
- [x] 1.3 通过 `openspec validate add-unified-channels-and-im-gateway --strict`、`bun scripts/check-docs-links.mjs` 与 `bun run format:check`。

## 2. Phase 1 实现块 A：统一 `channels` 底座与前向兼容迁移

- [ ] 2.1 新增前向迁移（不修改已合并迁移），建立 `channel_bindings`、`channel_pairings`、`channel_notification_preferences`、`channel_deliveries`、`channel_inbound_cursors`、`channel_inbound_messages`（含加密 `payload_ciphertext`、`rate_limit_charged_at`、处理租约与 `admit_deadline_at`）、`channel_conversation_routes` 及 owner 级 RLS 策略；无损回填既有 `news_wechat_bindings` 原 `id` 代次。
- [ ] 2.2 实现 `apps/api/src/features/channels/`（`public.ts`、`controller.ts`、`providers/wechat-ilink.ts`、`providers/types.ts`、`rotation.ts`），保持 `/api/v1/channels/wechat/*` 向后兼容，提供 `lockActiveChannelBinding` 事务锁、分类型确定性幂等键（`reminder` / `approval_notice` / `im_run_reply` / `im_cmd_reply` 等）、确定性 `client_id`（`along-dlv-${delivery_id}`）、`ChannelCapabilities` 核对钩子、短事务一次许可、发前截止复查与 5 分钟超时转 `unknown` 巡检。
- [ ] 2.3 接入密钥轮换（`rotateChannelCredentials`，覆盖绑定、配对与待处理入站密文）与脱敏安全审计，确保日志与审计不泄露 `bot_token`、`context_token`、密文或消息原文。

## 3. Phase 1 实现块 B：提醒可选外推与存量微信投递收口

- [ ] 3.1 在 `tasks/public.ts` 提供提醒外推公共栅栏函数（`FOR NO KEY UPDATE` 复验 `fired`、版本、冻结 `fire_at_utc`、15 分钟窗口与非 `cancel_pending/cancelled`，违例记录 `security_events.cancel_breach`），在 `reconcileReceivedSend` 提交 `fired` 同事务按偏好经 `channels/public.ts` 入队外推（不阻塞本地 `inapp` 接收），并在实际 HTTP 发送前复查 15 分钟截止窗（超窗终结 `skipped` 且零出站、绝不回退 `pending`）。
- [ ] 3.2 在 Web 设置与任务详情/行迹提供本人提醒外推开关与通道外推只读投影，与本地 `inapp` 通知分开呈现，严守 D10 文案口径。
- [ ] 3.3 将 `news-briefings`、`run-result-wechat`、`standing-tasks`、`proactive-service` 的单向微信发送与超时状态机收口至 `channels/public.ts`，保留各自前置授权校验与既有响应格式（含 `wechat-v1`），并实现 IM 接纳 Run 与 `freezeRunWechat` 归并为单条逻辑终态投递（严格遵守统一通道单次受理与 429 有限退避语义）。

## 4. Phase 1 实现块 C：微信 iLink 可恢复入站状态机与本人私聊双向闭环

- [ ] 4.1 在 `apps/api/src/worker/` 实现受 PG 租约保护的微信入站两阶段可恢复状态机（Tx1 游标推进与加密入站落库 → Tx2 处理租约接纳/命令执行，并在 `admit-message.ts` 接纳事务内原子回写 `admitted_run_id` 与清空密文 → 终态回发），仅接纳本人私聊，过滤并脱敏审计群聊/陌生人/已撤销代次，刷新加密 `context_token`，处理 `admit_deadline_at` 截止与超 24h 零丢失/零重复合同。
- [ ] 4.2 实现 `channel_conversation_routes` 路由与 `/new`、`/bot`、`/stop` 确定性命令，全路径（含 `admit-message.ts` 的 `channel_im` 分支）在提交事务内持 `lockActiveChannelBinding` 复验原 `binding_id` 未撤销；普通入站接纳复用 `conversations:messages` 当前生效账户限流策略（继承环境开关与倍率配置）并以 `rate_limit_charged_at` 保证崩溃恢复与重复消息不重复扣额，同时复用 `OWNER_CONCURRENT_RUN_LIMIT`、预算与澄清接续。
- [ ] 4.3 实现 Run 终结单次脱敏回发（`im_run_reply:<run_id>:<channel_kind>`）与类型化审批摘要通知（`approval_notice:<approval_kind>:<approval_id>:<channel_kind>`）：摘要由 `approvals/public.ts` 生成并在出站许可前复核来源权限/披露资格，按类型发 Web 深链（`/approvals/{id}`、`/document-approvals/{id}`、`/external-action-approvals/{id}`），严禁微信纯文本确认消费任何 `pending` 批准。

## 5. D 门变红测试、安全验证与真实接收端证据（验收与收口）

- [ ] 5.1 **D1 边界变红测试**：验证 `bun run depcruise` 阻断 `features/channels/` 私有导入、`features/` 导入 `agent/` 及循环依赖。
- [ ] 5.2 **D8 / A3 入站恢复、撤销与限流合同测试**：
  - 覆盖 Tx1（游标与去重落库）提交后、`startConversationRun` 调用前强杀，以及 `startConversationRun` 同事务回写 `admitted_run_id` 提交/回滚的恢复场景（零丢消息、不重复建 Run），并验证跨 24h 后已接纳记录既不重复接纳、也不误判 `expired` 或丢失终态回发；
  - 覆盖解绑与待处理消息接纳/轻量命令（`/new`、`/bot`、`/stop`）的并发竞争（解绑先提交则零 Run/零命令副作用，已接纳 Run 保留但外发被拦截）；
  - 覆盖 Web 与微信混合发送共享 `conversations:messages` 生效限流策略（含环境开关与倍率继承），并验证扣额后、接纳前强杀恢复及重复 `external_message_id` 不重复扣额；
  - 覆盖微信消息含“查完发我微信”时与 `freezeRunWechat` 归并仅生成 1 条逻辑终态投递、遵循单次受理语义（仅明确无消息 ID 的 429 有限退避，`unknown`/受理绝对停发）且 `wechat-v1` 状态完整；
  - 覆盖同 Run 多条批准通知、批准后终态回复及常事产生的无 IM 来源批准通知互不覆盖；验证批准通知发前来源撤权时跳过且不披露敏感摘要；验证微信纯文本回复“确认 A-XXXX / 同意发送”消费批准数为 0。
- [ ] 5.3 **D9 / A3 提醒外推故障注入测试**：覆盖 `cancel_pending` 提交后本地与外部调用均为 0；许可前超 15 分钟窗口零外推；`pending → sending` 许可提交后、实际 HTTP 发送前时钟越过 15 分钟窗口时直接终结 `skipped`（`past_fire_window_after_permit`）、零 HTTP 调用且绝不回退 `pending`；已发出请求后强杀重启转 `unknown` 且实际调用 <= 1；异常取消态写入 `security_events.cancel_breach`；如 #400 已合入，同步覆盖重复提醒物化实例单次取消/停止零外推。
- [ ] 5.4 **D10 口径扫描**：运行 `bun scripts/scan-copy-claims.mjs` 与全量 `bun run verify`、`bun run test:contracts`、`bun run test:integration`、`bun run test:scheduler`。
- [ ] 5.5 **PRD 重开真实接收端证据（A1/A2/A3）**：使用真实微信账号完成 iLink 配对 → 微信私聊创建提醒与普通问答并收到可读回复 → 关页状态下真实微信收到外推提醒且站内行迹同步显示 → 实测解绑阻断、取消提醒零触发、发送断网记 `unknown` 重启零重发，将时间窗、绑定代次、`delivery_id`/`client_id` 与回执串联附入 PR Verification。
- [ ] 5.6 **OpenSpec 归档收口**：全部 Phase 1 实现、CI 门禁、独立代码评审与真实接收端证据齐全后，执行 `bunx --bun --no-install openspec archive add-unified-channels-and-im-gateway` 并在收口 PR 写 `Closes #401`。

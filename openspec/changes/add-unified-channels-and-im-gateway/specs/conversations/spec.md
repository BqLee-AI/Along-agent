## ADDED Requirements

### Requirement: 显式授权的本人 IM 私聊双向对话接入与会话路由

系统 SHALL 仅允许在当前活跃微信 iLink `binding_id` 下已显式开启「双向入站启用」授权并绑定本人非历史默认 Bot 的账户通过私聊文本发起对话、创建或取消提醒及接续多轮任务（存量单向绑定迁移后不静默升级，换绑不继承）；入站文本经 `worker` 编排层以可恢复状态机与稳定 `Idempotency-Key` 接入统一 `delegation/1` 与 `server-owned` 生命周期执行，在单事务原子限流扣额（复用 `conversations:messages` 完整生效策略，含 `API_RATE_LIMIT_ENABLED` 与 `API_RATE_LIMIT_MULTIPLIER`，通过同事务持久扣额标记保证崩溃恢复与重复入站消息绝不重复扣额）后，经 `startConversationRun`（覆盖正常创建、幂等重放、唯一冲突恢复三分支）或 `cancelConversationRun`（`/stop`）的既有事务内类型化 IM 回调原子复验原 `binding_id`、入站启用状态与 Bot 范围并回写入站事实，完整复用并发上限（`OWNER_CONCURRENT_RUN_LIMIT`）、预算、工具网关与澄清接续。系统 SHALL 支持 `/new`、`/bot`、`/stop` 三个确定性会话控制命令，并在 Run 终结后由 `agent`/数据所有者产出受控外部回复投影经统一 `channels` 引擎按 `im_run_reply:<run_id>:<channel_kind>` 回发（与同绑定 `freezeRunWechat` 归并为 1 条逻辑终态投递并遵循通道单次受理语义）。高风险批准（含旧式提醒批准 `reminder`、精确文档批准 `document` 及 #400 外部写入批准 `external_action`）SHALL 严禁通过微信纯文本回复确认，仅允许经 `approvals` 公共投影在发前复核批准有效且来源未撤权（失权一律 `skipped` 零发送）后，按 `approval_notice:<approval_kind>:<approval_id>:<channel_kind>` 发送精简摘要与对应类型化 Web 深链（`/approvals/{id}`、`/document-approvals/{id}`、`/external-action-approvals/{id}`），引导回 Web 核对完整 `seen_content` 与 `presentation_hash` 后按钮确认。Phase 2 飞书交互卡片回调须经服务端验签并完整呈现与绑定冻结 `seen_content + presentation_hash` 直连同一确认门事务，禁止以缩略摘要替代完整所见核对。见 `docs/design/channels-and-im.md` §5 及 `docs/design/06-approvals-confirmation-gate.md` §4–§6、§11。

#### Scenario: 显式开启双向入站后的私聊对话与提醒闭环（A1/D8/D10）

- **WHEN** 本人在当前微信 `binding_id` 下显式开启双向入站授权并选定本人非历史 Bot，随后在微信私聊发送普通问答或明确提醒委托
- **THEN** 服务端在单事务原子限流与 `startConversationRun` 事务内复验绑定、入站启用与 Bot 范围后接纳并同事务写回 `admitted_run_id`，以 `delegation/1` + `server-owned` 执行；终结后经所有者授权的外部回复投影按 `im_run_reply` 回发可读结论与公开来源链接，不泄露工具日志、凭据或受限私有正文

#### Scenario: 轻量命令在公共事务锁内复验授权并切换会话、Bot 或停止运行（D8/D9）

- **WHEN** 本人在微信私聊发送 `/new`、`/bot`（或指定本人目标 Bot）或 `/stop`
- **THEN** 服务端在各自公共事务内复验原 `binding_id` 与入站启用状态未撤销后确定性处理（其中 `/stop` 在 `cancelConversationRun` 的 `withLatest` 事务内原子复验并登记入站已处理，不跨三事务、不让 `channels` 直改 Run 表），通过 `im_cmd_reply` 据实回发结果，不宣称回滚既成外部效果

#### Scenario: 微信纯文本严禁消费批准且仅发类型化 Web 深链（A2/D8/D9）

- **WHEN** 本人账号存在待确认的 `reminder`、`document` 或 #400 `external_action` 批准，且用户在微信私聊回复“确认”“同意发送”“好”或“确认 A-XXXX”
- **THEN** 服务端绝不消费任何 `pending` 批准或触发外部写入；待确认通知由 `approvals` 公共投影生成并在发前复核批准仍有效且来源未撤权（失权一律 `skipped` 零发送）后发送对应类型化深链（`/approvals/{id}`、`/document-approvals/{id}` 或 `/external-action-approvals/{id}`），必须回 Web 核对完整冻结材料后按钮确认

#### Scenario: 混合账户原子限流、在途保护与非文本消息边界（D8/D10）

- **WHEN** 本人同时从 Web 与微信高频发送消息触及 `conversations:messages` 生效限流策略（含环境开关与倍率）、单事务扣额后崩溃恢复、重复收到同一 `external_message_id`、当前会话存在在途 Run，或发送语音/图片/文件附件
- **THEN** Web 与微信共享同一生效账户限流策略，超限拒绝创建 Run 并提示限流；扣额后崩溃恢复与重复入站消息因单事务 `rate_limit_charged_at` 绝不重复扣额；在途消息不绕过原运行或并发限制；非文本附件不创建 Run 并明确告知当前仅支持文字消息

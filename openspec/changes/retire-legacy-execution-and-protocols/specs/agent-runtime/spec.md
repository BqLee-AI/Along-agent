## MODIFIED Requirements

### Requirement: 有界批准恢复与不可变上下文策略

系统 SHALL 使用冻结的 per-Run policy 与 `snapshot v4`（`compact-memory/1`）完整引用重建有界 `harness/v8` start；只恢复显式有效批准等待点，不扩大旧 Run 权限。已退役旧协议（`v6`/`v7`、`snapshot 1/2/3`、`pause/1`、`pause-memory/1` 或非委托 Run）的历史等待点恢复 SHALL 以类型化 `409 STATE_CONFLICT` 拒绝，不静默扩权。见 `docs/design/18-r2a-harness-context.md` §3、§6、§8 与 `docs/design/09-agent-runtime-and-checkpoint.md` §1、§6。

#### Scenario: 批准后大观察恢复（D6/D8）

- **WHEN** 用户在 `delegation/1` 新增影响文档批准后显式继续，原全量观察聚合超过 1MiB
- **THEN** 先核当前决议与权限，再用全部引用的有界 `v4` 视图启动唯一新 attempt，不先拼超限全文、不重跑 MCP；拒绝/未知与原 apply 身份仍不绕过

#### Scenario: 策略并发与退役协议等待点拒绝（D8/D9）

- **WHEN** 部署策略变化或发生并发恢复，或尝试恢复已退役旧协议（`v6`/`v7`、非 `compact-memory/1`、非 `delegation/1`）的历史等待点
- **THEN** 有效 `v8` 等待点的原冻结输入/预算/allowlist 不变且最多分配一次新 attempt；退役旧协议等待点返回类型化 `409 STATE_CONFLICT`，不启动新执行也不扩权

#### Scenario: 只读与取消（D1/D8/D9）

- **WHEN** GET/同入站键补读，或旧 attempt/取消后提交内部源查询、测量后的模型请求
- **THEN** 只读不创建策略或 attempt，不执行；旧或取消资格拒绝新读取/动作，不披露被撤权内容，不覆盖既成事实

### Requirement: profile与协议前向迁移不扩历史权限

系统 SHALL 统一所有新 Run（含聊天、提醒、资料、浏览器、一次性复查 `event-followup` 与空闲压缩 `start-idle-compact`）采用单一现役栈：`execution: 'harness'`、`authorization_revision: 'delegation/1'`、`execution_profile: 'compact-memory/1'`、`protocol: 'harness/v8'`、`snapshot_version: 4` 与 `SSE v2`。系统 SHALL 退役 `execution: 'business'`、非委托 `harness`、`propose_task`/`request_cancel_task` 工具、单数 `workspace_id` 消息入站、`harness/v6`/`v7`、`snapshot 1/2/3`、`pause/1`/`pause-memory/1`、旧 63+1 窗口与 `SSE v1`；已退役的旧入站参数返回 `400 VALIDATION_ERROR`，已退役的历史协议恢复返回 `409 STATE_CONFLICT`，不再保留双轨协议编解码，同时保持 `infra/migrations/` 零修改与 `db/legacy-history.ts` 对 `legacy_history_bots` 的只读保护。见 `docs/design/20-goal-scoped-delegation.md` §1、§9 与 `docs/design/09-agent-runtime-and-checkpoint.md` §1–§2、§8。

#### Scenario: 单一现役协议接纳与退役入口拒绝（D6/D8）

- **WHEN** 客户端向 `POST /api/v1/conversations/messages` 发送省略或显式 `execution: 'harness'`、`authorization_revision: 'delegation/1'` 的请求，或发送已退役的 `execution: 'business'`、非法 `authorization_revision` 或单数 `workspace_id`
- **THEN** 合法请求统一按 `harness` + `delegation/1` + `compact-memory/1` + `harness/v8` + `SSE v2` 接纳与执行；已退役参数被直接以 `400 VALIDATION_ERROR` 拒绝且不创建 Run 或副作用

#### Scenario: 一次性复查升级至单一 compact-memory/1 协议且保持消息隔离（D6/D8）

- **WHEN** `event-followup` 到期接单触发服务端复查 Run，且原会话在登记复查后新增了其他用户或助手消息
- **THEN** 复查 Run 以 `execution_profile: 'compact-memory/1'`、`harness/v8` 与 `SSE v2` 接纳，但其冻结 R3 上下文仅包含原约定 `inputMessageId`，不混入复查登记后的后续会话消息

#### Scenario: 退役协议恢复拒绝与旧 Bot 配置兼容（D6/D8）

- **WHEN** 对历史库中旧协议（`v6`/`v7`、非 `compact-memory/1`、非 `delegation/1`）的 Run 发起恢复/继续，或读取/执行配置中残留 `propose_task`/`request_cancel_task` 工具 ID 的既有个人 Bot
- **THEN** 旧协议恢复以类型化 `409 STATE_CONFLICT` 拒绝且零新副作用；既有个人 Bot 正常读取与运行，残留的已退役工具 ID 在白名单交集过滤时被忽略且绝不授予调用资格

### Requirement: 下线默认关闭的 R2-B 只读意图路由并保持既有执行路径、旧配置与 R3 记忆独立

新 Harness Run SHALL 不包含已退役的 R2-B 只读意图路由阶段（不挂载 `RoutingRuntime`、不构造 `routing_policy`、不派发 `route_probe`、不写入 `harness_routing_*` 检查点，也不依赖 `apps/embedding/` 或 `HARNESS_ROUTING_*`），直接沿统一 `delegation/1` + `harness/v8` 模型与工具网关路径执行。移除 R2-B 与 `apps/embedding/` SHALL 继续满足：① `infra/migrations/` 零修改；② 历史数据库中已存在的 `harness_routing_*` 检查点行在查询中继续被安全忽略；③ `scripts/local/config.mjs` 读取带原合法 `routing` 字段的旧 `config.json` 时接受并丢弃该退役字段；④ 完整保留 R3 短期记忆字面召回、编码器不可用降级与可选外部 `MEMORY_ENCODER_URL` 语义召回。见 `docs/design/01-tech-stack-and-repo-structure.md` §2–§3。

#### Scenario: 统一委托 Run 直通模型与工具路径且零路由写入

- **WHEN** 在未配置任何 R2-B 路由或内建编码服务的环境中发起新对话请求
- **THEN** Run 直接沿统一 `delegation/1` + `harness/v8` 模型与工具网关路径执行，零 `harness_routing_*` 写入，且模型调用前伪造答案拦截继续生效

#### Scenario: 含旧 routing 字段的本地配置兼容升级与 R3 记忆召回独立工作

- **WHEN** 对带有原合法 `routing` 字段的旧本地 `config.json` 执行读取或更新，或在无编码器/编码器不可用/外部 `MEMORY_ENCODER_URL` 环境下执行 R3 短期记忆召回
- **THEN** 旧本地配置正常通过校验并在写回时移除 `routing` 字段；R3 短期记忆字面召回、降级与外部语义召回均保持独立可用

### Requirement: 同进程运行态收敛与进程间传输帧外壳退场

生产 TypeScript Harness 循环与单次 attempt 可信执行会话 SHALL 收敛在 `apps/api/src/agent/runtime/`，完全通过强类型 `session.operations` 执行，不再包含跨进程 NDJSON 帧外壳（`HarnessRequestSchema`/`HarnessReplySchema`/`HarnessCancelSchema`、`session.handleRequest`、`rawFrames`）以及已退役的多协议/多快照兼容层（`harness/v6`/`v7`、`HarnessStartSchema`、`snapshot 1/2/3`、`pause/1`/`pause-memory/1`）。

运行态边界 SHALL 保持以下硬约束：
① `apps/api/src/agent/execution/{contracts.ts,driver/*,result/*,load-approval-decision.ts}` 与既有 D1 依赖边界入口保持不变；
② `packages/contracts` 保留 `HARNESS_MAX_FRAME_BYTES`（1 MiB）、`HARNESS_CONTEXT_PROTOCOL_VERSION`（`harness/v8`）、`HarnessR3ContextStartSchema`、`HarnessR3SnapshotSchema`（`version: 4`）及对外共享 DTO；
③ 逻辑模型输入统一为不含已废弃跨进程字段的进程内输入对象，`measureSdkContext` 与实际供应商 `http_bytes` 均独立受 1 MiB 与 256 条消息上限约束；
④ 在真实职责边界保留运行时校验与无副作用拒绝：`writeSnapshot` 与 `pausePoint` 校验 `v4` 快照 schema；`pauseProbe` 的 `auto_compact` 仅接受省略或显式 `true`（非法值如 `false` 拒绝且不改写许可或数据库）；模型输入保留未知 `remaining_tokens` 合法、`max_output_tokens` 为正、256/257 消息边界；`RuntimeState.preview()` 保持耗尽预算 `0` 语义；`emitDelta` 保持增量精确匹配、事务授权、私有披露串行化与统一有界批次路径；
⑤ 保持 `infra/migrations/` 只读红线、安全内核 5 条及迁移至统一 `delegation/1` 运行时的 D1–D10 正式消费者合同。见 `docs/design/01-tech-stack-and-repo-structure.md` §2 与 `docs/design/09-agent-runtime-and-checkpoint.md` §1–§2。

#### Scenario: 进程内运行态通过单一 v8/v4 协议与类型化操作执行且守住 1 MiB 容量边界

- **WHEN** 生产宿主驱动 `delegation/1` + `harness/v8` Run 经上下文计量、流式增量、工具调用、安全点暂停/继续、自动或手动 compact、文档批准挂起恢复或终态提交，并测试 1 MiB、超 1 字节、多字节 UTF-8、256 vs 257 条消息及流式取消场景
- **THEN** 全程在 `apps/api/src/agent/runtime/` 内通过强类型 `session.operations` 与单一 `v4` 快照完成，逻辑与 HTTP 字节均受 1 MiB 与 256 条消息限制，取消后阻断后续批次与副作用

#### Scenario: 职责边界校验与迁移后的 D8 正式消费者合同零回归

- **WHEN** 对非法或非 `v4` 快照调用 `writeSnapshot`/`pausePoint`，向 `pauseProbe` 传入非法 `auto_compact: false`，提交非法 `max_output_tokens` 或伪造 `emitDelta`，或执行迁移至 `delegation/1` 的全部 D8 正式消费者用例
- **THEN** 非法操作在对应边界被类型化拒绝且零副作用；文档批准挂起恢复、拒绝阻断、取消、重放、严格 DTO、工具拒绝、工作区编辑/冲突/未知/无回读、6 份大文档上下文、时区委托与伪造回执验证全部通过

### Requirement: 消息接纳与工具调用账本模块化拆解

`apps/api/src/agent/run/admit-message.ts` 与 `apps/api/src/agent/tools/invocations/invocations.ts` SHALL 保持模块化拆解结构、事务原子性、行锁顺序、幂等键、工具效果许可、unknown 阻断、`db/legacy-history.ts` 只读保护与单一 `delegation/1` 接纳契约：
① `apps/api/src/agent/run/admit-message.ts` 经 `apps/api/src/agent/run/admission/` 子模块编排统一 `delegation/1` 入站接纳（不再包含 `business`、非委托 `harness` 或单数 `workspace_id` 分支）；
② `apps/api/src/agent/tools/invocations/invocations.ts` 保持 `{binding,reserve,accept,execute}.ts` + 薄重导出入口，按 `workspaceGrants[]` 解析单次工具调用的目标工作区；
③ 保持 `depcruise` 0 violations、零循环依赖、`infra/migrations/` 零修改与 D1–D10 正式消费者合同。见 `docs/design/01-tech-stack-and-repo-structure.md` §2。

#### Scenario: 单一委托接纳与工具调用账本保持 D1 清洁与安全边界

- **WHEN** 经拆解后的 `admit-message.ts` 与 `invocations.ts` 执行 `delegation/1` 聊天/提醒/资料/扩展/澄清接纳、并发工具预约、本地与非事务写入效果及 D1 依赖边界扫描
- **THEN** 事务锁序、幂等重放、审批/unknown 阻断、`db/legacy-history.ts` 只读保护与 D8 正式消费者合同全部成立，且 `depcruise` 保持 0 violations、零循环依赖

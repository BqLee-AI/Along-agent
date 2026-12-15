## MODIFIED Requirements

### Requirement: 明确执行归属与可信运行资格

系统 SHALL 将全部普通用户对话入站统一收敛为 `execution: 'harness'` 与 `authorization_revision: 'delegation/1'`（省略 `execution` 或 `authorization_revision` 时按上述默认值规范化），显式提交已退役的 `execution: 'business'`、非 `delegation/1` 修订或单数 `workspace_id` 时返回 `400 VALIDATION_ERROR`，并将冻结后的选择与能力写入 Run。内部空闲压缩控制 Run（`start-idle-compact`）保持 `compactControl: true`、`input_message_id: null` 与零业务工具权限，不伪造用户消息，也不赋予普通目标执行资格。工具请求不能自报 owner、权限或执行资格；可信运行边界从会话绑定与持久化事实恢复实际身份、工具范围、当前 attempt 和取消状态。长期职责见 `docs/design/09-agent-runtime-and-checkpoint.md` §1–§2。

#### Scenario: I1 伪造权限或借用调用

- **WHEN** 工具请求自报 owner、allowlist 等授权字段，或借用其他 owner/Run 的调用引用
- **THEN** TS 拒绝该提交，不披露他人结果、不执行越权工具，不改变原调用归属

#### Scenario: I1 旧 attempt 继续提交

- **WHEN** 已终结或被新 attempt 取代的执行会话提交新的工具、快照、回答或终结
- **THEN** TS 不赋予新执行资格，不接受其推进 Run 或消息状态；历史结果仍服从独立访问资格

#### Scenario: I6 单一委托入站规范化、退役参数拒绝与不可用失败

- **WHEN** 请求省略 `execution`/`authorization_revision`，或显式传入已退役的 `execution: 'business'` / 单数 `workspace_id`，或 Harness 运行依赖不可用，或同入站幂等键改变规范化后的请求绑定材料
- **THEN** 省略参数规范化为 `harness` + `delegation/1` 走正式 TypeScript 路径；已退役参数返回 `400 VALIDATION_ERROR` 且零 Run 创建；运行依赖不可用返回类型化 `503 HARNESS_UNAVAILABLE` 且绝不回退其他执行器；同键异绑定返回 `409 STATE_CONFLICT` 而不新建 Run

### Requirement: 执行上下文与事件补读分离

系统 SHALL 将 Harness 有限等待快照（`snapshot v4`）与对外 `SSE v2` 事件投影分开。快照只追加、仅引用已接受且受当前 owner/Run 校验的调用，预算及逻辑调用进度不倒退。事件补读不启动执行，且只向对外 `ThreadEvent` 解析投影 `protocol_version: 'v2'` 事件；非事务 unknown 按失败处理，不构造可恢复的未知快照。历史库中已退役的 `v1` 事件行保持原样不可变，在 GET 历史/补读分页中按 `v2` 过滤隔离而不导致 500 或游标异常。字段及过滤见 `docs/schema/conversation-and-runs-schema.md`、`docs/design/09-agent-runtime-and-checkpoint.md` §3、§6、§8 和 `docs/design/14-r1-document-task-loop.md` §7.3。

#### Scenario: I4 GET 或入站幂等补读

- **WHEN** GET `after_seq` 补读，或同入站键重放已挂起/终结 Run
- **THEN** 只返回已存 `v2` 对外事件，不启动进程、新建 attempt 或再次调用工具；running 仍遵守既有冲突规则

#### Scenario: I4 内部快照与退役 v1 事件隔离分页

- **WHEN** 新内部快照和 `v2` 对外事件交错持久化，或读取纯 `v1` 历史会话，或读取同一会话中混有历史 `v1` 与现役 `v2` 事件的详情/分页补读
- **THEN** 内部快照与已退役 `v1` 行均不交给外部 `v2` `ThreadEvent` 解析；纯 `v1` 历史返回空现役事件列表而非 500；`v1/v2` 混合会话分页按 `v2` 游标连续返回全部现役事件，不漏帧、不循环、不改写原行、不伪造 `v2` 事实，且不解除 `legacy_history_bots` 只读保护

#### Scenario: I4 非法恢复点

- **WHEN** 调用者对不存在或属于他人的 Run 发起恢复/继续请求，或对本人可访问的旧等待点、普通中间 checkpoint、已取消 Run 或已退役旧协议 Run 发起批准恢复请求
- **THEN** 身份与归属校验先行：不存在或不属于本人的 Run 保持返回 `404 NOT_FOUND`（不泄露跨账号资源存在性）；本人可访问的无效等待点、已取消 Run 与已退役旧协议 Run 返回 `409 STATE_CONFLICT`，不启动新 attempt、不重放工具；批准恢复入口仅允许恢复有效 `v8` 批准等待点（不影响合法用户安全点暂停继续入口）

### Requirement: 批准等待与同一 Run 显式恢复

TypeScript Harness SHALL 在真实待批准结果（`delegation/1` 新增影响文档批准与浏览器受控动作批准）后保存有限上下文并等待，可信运行边界核对对应调用和批准后原子保存等待点。当前文档等待点被拒绝时 SHALL 在原拒绝事务内直接原子终结 Run 为 `cancelled`（零新 attempt、零文件写入），后续继续/恢复请求返回 `409 STATE_CONFLICT`；拒绝早于挂起提交时 SHALL 保留真实拒绝决议并阻断挂起及后续执行；浏览器批准沿用其现役决议与恢复合同；提醒独立批准仍由 `/api/v1/approvals/*` 单事务安全内核接口独立执行，不再保留已退役的 Harness 任务批准挂起恢复。见 `docs/design/09-agent-runtime-and-checkpoint.md` §6、`docs/design/06-approvals-confirmation-gate.md` 及 `docs/design/14-r1-document-task-loop.md` §5、§7。

#### Scenario: I3 文档批准确认后继续

- **WHEN** `delegation/1` 文档提议建立冻结批准，Harness 挂起，用户按钮确认后显式继续
- **THEN** 等待时 Run 非成功终态；恢复使用同 Run 的唯一新 attempt，引用原 invocation/批准及真实决议执行冻结替换并完成独立新回读，不重建批准、不改写原接受结果；pending 批准禁止继续

#### Scenario: I3 重复或提前决议

- **WHEN** 批准早于等待提交，或恢复并发、回答丢失后重交、同等待点换新幂等键
- **THEN** 系统依据真实批准决议处理；同一有效等待点最多分配一次有效新 attempt，不依赖一次通知，也不因重交重复动作

#### Scenario: I3 文档拒绝原子终结、早到拒绝阻断与浏览器批准决议

- **WHEN** 用户拒绝当前已挂起的文档批准等待点，或在挂起提交前提前拒绝文档批准，或对浏览器受控动作批准作出决议
- **THEN** 当前文档等待点拒绝在原拒绝事务内直接将 Run 标记为 `cancelled`（零新 attempt、零文件写入），后续恢复请求返回 `409 STATE_CONFLICT`；早到文档拒绝持久化真实决议并阻断挂起与后续工具执行；浏览器批准沿用其现役决议与恢复合同

#### Scenario: R1 未知效果正常终结（D8/D10）

- **WHEN** 正式文件工具返回没有已接受结果的 unknown
- **THEN** 运行正常失败并保留真实未知调用，不将其加入恢复快照或继续模型/工具；GET 只读，终态恢复被拒绝

### Requirement: 正式原生核心与真实边界证明

生产系统 SHALL 由同一 Bun 进程内的唯一 TypeScript Harness 组织模型循环、上下文与工具结果、预算、等待、恢复和停止。开发、镜像和安装 SHALL 运行该核心。

#### Scenario: I6 真实生产者与消费者

- **WHEN** 真实 Web 会话经生产入口运行模型与工具
- **THEN** 从真实 PostgreSQL 状态与效果验证 Run、attempt、invocation、批准归属、授权拒绝和等待恢复

#### Scenario: I6 受控模型响应源

- **WHEN** 测试注入受控模型响应验证成功、失败、预算或取消
- **THEN** 生产循环、提议解析、上下文、预算、等待和停止仍实际执行，验收分别记录受控模型、真实模型和真实 R1 产物

#### Scenario: I6 依赖缺失或协议不兼容

- **WHEN** 模型连接缺失或尝试恢复已退役旧协议历史 Run
- **THEN** 核心明确返回类型化错误（`503 HARNESS_UNAVAILABLE` / `409 STATE_CONFLICT`），禁止切换备用执行器或静默降级

### Requirement: 有界批准恢复与不可变上下文策略

系统 SHALL 使用冻结的 per-Run policy 与 `snapshot v4`（`compact-memory/1`）完整引用重建有界 `harness/v8` start；只恢复显式有效批准等待点，不扩大旧 Run 权限。已退役旧协议（`v6`/`v7`、`snapshot 1/2/3`、`pause/1`、`pause-memory/1` 或非委托用户 Run）的历史等待点恢复 SHALL 以类型化 `409 STATE_CONFLICT` 拒绝，但仍允许经既有升级维护流程显式停止并标记为 `cancelled`（不伪造 `v2` 委托事实）。见 `docs/design/18-r2a-harness-context.md` §3、§6、§8 与 `docs/design/09-agent-runtime-and-checkpoint.md` §1、§6。

#### Scenario: 批准后大观察恢复（D6/D8）

- **WHEN** 用户在 `delegation/1` 新增影响文档批准后显式继续，原全量观察聚合超过 1MiB
- **THEN** 先核当前决议与权限，再用全部引用的有界 `v4` 视图启动唯一新 attempt，不先拼超限全文、不重跑 MCP；拒绝/未知与原 apply 身份仍不绕过

#### Scenario: 策略并发、退役协议恢复拒绝与升级显式停止（D8/D9）

- **WHEN** 部署策略变化或发生并发恢复，或尝试恢复已退役旧协议的历史等待点，或在升级维护流程（`stopReleaseWaiting`）中显式停止已退役等待点
- **THEN** 有效 `v8` 等待点的原冻结输入/预算/allowlist 不变且最多分配一次新 attempt；退役旧协议等待点恢复返回类型化 `409 STATE_CONFLICT` 且不扩权；显式停止原子更新 Run 为 `cancelled` 并清理等待引用，不改写既有 checkpoint 也不伪造 `v2` 委托结果

#### Scenario: 只读与取消（D1/D8/D9）

- **WHEN** GET/同入站键补读，或旧 attempt/取消后提交内部源查询、测量后的模型请求
- **THEN** 只读不创建策略或 attempt，不执行；旧或取消资格拒绝新读取/动作，不披露被撤权内容，不覆盖既成事实

### Requirement: profile与协议前向迁移不扩历史权限

系统 SHALL 统一所有新用户与复查 Run 采用单一现役栈：`execution: 'harness'`、`authorization_revision: 'delegation/1'`、`execution_profile: 'compact-memory/1'`、`protocol: 'harness/v8'`、`snapshot_version: 4` 与 `SSE v2`（普通消息入站无论 `request-bound` 还是 `server-owned` 均在接纳时冻结合法 R3 上下文，但 `auto_compact` 执行资格独立于 R3 上下文冻结资格，仅在具备 `server-owned` 占有与后继 `runDriver` 时启用）；内部空闲压缩控制 Run（`start-idle-compact`）同样运行在 `compact-memory/1` + `harness/v8` + `SSE v2`，但保持 `compactControl: true`、`input_message_id: null` 与零业务工具权限。系统 SHALL 退役 `execution: 'business'`、非委托用户 `harness`、`propose_task`/`request_cancel_task` 工具、单数 `workspace_id` 消息入站、`harness/v6`/`v7`、`snapshot 1/2/3`、`pause/1`/`pause-memory/1`、旧 63+1 窗口与 `SSE v1`；已退役的旧入站参数返回 `400 VALIDATION_ERROR`，已退役的历史协议恢复返回 `409 STATE_CONFLICT`，同时保持 `infra/migrations/` 零修改与 `db/legacy-history.ts` 对 `legacy_history_bots` 的只读保护。见 `docs/design/20-goal-scoped-delegation.md` §1、§9 与 `docs/design/09-agent-runtime-and-checkpoint.md` §1–§2、§8。

#### Scenario: 单一现役协议接纳、空闲压缩控制 Run、request-bound 无自动压缩与退役入口拒绝（D6/D8）

- **WHEN** 客户端向 `POST /api/v1/conversations/messages` 发送省略或显式 `execution: 'harness'`、`authorization_revision: 'delegation/1'` 的请求（含无 `runDriver` 且存在超阈值历史消息的 `request-bound` 宿主），或在空闲会话发起 `/compact` 控制 Run（经首次启动、压缩预览与摘要后继三阶段），或发送已退役的 `execution: 'business'`、非法 `authorization_revision` 或单数 `workspace_id`
- **THEN** 合法用户请求统一按 `harness` + `delegation/1` + `compact-memory/1` + `harness/v8` + `SSE v2` 接纳与执行，无 `runDriver` 的 `request-bound` 运行不启用 `auto_compact`、不产生无人接手的 runtime `paused` 状态；空闲 `/compact` 控制 Run 以零业务工具权限、不伪造用户消息的 `compact_control` 视图通过首次启动/预览/后继校验并以不插入伪助手消息的 `v2` 受控终态结束（受限容量、失败与未知结果保持既有保护）；已退役参数返回 `400 VALIDATION_ERROR` 且零 Run 创建

#### Scenario: 一次性复查持久化独立单消息 R3 冻结与压缩边界（D6/D8）

- **WHEN** `event-followup` 到期接单触发服务端复查 Run（含原消息已被会话后续摘要覆盖、复查登记后新增后续消息、复查过程暂停恢复，以及对复查 Run 发起手动 `/compact` 请求）
- **THEN** 接单事务校验原 `inputMessageId` 的 owner、conversation 与 `role = 'user'` 后，在 `r3_context_freezes` 持久化独立冻结（`manifest.message_ids: []`、`messages: []`、`summary: null`、`input` 为原消息），不读取会话摘要、不混入后续消息；暂停恢复与快照校验正常通过；对空历史复查 Run 的手动压缩请求被明确拒绝（`COMPACT_NO_CONTENT` / 不可压缩）且零副作用

#### Scenario: 退役协议恢复拒绝与旧 Bot 配置兼容（D6/D8）

- **WHEN** 对历史库中旧协议（`v6`/`v7`、非 `compact-memory/1`、非委托用户 Run）的 Run 发起恢复/继续，或读取/执行配置中残留 `propose_task`/`request_cancel_task` 工具 ID 的既有个人 Bot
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
② `packages/contracts` 保留 `HARNESS_MAX_FRAME_BYTES`（1 MiB）、`HARNESS_CONTEXT_PROTOCOL_VERSION`（`harness/v8`）、`HarnessR3ContextStartSchema`（复用有效上下文 `full ?? start.snapshot?.context` 解析，仅当有效输入为 `compact_control`、工具集合为空且无普通委托资格时允许 `trusted_context: null`，覆盖首次启动、压缩预览与摘要后继）、`HarnessR3SnapshotSchema`（`version: 4`）及对外共享 DTO；
③ 逻辑模型输入统一为不含已废弃跨进程字段的进程内输入对象，`measureSdkContext` 与实际供应商 `http_bytes` 均独立受 1 MiB 与 256 条消息上限约束；
④ 在真实职责边界保留运行时校验与无副作用拒绝：`writeSnapshot` 与 `pausePoint` 校验 `v4` 快照 schema；`pauseProbe` 的 `auto_compact` 仅接受省略或显式 `true`（非法值如 `false` 拒绝且不改写许可或数据库）；模型输入保留未知 `remaining_tokens` 合法、`max_output_tokens` 为正、256/257 消息边界；`RuntimeState.preview()` 保持耗尽预算 `0` 语义；`emitDelta` 保持增量精确匹配、事务授权、私有披露串行化与统一有界批次路径；
⑤ 保持 `infra/migrations/` 只读红线、安全内核 5 条及迁移至统一 `delegation/1` 运行时的 D1–D10 正式消费者合同。见 `docs/design/01-tech-stack-and-repo-structure.md` §2 与 `docs/design/09-agent-runtime-and-checkpoint.md` §1–§2。

#### Scenario: 进程内运行态通过单一 v8/v4 协议与类型化操作执行且守住 1 MiB 容量边界

- **WHEN** 生产宿主驱动 `delegation/1` + `harness/v8` Run 经上下文计量、流式增量、工具调用、安全点暂停/继续、自动或手动 compact、文档批准挂起恢复或终态提交，并测试 1 MiB、超 1 字节、多字节 UTF-8、256 vs 257 条消息及流式取消场景
- **THEN** 全程在 `apps/api/src/agent/runtime/` 内通过强类型 `session.operations` 与单一 `v4` 快照完成，逻辑与 HTTP 字节均受 1 MiB 与 256 条消息限制，取消后阻断后续批次与副作用

#### Scenario: 职责边界校验与迁移后的 D8 正式消费者合同零回归

- **WHEN** 对非法或非 `v4` 快照调用 `writeSnapshot`/`pausePoint`，向 `pauseProbe` 传入非法 `auto_compact: false`，提交非法 `max_output_tokens` 或伪造 `emitDelta`，或执行迁移至 `delegation/1` 的全部 D8 正式消费者用例
- **THEN** 非法操作在对应边界被类型化拒绝且零副作用；文档批准挂起恢复、文档拒绝当场终结、提醒直接创建与独立批准事务、取消、重放、严格 DTO、工具拒绝、工作区编辑/冲突/未知/无回读、6 份大文档上下文、时区委托与伪造回执验证全部通过

### Requirement: 消息接纳与工具调用账本模块化拆解

`apps/api/src/agent/run/admit-message.ts` 与 `apps/api/src/agent/tools/invocations/invocations.ts` SHALL 保持模块化拆解结构、事务原子性、行锁顺序、幂等键、工具效果许可、unknown 阻断、`db/legacy-history.ts` 只读保护与单一 `delegation/1` 接纳契约：
① `apps/api/src/agent/run/admit-message.ts` 经 `apps/api/src/agent/run/admission/` 子模块编排统一 `delegation/1` 入站接纳（不再包含 `business`、非委托用户 `harness` 或单数 `workspace_id` 分支，保留扩展最小权限与零隐式工作区边界）；
② `apps/api/src/agent/tools/invocations/invocations.ts` 保持 `{binding,reserve,accept,execute}.ts` + 薄重导出入口，按读/创显式 `workspace_id`、编辑 `read_invocation_id`、应用 `approval_id` 从 `workspaceGrants[]` 解析单次工具调用目标工作区；
③ 保持 `depcruise` 0 violations、零循环依赖、`infra/migrations/` 零修改与 D1–D10 正式消费者合同。见 `docs/design/01-tech-stack-and-repo-structure.md` §2。

#### Scenario: 单一委托接纳与工具调用账本保持 D1 清洁与安全边界

- **WHEN** 经拆解后的 `admit-message.ts` 与 `invocations.ts` 执行 `delegation/1` 聊天/提醒/资料/扩展/澄清接纳、并发工具预约、本地与非事务写入效果及 D1 依赖边界扫描
- **THEN** 事务锁序、幂等重放、扩展零隐式工作区、审批/unknown 阻断、`db/legacy-history.ts` 只读保护与 D8 正式消费者合同全部成立，且 `depcruise` 保持 0 violations、零循环依赖

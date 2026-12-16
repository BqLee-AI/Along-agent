## 1. 批次 L1-A：下线 `business`、非委托用户 `harness`、`propose_task`/`request_cancel_task`、单数 `workspace_id` 与 snapshot v1 引导；收口控制 Run、D8 与全部容器冒烟

- [x] 1.1 收敛入站契约、工作区交集与执行编排：更新 `SendMessageBodySchema`、`apps/api/src/agent/run/admit-message.ts`、`apps/api/src/agent/run/admission/{request-hash,allowlist,continuation}.ts`、`apps/api/src/agent/run/run-view.ts` 与 `apps/api/src/features/conversations/run/repository.ts`：
  - `POST /api/v1/conversations/messages` 省略 `execution` 或 `authorization_revision` 时统一规范为 `execution: 'harness'` + `authorization_revision: 'delegation/1'`；显式提交 `execution: 'business'`、非 `'delegation/1'` 修订或单数 `workspace_id` 返回 `400 VALIDATION_ERROR`；
  - 统一 `request-hash.ts` 为单一规范哈希与幂等材料（移除 legacy/delegation 双轨）；
  - 删除 `apps/api/src/agent/run/execute-turn.ts` 中的 `executeBusinessTurn` 与业务分发分支，仅保留 Harness 执行入口；
  - 移除 `frozen_context.workspaceGrant` 单工作区双轨（保留工具单次调用上下文内按读取/批准/显式参数从 `workspaceGrants[]` 解析的目标授权引用）；保持工作区默认集合为当前身份、入口来源、Bot、登记与原目标授权的交集（**浏览器扩展来源始终冻结空工作区集合，不隐式继承 Bot 工作区**，澄清接续不扩权）；
  - 统一全部普通消息入站与空闲压缩控制 Run（含 `request-bound` 与 `server-owned`，无论是否配置 `runDriver`）在接纳时冻结 `compact-memory/1` R3 上下文，消除 D8 测试宿主对 `pause-memory/1` 的隐式依赖；同时将 R3 上下文冻结资格与自动压缩（`auto_compact`）执行资格分离，仅在存在 `server-owned` 执行占有及后继 `runDriver` 驱动能力时启用 `auto_compact` 策略（补充无 driver、含历史消息且达到自动压缩阈值的 `request-bound` 验收，确认不会停留在无人接手的 `paused` 状态）；`event-followup` 在 L1-A 暂保留原隔离路径，由 L1-B 完成迁移；
  - 既有 Bot 配置中遗留的 `propose_task`/`request_cancel_task` 在白名单交集过滤时安全忽略，不破坏既有 Bot 行读取。
- [x] 1.2 清理工具目录、snapshot v1 引导与非委托用户运行时分支，并收口空闲 compact 控制 Run：
  - 从 `apps/api/src/agent/tools/{contracts,catalog,definitions,schemas,reminders/reminder-handlers,workspace/workspace-handlers,invocations/*}.ts` 与 `apps/api/src/agent/run/admission/allowlist.ts` 移除 `BUSINESS_TOOL_IDS`、`HARNESS_BASE_TOOL_IDS`、`TOOL_IDS`（旧联合）、`propose_task`/`request_cancel_task` 工具处理器与旧版顶层 `workspace_propose_replace`（`old_text`/`new_text`）输入双轨（保留合法 `change: { kind: 'literal', old_text, new_text } | { kind: 'full', new_content }` 结构）；
  - 删除 `HARNESS_TOOL_DEFINITIONS` 重复目录，提取唯一现役共享工具定义；`catalog.ts`、`context.ts` 与 `reminder-handlers.ts` 共用同一能力判定（同时具备 `get_task` 与 `cancel_reminder` 才暴露并接受 `list_tasks` 的 `after_task_id`/`future_only` 参数），保留仅具 `list_tasks` 最小权限 Bot 的行为测试；
  - 在 `apps/api/src/agent/runtime/restore-snapshot.ts` 前移移除仅服务于已退役任务批准的 snapshot v1 引导及其对 `BUSINESS_TOOL_IDS` 的导入，遇到 v1 快照直接返回 `409 STATE_CONFLICT`；
  - 从 `apps/api/src/agent/runtime/{runtime-prompts,context,session,model,tools,runtime-loop,runtime-state,frozen-tool-eligibility}.ts` 与 `apps/api/src/agent/execution/{result/finish,result/commit,result/goal-result,load-approval-decision}.ts` 移除普通用户 Run 的 `trusted_context: null`、非委托用户 `finish(done)` 与单工作区 legacy 分支；
  - 明确收口 `apps/api/src/agent/compact/start-idle-compact.ts` 内部控制 Run：保持 `compactControl: true`、`input_message_id: null`、`tools_allowlist: []`（零业务工具权限、不伪造用户消息、不赋予普通目标执行资格），压缩发布成功后由服务端提交受控终态（`suppressAssistantMessage: true`，不向会话历史插入伪助手消息，并满足 `SSE v2` 终态契约），保留 `apps/api/test/integration/r3-compact-http.test.ts` 对空闲压缩成功、受限容量、失败和未知结果的完整覆盖；
  - 保留 `apps/api/src/features/approvals/reminder/` 与 `/api/v1/approvals/*` 单事务按钮确认/修改/拒绝能力（安全内核 #1）及 `delegation/1` 新增影响文档批准与浏览器批准链路。
- [x] 1.3 清理 Web 端遗留兼容代码：更新 `apps/web/src/features/conversations/{viewmodel/use-conversation-task,view/task-views,view/personal-bot-settings,model/task}.ts`，移除因已退役 `propose_task` 提醒等待点存在的内联提醒批准恢复链与旧 `propose_task`/`business` 映射残片；保留 `/approvals` 独立页面、`/document-approvals`、`delegation/1` 新增影响文档批准与浏览器批准交互。
- [x] 1.4 迁移 D8 正式消费者合同与全部 3 个容器冒烟脚本并清理冗余旧测试（确保 L1-A 独立通过全量编译与全量 CI）：
  - 更新 `ci/gates.json`（scope、evidence 与 `consumer_cases`）、`apps/api/test/helpers/harness-consumer.ts`（显式走 `compact-memory/1` + `harness/v8`）、`apps/api/test/contracts/{harness,workspace,harness-context-consumer,context-observation,timezone-delegation}.test.ts`：
    - `D8.approval.{local,http}` 验证 `delegation/1` 文档批准挂起 → 批准 → 同 Run 唯一后继 attempt 消费原批准执行 `workspace_apply_replace` 并完成独立新 `workspace_read`（保留 pending 拒绝、并发恢复互斥与旧 attempt 拒绝）；
    - `D8.rejected.{local,http}` 验证 `delegation/1` 文档批准拒绝在原拒绝事务内直接终结 Run（`cancelled`、零新 attempt、零文件写入），后续恢复返回 `409 STATE_CONFLICT`；
    - 新增或保留 `D8.reminder-approval.{local,http}`（连同 `D8.timezone-*`）独立验证提醒直接创建及 `/api/v1/approvals/*` 确认事务的真实任务 ID、`consumed`、`task_events.created`、pending `outbox`、幂等重放、拒绝与取消回执门；
    - `D8.cancel`、`D8.replay`、`D8.dto`、`D8.tool-denied`、`D8.context` 迁移至统一 `delegation/1` + `harness/v8`；合并单工作区 `D8.workspace*` 与 `D8.delegated-workspace*` 并保留全部编辑/重写/冲突/未知/无回读/批准安全覆盖；下线 `D8.timezone-*-legacy-profile` 并补充 `execution: 'business'` / 非法 `authorization_revision` / 单数 `workspace_id` 返回 `400` 的入站拒绝测试；
  - 迁移全部 3 个受影响容器冒烟脚本：`scripts/ci/host-chat-smoke.ts`（独立 `/api/v1/approvals/*` 确认/取消 + `delegation/1` 提醒/`server-owned`/聊天）、`scripts/ci/host-run-smoke.ts`（改用真实委托文档批准制造等待点，并分别验证明确停止/断连边界与并发恢复）及 `scripts/ci/host-waiting-followup-smoke.ts`（改用真实委托文档批准制造等待点，保留复查排队、取消及原等待点恢复证明）；
  - 删除纯测 `execution: 'business'`、`propose_task`/`request_cancel_task` 或非委托用户 `harness` 的冗余测试，保留 `features/approvals/reminder/`、D3/D4/D5/D9 与全部 `delegation/1` 行为测试。

## 2. 批次 L1-B：升级 `event-followup` 至独立单消息 R3 冻结，下线 `harness/v6`/`v7`、`snapshot 1/2/3`、`pause/1`/`pause-memory/1`、旧 63+1 窗口与 `SSE v1`

- [x] 2.1 升级 `event-followup.ts` 至 `compact-memory/1` 并持久化独立单消息 R3 冻结：
  - 在 `apps/api/src/features/conversations/compact/r3-context.ts` 提供专用 `freezeSingleMessageR3Context`（沿用既有 `r3_context_freezes` 表，零迁移变更）：校验原 `inputMessageId` 的 owner、conversation 与 `role = 'user'`，即使该原消息已被会话后续摘要覆盖仍允许冻结，写入 `manifest: { message_ids: [] }`、`messages: []`、`summary: null` 与 `input: { type: 'user', message_id: inputMessageId, content }`，不读取会话摘要、不纳入复查登记后的后续会话消息；
  - 在 `apps/api/src/agent/run/event-followup.ts` 接入 `freezeSingleMessageR3Context` 与 `execution_profile: 'compact-memory/1'`，使 `compact-continuation.ts` 与 `validateR3SnapshotContext` 正常校验；
  - 明确手动压缩对复查 Run（`followup` / 空历史）的资格拒绝边界（返回明确 `COMPACT_NO_CONTENT` / 不支持压缩错误且不产生副作用）。
- [x] 2.2 收敛运行态协议为单一 `harness/v8` + `compact-memory/1` + `snapshot v4`：
  - 在 `packages/contracts/src/harness.ts` 与 `packages/contracts/src/index.ts` 移除 `HARNESS_PROTOCOL_VERSION`（`v6`）、`HARNESS_R3_PROTOCOL_VERSION`（`v7`）、`HarnessStartSchema`、`HarnessSnapshotSchema`（`v2`）、`HarnessPauseSnapshotSchema`（`v3`）与 `HistoricalHarnessSnapshotSchema`（`v1/v2`），仅保留 `HARNESS_CONTEXT_PROTOCOL_VERSION`（`harness/v8`）、`HarnessR3ContextStartSchema` 与 `HarnessR3SnapshotSchema`（`version: 4`）；复用既有有效上下文解析（`const current = full ?? start.snapshot?.context`），仅当有效输入 `current?.input.type === 'compact_control'`、工具集合为空且无普通委托资格时允许 `trusted_context: null`（覆盖首次启动、压缩预览 `r3_context: null` 与摘要后继三阶段）；
  - 在 `apps/api/src/agent/{runtime,run,execution,compact}/` 与 `apps/api/src/features/conversations/run/` 中移除 `pause/1`、`pause-memory/1`、`snapshot 1/2/3` 解码、旧 63+1 `readHarnessMessages` 路径及多协议条件分支；对已退役旧协议的历史 Run 恢复/继续统一返回类型化 `409 STATE_CONFLICT`，不静默扩权或产生 500；
  - 保留升级维护显式停止路径（`apps/api/src/agent/run/maintenance/release-stop.ts` → `cancelConversationRun`）：对已退役旧协议的等待中历史 Run 执行显式停止时，原子更新 Run 为 `cancelled`、清理等待引用并写入内部停机检查点（不伪造 `v2` 委托 `goal_result`、不改写既有历史 checkpoint、不解除 `legacy_history_bots` 只读保护）；
  - 保留 `writeSnapshot`/`pausePoint` 的 `v4` schema 校验、`pauseProbe` 的 `auto_compact` 严格校验（仅允许省略或显式 `true`，非法值如 `false` 无副作用拒绝）与 1 MiB / 256 消息容量限制。
- [x] 2.3 收敛 SSE 为单一 `SSE v2` 并闭合历史查询边界：
  - 在 `packages/stream-protocol/src/thread-events.ts` 移除 `THREAD_PROTOCOL_VERSION`（`v1`）与 `LegacyThreadEventSchema`，统一 `ThreadEventSchema` 为 `v2`（保持七词封闭集不变）；
  - 在 `apps/api/src/features/conversations/run/checkpoints.ts` 的 `listRunEvents` 与 `listConversationEvents` 查询中，在排序与分页限制之前按列条件 `AND c.stream_protocol_version = 'v2'` 过滤（保留现有 owner、Run、attempt 与私有披露条件），确保纯 `v2` 历史完整读回、纯 `v1` 历史返回空 `v2` 列表、同会话 `v1/v2` 混合分页连续稳定读取现役 `v2` 事件（不漏帧、不循环、不返回 500、不改写原行）；
  - 移除 `apps/api/src/features/conversations/run/run-state.ts`、`apps/api/src/agent/runtime/execute.ts` 与 `apps/web/src/features/conversations/{model/conversation-run,viewmodel/use-conversation-task}.ts` 中的 `SSE v1` 序列化与解码双轨。
- [x] 2.4 删除纯测 `harness/v6`/`v7`、`snapshot 1/2/3`、`pause/1`/`pause-memory/1` 与 `SSE v1` 的旧测试；补充验收测试覆盖：
  - 退役旧协议历史等待点恢复返回 `409 STATE_CONFLICT`，但经 `stopReleaseWaiting` / 取消接口可显式停止并零伪造 `v2` 事实；
  - 纯 `v2` 历史完整读回、纯 `v1` 历史返回空列表，以及同会话 `v1/v2` 混合分页连续正确读取现役事件且不返回 500；
  - `event-followup` 升级 `compact-memory/1` 后覆盖原消息已被摘要覆盖、复查登记后存在后续消息、暂停恢复与手动压缩请求拒绝四个场景。

## 3. 验证、量化统计与归档

- [x] 3.1 L1-A 与 L1-B 两批实施 PR 分别完成本地与 GitHub Linux CI 全量验证（`checks`、`database`、`history`、`runtime` 含迁移后 D8 与 3 份容器冒烟全绿、`integration`；`browser` 按 CI 路径规则跳过，独立页与会话交互由 Web 回归测试覆盖）并通过独立深度 Code Review（GPT 6.3 Astra 终审 Approve，P0/P1/P2 均为 0），在 PR 正文如实披露生产代码与总代码量的真实前后净变化：
  - L1-A（PR #329，merge `26788d03`）：生产 `src/` 净 **−1,332** 行，全仓净 **−2,511** 行；
  - L1-B（PR #330，merge `993176a6`）：生产 `src/` 净 **−202** 行（含 `thread-stream.schema.json` 净 **−343** 行），全仓含新增专项集成与 Web 回归测试 `+1,616` 行；
  - 两批合并累计（`c901b668..993176a6`）：生产 `src/` 净减少 **−1,534** 行（`+1,283 / −2,817`，含发布 Schema 净减少 **−1,675** 行，`+1,368 / −3,043`），全仓累计净减少 **−895** 行（`+8,121 / −9,016`）。
- [x] 3.2 两批实施 PR 均合并后，独立归档 `openspec/changes/retire-legacy-execution-and-protocols` 至 `openspec/changes/archive/2026-12-16-retire-legacy-execution-and-protocols/`，合并 6 份增量规范至 `openspec/specs/`，同步全部 8 份受影响的长期文档（`docs/api/conversations/conversations_routes.md`、`docs/design/01-tech-stack-and-repo-structure.md`、`docs/design/09-agent-runtime-and-checkpoint.md`、`docs/design/18-r2a-harness-context.md`、`docs/design/20-goal-scoped-delegation.md`、`docs/prd/04-acceptance-open-questions.md`、`docs/README.md`、`docs/plans/architecture-simplification-and-performance-plan.md`）并关闭 Issue #327。

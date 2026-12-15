## 1. 批次 L1-A：下线 `business`、非委托 `harness`、`propose_task`/`request_cancel_task`、单数 `workspace_id` 与遗留 Web 兼容代码

- [ ] 1.1 收敛入站契约与编排：更新 `SendMessageBodySchema`、`apps/api/src/agent/run/admit-message.ts`、`apps/api/src/agent/run/admission/{request-hash,allowlist,continuation}.ts`、`apps/api/src/agent/run/run-view.ts` 与 `apps/api/src/features/conversations/run/repository.ts`：
  - `POST /api/v1/conversations/messages` 省略 `execution` 或 `authorization_revision` 时默认按 `execution: 'harness'` + `authorization_revision: 'delegation/1'` 接纳；显式提交 `execution: 'business'`、非 `'delegation/1'` 修订或单数 `workspace_id` 返回 `400 VALIDATION_ERROR`；
  - 统一 `request-hash.ts` 为单一规范哈希与幂等材料（移除 legacy/delegation 双轨）；
  - 删除 `apps/api/src/agent/run/execute-turn.ts` 中的 `executeBusinessTurn` 与业务分发分支，仅保留 Harness 执行入口；
  - 移除 `frozen_context.workspaceGrant` 单工作区双轨（保留工具单次调用上下文内按目标从 `workspaceGrants[]` 解析出的目标授权引用），Bot 配置中遗留的 `propose_task`/`request_cancel_task` 在白名单交集过滤时安全忽略，不破坏既有 Bot 行读取。
- [ ] 1.2 清理工具目录、提示词与非委托运行时分支：
  - 从 `apps/api/src/agent/tools/{contracts,catalog,definitions,schemas,reminders/reminder-handlers,workspace/workspace-handlers,invocations/*}.ts` 移除 `BUSINESS_TOOL_IDS`、`HARNESS_BASE_TOOL_IDS`、`TOOL_IDS`（旧联合）、`HARNESS_TOOL_DEFINITIONS` 重复目录、`propose_task`/`request_cancel_task` 工具处理器与旧版 `workspace_propose_replace`（`old_text`/`new_text`）输入双轨；
  - 从 `apps/api/src/agent/runtime/{runtime-prompts,context,session,model,tools,runtime-loop,runtime-state,frozen-tool-eligibility}.ts` 与 `apps/api/src/agent/execution/{result/finish,result/commit,result/goal-result,load-approval-decision}.ts` 移除 `trusted_context: null`、非委托 `finish(done)` 与单工作区 legacy 分支；
  - 保留 `apps/api/src/features/approvals/reminder/` 与 `/api/v1/approvals/*` 单事务按钮确认/修改/拒绝能力（安全内核 #1）及 `delegation/1` 新增影响文档批准与浏览器批准链路。
- [ ] 1.3 清理 Web 端遗留兼容代码：更新 `apps/web/src/features/conversations/{viewmodel/use-conversation-task,view/task-views,view/personal-bot-settings,model/task}.ts`，移除因已退役 `propose_task` 提醒等待点存在的内联提醒批准恢复链与旧 `propose_task`/`business` 映射残片；保留 `/approvals` 独立页面、`/document-approvals`、`delegation/1` 新增影响文档批准与浏览器批准交互。
- [ ] 1.4 迁移 D8 正式消费者合同与容器冒烟并清理冗余旧测试：
  - 更新 `ci/gates.json`、`apps/api/test/helpers/harness-consumer.ts`、`apps/api/test/contracts/{harness,workspace,harness-context-consumer,context-observation,timezone-delegation}.test.ts` 与 `scripts/ci/host-chat-smoke.ts`：
    - `D8.approval.{local,http}` 与 `D8.rejected.{local,http}` 迁移至 `delegation/1` 文档批准（`workspace_propose_replace` 挂起 → 批准/拒绝 → 显式恢复 → `workspace_apply_replace` → 独立新回读），继续验证单 attempt 栅栏、并发恢复互斥、旧 attempt 拒绝与拒绝阻断；
    - `D8.cancel`、`D8.replay`、`D8.dto`、`D8.tool-denied`、`D8.context` 迁移至统一 `delegation/1`；合并单工作区 `D8.workspace*` 与 `D8.delegated-workspace*` 并保留全部编辑/重写/冲突/未知/无回读/批准安全覆盖；下线 `D8.timezone-*-legacy-profile` 并补齐 `execution: 'business'` / 非法 `authorization_revision` / 单数 `workspace_id` 返回 `400` 的入站拒绝测试；
    - `scripts/ci/host-chat-smoke.ts` 保留生产容器三阶段验证（批准确认/幂等/取消直接沿真实 `/api/v1/approvals/*` + `/api/v1/tasks/*` 验证，结合 `delegation/1` 提醒、`server-owned` 断连继续与普通聊天）；
  - 删除纯测 `execution: 'business'`、`propose_task`/`request_cancel_task` 或非委托 `harness` 的冗余测试，保留 `features/approvals/reminder/`、D3/D4/D5/D9 与全部 `delegation/1` 行为测试。

## 2. 批次 L1-B：下线 `harness/v6`/`v7`、`snapshot 1/2/3`、`pause/1`/`pause-memory/1`、旧 63+1 窗口与 `SSE v1`

- [ ] 2.1 升级 `event-followup.ts` 至 `compact-memory/1`：在 `apps/api/src/features/conversations/compact/r3-context.ts` 提供仅冻结单条源消息（`inputMessageId`，不纳入复查登记后新增会话消息）的 R3 上下文构造能力，并将 `apps/api/src/agent/run/event-followup.ts` 从 `pause/1` 升级至 `compact-memory/1`，消除全仓最后一个非 `compact-memory/1` 新 Run 入口。
- [ ] 2.2 收敛运行态协议为单一 `harness/v8` + `compact-memory/1` + `snapshot v4`：
  - 在 `packages/contracts/src/harness.ts` 与 `packages/contracts/src/index.ts` 移除 `HARNESS_PROTOCOL_VERSION`（`v6`）、`HARNESS_R3_PROTOCOL_VERSION`（`v7`）、`HarnessStartSchema`、`HarnessSnapshotSchema`（`v2`）、`HarnessPauseSnapshotSchema`（`v3`）与 `HistoricalHarnessSnapshotSchema`（`v1/v2`），仅保留 `HARNESS_CONTEXT_PROTOCOL_VERSION`（`harness/v8`）、`HarnessR3ContextStartSchema` 与 `HarnessR3SnapshotSchema`（`version: 4`）；
  - 在 `apps/api/src/agent/{runtime,run,execution,compact}/` 与 `apps/api/src/features/conversations/run/` 中移除 `pause/1`、`pause-memory/1`、`snapshot 1/2/3` 解码与 `restore-snapshot.ts` v1 引导、旧 63+1 `readHarnessMessages` 路径及多协议条件分支；对已退役旧协议的历史 Run 恢复/继续统一返回类型化 `409 STATE_CONFLICT`，不静默扩权或产生 500；
  - 保留 `writeSnapshot`/`pausePoint` 的 `v4` schema 校验、`pauseProbe` 的 `auto_compact` 严格校验（仅允许省略或显式 `true`，非法值如 `false` 无副作用拒绝）与 1 MiB / 256 消息容量限制。
- [ ] 2.3 收敛 SSE 为单一 `SSE v2`：
  - 在 `packages/stream-protocol/src/thread-events.ts` 移除 `THREAD_PROTOCOL_VERSION`（`v1`）与 `LegacyThreadEventSchema`，统一 `ThreadEventSchema` 为 `v2`（保持七词封闭集不变）；
  - 移除 `apps/api/src/features/conversations/run/{checkpoints,run-state}.ts`、`apps/api/src/agent/runtime/execute.ts` 与 `apps/web/src/features/conversations/{model/conversation-run,viewmodel/use-conversation-task}.ts` 中的 `SSE v1` 序列化与解码双轨。
- [ ] 2.4 删除纯测 `harness/v6`/`v7`、`snapshot 1/2/3`、`pause/1`/`pause-memory/1` 与 `SSE v1` 的旧测试，补充退役协议恢复返回 `409 STATE_CONFLICT` 与 `event-followup` 升级 `compact-memory/1` 后不引入后续会话消息的隔离测试。

## 3. 验证、量化统计与归档

- [ ] 3.1 L1-A 与 L1-B 两批实施 PR 分别完成本地与 GitHub Linux CI 全量验证（`checks`、`database`、`history`、`runtime` 含迁移后 D8 全绿、`browser`、`integration`）并通过独立深度 Code Review（Approve，P0/P1 为 0），在 PR 正文如实披露生产代码与总代码量的真实前后净变化。
- [ ] 3.2 两批实施 PR 均合并后，独立归档 `openspec/changes/retire-legacy-execution-and-protocols`，同步全部受影响的长期文档（`docs/api/conversations/conversations_routes.md`、`docs/design/01-tech-stack-and-repo-structure.md`、`docs/design/09-agent-runtime-and-checkpoint.md`、`docs/design/18-r2a-harness-context.md`、`docs/design/20-goal-scoped-delegation.md`、`docs/prd/04-acceptance-open-questions.md`、`docs/README.md`、`docs/plans/architecture-simplification-and-performance-plan.md`）并关闭 Issue #327。

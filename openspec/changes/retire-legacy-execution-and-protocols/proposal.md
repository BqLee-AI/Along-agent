# Change: 下线后端旧执行路径、多版本运行协议与 SSE v1（#327）

## Why

当前全部生产客户端与后台入口（Web 四类对话入口、浏览器扩展、`event-followup`、`start-idle-compact`）均已收敛至 `execution: 'harness'` + `authorization_revision: 'delegation/1'`。但服务端与共享契约仍保留零生产调用方的历史兼容栈：`execution: 'business'` 确定性分支、非委托 `harness`、`propose_task`/`request_cancel_task` 工具、单数 `workspace_id`/`workspaceGrant` 双轨、`harness/v6`/`v7`、`snapshot 1/2/3`、`pause/1`/`pause-memory/1`、旧 63+1 窗口与 `SSE v1`，造成大量重复代码与测试负担。经明确决策，现在实施原阶段三 `[Deferred]` 项，彻底清退旧执行与旧协议路径，实现真实业务代码净减负。

## What Changes

分两批独立实施并收口归档（保留全部现役 `delegation/1` 产品能力、安全内核 5 条、`infra/migrations/` 只读红线与 `db/legacy-history.ts` 只读保护）：

- **批次 L1-A（下线 `business`、非委托 `harness`、单数 `workspace_id` 与遗留 Web 兼容壳）**：
  - `POST /api/v1/conversations/messages` 统一按 `execution: 'harness'` + `authorization_revision: 'delegation/1'` 接纳（省略 `execution` 或 `authorization_revision` 时默认即 `harness` + `delegation/1`）；显式提交 `execution: 'business'`、非 `delegation/1` 修订或单数 `workspace_id` 一律返回 `400 VALIDATION_ERROR`。
  - 移除 `executeBusinessTurn`、非委托 `harness` 分支（`trusted_context: null`、`finish(done)` 旧分支、`HARNESS_TOOL_DEFINITIONS` 重复目录、`runtime-prompts.ts` 旧系统提示）、`propose_task`/`request_cancel_task` 工具处理器及 `frozen_context.workspaceGrant` 单工作区双轨（既有 Bot 配置残留的旧工具 ID 在过滤白名单时安全忽略，不破坏数据库读取）。
  - 移除 Web 端因旧 `propose_task`/非委托路径遗留的提醒内联批准恢复链与旧映射残片；保留 `/approvals` 页面、`features/approvals/reminder/` HTTP 单事务确认/修改/拒绝接口（守住安全内核 #1 与 `v0-safety-contract`）以及 `delegation/1` 新增影响文档批准与浏览器批准链路。
  - 将 D8 正式消费者合同与 `scripts/ci/host-chat-smoke.ts` 迁移至统一 `delegation/1` 运行时，删除纯测已退役旧路径的冗余测试。

- **批次 L1-B（下线 `harness/v6`/`v7`、`snapshot 1/2/3`、`pause/1`/`pause-memory/1`、旧 63+1 窗口与 `SSE v1`）**：
  - 将 `event-followup.ts` 从 `pause/1` 升级至 `compact-memory/1`（以独立单消息 R3 上下文冻结原 `inputMessageId`，不引入复查登记后的新会话消息），使全部新 Run 100% 统一为 `compact-memory/1` + `harness/v8` + `snapshot v4`。
  - 移除 `harness/v6`/`v7`、`HarnessStartSchema`、`HarnessSnapshotSchema`、`HarnessPauseSnapshotSchema`、`HistoricalHarnessSnapshotSchema`、`snapshot 1/2/3` 编解码与回退、`pause/1`/`pause-memory/1` 及旧 63+1 `readHarnessMessages` 窗口；对已退役旧协议的历史等待点恢复统一返回类型化 `409 STATE_CONFLICT`。
  - 移除 `SSE v1`（`LegacyThreadEventSchema`、`THREAD_PROTOCOL_VERSION = 'v1'`）及 API/Web 双轨解析，统一只使用 `SSE v2`（保持七词封闭集）。

## Impact

- Affected specs: `agent-runtime`, `conversations`, `tool-gateway`, `workspaces`, `v0-safety-contract`
- Affected code: `packages/contracts/src/harness.ts`, `packages/stream-protocol/src/thread-events.ts`, `apps/api/src/agent/{run,runtime,execution,tools,compact}/`, `apps/api/src/features/conversations/`, `apps/web/src/features/conversations/`, `ci/gates.json`, `scripts/ci/host-chat-smoke.ts`, `apps/api/test/`, `apps/web/test/`
- Affected docs（归档 PR 同步）: `docs/api/conversations/conversations_routes.md`, `docs/design/01-tech-stack-and-repo-structure.md`, `docs/design/09-agent-runtime-and-checkpoint.md`, `docs/design/18-r2a-harness-context.md`, `docs/design/20-goal-scoped-delegation.md`, `docs/prd/04-acceptance-open-questions.md`, `docs/README.md`, `docs/plans/architecture-simplification-and-performance-plan.md`
- Explicitly untouched: `infra/migrations/`（零修改）、`apps/api/src/features/approvals/reminder/`（保留安全内核 #1 按钮确认/修改/拒绝事务与 `/api/v1/approvals/*` 路由）、`apps/api/src/db/legacy-history.ts`（保留 `legacy_history_bots` 只读保护）、全部现役 `delegation/1` 能力与 Deferred 产品决策。

# Change: 下线后端旧执行路径、多版本运行协议与 SSE v1（#327）

## Why

当前全部现役对话与后台入口（Web 四类入口、浏览器扩展、`event-followup`）均已收敛至 `execution: 'harness'` + `authorization_revision: 'delegation/1'`，仅空闲压缩 `start-idle-compact` 作为无业务工具权限的内部控制 Run 运行在 `compact-memory/1`。但服务端与共享契约仍保留零生产调用方的历史兼容栈：`execution: 'business'`、非委托用户 `harness`、`propose_task`/`request_cancel_task` 工具、单数 `workspace_id`/`workspaceGrant` 双轨、`harness/v6`/`v7`、`snapshot 1/2/3`、`pause/1`/`pause-memory/1`、旧 63+1 窗口与 `SSE v1`，造成大量重复代码与测试负担。经明确决策，现在实施原阶段三 `[Deferred]` 项，彻底清退旧执行与旧协议路径，实现真实业务代码净减负。

## What Changes

分两批独立实施（每批独立通过编译与全量 CI）并最终收口归档，保留全部现役 `delegation/1` 产品能力、安全内核 5 条、`infra/migrations/` 只读红线与 `db/legacy-history.ts` 只读保护：

- **批次 L1-A（下线 `business`、非委托用户 `harness`、`propose_task`/`request_cancel_task`、单数 `workspace_id`、snapshot v1 引导与遗留 Web 兼容壳；收口空闲 compact 控制 Run、D8 与全部容器冒烟）**：
  - `POST /api/v1/conversations/messages` 省略 `execution` 或 `authorization_revision` 时统一规范为 `execution: 'harness'` + `authorization_revision: 'delegation/1'`；显式提交 `execution: 'business'`、非 `delegation/1` 修订或单数 `workspace_id` 一律返回 `400 VALIDATION_ERROR`。保留扩展来源零隐式工作区、澄清接续不扩权与复查单路径边界。
  - 删除 `executeBusinessTurn`、非委托用户 `harness` 分支（含 `restore-snapshot.ts` 仅服务于旧任务批准的 snapshot v1 引导）、`propose_task`/`request_cancel_task` 工具处理器、`allowlist.ts` 旧工具集合、`HARNESS_TOOL_DEFINITIONS` 重复目录（提取唯一现役共享定义并与网关共用 `list_tasks` 分页能力判定）及 `frozen_context.workspaceGrant` 单工作区双轨（既有 Bot 配置残留旧工具 ID 在过滤时安全忽略）。
  - 明确迁移 `start-idle-compact` 内部控制 Run：保留 `compactControl: true`、`input_message_id: null` 与零业务工具权限（不伪造用户消息、不赋予普通目标执行资格），在压缩发布成功后以受控终态完成且不向历史插入伪助手消息。
  - 统一全部普通消息入站与空闲压缩控制 Run（含 `request-bound` 与 `server-owned`）在接纳时冻结 `compact-memory/1` R3 上下文，同时将 R3 上下文冻结资格与自动压缩（`auto_compact`）执行资格解耦（仅存在 `server-owned` 占有及后继 `runDriver` 时才启用 `auto_compact`）；`event-followup` 在 L1-A 暂沿既有隔离路径，由 L1-B 完成最后一个新 Run 入口向 `compact-memory/1` 的迁移。
  - 移除 Web 端遗留提醒内联批准恢复链与旧映射残片；保留 `/approvals` 页面、`features/approvals/reminder/` HTTP 单事务确认/修改/拒绝接口（安全内核 #1）及 `delegation/1` 新增影响文档批准与浏览器批准链路。
  - 更新 `ci/gates.json`、`apps/api/test/contracts/*`、`scripts/ci/host-chat-smoke.ts`、`scripts/ci/host-run-smoke.ts` 与 `scripts/ci/host-waiting-followup-smoke.ts`，将 D8 正式消费者拆分为「文档批准恢复」「文档拒绝当场终结」「提醒直接创建与独立批准事务」三项独立可验证保证，删除纯测退役路径的冗余测试。

- **批次 L1-B（升级 `event-followup` 至独立单消息 R3 冻结，下线 `harness/v6`/`v7`、`snapshot 1/2/3`、`pause/1`/`pause-memory/1`、旧 63+1 窗口与 `SSE v1`，闭合历史事件查询与升级显式停止）**：
  - 将 `event-followup.ts` 升级至 `compact-memory/1`：在接单事务内向 `r3_context_freezes` 持久化独立单消息冻结（`manifest.message_ids: []`、`messages: []`、`summary: null`、`input` 为原 `inputMessageId`，允许原消息已被会话摘要覆盖且不引入后续会话消息），手动 compact 对空历史复查 Run 明确拒绝。
  - 移除 `harness/v6`/`v7`、`HarnessStartSchema`、`HarnessSnapshotSchema`、`HarnessPauseSnapshotSchema`、`HistoricalHarnessSnapshotSchema`、`snapshot 1/2/3` 编解码、`pause/1`/`pause-memory/1` 与旧 63+1 `readHarnessMessages`；对退役协议历史等待点恢复返回 `409 STATE_CONFLICT`，同时允许升级维护流程（`stopReleaseWaiting` / `cancelConversationRun`）显式停止并标记 `cancelled` 而不伪造 `v2` 委托事实。
  - 移除 `SSE v1`（`LegacyThreadEventSchema`、`THREAD_PROTOCOL_VERSION = 'v1'`）及 API/Web 双轨解析；历史事件查询（`listRunEvents` / `listConversationEvents`）在排序分页前按 `stream_protocol_version = 'v2'` 过滤，确保纯 `v2` 历史完整读回、纯 `v1` 历史返回空现役列表、`v1/v2` 混合会话分页安全读取现役事件、不漏帧、不循环、不返回 500 且不改写历史 checkpoint。

## Impact

- Affected specs: `agent-runtime`, `conversations`, `tool-gateway`, `workspaces`, `v0-safety-contract`, `gates`
- Affected code: `packages/contracts/src/harness.ts`, `packages/stream-protocol/src/thread-events.ts`, `apps/api/src/agent/{run,runtime,execution,tools,compact}/`, `apps/api/src/features/conversations/`, `apps/web/src/features/conversations/`, `ci/gates.json`, `scripts/ci/{host-chat-smoke,host-run-smoke,host-waiting-followup-smoke}.ts`, `apps/api/test/`, `apps/web/test/`
- Affected docs（归档 PR 同步）: `docs/api/conversations/conversations_routes.md`, `docs/design/01-tech-stack-and-repo-structure.md`, `docs/design/09-agent-runtime-and-checkpoint.md`, `docs/design/18-r2a-harness-context.md`, `docs/design/20-goal-scoped-delegation.md`, `docs/prd/04-acceptance-open-questions.md`, `docs/README.md`, `docs/plans/architecture-simplification-and-performance-plan.md`
- Explicitly untouched: `infra/migrations/`（零修改）、`apps/api/src/features/approvals/reminder/`（保留安全内核 #1 按钮确认/修改/拒绝事务与 `/api/v1/approvals/*` 路由）、`apps/api/src/db/legacy-history.ts`（保留 `legacy_history_bots` 只读保护）、全部现役 `delegation/1` 能力与 Deferred 产品决策。

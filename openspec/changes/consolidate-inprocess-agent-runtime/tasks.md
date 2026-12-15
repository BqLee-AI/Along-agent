## 1. 拆除进程间传输帧外壳并收敛契约类型

- [ ] 1.1 清理 `packages/contracts/src/harness.ts` 与 `packages/contracts/src/index.ts` 中仅用于原跨进程 NDJSON 帧封装的 `HarnessRequestSchema` / `HarnessRequest`、`HarnessReplySchema` / `HarnessReply` 与 `HarnessCancelSchema`；导出最小类型化契约（如 `HarnessModelInput`、`HarnessProtocolVersion`）替代内部 `Extract<HarnessRequest, ...>` 引用，并完整保留 `HARNESS_MAX_FRAME_BYTES`、`HARNESS_PROTOCOL_VERSION` / `HARNESS_R3_PROTOCOL_VERSION` / `HARNESS_CONTEXT_PROTOCOL_VERSION` 及全部持久快照、启动上下文、观察、模型步进与对外 DTO schema。
- [ ] 1.2 更新 `packages/contracts/test/{delegation,harness,harness-context,harness-r3-context}.test.ts`：移除仅校验已删除帧外壳的用例，保留全部持久快照、启动上下文、R3 上下文、目标结果、委托批准与模型步进契约断言。
- [ ] 1.3 更新 `apps/api/src/features/model-providers/{inference/model-contract,outbound/probe}.ts`、`apps/api/src/agent/compact/compact-transform.ts` 与 `apps/api/src/agent/execution/result/finish.ts` 的类型引用，完全解除对 `HarnessRequest` 的依赖。

## 2. 合并运行态目录并移除 `handleRequest` / `rawFrames` 旁路

- [ ] 2.1 将 `apps/api/src/agent/harness/*` 与 `apps/api/src/agent/execution/attempt/*` 合并至 `apps/api/src/agent/runtime/`，删除两个空目录并更新所有生产代码与测试导入路径；保持 `apps/api/src/agent/execution/{contracts.ts,driver/*,result/*,load-approval-decision.ts}` 及 D1 边界入口不变。
- [ ] 2.2 在 `apps/api/src/agent/runtime/session.ts` 与 `model.ts` 中删除 `session.handleRequest`、`dispatchRequest` 与测试专用 `options.rawFrames` 旁路，为 `HarnessSessionOperations` 定义显式输入类型；在 `pausePoint` 补齐快照 schema 校验（`decodePauseSnapshot`），并在 `pauseProbe`/`pausePoint`/`writeSnapshot`/`emitDelta` 保持完整的协议版本、安全点许可、增量一致性与私有披露授权检查。
- [ ] 2.3 将 7 份集成测试（`auto-compact-probe`、`delegated-document-rejection`、`feishu-docx-gateway`、`harness-authority`、`harness-premodel-answer`、`pause-http`、`private-snapshots`）及依赖 `HarnessRequest` 类型的单测迁移至 `session.operations.*` 与 `HarnessModelInput`；在 `harness-authority.test.ts` 中按真实生产有界批次路径验证流式增量取消（无 `rawFrames` 旁路），并补充 `session.operations` 边界负例（非法/错版本暂停快照、非法协议 `auto_compact` 探测等），确保原安全与授权断言覆盖零削弱。
- [ ] 2.4 同步更新 `AGENTS.md` 中的进程内运行态目录路径，核对活动文档中对旧 `agent/harness/` 与 `agent/execution/attempt/` 路径的现行说明。

## 3. 验证与归档

- [ ] 3.1 验证仓库内零残留 `apps/api/src/agent/harness/`、`apps/api/src/agent/execution/attempt/`、`session.handleRequest`、`rawFrames` 以及 `HarnessRequestSchema`/`HarnessReplySchema`/`HarnessCancelSchema`，且 `infra/migrations/` 零修改。
- [ ] 3.2 在本地与 GitHub Linux CI 完成全量验证：`bun run verify`（含 `lint`、`typecheck`、`depcruise`、D1–D10 声明、全量单测、`openspec validate --all --strict`、`format:check`）及全部 CI 必需作业（`checks`、`database`、`history`、`runtime` 含 D8 正式消费者合同、`browser`、`integration`）全绿。
- [ ] 3.3 实施 PR 合并后，独立归档 `openspec/changes/consolidate-inprocess-agent-runtime`，同步 `docs/design/`、`docs/prd/`、`docs/README.md` 与 `docs/plans/architecture-simplification-and-performance-plan.md` 状态并关闭 Issue #319。

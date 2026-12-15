## ADDED Requirements

### Requirement: 同进程运行态收敛与进程间传输帧外壳退场

生产 TypeScript Harness 循环与单次 attempt 可信执行会话 SHALL 收敛至统一的进程内运行态目录 `apps/api/src/agent/runtime/`（合并不再分别维护的 `apps/api/src/agent/harness/` 与 `apps/api/src/agent/execution/attempt/`），并彻底拆除原仓颉跨进程 NDJSON 遗留的传输帧外壳：`packages/contracts` SHALL 不再暴露 `HarnessRequestSchema`、`HarnessReplySchema` 与 `HarnessCancelSchema`，可信执行会话 SHALL 不再暴露仅用于夹具的 `session.handleRequest`、`dispatchRequest` 及 `model.ts` 的 `rawFrames` 旁路，所有运行循环与会话调用统一经强类型 `session.operations` 执行。

收敛与退场 SHALL 满足以下兼容与安全边界：
① `apps/api/src/agent/execution/{contracts.ts,driver/*,result/*,load-approval-decision.ts}` 与既有 D1 依赖边界入口（含 `agent/execution/contracts.ts`）保持不变；
② `packages/contracts` 保留 `HARNESS_MAX_FRAME_BYTES`（1 MiB 有界上下文与快照容量上限）、`HARNESS_PROTOCOL_VERSION` / `HARNESS_R3_PROTOCOL_VERSION` / `HARNESS_CONTEXT_PROTOCOL_VERSION` 及全部持久快照、启动上下文、工具观察、模型步进与对外 DTO 契约，并为模型推理与压缩边界提供精简的类型化输入契约（如 `HarnessModelInput`）；
③ 拆除 `HarnessRequestSchema.parse` 后，可信执行会话在 `session.operations` 边界继续保持等价的快照结构校验（`writeSnapshot` 与 `pausePoint` 校验对应快照 schema 与协议版本匹配）、暂停/自动压缩协议门禁（`pauseProbe` / `pausePoint` 仅允许 `v7`/`v8`，`auto_compact` 仅允许 `v8`）、模型增量一致性与私有披露串行授权校验，以及流式输出统一经过生产有界批次路径（无 `rawFrames` 旁路）；
④ 完整保留 `business` 执行路径、`harness/v6` / `harness/v7` / `harness/v8` 历史快照读取与恢复、批准挂起恢复、安全点暂停/继续、自动与手动 compact、`infra/migrations/` 只读红线、安全内核 5 条及 D1–D10 正式消费者合同。见 `docs/design/01-tech-stack-and-repo-structure.md` §2 与 `docs/design/09-agent-runtime-and-checkpoint.md` §1–§2。

#### Scenario: 进程内运行态直接通过类型化会话操作执行且不再存在跨进程帧外壳

- **WHEN** 生产宿主驱动 Harness Run 经模型流式增量、工具预约/调用、安全点探测/暂停、快照写入、批准挂起或终态提交
- **THEN** 执行全程在 `apps/api/src/agent/runtime/` 内通过强类型 `session.operations` 完成，不再经过 `HarnessRequestSchema`/`HarnessReplySchema`/`HarnessCancelSchema`、`session.handleRequest` 或 `rawFrames` 旁路；流式增量在生产与会话测试中均沿统一有界批次路径接受并在取消后阻止后续批次和副作用

#### Scenario: 拆除帧外壳后边界校验、历史恢复与 D8 正式消费者合同零回归

- **WHEN** 对非法或协议版本不匹配的快照调用 `writeSnapshot` / `pausePoint`，在不支持的协议上调用 `pauseProbe`（含 `auto_compact`）或 `pausePoint`，提交与已接受模型增量不一致的 `emitDelta`，或执行既有 `v6/v7/v8` 历史快照恢复、批准挂起恢复、安全点暂停继续、R3 compact、私有披露撤权串行化与 D8 正式消费者测试
- **THEN** 非法操作在可信执行会话边界被类型化拒绝且无越权副作用；历史恢复、批准与暂停继续、R3 compact、私有披露保护、`business` 路径及 D1–D10 全部保持原行为不变

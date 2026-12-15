## ADDED Requirements

### Requirement: 同进程运行态收敛与进程间传输帧外壳退场

生产 TypeScript Harness 循环与单次 attempt 可信执行会话 SHALL 收敛至统一的进程内运行态目录 `apps/api/src/agent/runtime/`（合并不再分别维护的 `apps/api/src/agent/harness/` 与 `apps/api/src/agent/execution/attempt/`），并彻底拆除原仓颉跨进程 NDJSON 遗留的传输帧外壳：`packages/contracts` SHALL 不再暴露 `HarnessRequestSchema`、`HarnessReplySchema` 与 `HarnessCancelSchema`，可信执行会话 SHALL 不再暴露仅用于夹具的 `session.handleRequest`、`dispatchRequest` 及 `model.ts` 的 `rawFrames` 旁路，所有运行循环与会话调用统一经强类型 `session.operations` 执行。

收敛与退场 SHALL 满足以下兼容、校验边界与容量口径：
① `apps/api/src/agent/execution/{contracts.ts,driver/*,result/*,load-approval-decision.ts}` 与既有 D1 依赖边界入口（含 `agent/execution/contracts.ts`）保持不变；
② `packages/contracts` 保留 `HARNESS_MAX_FRAME_BYTES`（1 MiB 容量上限）、`HARNESS_PROTOCOL_VERSION` / `HARNESS_R3_PROTOCOL_VERSION` / `HARNESS_CONTEXT_PROTOCOL_VERSION` 及全部持久快照、启动上下文、工具观察、模型步进与对外 DTO 契约，并以最小类型化契约（如 `HarnessModelInput`、`HarnessProtocolVersion`）替代全部生产与测试中的 `Extract<HarnessRequest, ...>` 引用；
③ 逻辑模型输入统一为不含已废弃跨进程字段（`protocol`、`request_ref`）的进程内输入对象（`{ type, messages, remaining_tokens, max_output_tokens }`），`compact-transform`、`learn-query` 与 `probe` 一并移除上述旧帧字段；`measureSdkContext` 按该逻辑输入对象的 UTF-8 序列化字节计算 `wire_bytes`（不再包含已移除的跨进程外壳字节开销），并继续独立限制实际发送给供应商的 `http_bytes` ≤ `HARNESS_MAX_FRAME_BYTES`（1 MiB）与 `messages.length` ≤ 256；
④ 明确区分随 IPC 退场的纯传输封装与保留的运行时校验边界：内部可信方法参数结构由 TypeScript 类型约束，不再重建跨操作巨型 Zod 联合；但在真实职责边界继续保留运行时校验与行为断言（拒绝时无副作用）：`writeSnapshot` 与 `pausePoint` 校验持久快照 schema 及 `v8` ↔ `version === 4` 协议匹配；`pauseProbe` 与 `pausePoint` 校验 `v7`/`v8` 协议门禁，且 `pauseProbe` 的 `auto_compact` 仅接受省略或显式 `true`（仅 `v8` 可用，非法值如 `false` 拒绝且不改写安全点许可或数据库）；模型输入与推理计量边界保留未知 `remaining_tokens` 合法、实际模型请求 `max_output_tokens` 为正、256 条完整消息合法而第 257 条拒绝且不截断；`RuntimeState.preview()` 保持 `v8` 预览与耗尽预算 `0` 的语义；`emitDelta` 保持增量精确匹配、事务授权与私有披露串行化，流式增量在生产与会话测试中均沿统一有界批次路径接受；
⑤ 完整保留 `business` 执行路径、`harness/v6` / `harness/v7` / `harness/v8` 历史快照读取与恢复、批准挂起恢复、安全点暂停/继续、自动与手动 compact、`infra/migrations/` 只读红线、安全内核 5 条及 D1–D10 正式消费者合同。见 `docs/design/01-tech-stack-and-repo-structure.md` §2 与 `docs/design/09-agent-runtime-and-checkpoint.md` §1–§2。

#### Scenario: 进程内运行态直接通过类型化会话操作执行且统一 1 MiB 逻辑与 HTTP 容量边界

- **WHEN** 生产宿主驱动 Harness Run 经模型上下文计量、流式增量、工具预约/调用、安全点探测/暂停、快照写入、批准挂起或终态提交，并测试恰好 1 MiB、超出 1 字节、多字节 UTF-8、256 条 vs 257 条消息及流式取消场景
- **THEN** 执行全程在 `apps/api/src/agent/runtime/` 内通过强类型 `session.operations` 完成，不再经过 `HarnessRequestSchema`/`HarnessReplySchema`/`HarnessCancelSchema`、`session.handleRequest` 或 `rawFrames` 旁路；逻辑模型输入 `wire_bytes`（不含旧 `protocol`/`request_ref`）与实际供应商 `http_bytes` 均独立受 1 MiB 上限与 256 条消息上限约束，流式增量沿统一有界批次路径接受并在取消后阻止后续批次和副作用

#### Scenario: 拆除帧外壳后职责边界校验、无副作用拒绝与既有恢复/D8 合同零回归

- **WHEN** 对非法或协议版本不匹配的快照调用 `writeSnapshot` / `pausePoint`，在不支持的协议上调用 `pauseProbe`/`pausePoint`，向 `pauseProbe` 传入非 `true` 的非法 `auto_compact` 值（如 `false`），提交非法 `max_output_tokens` 或与已接受模型增量不一致的 `emitDelta`，或执行 `RuntimeState.preview()`、`v6/v7/v8` 历史快照恢复、批准挂起恢复、安全点暂停继续、R3 compact、私有披露撤权串行化与 D8 正式消费者测试
- **THEN** 非法操作在对应职责边界被类型化拒绝且不产生许可变更、数据库写入或越权副作用；有效行为断言、`v8` 预览、历史恢复、批准与暂停继续、R3 compact、私有披露保护、`business` 路径及 D1–D10 全部保持原行为不变

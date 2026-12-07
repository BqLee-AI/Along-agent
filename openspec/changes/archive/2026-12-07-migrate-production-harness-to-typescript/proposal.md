## Why

宿主切换后，Bun 直接承接 HTTP/SSE、Run 生命周期和 Worker。模型循环、上下文构建和摘要处理仍由仓颉子进程执行，因此正式安装和开发入口仍依赖仓颉制品。第二次切换将这些职责迁入同一个 Bun 进程。

## What Changes

- 由 `executeAttempt` 调用唯一的 TypeScript Harness。它复用 `agent/execution/attempt` 的模型流、工具调用、暂停及终态能力。HTTP、Worker 和测试经已有 Run 生命周期进入同一个执行核心。
- 将上下文、预算和首步路由的决策纳入循环。将摘要组装、解读与续跑预演接到 `agent/compact`。冻结授权及持久效果继续由原存储、工具和领域用例裁决。
- 沿用 PostgreSQL schema、事件、回执与加密快照格式。规范覆盖旧版到新版及新版回退到旧版的接续和结算。
- 正式镜像、开发、安装和 CI 切换后移除仅仓颉使用的可执行文件、构建入口、私有进程协议和产物锁。将仍有公开或持久消费者的门禁迁入同一变更。

## Capabilities

### Modified Capabilities

- `agent-runtime`：循环所有权、文档批准、真实观察与预算、完整请求计量、上下文投影、跨版本接续及生产证明。

## Impact

`apps/api/src/agent/execution/attempt/execute.ts` 在持有 attempt 的执行权后调用核心。`session.ts` 当前将进程内能力暴露给 NDJSON 分派器，其中持久接受、私密交付守卫和复核资格在进程内执行时仍须生效。保留持久引用 `harness/N` 和 invocation UUID，以新 Run 的直接消费及两方向读取证明兼容。

`agent/compact` 继续组织唯一的摘要调用许可、用量、发布和激活事务。TS 上下文逻辑在 preview 中测量后继输入，只有兼容的后继才可发布。

实际停写时点与回退依赖通过宿主验收且可独立拉取的 TS 宿主 + 仓颉 Harness 制品。公开接口、历史快照、受控产品验收和真实模型/资料验收分别取证。

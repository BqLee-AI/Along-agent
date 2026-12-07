## Why

生产宿主迁入现有 Bun 服务，统一公开入口、Run 生命周期和 Worker 的装配。仓颉 Harness 继续执行同一模型循环，核心迁移另立变更。

## What Changes

- 生产 Bun 接收 HTTP/SSE、编排 Run 并驱动 Worker，复用现有 TypeScript 用例和持久事实。
- 验证隔离安装的同库切换与回退，保留身份、等待点和已提交回执。
- 以生产消费者合同接替仓颉宿主专用 smoke，保持 PostgreSQL、真实 HTTP 和投递门禁。

## Impact

- Affected specs: `agent-runtime`。
- Affected code: `apps/api/src/http`、`apps/api/src/worker`、生产容器、安装入口和 CI。
- 业务路由、授权、持久状态、Harness 协议保持现行语义。

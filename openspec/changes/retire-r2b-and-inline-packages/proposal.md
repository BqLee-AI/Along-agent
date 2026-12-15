Issue: #314

# 下线 R2-B 只读意图路由、内联微小核心包与开发启动提速

## Why

仓库长期保留着默认关闭（`HARNESS_ROUTING_MODE=off`）的 R2-B 只读意图路由全家桶（`apps/embedding/` Python BGE INT8 服务、`apps/api/src/agent/routing/`、`scripts/routing/`、`packages/contracts/src/routing.ts` 及其全套护壳测试，共约 8,000+ 行）和两个仅由 `@along/api` 单独消费的微小工作区包（`packages/scheduler-core` 126 行、`packages/notifier-core` 84 行）；同时开发与本地单测入口（`dev`、`test:unit`、`test:scheduler`）在启动前无条件触发全量 `build:api` 或 `build:packages`，增加了日常修改与构建反馈延迟。本变更在不改动历史 SQL 迁移、不影响 R3 短期记忆召回、不弱化 D1 依赖纯度门禁与 D10 诚实口径扫描的前提下，彻底移除 R2-B 死重代码，将两个单消费者核心包按规则所有权内联回 API 领域目录，并通过 Bun 条件源码导出消除开发与单测阶段的冗余前置编译。

Spec：`docs/design/01-tech-stack-and-repo-structure.md` §2–§3；`docs/plans/architecture-simplification-and-performance-plan.md` §3（阶段二）；`openspec/specs/gates/spec.md`。

## What Changes

- **下线默认关闭的 R2-B 只读意图路由与 `apps/embedding/`（P2-A）**：
  - 移除 `apps/embedding/`、`apps/api/src/agent/routing/`、`apps/api/src/agent/harness/runtime-routing.ts`、`scripts/routing/`、`packages/contracts/src/routing.ts`、`openspec/changes/define-readonly-intent-routing/` 及其全部关联测试与根 `package.json` 的 `routing:calibrate` / `routing:evaluate` 脚本。
  - 移除 `bootstrap/application.ts`、`http/contracts.ts`、`http/app.ts`、`agent/run/admit-message.ts`、`agent/execution/attempt/{session,state}.ts`、`agent/harness/runtime-loop.ts`、`packages/contracts/src/{harness,index}.ts`、`scripts/local/{config,compose}.mjs` 中的 R2-B 路由钩子、`route_probe` 与 `HARNESS_ROUTING_*` 环境变量装配。
  - 保留 `apps/api/src/platform/encoder.ts` 与 `apps/api/src/features/memory/recall/semantic.ts`（R3 短期记忆字面召回及外部 `MEMORY_ENCODER_URL` 语义召回完全不受影响）；保留 `infra/migrations/0020_conversation_readonly_routing.sql`、`0032_r3_memory_vectors.sql` 及 `scripts/check-migrations.mjs` 零改动；历史数据库中已有的 `harness_routing_*` 检查点行在读取 Run 历史时继续被安全忽略。
- **按规则所有权内联微小核心包并消除开发/单测冗余前置编译（P2-B）**：
  - 将 `packages/scheduler-core` 内联至 `apps/api/src/features/tasks/scheduler/policy.ts`（经既定公开叶入口 `apps/api/src/features/tasks/notification-source.ts` 暴露 `sendKeyFor`、经 `apps/api/src/features/tasks/public.ts` 暴露调度常量），迁移单元测试至 `apps/api/test/scheduler-policy.test.ts`。
  - 将 `packages/notifier-core` 内联至 `apps/api/src/features/notifications/policy.ts`（完整保留 D10 诚实口径文案天花板），迁移单元测试至 `apps/api/test/notifier-policy.test.ts`。
  - 删除 `packages/scheduler-core/` 与 `packages/notifier-core/` 工作区包；在 `.dependency-cruiser.cjs` 与 `openspec/specs/gates/spec.md` 中将原包级规则等价转为内联规则纯度门禁（`tasks-scheduler-policy-purity` 仅允许依赖 `@along/contracts` 与 `@along/time-core`，`notifications-policy-purity` 仅允许依赖 `@along/contracts`），并同步更新 `scripts/fixtures/boundaries/`、`scripts/test/boundaries.test.ts`、`scripts/ci/select-scope.mjs` 与 `scripts/test/select-scope.test.ts`，保持 D1 越界变红证据完整。
  - 为保留的 4 个跨方共享包（`time-core`、`contracts`、`stream-protocol`、`office-materials`）增加 `"bun": "./src/index.ts"` 条件导出，同时保留 `"types": "./dist/index.d.ts"` 与 `"default": "./dist/index.js"` 供 `tsc`、Node 与 Next.js 构建消费；将根 `dev` 前置步骤从 `build:api` 收敛为 `build:packages`，移除 `test:scheduler` 的 `build:api` 前置与 `scripts/test-unit.mjs` 的无条件 `build:packages` 前置；`typecheck`、`build`、`test:integration`（需 `apps/api/dist/features/workspaces/mcp/mcp-server.js`）与 `Dockerfile` 继续保留 `build:api`。

## 非目标 / Deferred

不修改 `infra/migrations/` 下任何已合并的历史 SQL 迁移文件；不删除 `apps/api/src/platform/encoder.ts` 或改变 R3 记忆语义/字面召回行为；不在本 change 中合并仓颉同进程协议壳（阶段三 P3-A）、清理 legacy 旧授权/旧前端入口（阶段三 P3-B）、拆分前端对话 Hook（阶段四 P4-A）或修改站内提醒状态机/回执合同（阶段四 P4-B）；不触碰任何 Deferred 项（目标市场、鉴权方案、LLM 供应商、外部推送通道、计费）。本 change 不新增或扩大运行时权限。

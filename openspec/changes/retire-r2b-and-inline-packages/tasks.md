## 1. P2-A：下线默认关闭的 R2-B 只读意图路由与 `apps/embedding/`

- [ ] 1.1 删除 `apps/embedding/`、`apps/api/src/agent/routing/`、`apps/api/src/agent/harness/runtime-routing.ts`、`scripts/routing/`、`packages/contracts/src/routing.ts`、`openspec/changes/define-readonly-intent-routing/` 及其关联测试（`apps/api/test/routing-*.ts`、`apps/api/test/contracts/harness-routing-consumer.test.ts`、`apps/api/test/integration/pause-routing.test.ts`、`apps/api/test/integration/routing-authority*.test.ts`、`packages/contracts/test/routing.test.ts`、`scripts/test/local-routing-database.test.ts`）和根 `package.json` 的 `routing:calibrate` / `routing:evaluate` 脚本。
- [ ] 1.2 清理 `bootstrap/application.ts`、`http/contracts.ts`、`http/app.ts`、`agent/run/admit-message.ts`、`agent/execution/attempt/{session,state}.ts`、`agent/harness/runtime-loop.ts`、`packages/contracts/src/{harness,index}.ts`、`scripts/local/{config,compose}.mjs`、`scripts/test/local-config.test.ts` 与 `scripts/test/select-scope.test.ts` 中的 R2-B 路由钩子、`route_probe` 与 `HARNESS_ROUTING_*` 配置。
- [ ] 1.3 验证保留边界：`apps/api/src/platform/encoder.ts` 与 `apps/api/src/features/memory/recall/semantic.ts` 保持完整可用（`memory-native-wiring.test.ts` 及相关记忆单测/集成测试通过）；`infra/migrations/` 零修改；已有历史 `harness_routing_*` 检查点行不影响 Run 读取与恢复。

## 2. P2-B：内联 `scheduler-core` / `notifier-core` 与消除开发/单测前置编译瓶颈

- [ ] 2.1 将 `packages/scheduler-core/src/index.ts` 内联至 `apps/api/src/features/tasks/scheduler/policy.ts`（经 `apps/api/src/features/tasks/notification-source.ts` 暴露 `sendKeyFor`、经 `apps/api/src/features/tasks/public.ts` 暴露调度常量），将 `packages/notifier-core/src/index.ts` 内联至 `apps/api/src/features/notifications/policy.ts`（保留 D10 诚实口径文案天花板），迁移两份单元测试至 `apps/api/test/scheduler-policy.test.ts` 与 `apps/api/test/notifier-policy.test.ts`，并删除 `packages/scheduler-core/`、`packages/notifier-core/` 及其工作区依赖引用。
- [ ] 2.2 更新 `.dependency-cruiser.cjs`、`scripts/fixtures/boundaries/`、`scripts/test/boundaries.test.ts`、`scripts/ci/select-scope.mjs` 与 `scripts/test/select-scope.test.ts`：用 `tasks-scheduler-policy-purity`（仅依赖 `@along/contracts` 与 `@along/time-core`）和 `notifications-policy-purity`（仅依赖 `@along/contracts`）等价替代原包级规则，补齐越界变红与合法变绿 fixture，保持 `time-core-zero-egress`、`contracts-zod-only`、`stream-protocol-zod-only` 与 `no-web-private-api-types` 零放松。
- [ ] 2.3 为 `packages/{time-core,contracts,stream-protocol,office-materials}/package.json` 添加 `"bun": "./src/index.ts"` 条件导出（保留 `"types": "./dist/index.d.ts"` 与 `"default": "./dist/index.js"`）；将根 `package.json` 的 `dev` 前置步骤从 `build:api` 改为 `build:packages`，移除 `test:scheduler` 的 `build:api` 前置与 `scripts/test-unit.mjs` 的无条件 `build:packages` 前置（同步更新 `scripts/test/verify.test.ts`），同时保持 `typecheck`、`build`、`test:integration`（需 `dist/features/workspaces/mcp/mcp-server.js`）与 `Dockerfile` 的构建契约不变。

## 3. 全量验证、CI 门禁与归档

- [ ] 3.1 在清理 `apps/api/dist/` 与 `packages/*/dist/` 的干净状态下验证 `bun run test:unit` 无需预编即可通过，验证 `bun run verify`、`bun run depcruise`、`scripts/test/boundaries.test.ts`、`scripts/scan-copy-claims.mjs` 与 `bunx openspec validate retire-r2b-and-inline-packages --strict` 全绿。
- [ ] 3.2 全部实现 PR 的 GitHub Linux CI（`checks`、`database`、`runtime`、`history`、`integration`）全绿后，执行 `openspec archive retire-r2b-and-inline-packages`，收口 PR 写 `Closes #314`。

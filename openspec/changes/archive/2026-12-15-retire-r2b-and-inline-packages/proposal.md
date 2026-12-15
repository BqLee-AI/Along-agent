Issue: #314

# 下线 R2-B 只读意图路由、内联微小核心包与开发启动提速

## Why

仓库长期保留着默认关闭（`HARNESS_ROUTING_MODE=off`）的 R2-B 只读意图路由全家桶（`apps/embedding/` Python BGE INT8 服务、`apps/api/src/agent/routing/`、`scripts/routing/`、`packages/contracts/src/routing.ts` 及其全套护壳测试，共约 8,000+ 行）和两个仅由 `@along/api` 单独消费的微小工作区包（`packages/scheduler-core` 126 行、`packages/notifier-core` 84 行）；同时开发与本地单测入口（`dev`、`test:unit`、`test:scheduler`）在启动前无条件触发全量 `build:api` 或 `build:packages`，增加了日常修改与构建反馈延迟。本变更在不改动历史 SQL 迁移、不影响 R3 短期记忆召回与 `business` 路径、不破坏旧本地安装升级、不弱化 D1 依赖纯度门禁与 D10 诚实口径扫描的前提下，彻底移除 R2-B 死重代码，将两个单消费者核心包按规则所有权内联回 API 领域目录，并通过 Bun 条件源码导出与开发态 MCP 源码入口消除开发与单测阶段的冗余前置编译。

Spec：`docs/design/01-tech-stack-and-repo-structure.md` §2–§3；`docs/design/13-p0-bootstrap-and-ci-rules.md` §3；`docs/plans/architecture-simplification-and-performance-plan.md` §3（阶段二）；`openspec/specs/gates/spec.md`。

## What Changes

- **下线默认关闭的 R2-B 只读意图路由与 `apps/embedding/`（P2-A）**：
  - 撤销并移除未归档的旧变更 `openspec/changes/define-readonly-intent-routing/`（作为 #88 的整体退场替代，不将 #88 尚未完成的自然 shadow、受控接管或镜像许可清算标记为已通过；保留 `docs/design/19` 与历史离线记录供追溯）。
  - 删除 `apps/embedding/`、`apps/api/src/agent/routing/`、`apps/api/src/agent/harness/runtime-routing.ts`、`scripts/routing/`、`packages/contracts/src/routing.ts`、根 `package.json` 的 `routing:calibrate` / `routing:evaluate` 脚本以及 R2-B 专属测试与 `ci/gates.json` 中的 R2-B 专属 D8 消费者项。
  - **保留复用资产与非路由保护**：抽出通用 `canonicalJson` 供 `attempt/pause.ts` 与 `attempt/snapshot.ts` 保留非路由 R3 上下文/挂起模型/可信观察一致性校验；将 `apps/api/test/routing-encoder.test.ts` 中针对共享 `apps/api/src/platform/encoder.ts` 的负例迁移至独立测试文件 `apps/api/test/platform-encoder.test.ts`；将 `routing-authority-answer.test.ts` 中针对 `attempt/session.ts` 模型调用前伪造答案拦截的负例迁移保留；将 `scripts/test/local-routing-database.test.ts` 中覆盖暂停、记忆、compact 升级与历史保留的非 R2-B 数据库升级用例拆出保留为 `scripts/test/local-upgrade-database.test.ts` 并同步 `scripts/ci/database.sh`。
  - 清理 `bootstrap/application.ts`、`http/contracts.ts`、`http/app.ts`、`agent/run/admit-message.ts`、`agent/execution/attempt/{context,load,routing,session,state,tools,snapshot,pause}.ts`、`agent/execution/result/finish.ts`、`agent/compact/runtime-compact.ts`、`agent/harness/runtime-loop.ts`、`packages/contracts/src/{harness,index}.ts`、`infra/compose/compose.yaml` 与 `scripts/local/compose.mjs` 中的 R2-B 钩子、`route_probe` 与 `HARNESS_ROUTING_*` 环境变量。
  - **旧安装配置与数据兼容**：`scripts/local/config.mjs` 读取旧安装 `config.json` 时接受并静默丢弃原合法 `routing` 字段（保留其余字段 `.strict()` 校验与安装身份，后续写回不再包含 `routing`，且 `compose.mjs` 不再输出 `HARNESS_ROUTING_*` 或挂载 bundle）；保留 `apps/api/src/platform/encoder.ts` 与 `apps/api/src/features/memory/recall/semantic.ts`（R3 字面召回与可选外部 `MEMORY_ENCODER_URL` 语义召回不受影响）；`infra/migrations/` 零修改；历史数据库已存在的 `harness_routing_*` 检查点行在只读查询与恢复中继续安全忽略；仅影响原本选择 Harness 执行的新 Run，不改变 `business`、缺省 execution、GET 只读历史、同键重放与批准恢复语义。
  - P2-A 同步修复引用旧 change 或 `apps/embedding/` 路径的活动文档链接与描述（`docs/README.md`、`docs/design/19`、`docs/prd/04`、`docs/design/09`、`docs/api/conversations/conversations_routes.md`、`docs/schema/conversation-and-runs-schema.md`）。
- **按规则所有权内联微小核心包并消除开发/单测冗余前置编译（P2-B）**：
  - 将 `packages/scheduler-core` 内联至 `apps/api/src/features/tasks/scheduler/policy.ts`（经既定公开叶入口 `apps/api/src/features/tasks/notification-source.ts` 暴露 `sendKeyFor`、经 `apps/api/src/features/tasks/public.ts` 暴露调度常量），迁移单测至 `apps/api/test/scheduler-policy.test.ts`。
  - 将 `packages/notifier-core` 内联至 `apps/api/src/features/notifications/policy.ts`（完整保留 D10 诚实口径文案天花板），迁移单测至 `apps/api/test/notifier-policy.test.ts`。
  - 删除 `packages/scheduler-core/` 与 `packages/notifier-core/` 工作区包，同步更新 `apps/api/package.json`、`bun.lock`、`infra/docker/Dockerfile`、`.dependency-cruiser.cjs`、`ci/gates.json`（D1 evidence）、`scripts/fixtures/boundaries/`、`scripts/test/boundaries.test.ts`、`scripts/ci/select-scope.mjs`、`scripts/test/select-scope.test.ts` 与 `openspec/specs/gates/spec.md`，以 `tasks-scheduler-policy-purity` 与 `notifications-policy-purity` 等价保持原 D1 静态纯度门禁及越界变红证据。
  - 为保留的 4 个共享工作区包（`time-core`、`contracts`、`stream-protocol`、`office-materials`）增加 `"bun": "./src/index.ts"` 条件导出（位于 `"default"` 之前，同时保留 `"types": "./dist/index.d.ts"` 与 `"default": "./dist/index.js"` 供 `tsc`、Node 与 Next.js 构建消费）；改造 `apps/api/src/agent/tools/workspace/mcp-workspace.ts` 在源码态（`src/`）使用 `features/workspaces/mcp/mcp-server.ts`、在编译态（`dist/`）使用 `mcp-server.js`，消除干净目录 `bun run dev` 调用工作区 MCP 时依赖 `apps/api/dist/` 的断点。
  - 更新 `openspec/specs/gates/spec.md`「verify 主链覆盖」与 `docs/design/13` §3：区分源码消费入口与产物消费入口——`test:unit`、跳过 `typecheck` 的 `verify` 单元步骤与 `test:scheduler` 在 Bun 下直接消费共享包源码而不要求前置构建 `dist/`；`dev` 前置步骤收敛为 `build:packages`（满足 Next.js 共享包产物且不编 API）；Web 的 `@along/api/client-type` 继续由 `apps/api/dist/client-type.d.ts` 提供，因此 `typecheck`、`build`、`test:integration`、Web CI 与 `Dockerfile` 继续保留真实 `build:api` 前置，失败即停且不信任旧 `dist/`。

## 非目标 / Deferred

不修改 `infra/migrations/` 下任何已合并的历史 SQL 迁移文件；不删除 `apps/api/src/platform/encoder.ts` 或改变 R3 记忆语义/字面召回行为；不改变 `business` 提醒执行与批准恢复语义；不在本 change 中合并仓颉同进程协议壳（阶段三 P3-A）、清理 legacy 旧授权/旧前端入口（阶段三 P3-B）、拆分前端对话 Hook（阶段四 P4-A）或修改站内提醒状态机/回执合同（阶段四 P4-B）；不触碰任何 Deferred 项（目标市场、鉴权方案、LLM 供应商、外部推送通道、计费）。本 change 不新增或扩大运行时权限。

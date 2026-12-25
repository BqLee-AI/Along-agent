# apps/api/AGENTS.md

TS 模块化单体，同一源码支持三种角色 `api | worker | all`；PostgreSQL 16 为唯一事实源，无 Redis。先遵守根 [AGENTS.md](../../AGENTS.md)。

## 所有权与协作边界

- `src/features/<name>/` 划分业务模块所有权；`src/agent/` 持有跨功能编排与执行状态（单次 attempt 可信会话收敛在 `src/agent/runtime/`）。
- 跨模块资源关联保持 **ID-first**。只允许经声明的 `public.ts`、显式 DTO 与只读投影协作，禁止直读对方私有表、`repository` 或 `schema`（含 `import type` 与再导出）。
- 业务代码与 `platform/` 不得依赖 `http/` 实现、`elysia` 或反向导入 `bootstrap/`。D1 依赖边界由 `.dependency-cruiser.cjs` 强制校验（改边界规则同步核对 `scripts/test/boundaries.test.ts`）。
- `features/tasks/scheduler/policy.ts` 与 `features/notifications/policy.ts` 保留内联纯度门禁；`features/tasks/scheduler/policy.ts` 只额外允许 `@along/contracts` 与 `@along/time-core`，`features/notifications/policy.ts` 只额外允许 `@along/contracts`。
- 生产 Harness 与工具调用严格受可信会话控制；执行资格、预算与持久化不能绕过会话裁决，见 [design/09](../../docs/design/09-agent-runtime-and-checkpoint.md)。

## 只在所有权边界校验一次

- **外部信任边界严格校验**：HTTP 入口、反序列化、鉴权/CSRF、跨租户隔离、持久化写入边界必须完成 schema、权限与不变量校验。
- **内部可信调用链信任前置/后置条件**：已经通过所有权边界校验的内部调用，不再重复堆砌防御性校验、冗余锁、额外状态机或兜底分支。
- **假想边缘不加复杂度**：低频但真实可达且后果严重的风险（并发写入、幂等、锁序、事务边界、越权）必须核对并守住；纯想象的故障不值得提前加分支或预检。
- 新增或修改并发、事务、状态机、授权逻辑时，交付前显式核对越权、竞态、幂等与事务回滚边界。

## PostgreSQL、迁移与测试夹具

- 表结构真源位于 `src/platform/db/schema/`（Drizzle PG Schema-as-Code），通过根 `bun run db:generate` 生成前向 SQL 到 `infra/migrations/`；RLS、触发器、函数与 `along_app` / `along_worker` 最小权限等受控自定义 PG SQL 独立承载在自定义迁移中，不得硬编码 `public.` 前缀。
- 新建迁移前先 `git fetch origin main` 核对远端最新迁移号，严禁基于陈旧本地 `main` 编号；文件名须从 `0000_name.sql` 起顺序连续无重复并与 `infra/migrations/meta/_journal.json` 一致（由 `scripts/check-migrations.mjs` 扫描）。
- 禁止修改 `infra/migrations/` 下已合并的迁移文件；修复或演进一律新增迁移。
- 同事务内捕获 `23505` 等约束冲突后仍需继续提交时，必须使用 `SAVEPOINT` 或 `ON CONFLICT`，禁止裸 `try/catch` 导致外层事务中止。
- 涉及 RLS 的表必须遵守现役角色与会话变量契约；跨行更新遵循一致锁序避免死锁。
- `task_events` 只追加是 DB 级硬红线，禁止非注释 `UPDATE task_events` / `DELETE FROM task_events`。
- 编写或修改 PG 集成测试夹具前，先核对目标表最新迁移 DDL 的 `NOT NULL` / `CHECK` 约束；改动共享契约或 ViewModel 必填字段后，全仓检索同步所有测试夹具。
- 集成测试使用 `createIntegrationDatabase()` 创建独立 schema 并只清理本文件资源；竞争测试须在真实拿到写锁后设置屏障。

## 预防测试冗余

- **分层只测一次**：纯逻辑校验（正则、解析、schema 拒收、策略分支、错误码映射）只在单元测试覆盖，禁止把同一套输入边界矩阵搬进 PG 集成测试重跑；PG 集成测试只覆盖真正依赖数据库的行为（约束、事务原子性、并发锁序、RLS、持久化状态机与真实 HTTP 边界）。
- **先复用后新建，禁止按期数开平行文件**：新增覆盖默认追加到同领域现有测试文件，优先复用 `test/helpers/` 里的共享夹具；同类建数或 mock server 样板跨文件出现两处以上再抽进 `test/helpers/`。禁止按 PR 或阶段新建 `*-part2.test.ts`、`*-phase2a.test.ts` 这类平行文件并重抄一套 `seedRun` / mock 样板。
- **多样本走 `test.each`，不整块复制 `it()`**：同路径仅变化字段、角色、状态或错误码的多组用例，必须用 `test.each` 或轻量 builder 驱动，禁止复制粘贴整段建数与断言。
- **缺陷与 CR 补测只补缺口**：回应评审或修 bug 时，把回归断言并入对应场景或参数表，不为了对应每条评审编号单独再起一套重型初始化和重复流程。
- **单文件警戒线（~800 行）**：新增或修改后测试文件接近或超过 800 行时，继续写入前先核对：① 纯逻辑是否应下沉单测；② 重复建数/mock 是否应复用或抽进 `test/helpers/`；③ 相近用例能否合并为 `test.each`。确需拆分时按子能力拆清职责，不任由单文件膨胀过 1,000 行。

## 常用验证

- 单测：`bun run --bun --filter @along/api test:unit`
- 类型检查：`bun run --bun --filter @along/api typecheck`
- PG16 集成：`bun run test:integration`（或指定单个文件）
- 调度故障注入：`bun run test:scheduler`
- 正式消费者合同：`bun run test:contracts`（Linux x64 / WSL + Docker）

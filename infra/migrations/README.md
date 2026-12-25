# PostgreSQL Schema-as-Code 与迁移

`infra/migrations/` 采用 **Drizzle PG Schema-as-Code + 受控自定义 PG SQL**：

- `apps/api/src/platform/db/schema/*.ts`：152 张表的 Drizzle PostgreSQL schema 真源（按 `identity` / `platform` / `conversations` / `connectors` / `memory` / `commitments` 分域导出，由 `index.ts` 汇总；`_types.ts` 提供 `bytea` 自定义类型）。
- `infra/migrations/0000_baseline.sql`：由 `bun run db:generate` 生成的表、列、主键、唯一约束、普通外键、检查约束与索引基线（已自动剥离 `"public".` 前缀并将索引排序在外键之前，保证隔离 `search_path` 测试可用）。
- `infra/migrations/0001_pg_policies_triggers_roles.sql`：Drizzle 不原生完整表达的受控 PG 对象，包含：
  - 3 条 `DEFERRABLE INITIALLY DEFERRED` 外键、4 条跨分域避免循环依赖的外键、1 条 PG15+ 列级 `ON DELETE SET NULL (reply_run_id)` 外键；
  - 1 条含分号字面量的 `CHECK` 约束（`users_avatar_check`）和 2 条引用自定义函数的 `CHECK` 约束；
  - 全部 41 个函数与 52 个触发器（含 `task_events` 只追加、不可变修订与保护触发器）；
  - 全部 137 张表的 `ENABLE` / `FORCE ROW LEVEL SECURITY` 与 142 条 `CREATE POLICY`；
  - `along_app` / `along_worker` 表级与列级最小权限 `REVOKE`/`GRANT`（按 `pg_roles` 存在性与 `current_schema()` 幂等执行，与 [init-roles.sql](../db/init-roles.sql) 对齐）。
- `infra/migrations/meta/_journal.json`：Drizzle 迁移账本，由 [check-migrations.mjs](../../scripts/check-migrations.mjs) 校验与磁盘 SQL 一一对应。

## 日常变更流程

1. 修改 `apps/api/src/platform/db/schema/*.ts`。
2. 运行 `bun run db:generate`（入口为 [generate.ts](../../scripts/db/generate.ts)，配置见 [drizzle.config.ts](../../drizzle.config.ts)）生成新的前向迁移 SQL 并更新 `meta/_journal.json`。
3. 若本次变更涉及 RLS Policy、触发器、函数、`along_app` / `along_worker` 最小权限、或 Drizzle 未原生覆盖的 PG 特性，将对应 DDL 放入新的受控自定义 SQL 迁移并在 `meta/_journal.json` 登记；不得硬编码 `public.` 表名前缀。
4. 禁止修改已合并的 `infra/migrations/*.sql` 文件；修复或演进一律新增前向迁移。
5. 运行 `bun scripts/check-migrations.mjs` 校验编号连续性（从 `0000_` 起四位）、`_journal.json` 一致性、D5 `task_events` 只追加以及 S0 冻结别名。

## 应用与校验

- 首次初始化空开发库：显式指定 `DATABASE_URL`，执行 `sh scripts/db/apply.sh` 按序事务性应用 `infra/migrations/*.sql` 并写入 `schema_migrations(version, sha256, applied_at)`。
- 受管本机生命周期：[database.mjs](../../scripts/local/database.mjs) 基于 advisory lock 与 `schema_migrations(version, sha256, applied_at)` 逐文件事务执行迁移，校验版本前缀连续性与 SHA-256 摘要，拒绝篡改摘要、伪造账本或非空无账本数据库；生命周期验证见 [local-database.test.ts](../../scripts/test/local-database.test.ts)。
- 隔离集成测试：`apps/api/test/helpers/pg.ts` 在独立 `integration_<uuid>` schema 中直接应用 `0000_baseline.sql` 与 `0001_pg_policies_triggers_roles.sql`。

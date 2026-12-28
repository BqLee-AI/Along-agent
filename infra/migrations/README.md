# PostgreSQL 迁移

`infra/migrations/*.sql` 是表结构、索引、约束、RLS Policy、触发器、函数与 `along_app` / `along_worker` 最小权限的唯一 DDL 真源（直接使用 `pg` 参数化查询，无 ORM 镜像层）：

- `infra/migrations/0000_baseline.sql`：表、列、主键、唯一约束、普通外键、检查约束与索引基线（不含 `"public".` 前缀，索引排在外键之前，保证隔离 `search_path` 测试可用）。
- `infra/migrations/0001_pg_policies_triggers_roles.sql`：受控自定义 PG 对象（延迟外键、自定义函数与触发器、`ENABLE/FORCE ROW LEVEL SECURITY`、`CREATE POLICY`、以及按 `pg_roles` 与 `current_schema()` 幂等执行的 `along_app` / `along_worker` 表级与列级最小权限，与 [init-roles.sql](../db/init-roles.sql) 对齐）。
- 后续 `0002_*.sql` 起按四位顺序编号递增。

## 日常变更流程

1. 新增四位顺序编号的 `.sql` 迁移文件到 `infra/migrations/`，不得硬编码 `public.` 表名前缀。
2. 禁止修改已合并的 `infra/migrations/*.sql` 文件；修复或演进一律新增前向迁移（除非明确授权开发期基线重建）。
3. 运行 `bun scripts/check-migrations.mjs` 校验编号连续性（从 `0000_` 起四位）、D5 `task_events` 只追加以及 S0 冻结别名。

## 应用与校验

- 首次初始化空开发库：显式指定 `DATABASE_URL`，执行 `sh scripts/db/apply.sh` 按序事务性应用 `infra/migrations/*.sql` 并写入 `schema_migrations(version, sha256, applied_at)`。
- 受管本机生命周期：[database.mjs](../../scripts/local/database.mjs) 基于 advisory lock 与 `schema_migrations(version, sha256, applied_at)` 逐文件事务执行迁移，校验版本前缀连续性与 SHA-256 摘要，拒绝篡改摘要、伪造账本或非空无账本数据库；生命周期验证见 [local-database.test.ts](../../scripts/test/local-database.test.ts)。
- 隔离集成测试：`apps/api/test/helpers/pg.ts` 在独立 `integration_<uuid>` schema 中通过 template DB 克隆应用全部迁移。

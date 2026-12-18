# @along/api

Along 的业务宿主：Bun/TypeScript、Elysia HTTP/SSE、Better Auth 与 PostgreSQL 16；Agent Harness 与后台 Worker 均在本应用中运行。

## 运行与开发

正式 Windows 本机安装请使用仓库根目录的 [`local:*` 生命周期入口](../../docs/guides/local-lifecycle.md)，不要用开发进程替代原安装的写者。

分进程开发需要 Bun 1.4.2、独立开发数据库及 `psql`。在受保护的进程环境中设置 `DATABASE_URL`、`TZDB_VERSION=fixture-v1`、`BETTER_AUTH_SECRET`、`APP_ORIGIN`（实际 Web origin，如 `http://127.0.0.1:3100`）。模型配置另需独立的 `MODEL_PROVIDER_ENCRYPTION_KEY`，可选工作区、连接器和浏览器配置见 [环境模板](../../.env.example)。不要将真实密钥写入仓库。

仅对新建空开发库，在仓库根目录执行：

```bash
bun install --frozen-lockfile
bash scripts/db/apply.sh
bun run build:packages
bun run --filter @along/api dev
```

默认 HTTP 端口为 3000，可通过 `PORT` 设置。`ROLE=all`（默认）同时运行 API 与 Worker；`ROLE=api` 仅提供 HTTP 服务，`ROLE=worker` 仅运行后台工作。`/healthz` 检查进程响应，`/readyz` 核对时间资源和数据库连通性，不代表模型或连接器已经可用。已有正式库的迁移须走 `local:upgrade`。

## 模块与安全边界

- [`src/bootstrap/`](src/bootstrap/) 装配进程资源，[`src/http/app.ts`](src/http/app.ts) 挂载 HTTP 控制器与访问策略。
- [`src/features/`](src/features/) 按领域拥有业务逻辑及数据；模块间经公开用例、投影或事件协作，不直接写其他模块的表。
- [`src/agent/`](src/agent/) 拥有 Run、模型运行、上下文与工具执行；模型请求不替代业务授权，工作区操作受登记范围约束。
- [`src/worker/`](src/worker/) 驱动提醒调度、投递、跟进及账户后台工作。取消优先，账本只追加，触发与实际投递分开核对。
- 正式账户数据按 owner 隔离；Cookie 写入受 CSRF 校验，扩展令牌受独立路由白名单限制。审批确认与效果记录由服务端裁决，未知效果不得盲目重做。

## 验证与参考

在仓库根目录执行 `bun run build:api`、`bun run --filter @along/api test:unit`；数据库集成测试使用独立测试库执行 `bun run test:integration`。

字段协议见 [contracts](../../packages/contracts/)，HTTP/SSE 约定见 [API 文档](../../docs/api/README.md)，表结构见 [数据库迁移](../../infra/migrations/)，工程约束见 [AGENTS.md](../../AGENTS.md)。

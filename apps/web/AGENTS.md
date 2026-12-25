# apps/web/AGENTS.md

Next.js App Router 前端；直接消费源码工作区包。先遵守根 [AGENTS.md](../../AGENTS.md)。

## 分层与依赖边界

- 目录职责：`src/app/` 仅负责路由壳与同源 BFF；`src/features/<name>/{view,viewmodel,model}` 分层；`src/shared/` 仅放跨功能通用能力（`http/`、`session/`、`ui/`）；`src/shell/` 负责工作区框架。
- `model/` 禁止依赖 `view/`、`viewmodel/`、`route/`、`shell/` 或 `shared/ui/`；`features/` 禁止反向依赖 `app/`；`shared/` 禁止依赖 `features/` 或 `shell/`；禁止引入已退场的 `src/lib/` 业务目录。
- **Web → API 边界**：仅允许 `import type` 导入 `@along/api/client-type`；严禁导入 API 运行时代码或私有类型。
- 普通 Web 源码与单测禁止导入 `apps/web/e2e/` 或 `playwright-core`（由 `.dependency-cruiser.cjs` `web-non-e2e-no-e2e-or-playwright` 强制校验）。

## D2 冻结展示与 BFF

- **D2 红线**：展示层只读服务端冻结字段（如 `fire_at_local` / `wall_time` / `echo_text`），禁止 `new Date` 与 `Date.now`（Oxlint AST 规则阻塞），也不得在客户端重新换算或改写时间。
- 浏览器请求走同源 `/api/v1/*` BFF 代理与 HttpOnly 会话 Cookie，写操作携带 CSRF token。
- 文案须遵守 D10 口径天花板：只陈述已记录步骤与回执事实，不承诺必达或必然送达。
- 严禁在前端模拟 `confirm` 或替用户伪造审批决议。
- **预防测试冗余**：组件交互、空态与表单分支只在 `test/` 单测中用表驱动覆盖并复用 `test/helpers/`；`e2e/` 仅保留核心跨栈主旅程，不把细粒度校验矩阵复制到浏览器 E2E 重测。

## 常用验证

- 单测：`bun run --bun --filter @along/web test:unit`
- 类型检查：`bun run --bun --filter @along/web typecheck`（执行 `next typegen && tsc --noEmit`）
- 构建：`bun run --bun --filter @along/web build`
- E2E：`bun run test:e2e`（需 `DATABASE_URL` 或 `E2E_CONTROL_URL` 与 Chromium）

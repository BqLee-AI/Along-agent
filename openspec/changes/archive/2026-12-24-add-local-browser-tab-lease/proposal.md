# Change: 新增本机 Chrome/Edge 单标签页受控接管（Phase 2 Tab Lease）

## Why

Phase 1 已将云端隔离浏览器与共用感知/视觉/动作大脑升级到位，但在大量真实日常场景（已登录的电商/出行/公司内网/云文档/需强反爬风控或本地登录态的网站）下，云端无状态容器仍需反复重新登录或受风控拦截。用户明确希望云端 AI 能够直接操控本机 Chrome/Edge 中正在浏览的网页，同时又不能破坏 Along 既有的账户隔离、`extension_token` 最小权限边界与不可逆写操作防误触底线。

Phase 2 引入**显式单标签页租约（Tab Lease）+ 服务端一次性动作账本 + 复用 Phase 1 共用大脑**的本机受控接管轨：用户在本机浏览器侧栏主动点击「接管当前标签页」并由浏览器弹出原生 `debugger` 授权后，AI 仅在被授权的这 1 个标签页与获准域名内执行动作，高风险提交动作在真正点击/回车前停下请求一键批准，且任何时刻均可通过浏览器原生「取消」、关闭标签页或侧栏「停止控制」即时熔断。

## What Changes

- **新增 `local-browser-control` 能力规范**：
  - 引入 1 个最小数据库迁移（`0095_local_browser_leases.sql`，含 RLS 与 `app_runtime` 窄权限）：新增 `local_browser_leases`（单标签页租约，绑定 `owner_id`、`extension_token_id`、`allowed_origins`、单次 `run_id` 与短心跳 TTL）与 `local_browser_commands`（一次性动作账本，`UNIQUE(invocation_id)`）。
  - 复用 `apps/api/src/db/signal-hub.ts`（PostgreSQL `LISTEN/NOTIFY`，不引入 Redis）驱动跨进程（`ROLE=api|worker|all`）HTTPS 长轮询派发与即时取消/吊销唤醒。
  - 在 `apps/extension/` 通过 `optional_permissions: ["debugger"]` 实现单标签页 CDP 执行器，复用 Phase 1 融合感知（Shadow DOM + 非语义控件）、局部涂黑遮盖与 Set-of-Mark、动作原语与 ≤4 步 `batch`；新增高影响提交/不可逆动作执行前拦截与三路即时熔断。
- **扩展 `tool-gateway` 与 `conversations` 规范**：
  - `browser_use` 支持双后端路由（云端隔离 runner 与本机 `local_browser_lease_id`），复用 Phase 1 的 40 轮步数预算、`#424` 内存态多模态通道（PG/`snapshot v4` 零 base64）、历史观察投影与可信 Runtime 直发已批准动作。
  - 严格保持既有 `extension_token` 零特权门禁（`POST /api/v1/bots` 403、`EXTENSION_MINIMAL_TOOL_ALLOWLIST` 与 `browser-extension-isolation.test.ts` 不放宽）；仅向 `/api/v1/local-browser/leases/*` 及绑定到同一 `extension_token_id` 的本机浏览器 Run 恢复端点开放窄路径。
  - 侧栏与 Web 均支持发起/查看已授权标签页任务、一键放行跨站跳转、一键「批准并继续」及即时停止控制。

## Impact

- 关联 Issue：`Refs #426`（Phase 2；Phase 3 受控个人助理闭环留后单独变更）
- 影响规范：`openspec/specs/local-browser-control/spec.md`（新增）、`openspec/specs/tool-gateway/spec.md`、`openspec/specs/conversations/spec.md`
- 影响模块：`infra/migrations/0095_local_browser_leases.sql`、`infra/db/init-roles.sql`、`packages/contracts/`、`apps/api/src/{db/signal-hub.ts,http/extension-policy.ts,features/local-browser/,agent/run/,agent/tools/browser-use.ts}`、`apps/extension/`、`apps/web/`、`docs/design/{browser-extension,26-general-browser-use}.md`
- 分阶段实施计划：拆分为 3 个独立叠栈 PR（P2-1 后端租约/命令账本底座与迁移 `0095` → P2-2 MV3 扩展单页 CDP 执行器与侧栏 UI → P2-3 共用大脑双后端接入、Web 入口与文档收口）。

## 1. Phase 2-1：单标签页租约与一次性命令账本底座（迁移 0094）

- [ ] 1.1 新增迁移 `infra/migrations/0094_local_browser_leases.sql`（新建 `local_browser_leases` 与 `local_browser_commands` 表，启用 `ENABLE/FORCE ROW LEVEL SECURITY`、`UNIQUE(invocation_id)` 一次性派发约束、心跳与状态索引），生成 `scripts/local/baselines/0094-checks.json`，同步 `infra/db/init-roles.sql` 与全部 `scripts/test/local-*.test.ts` 版本基线（超时保持 `90_000`）
- [ ] 1.2 在 `packages/contracts/` 定义严格校验的本机单页租约、命令、动作前待批摘要与结果 DTO（不破坏任何现有 `.strict()` 夹具）
- [ ] 1.3 在 `apps/api/src/db/signal-hub.ts` 新增 `local_browser` 跨进程唤醒主题；在 `apps/api/src/features/local-browser/` 实现租约创建、列表、心跳续租、跨站显式授权、即时吊销、长轮询认领（`next-command`）、一次性结果提交与动作前审批决议用例
- [ ] 1.4 在 `apps/api/src/http/extension-policy.ts` 仅新增 `/api/v1/local-browser/leases/*` 窄路径及本机租约绑定 Run 的受限恢复路径，严守 `POST /api/v1/bots` 前置 403、`EXTENSION_MINIMAL_TOOL_ALLOWLIST` 与既有扩展隔离边界零退化，并补齐 API 单元与 PG16 集成测试

## 2. Phase 2-2：Chrome/Edge MV3 单页 CDP 执行器与侧栏接管 UI

- [ ] 2.1 在 `apps/extension/public/manifest.json` 仅新增 `optional_permissions: ["debugger"]`（保持固定 `permissions` 为 `sidePanel`、`activeTab`、`scripting`、`storage` 与 `background.ts` 零被动监听），并更新 `apps/extension/test/manifest.test.ts`
- [ ] 2.2 实现单标签页 CDP 执行器：通过用户显式手势请求 `debugger` 并仅 attach 目标 `http(s)` 标签页（拒绝 `chrome://`/`edge://`/`chrome-extension://`/`file://`/无痕页），复用 Phase 1 融合 DOM/Shadow DOM 感知、局部涂黑遮盖截图 + Set-of-Mark（绝不读取输入框值/cookie/storage）以及 `observe`/`click`/`hover`/`fill`/`select`/`press`/`scroll`/`wait_for`/`dialog`/`extract`/`batch`（≤4 步）动作原语
- [ ] 2.3 实现执行端硬护栏：同源锁（跨站立即停下返回 `origin_changed` 等待本人显式授权）、高影响提交/不可逆动作执行前拦截（返回可读 `pending_action` 摘要与冻结摘要而非直接点击）及三路即时熔断（Chrome 原生调试条取消 / 关闭标签页 / 侧栏停止按钮）
- [ ] 2.4 在 `apps/extension/src/{api-client,state,sidepanel}.ts` 实现侧栏「接管当前标签页」、实时动作状态与停止按钮、跨站一键放行、高风险动作一键「批准并继续」及长轮询生命周期管理，补齐扩展单元测试

## 3. Phase 2-3：共用大脑双后端接入、Web 入口与文档收口

- [ ] 3.1 在 `apps/api/src/agent/run/admit-message.ts` 与 `admission/allowlist.ts` 支持传入 `local_browser_lease_id` 发起受控本机浏览器 Run（核验 owner、Bot 已开启 `browser_use`、租约活跃且未绑定他 Run，收敛 `allowlist = ['browser_use']` 与 40 轮步数预算，严守普通对话 0 token 膨胀与扩展无租约请求的最小白名单隔离）
- [ ] 3.2 在 `apps/api/src/agent/tools/browser-use.ts` 与 `apps/api/src/agent/runtime/runtime-loop.ts` 实现云端隔离 runner 与本机 Tab Lease 双后端分流，复用 Phase 1 `#424` 内存态多模态通道（PG/`snapshot v4` 零 base64）、历史观察投影、可信 Runtime 审批恢复直发固定动作及取消优先语义
- [ ] 3.3 在 `apps/web/src/features/conversations/` 支持查看与选择本人当前活跃的本机 Chrome/Edge 标签页租约发起任务、展示本机接管状态/跨站放行/一键「批准并继续」与即时停止按钮，并补齐 API/Web 回归与集成测试
- [ ] 3.4 原地更新 `docs/design/browser-extension.md`、`docs/design/26-general-browser-use.md` 与 `docs/README.md`，通过全套门禁（`bun run verify`、`bun scripts/check-docs-links.mjs`、`openspec validate --all --strict`、`browser-extension-isolation.test.ts`）并在收口时归档本变更

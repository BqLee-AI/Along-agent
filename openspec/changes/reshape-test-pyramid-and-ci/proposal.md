# Change: 重塑测试金字塔、抽离公共测试夹具与加速 CI（#332）

## Why

当前仓库测试资产（513 文件 / 112,886 行）与生产代码（708 文件 / 113,829 行）接近 1:1，结构呈明显“倒金字塔”：重型 PG16 集成测试占 ~59%、单元测试仅 ~27%、真实 Web Playwright E2E 为 0%；同时 20+ 个测试文件各自复制粘贴 DOM/Pool/Bot 夹具样板、`checks` 在同一次 CI 内把单测/lint/depcruise 重复执行 2–3 遍、`remote-mcp-client.test.ts` 硬等待 15 秒真实超时、`history` 仅 8 个升级文件耗时 4–5 分钟、`apps/web` 大量核心页面零覆盖且堆积 238+ 处脆弱中文文案断言。本变更以四条工程原则——**测试金字塔、参数化合并相似用例、行为导向命名、按生产代码标准评审与归属**——分四批系统重塑测试体系并压降 CI 耗时，同时严格保留 D1–D10 与 `ci/gates.json` 声明的 D8 正式消费者有效行为覆盖不缩水。

## What Changes

分四批独立实施（每批独立通过适用 CI 验证与独立深度 Code Review）并最终收口归档：

- **批次 T1（立规范 + 抽公共测试夹具 + 消除 CI 冗余与耗时瓶颈）**：
  - 在 `CONTRIBUTING.md` 补齐测试金字塔分层、表驱动参数化、行为命名、禁用手工重复夹具与按生产代码标准评审/目录归属规范（配套 `.github/CODEOWNERS`）。
  - 抽出 Web 公共夹具（`apps/web/test/helpers/{dom,envelopes}.ts`）与 API 公共夹具（`apps/api/test/helpers/` 统一 PG16 Pool/重置、`seedFixtureBot` 与受控模型夹具），收编 16–24 份跨文件复制粘贴样板，保持文件级隔离。
  - 消除 `.github/workflows/ci.yml` + `scripts/ci/checks.mjs` 同一次 `checks` 作业内重复运行 `oxlint`、单元测试、`depcruise` 及第三次全量 `verify` 的纯浪费（保留源码态验证前后均无 `dist/` 断言、未执行源码态验证时的完整分域检查、`Check tooling` 真实前置证据及 `select-scope.mjs` 步名与祖先复用语义，绝不跨 job 共享状态）。
  - 消除 `apps/api/test/remote-mcp-client.test.ts` 的 15 秒真实等待（支持注入测试短超时并保留 15,000ms 默认值断言）。
  - 优化 `scripts/ci/database.sh` 与现有全部 8 个历史升级测试入口（含 `local-116-convergence.test.ts` 与 7 个 `local-*-database.test.ts`）的并行度与只读 PG 公共前缀模板库复用（按实际 SQL 内容哈希与历史变体区分等价性、禁止复用被测迁移/升级/分叉/回滚之后状态、关闭源连接后并行克隆至独立可写库），保持全部历史变体与 `database.sh` 内无 `dist/` 调度（D9）及工作区 MCP 验证零缩减。
- **批次 T2（重塑后端测试金字塔底层：规则下沉 + 参数化 + 行为命名 + 补齐薄弱域）**：
  - 拆解 1,000–3,500 行巨型集成测试文件，将纯规则、参数校验、状态转移、权限交集与拒绝矩阵下沉至毫秒级 `test.each` 参数化单元测试；PG16 集成测试收敛到真实事务、并发锁、回滚、跨进程 `NOTIFY` 与 IO 边界，并按业务域拆分避免超长巨石文件；对下沉或合并的高风险测试附行为迁移映射。
  - 按“可观察行为而非内部实现”规范重命名模糊或耦合内部函数/表结构的测试标题。
  - 补齐后端/扩展薄弱或零覆盖入口单测（`apps/extension/src/background.ts`、`api/features/skills`、`api/features/standing-tasks`、`api/bin/*` 参数与边界校验）。
- **批次 T3（前端去脆弱文案断言 + 补齐核心页面单元/组件覆盖）**：
  - 清理高频脆弱中文 `.toContain(...)` 断言（`chat-presentation`、`email-connector`、`oversight`、`office-learning`、`tencent-docs` 等），改为语义角色（role/ARIA）、禁用/可操作状态、出站请求载荷与结构化数据断言（保留 D10 安全口径红线与真实业务回执断言），参数化合并同类状态渲染用例并附高风险断言迁移映射。
  - 为零触达或低覆盖的前端核心模块（`web/features/{news,account,approvals,reminders,conversations}` 与 `web/shell`）补充基于公共夹具的快速行为单测。
- **批次 T4（建立少量高价值真实 Web Playwright E2E，封顶测试金字塔）**：
  - 在 `apps/web/e2e/` 建立 5–6 条精简、高信号的真实浏览器 Playwright E2E 核心旅程（登录/CSRF/401 只读恢复、新对话实时 SSE 与刷新只读恢复、提醒创建/详情/取消、受管资料与文档审批页批准/拒绝、在途停止与切页不中断），对接真实 Next.js + API + PG16 + 本地受控模型夹具，并同步在 `scripts/test-unit.mjs` 与 `scripts/ci/checks.mjs` 实现与 Bun 单测发现入口的双向隔离（不扩大 lint/typecheck/depcruise 忽略范围）。
  - 在 CI 接入按确定触发矩阵执行的独立 `web-e2e` 作业（明确区分于 `browser` 隔离浏览器沙箱服务，混合变更取并集、完整范围强制执行、初期不参与祖先复用），由 `integration` 严格核对预期状态。

## Impact

- Affected specs: `gates`
- Affected code & CI: `.github/workflows/ci.yml`, `.github/CODEOWNERS`, `CONTRIBUTING.md`, `scripts/test-unit.mjs`, `scripts/ci/{checks,select-scope}.mjs`, `scripts/ci/database.sh`, `apps/api/test/`, `apps/web/test/`, `apps/web/e2e/`, `apps/extension/test/`, `scripts/test/`
- Affected docs（归档 PR 同步）: `docs/design/13-p0-bootstrap-and-ci-rules.md`, `docs/README.md`, `CONTRIBUTING.md`
- Explicitly untouched: `infra/migrations/`（零修改）、安全内核 5 条、D1–D10 门禁与 `ci/gates.json` 声明的 D8 正式消费者有效行为覆盖、Deferred 产品决策。

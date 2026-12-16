## 1. 批次 T1：立规范 + 抽公共测试夹具 + 消除 CI 冗余与耗时瓶颈

- [x] 1.1 确立测试工程规范与归属：更新 `CONTRIBUTING.md` 明确测试金字塔分层、表驱动参数化（`test.each`）、行为命名、公共夹具复用及按生产代码标准 CR；新增 `.github/CODEOWNERS` 明确各业务与测试目录的归属责任。
- [x] 1.2 抽离并推广 Web 公共测试夹具：新建 `apps/web/test/helpers/{dom,envelopes}.ts`，统一 `happy-dom` `Window` 创建/清理、`globalThis` DOM/fetch 隔离恢复与标准 envelope/SSE 响应构造；迁移 `apps/web/test/` 中手工复制 `new Window` / `Object.defineProperty(globalThis, ...)` / `envelope` / `ok` 样板的文件（目标覆盖 16–22 份测试文件，保持文件级隔离不共享可变状态）。
- [x] 1.3 收编 API 公共测试夹具：扩展 `apps/api/test/helpers/` 统一 PG16 `Pool` 创建与安全回收、`seedFixtureBot` 与受控模型夹具辅助，消除 24 份重复 `new Pool` 与 19 份重复建 Bot 样板，保持文件级隔离。
- [x] 1.4 消除 `checks` 作业同次重复执行与 15 秒真等待：
  - 更新 `.github/workflows/ci.yml` 与 `scripts/ci/checks.mjs`：保留源码态验证（`verify -- --skip typecheck`）执行前后均断言目标 `dist/` 不存在；仅当同一 `checks` job 内前置源码态验证实际成功时，后续分域步骤跳过已被等价覆盖的子检查（`lint`、`depcruise`、治理脚本、`unit`）并继续执行独有的构建、`typecheck` 与应用 `build`（`Check tooling` 须核对前置步真实成功，禁止空步骤作为独立成功证据）；未执行源码态验证时（如 Web-only、祖先复用后仅剩 Web）保留完整分域检查；移除重复的第三次全量 `verify` 步骤，且绝不跨 job 共享状态；同步补齐 `scripts/test/verify.test.ts`、`scripts/test/scripts.test.ts` 与 `scripts/test/select-scope.test.ts` 覆盖 Web-only、祖先复用后仅剩 Web、源码态失败、完整范围与全部复用五类场景；
  - 改造 `apps/api/test/remote-mcp-client.test.ts` 的 15 秒真实超时等待（支持可注入 `deadlineMs` 测试短超时，并显式断言生产默认值为 15,000ms）。
- [x] 1.5 优化 `history` 数据库升级测试耗时并保证历史基线等价性：更新 `scripts/ci/database.sh` 与现有全部 **8 个**历史升级测试入口（显式含 `scripts/test/local-116-convergence.test.ts` 与 7 个 `scripts/test/local-*-database.test.ts`），仅对与被测行为无关、按实际 SQL 内容哈希与历史变体区分等价性的迁移公共前缀建立只读模板库（禁止仅按版本号缓存，禁止复用被测初始化、升级、分叉、失败回滚或只读重启之后的状态），模板准备并关闭全部源连接后再并行 `CREATE DATABASE ... TEMPLATE` 克隆至独立可写库；模板/克隆/worker/清理失败均显式报错；并行度（如 `--parallel=4`）以隔离实测为准，保持全部历史变体与 `database.sh` 内无 `dist/` 调度（D9）及工作区 MCP 验证零缩减。

## 2. 批次 T2：重塑后端测试金字塔底层（规则下沉 + 参数化 + 行为命名 + 补齐薄弱域）

- [x] 2.1 拆解并参数化巨型集成测试：对 `harness-native.test.ts`、`harness-authority.test.ts`、`target-continuation.test.ts`、`proactive-service.test.ts` 等超千行集成测试进行分层梳理——纯策略/校验/权限矩阵下沉至快速 `test.each` 单元测试，PG16 集成测试仅保留真实数据库事务、并发锁、回滚、跨进程 `NOTIFY` 与 IO 边界并按内聚业务域拆分为易维护文件；保持 `ci/gates.json` 声明的 D1–D10 与 D8 正式消费者集合、唯一通过/不可跳过/缺失即红与有效行为覆盖零削弱，并在 PR 正文附高风险测试迁移映射（原保护行为 → 新测试位置/参数行 → 保留的真实边界 → 验证证据）。
- [x] 2.2 统一行为导向测试命名：治理绑定内部函数名、内部表/列名或纯实现细节的测试描述，改为表达用户/协议可观察行为与边界条件。
- [x] 2.3 补齐后端与扩展薄弱入口快速单测：为 `apps/extension/src/background.ts`（当前 0% 触达）、`apps/api/src/features/skills/`、`apps/api/src/features/standing-tasks/` 纯规则与 `apps/api/src/bin/*` 参数解析及边界校验补充快速单元测试。

## 3. 批次 T3：前端去脆弱文案断言 + 补齐核心页面单元/组件覆盖

- [x] 3.1 替换高频脆弱中文文案断言并参数化合并：重构 `apps/web/test/{chat-presentation,email-connector,oversight,office-learning,tencent-docs}.test.ts` 等测试，将脆弱中文 UI 提示语 `.toContain(...)` 替换为语义角色（role/ARIA）、禁用/可操作状态、实际请求载荷与关键结构数据断言（保留 D10 安全口径红线与关键业务回执事实断言），并用 `test.each` 合并同类状态渲染用例；在 PR 正文附被替换高风险断言的行为迁移映射（原保护行为 → 新断言位置 → 保留的真实边界 → 验证证据）。
- [x] 3.2 补齐核心前端页面/视图行为单测：复用 T1 公共 DOM 夹具，为 `web/features/news`（当前 0 覆盖）、`web/features/account`、`web/features/approvals`、`web/features/reminders`、`web/features/conversations` 核心面板及 `web/shell` 补充快速组件/状态行为测试。

## 4. 批次 T4：建立少量高价值真实 Web Playwright E2E（封顶测试金字塔）

- [x] 4.1 搭建 `apps/web/e2e/` Playwright 真实浏览器 E2E 基础设施与 5–6 条核心端到端旅程（对抗真实 Next.js + API + PG16 + 本地受控模型服务），并同步更新 `scripts/test-unit.mjs`、`scripts/ci/checks.mjs` 与发现测试，确保根 `test:unit`、无 `dist/` verify 与 Web 分域单测均不收集 `apps/web/e2e/`（不扩大 lint/typecheck/depcruise 忽略范围，普通 Web 单测完整发现）：
  - 旅程 1：正式登录、Session Cookie/CSRF 保护与受保护页 401 重登只读恢复；
  - 旅程 2：新对话发送消息、真实 SSE 流式增量呈现与刷新页面只读恢复；
  - 旅程 3：明确提醒直接创建、任务列表/详情核对与显式取消；
  - 旅程 4：受管资料编辑与独立文档审批页（完整冻结预览、授权并继续 / 明确拒绝）；
  - 旅程 5：在途 Run 显式停止及跨工作区标签切换不中断当前对话连接边界。
- [x] 4.2 接入 CI 独立 `web-e2e` 作业：在 `.github/workflows/ci.yml` 与 `scripts/ci/select-scope.mjs` 新增按确定触发矩阵执行的 `web-e2e` 作业（覆盖 `apps/web/{src,e2e,package.json,vendor}`、E2E 配置/锁文件、共享契约、`infra/migrations` 及核心 API 入口；纯文档/普通 Web 单测/`browser-runner` 变更不触发；混合修改取并集；完整范围/未知路径强制执行；初期不参与祖先复用），并由 `integration` 严格核对预期状态（选中须 `success`、未选中须 `skipped`，缺字段/意外跳过/失败/取消均阻塞）；同步补齐 `select-scope.mjs` 触发与失败阻塞测试。

## 5. 验证、量化统计与归档

- [ ] 5.1 T1–T4 全部实施 PR 均通过适用 GitHub Linux CI 验证（按提交/合并树如实区分「本次实际执行」「祖先复用」「按范围未选中」，不把少跑检查计为提速；涉及 CI/跨端核心范围的批次按需在对应合并树上取得同范围真实全量实跑对比，分列 job 墙钟时间、总 runner 机时与实际执行测试集）与独立深度 Code Review（按生产代码标准审阅可读性、参数化、行为命名、行为迁移映射与覆盖无削弱，Approve 且 P0/P1 为 0），并在 PR 正文如实披露测试行数净变化、金字塔比例变化与实测耗时对比。
- [ ] 5.2 四批均合并后，独立归档 `openspec/changes/reshape-test-pyramid-and-ci`，同步长期文档（`docs/design/13-p0-bootstrap-and-ci-rules.md`、`docs/README.md`、`CONTRIBUTING.md`）并关闭 Issue #332。

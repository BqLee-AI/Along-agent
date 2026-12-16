## MODIFIED Requirements

### Requirement: verify 主链覆盖

一键 verify SHALL 保留 `bun run verify` 本地完整入口，按既有顺序执行 lint、typecheck、depcruise、gate-manifest、gates-executable、frozen-names、copy-claims、unit、OpenSpec 严格校验与阻塞式 format:check；CI 按受影响分域执行对应检查。构建前置不得省略门，任一步失败即停并报告步名及非零退出码。保留的 4 个共享工作区包（`time-core`、`contracts`、`stream-protocol`、`office-materials`）提供 `"bun"` 源码条件导出与 `"types"`/`"default"` 编译产物导出：Bun 源码消费入口（独立 `bun run test:unit`、`verify` 跳过 `typecheck` 后的 `unit` 步骤及 `bun run test:scheduler`）SHALL 直接消费共享包源码，不依赖预先生成的 `packages/*/dist/` 或 `apps/api/dist/`；需要编译产物或声明文件的入口（`build`、`typecheck`、`test:integration`、Web `@along/api/client-type` 消费路径、Next.js 开发前置 `build:packages`、Docker 镜像及 CI 对应分域）SHALL 在干净 checkout 上自行完成所需真实构建，不依据旧 `dist/`、跨 job 产物或持久完成标记判定已准备。在同一 CI `checks` job 内，若无 `dist/` 源码态门禁（`verify -- --skip typecheck`）已实际成功完成全仓 lint、depcruise、治理脚本与单元测试，后续分域步骤 SHALL 仅执行尚未完成的编译产物构建、`typecheck` 与应用 `build`，不得在同一 job 内重复执行相同单测或再次运行整条 `verify`；但不得跨 job 共享该状态或省略任一必需门禁。

#### Scenario: 本地完整验证与 CI 去重分域验证

- **WHEN** 在干净安装后运行 `bun run verify`，或在 CI `checks` job 中选择多个受影响分域（如 `api` + `web` + `packages`）
- **THEN** 本地 `bun run verify` 完整顺序执行全部门禁且任一步失败即停；CI `checks` job 在无 `dist/` 源码态完成一次全仓 lint、depcruise、治理脚本与单元测试后，后续分域步骤仅执行尚未运行的构建、typecheck 与应用构建，零重复单测且保留既有步名与全量覆盖（映射 D1/D2/D10）

#### Scenario: 格式错误不是非阻塞警告

- **WHEN** 被检查文件存在 oxfmt 格式错误
- **THEN** format:check、verify 与 checks 返回失败，不使用 continue-on-error 或退出码吞并放行

#### Scenario: 治理脚本失败阻止后续步骤

- **WHEN** gate-manifest、gates-executable、frozen-names 或 copy-claims 任一步失败
- **THEN** verify 报告失败步名并中止后续步骤，原禁词/口径与缺执行检查不因优化跳过

#### Scenario: 冻结名检查不随 CI 分域省略

- **WHEN** CI 选择任意变更范围或沿用历史成功结果
- **THEN** checks 仍扫描 apps、packages、infra 中的交付代码，冻结别名违规使 checks 失败，不要求选中 tooling 分域

#### Scenario: 产物消费入口在干净 checkout 自行恢复构建依赖

- **WHEN** 干净 checkout 尚无 workspace dist，独立执行需要编译产物或声明文件的 build、typecheck、Web 类型检查或 `test:integration` 入口
- **THEN** 被依赖的共享包或 API 先完成真实构建，消费者随后执行，不以旧 dist 或跨 CI job 文件共享充当构建前置

#### Scenario: 源码消费单测入口在无 dist 或跳过 typecheck 时独立运行

- **WHEN** 干净 checkout 尚无 `packages/*/dist` 与 `apps/api/dist`，独立运行 `bun run test:unit` 或运行跳过 `typecheck` 的 `bun run verify -- --skip typecheck`
- **THEN** unit 通过共享包 `"bun"` 源码导出直接执行完整单元测试集合并通过，无需前置 `build:packages` 或 `build:api`；开发态 API 源码启动时工作区 MCP 同样解析源码入口而不因缺失 `apps/api/dist/` 失败

#### Scenario: 准备失败不运行消费者

- **WHEN** 依赖包构建或 typecheck 返回非零退出码
- **THEN** 调用入口失败，后续 unit 或消费者不运行，不把准备失败状态复用为成功

### Requirement: CI 按变更范围验证

CI SHALL 保留 `checks`、`database` 和 `integration` 三个 required checks，分别负责静态/单元/Web 构建、PostgreSQL/历史升级、生产镜像合同/Compose 以及全部选中重型作业（`runtime`、`database`、`history`、`browser`、`web-e2e`）的汇总核对。PR 按累计 diff、main push 按 before diff 选择受影响检查的并集。历史升级验证（`history`）SHALL 保持全部历史迁移、失败回滚与只读保护断言完整执行，允许在同一 PG16 实例内通过并行 worker 与 PostgreSQL 模板库（`CREATE DATABASE ... TEMPLATE`）消除重复空库建表开销。三项 required checks 均须成功；跳过或沿用的检查不得记为本次执行。

#### Scenario: 文档与 Web 变更

- **WHEN** PR 仅修改允许的文档路径
- **THEN** 运行文案、OpenSpec 和格式检查，不构建应用或启动数据库、Compose 或 E2E
- **WHEN** PR 或 main push 修改 `apps/web/` 源码、路由、代理或 E2E 测试
- **THEN** 运行 Web 的 lint、类型检查、单元测试、依赖边界、构建及按范围选中的真实浏览器 `web-e2e` 关键旅程，不启动无关的 `browser-runner` 沙箱作业；Web 依赖清单、代理及 vendor 变化继续保留受影响的生产镜像校验

#### Scenario: 已知 API 业务源码或数据库测试变更

- **WHEN** PR 只修改已列出的非 identity API 业务模块 TypeScript 源码，可混合允许的文档或 API 集成测试
- **THEN** 保留数据库约束、完整 API 集成、生产运行时合同及 Compose 检查，跳过不依赖这些源码的历史升级测试
- **WHEN** PR 只修改允许的独立 API 数据库集成测试，可混合允许的文档
- **THEN** 使用真实 PostgreSQL 和原迁移运行每个修改的测试文件，不运行未选中的测试、历史升级、生产运行时合同或 Compose
- **WHEN** 修改 `ci/runtime-tests.txt` 列出的集成文件
- **THEN** 在生产镜像内执行。共享数据库及 identity 变更保留历史升级检查（允许在隔离 PG16 内使用模板库克隆加速）
- **WHEN** 同时修改多个已知范围
- **THEN** 执行各范围所需检查的并集，不自动扩大为所有检查

#### Scenario: 未知或完整范围

- **WHEN** 涉及未知路径/状态、无效或不可用 base、空 diff，或非 push/PR 事件
- **THEN** 运行完整静态检查、Web 构建、真实数据库与历史升级、生产运行时合同、Compose 全新卷及选中 E2E 检查
- **WHEN** PR 或 main push 只删除或重命名允许的文档
- **THEN** 同时检查新旧路径，运行文档检查，不因文件状态单独触发重集成

#### Scenario: 完整范围任一检查失败

- **WHEN** 完整范围的数据库、历史升级、调度、契约、Compose、`web-e2e` 或静态检查中任一失败或取消
- **THEN** 对应 job 不成功，required checks 的合并条件不满足；数据库与正式镜像检查独立运行，不共享可变数据库，不用退出码吞并放行

#### Scenario: 未变化输入沿用已执行证据

- **WHEN** 同一 PR 的祖先版本已有成功检查，可确认其实际执行的合并树，目标分支 SHA、执行树中该检查相关输入及 CI 定义均未变化，且此前实际执行范围覆盖本次所需范围
- **THEN** 可省略该检查并关联原运行；当前变更的检查仍执行
- **WHEN** 原检查失败、跳过、未完成，或输入/目标分支变化、执行树未知、证据查询不可用或超时
- **THEN** 不得以该记录放行，正常执行受影响检查

## ADDED Requirements

### Requirement: 测试金字塔分层与生产级测试治理

仓库测试体系 SHALL 遵循测试金字塔结构与生产级代码质量标准：大量毫秒级单元测试覆盖纯规则、校验、状态转移、权限交集与组件行为；适量集成与契约测试聚焦真实 PostgreSQL 约束、事务锁序、回滚、跨进程通知、MCP/文件 IO 与 D8 双入口合同；少量关键真实浏览器 E2E 覆盖核心端到端用户旅程。新增与重构测试 SHALL 满足：① 复用共享测试夹具（Web `apps/web/test/helpers/` 与 API `apps/api/test/helpers/`），禁止跨文件复制粘贴 DOM/Pool/Bot 初始化样板，同时保持文件级隔离不共享可变状态；② 对同类输入/权限/错误矩阵采用参数化（`test.each`）合并相似用例；③ 测试命名表达可观察行为与边界条件而非内部实现细节，除 D10 安全口径红线外避免依赖脆弱 UI 文案字符串；④ 测试目录具备明确代码归属（`.github/CODEOWNERS`）并按生产代码标准执行 Code Review，重构过程不得削弱 D1–D10 与 D8 有效行为覆盖。见 `CONTRIBUTING.md` §6 与 `docs/design/13-p0-bootstrap-and-ci-rules.md` §4。

#### Scenario: 纯规则下沉单测与参数化不削弱数据库及安全边界

- **WHEN** 将纯策略、参数校验或权限组合用例从重型 PG16 集成测试下沉为 `test.each` 参数化单元测试，并收敛跨文件重复夹具
- **THEN** 单元测试毫秒级独立通过且不依赖数据库，保留的 PG16 集成测试继续覆盖真实事务、锁、并发与回滚边界，D1–D10 与 D8 必需消费者全部通过且无有效行为覆盖缺失

#### Scenario: 语义行为断言替代脆弱中文 UI 文案匹配

- **WHEN** 重构前端组件与交互测试，调整非安全红线的界面提示文案
- **THEN** 测试通过语义角色、禁用/可用状态、实际网络请求载荷与关键数据事实断言行为，不再因普通文案微调误红；D10 安全口径红线仍由扫描门与对应语义断言严格守护

#### Scenario: 超时测试不以长真实等待拖慢单元测试套件

- **WHEN** 单元测试验证连接或请求截止时间（如 15 秒默认超时）与调用方主动取消的区分行为
- **THEN** 生产代码保持原默认截止时间（并由单元测试显式断言默认值），超时触发分支通过可注入短超时完成真实中断行为验证，不在每次单测中硬等待十余秒

### Requirement: 真实 Web 浏览器关键旅程 E2E 门禁

CI SHALL 提供独立的 `web-e2e` 作业运行 `apps/web/e2e/` 中的少量高价值真实浏览器 Playwright E2E 测试，覆盖真实 Next.js + API + PostgreSQL 16 + 本地受控模型服务闭环下的核心用户旅程（登录与 401 只读恢复、新对话实时 SSE 与刷新只读恢复、提醒直接创建与取消、受管资料与文档审批页批准/拒绝、在途显式停止与切页不断连）。`web-e2e` SHALL 与现有 `browser`（`apps/browser-runner` 隔离沙箱服务）职责分离，按 `select-scope.mjs` 影响范围触发，并纳入 `integration` 必需汇总核对；严禁把细粒度业务边界矩阵堆入 E2E。见 `docs/design/13-p0-bootstrap-and-ci-rules.md` §4。

#### Scenario: 核心端到端用户旅程在真实浏览器通过验证

- **WHEN** PR 修改 Web 核心页面、代理、会话流或相关 API 契约并触发 `web-e2e` 作业
- **THEN** 真实 Chromium 经 Playwright 驱动 Next.js 与真实 API/PG16 完成 5–6 条核心旅程验证；任一旅程失败均导致 `web-e2e` 与 `integration` 失败阻塞合并

#### Scenario: Web E2E 与 browser-runner 沙箱作业独立触发

- **WHEN** PR 仅修改 `apps/web/` 业务页面，或仅修改 `apps/browser-runner/` 沙箱代码
- **THEN** 前者仅触发 `web-e2e` 而不触发 `browser` 沙箱作业，后者仅触发 `browser` 沙箱作业而不触发无关 `web-e2e`；文档-only 变更两者均不触发

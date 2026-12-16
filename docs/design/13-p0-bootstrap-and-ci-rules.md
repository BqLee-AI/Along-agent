# 13. P0 Bootstrap 与 CI 规则设计

## 文档状态

- **状态**：草案 v0.1（design 为真源，prd 跟随）
- **范围**：P0 开工清单（命名/许可证/main 保护/monorepo/ports/glossary）、推送三问、CI 死规矩（每条映射变红测试）
- **不包含**：选型理由（见 01）、路由语义（见 10）、Spike 执行（见 11）
- **阶段标签**：P0 开工前冻结；死规矩自 P0 生效，长期有效

> 合同演进：D1–D10 和 A1–A4 保留，CI 按变更范围选择检查。授权相关的“必须逐项按钮”与时间必问按 legacy/new profile 分别覆盖，目标裁决见 [design/20 §1、§10](20-goal-scoped-delegation.md)（Proposed），不能用源码文案冻结阻止正式新合同或删除有效行为保护。

## 标记约定

Observed / Required / Proposed / Deferred 同 01。

## 1. P0 开工清单（Required，半天级，B06§12-P0）

| #   | 项                   | 冻结内容                                                                                                                            |
| --- | -------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| 1   | 命名                 | 项目英文名 + 中文名（中性，容纳提醒/待办/Agent 三义）；仓库 `Along-agent` 保持                                                      |
| 2   | 许可证               | Apache-2.0 或 MIT 二选一，写进 README（一句话 + v0 范围 + 不承诺口径）                                                              |
| 3   | 分支                 | `main` 禁直推（约定式：私有免费版无强制保护，升级后再启用 required review + CI）；`.gitignore`（secrets/`.env`/运行时数据不进 Git） |
| 4   | monorepo             | 01 §2 布局；Bun 1.4.2 workspaces + 单一 bun.lock，根 scripts 显式安排依赖优先构建（ADR 0006）；`apps/api` 三角色入口                |
| 5   | ports                | api `3000`（`ROLE=all`）、web `3100`；`DATABASE_URL`、`TZDB_VERSION` 环境变量占位                                                   |
| 6   | glossary             | `docs/references/glossary.md`：task/approval/normalize/幂等/outbox/门禁/墓碑/回执，一句话一个                                       |
| 7   | 鉴权                 | Better Auth 自建 credential（已定：D7 空环境冒烟不依赖外部 IdP；v0 单租户）                                                         |
| 8   | 推送三问（风险先验） | 通知渠道三问（见 §2），答不上按降级写，不许假设                                                                                     |

## 2. 推送三问（Required，B06§12-风险先验）

开工第一周向所选通知渠道（v0 先站内通知 + 活动页）确认，答不上按括号内降级写：

1. 认幂等键吗？（不认 → Notifier 自存键 + 去重表，同一键二次 send 直接回原回执）
2. 能按键查状态吗？（不能 → `ACK_UNKNOWN` 只核对不重发：30s/2min/5min 各核一次，仍未知转持久对账）
3. 取消能拦住已收的吗？（不能 → 触发门禁本机拦截 + 对外明示“系统排期是否撤掉仍无法确认”）

## 3. CI 死规矩（Required，每条必有变红测试）

| #   | 死规矩                                           | 变红测试（任一红即合并不通过）                                                                                                                                                                                                                                                                                                                          |
| --- | ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| D1  | `time-core` 禁引 `agent-runtime`/时钟/env/网络   | ① depcruise 断言 `time-core` 出边为零；② 单测注入反向钟（`TZ=Pacific/Kiritimati`、伪造 `Date.now`）结果仍与 fixture 一致；③ 删 `TZDB_VERSION` 后 `/readyz` 返回 `TZDB_UNAVAILABLE`                                                                                                                                                                      |
| D2  | 展示层禁算时间                                   | 单测：展示投影只读冻结字段；变异测试：把快照 `fire_at_utc` 改 1 小时，展示输出必须不变（否则红）；Oxlint 1.89.0 JS 插件沿用 `NewExpression[callee.name='Date']` 与 `CallExpression[callee.object.name='Date'][callee.property.name='now']`，限定 `apps/web/**/*.{ts,tsx,js,jsx}` 并保持原全局忽略路径，不扩大或缩小语法边界                             |
| D3  | `UNIQUE(task_id, fire_at)` 存在                  | 迁移扫描门：`pg_constraint` 存在性断言；并发测试：同键双写一成一 `23505`，无第二条 scheduled                                                                                                                                                                                                                                                            |
| D4  | `recreated_from` 唯一（同一旧号只有一个后继）    | 迁移扫描门 + 双写测试：同一旧 task 建第二后继必须唯一冲突                                                                                                                                                                                                                                                                                               |
| D5  | `task_events` 只追加（DB 禁 UPDATE/DELETE）      | 迁移扫描门：无该表 UPDATE/DELETE 语句/触发器；运行时测试：UPDATE/DELETE 尝试被拒绝（权限/RLS 或触发器报错）                                                                                                                                                                                                                                             |
| D6  | append-only：revision/事件/确认/审计错了另起一行 | 单测：对 `agent_revisions(name, revision)` 同 revision 二写必须失败（`UNIQUE(name, revision)`，23505）；对 `prompt_versions(name, version)` 同版本二写必须失败；`agent_revisions`/`prompt_versions` UPDATE/DELETE 与 `run_checkpoints` UPDATE/DELETE 尝试必须被 trigger 拒绝（P0001）；`tool_calls` 审计行随 #9 ToolGateway 落表，复用同一 trigger 形状 |
| D7  | 空环境冒烟                                       | `docker compose up` 全新卷 → `/healthz` 200、`GET /me` 401、`GET /brief` 401（未登录）；缺 TZDB 时 `/readyz` 503 + `TZDB_UNAVAILABLE` 类型化体                                                                                                                                                                                                          |
| D8  | 契约双跑                                         | 保留 healthz/契约包；生产 Bun 与真实 PG 在本地公共用例和签名 HTTP 两入口覆盖成功、拒绝、批准恢复、取消、重放和 unknown 效果。必要步骤被省略时根入口必须失败（§4.2）                                                                                                                                                                                     |
| D9  | 取消后触发数=0                                   | 故障注入测试：cancel 提交后 firing 窗口内触发请求计数必须为 0（分不清先后按违规计）；破 0 写 `security_events`（一年留存，不跟 task 走）                                                                                                                                                                                                                |
| D10 | 口径天花板                                       | 文案扫描门：对外字符串禁止“一定响/必达/已读”类承诺；只允许“已记录/待排期/未观察到”类表述                                                                                                                                                                                                                                                                |

[Observed] D1 的模块规则阻断跨模块存储实现导入、允许公共用例，不解析 SQL 表归属/owner/事务；静态绿色不能替代对应人工/行为验证（02 §2、CONTRIBUTING D1）。D8 的 enforced 只适用于 manifest 明列且本次正式消费者实际执行的范围，不代表所有工具接缝或完整 R1。

## 4. CI 布局（Required）

- 分支规则要求 `checks` 和 `integration`。后者统一核对 `plan` 与全部独立重型作业（`database`、`history`、`runtime`、`browser`、`web-e2e`）的实际结果：选中时须为 `success`，未选中时须为预期 `skipped`，缺字段、意外跳过、失败或取消均阻止合并。
- `plan` 按 PR 累计 diff 或 main push 的 `before` diff 计算各检查的并集。文档变更仅跑公共门禁；普通 `apps/web/test/**` 单测只运行 Web 静态/单测/构建检查，不触发 `web-e2e` 或 `browser`；Web 源码、`apps/web/e2e/**`、共享子进程生命周期工具 `apps/web/test/helpers/child-process-lifecycle.ts`、E2E 脚本、共享契约、`infra/migrations/**` 及影响端到端核心链路的 API 入口触发独立 `web-e2e` 作业（与 `apps/browser-runner` 沙箱的 `browser` 作业职责隔离，混合修改取并集）。删除和重命名检查涉及的路径。未知输入、无效 base 和空 diff 回退完整验证。具体路径由 `scripts/ci/select-scope.mjs` 及其行为测试维护。
- `checks` 经 `scripts/ci/checks.mjs` 执行公共门禁（`common`，含冻结名扫描、口径扫描、OpenSpec 严格校验与格式检查）及受影响分域检查。当 `checks` 选中 `api`/`packages`/`tooling` 任一分域时，先在验证前后均断言目标 `dist/` 不存在的前提下运行一次全仓源码态 `bun run verify -- --skip typecheck` 并签发同 job/同 run/同 attempt 凭据，后续分域步骤仅跳过已被等价覆盖的 `lint`/`unit`/`boundaries` 并继续执行各自独有的编译构建、`typecheck`、应用 `build` 与治理脚本；未执行源码态验证时（如 Web-only 或祖先复用后仅剩 Web）保留完整分域检查；绝不跨 job 共享状态。本地整仓 `bun run verify` 保留。
- `database` 经 `scripts/ci/database.sh` 在独立 PG16 实例上执行适用的真实数据库检查，并继续在无 `dist/` 状态下验证 `test:scheduler`（D9）与工作区 MCP 集成测试；`history` 作业并行执行全部 8 个历史升级测试入口（含 `local-116-convergence.test.ts` 与 7 个 `local-*-database.test.ts`），仅对按实际 SQL 内容哈希与历史变体区分等价性的公共迁移前缀建立只读封存模板库（`ALLOW_CONNECTIONS false` 后原子发布），再为每个用例并行 `CREATE DATABASE ... TEMPLATE` 克隆至独立可写库；`runtime` 经 `scripts/ci/runtime.sh` 运行生产镜像合同，完整模式同时执行 host 和 Compose 冒烟；`web-e2e` 经 `scripts/ci/web-e2e.sh` 驱动真实无头 Chromium、Next.js、API、隔离 PG16 与本地受控模型服务完成 5 条核心旅程并由 `scripts/ci/verify-web-e2e-report.mjs` 校验 JUnit 完整性（拒绝跳过、缺失、重复或失败）。
  同一 PR 可沿用祖先提交已实际成功执行的检查，但须目标分支 SHA、实际执行合并树的相关 Git 输入及 CI 定义均一致；数据库记录还须覆盖当前测试集合；`web-e2e` 不参与祖先复用，且绝不允许以祖先 Web 静态检查或 `browser` 结果替代。无法确认执行树、查询超时、失败或跳过时执行未沿用的检查；摘要关联原运行，不把沿用记为本次执行。
- 每个 job 独立满足自己的构建前置，不借用其他 job 的 `dist/`。保留的 4 个共享工作区包（`time-core`、`contracts`、`stream-protocol`、`office-materials`）提供 `"bun": "./src/index.ts"` 条件导出与 `"types"`/`"default"` 产物导出：Bun 源码消费入口（独立 `bun run test:unit`、`verify --skip typecheck` 的单元步骤与 `bun run test:scheduler`）直接消费共享包源码而不前置 `build:packages`/`build:api`；`dev` 前置收敛为 `build:packages`，开发态工作区 MCP 直接解析源码入口（`.ts`），编译态解析编译入口（`.js`）。需要编译产物或声明文件的入口（`build:packages`、`build:api`、`build`、`typecheck`、`test:integration`、Web `@along/api/client-type` 消费路径与 `Dockerfile`）仍先完成真实构建，不通过旧 `dist/` 或跨 job 产物判定准备完成。共享包与 API 构建成功后，`typecheck` 使用 Bun `--sequential` 串行执行各 workspace 的类型检查，保留全部源码、测试与 Next route typegen；任一步失败即停、不消费失败构建。
- 测试体系遵循金字塔分层与生产级代码标准（见 [CONTRIBUTING §6.2](../../CONTRIBUTING.md#62-测试金字塔参数化行为命名与生产级评审) 与 `.github/CODEOWNERS`）：使用 `bun:test` 并保持文件级隔离，复用共享测试夹具（Web `apps/web/test/helpers/`、API `apps/api/test/helpers/`、历史模板 `scripts/test/fixtures/`），以参数化（`test.each`）合并同类矩阵并以行为导向语义断言替代脆弱 UI 文案。`bun run test:unit`、`verify --skip typecheck` 与 Web 分域单测均显式排除 `apps/web/e2e/`、数据库集与正式合同集；`.dependency-cruiser.cjs` 的 `web-non-e2e-no-e2e-or-playwright` 规则在纯 Web 分域及整仓边界检查中强制禁止普通 Web 源码或单测导入 `apps/web/e2e/` 或 `playwright-core`。只读边界 fixture 最多同时启动两个真实 dependency-cruiser CLI。`bun run test:contracts` 运行 §4.2 的合同及 `ci/runtime-tests.txt` 中的运行时集成文件，CI 的数据库入口排除同一清单以避免重复。`bun run test:integration` 包含真实 PG 集成文件，`bun run test:scheduler` 跑 D9 指定集，`bun run test:e2e:web` 运行独立 Playwright 旅程。
- D1 继续由 Bun 下的 dependency-cruiser 执行原出边、契约依赖与环检测规则；D2 仍由 AST 插件及展示投影测试守护，不以独立文本扫描代替。非 D2 lint 规则须显式映射并记录差异，不整体关闭正确性规则或扩大 ignore。
- Compose 使用 `infra/compose/ci.yaml` 复用本次镜像，不使用用户的 `local.yaml`；两轮全新卷分别验证缺 TZDB 时 `/readyz` 503 + `TZDB_UNAVAILABLE`、提供版本后 200，以及 `/healthz` 200、未认证业务401。镜像缓存仅复用构建层，检查沿用按上述证据规则判断。

### 4.1 非 D2 lint 规则映射

旧 `typescript-eslint.configs.recommended` 不包含 `eslint:recommended`。原 20 条 TS 规则与 TS-only 的 4 条 core 规则均保留为 `error`；Oxlint 额外 correctness 规则为 `warn`，不降低下列错误级别。配置只加载 `eslint`、`typescript` 和仓库 D2 插件，不借工具默认值新增其他规则集。
`require-yield` 仅对明确只抛错、不得产生模型事件的测试提供者作附理由的单行例外；不添加虚假 yield，不关闭全局规则或改变业务断言。

| 原规则                                                   | Oxlint 1.89.0 规则                               |
| -------------------------------------------------------- | ------------------------------------------------ |
| `@typescript-eslint/ban-ts-comment`                      | `typescript/ban-ts-comment`                      |
| `@typescript-eslint/no-array-constructor`                | `no-array-constructor`                           |
| `@typescript-eslint/no-duplicate-enum-values`            | `typescript/no-duplicate-enum-values`            |
| `@typescript-eslint/no-empty-object-type`                | `typescript/no-empty-object-type`                |
| `@typescript-eslint/no-explicit-any`                     | `typescript/no-explicit-any`                     |
| `@typescript-eslint/no-extra-non-null-assertion`         | `typescript/no-extra-non-null-assertion`         |
| `@typescript-eslint/no-misused-new`                      | `typescript/no-misused-new`                      |
| `@typescript-eslint/no-namespace`                        | `typescript/no-namespace`                        |
| `@typescript-eslint/no-non-null-asserted-optional-chain` | `typescript/no-non-null-asserted-optional-chain` |
| `@typescript-eslint/no-require-imports`                  | `typescript/no-require-imports`                  |
| `@typescript-eslint/no-this-alias`                       | `typescript/no-this-alias`                       |
| `@typescript-eslint/no-unnecessary-type-constraint`      | `typescript/no-unnecessary-type-constraint`      |
| `@typescript-eslint/no-unsafe-declaration-merging`       | `typescript/no-unsafe-declaration-merging`       |
| `@typescript-eslint/no-unsafe-function-type`             | `typescript/no-unsafe-function-type`             |
| `@typescript-eslint/no-unused-expressions`               | `no-unused-expressions`                          |
| `@typescript-eslint/no-unused-vars`                      | `no-unused-vars`                                 |
| `@typescript-eslint/no-wrapper-object-types`             | `typescript/no-wrapper-object-types`             |
| `@typescript-eslint/prefer-as-const`                     | `typescript/prefer-as-const`                     |
| `@typescript-eslint/prefer-namespace-keyword`            | `typescript/prefer-namespace-keyword`            |
| `@typescript-eslint/triple-slash-reference`              | `typescript/triple-slash-reference`              |
| `no-var`（仅 TS）                                        | `no-var`（仅 TS）                                |
| `prefer-const`（仅 TS）                                  | `prefer-const`（仅 TS）                          |
| `prefer-rest-params`（仅 TS）                            | `prefer-rest-params`（仅 TS）                    |
| `prefer-spread`（仅 TS）                                 | `prefer-spread`（仅 TS）                         |

- `no-unused-vars` 显式配置 `after-used`、检查 catch、无下划线忽略，并启用 `reportVarsOnlyUsedAsTypes`；仅被 `typeof` 类型查询引用的值仍报错。Oxlint 整体跳过 `.d.ts`，不同于旧规则的逐声明处理；仓库声明文件为 Next 生成文件，不靠此规则检查它。
- `no-unused-expressions` 显式启用 `ignoreDirectives`，使 `'use client'` 合法；short-circuit、ternary、tagged template 仍不放行。`void` 表达式与 `this as T` 的既有语法行为不变。
- `no-array-constructor` 的原生差异：Oxlint 放行被局部变量遮蔽的 `Array`，额外拒绝单 spread 参数形式。该差异不是 D2 的 Date 遮蔽行为；D2 仍原样匹配 selector，不做 scope 放宽。
- `scripts/test/lint.test.ts` 用真实 CLI 检查 D2 的 17 个拒绝位置、合法语法/目录/扩展名/忽略路径，以及 explicit any、下划线及类型位置未使用值、无用表达式的拒绝行为。故意非法的 lint fixture 只作为测试输入，不参与根 lint/format；业务与测试代码本身不豁免。
- Oxfmt 保留宽度 100、单引号、生成目录与 `next-env.d.ts` 排除；`bun.lock` 由 Bun 维护。禁用新增的 package.json 排序，不开启 import 或 Tailwind 排序；格式检查返回非零仍阻塞 CI。

### 4.2 D8 正式 Harness 消费者合同（Required）

`bun run test:contracts` 是本地合同命令；CI 经 `scripts/ci/runtime.sh` 运行同一合同并额外执行 Compose。执行环境为 Linux x64（Windows 使用 WSL）与 Docker；合同消费者自建独立网络和全新 PG16，使用测试身份 secret，不继承个人数据库或模型配置。缺前置即失败，必需消费者不得跳过。

入口从当前工作树构建 `infra/docker/Dockerfile` 的 `release` 镜像，在生产 Bun 环境中执行合同。可复用与当前输入一致的 Docker 层。每次使用独立镜像标签、容器及报告目录，结束时清理本次资源。

测试控制 OpenAI-compatible 模型 HTTP 响应，由生产 Harness 解析工具提议、纳入真实结果并执行循环、预算与停止规则。PG 测试通过 `createIntegrationDatabase()` 应用原迁移并使用随机 schema。签名 HTTP 使用真实身份、CSRF、SSE 和读取接口，本地入口使用相同公共用例和工具实现。

| 合同                         | 必须观察的消费者结果                                                                                                                        |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| 同一批准场景的本地/HTTP 双跑 | 初段真实挂起且不建 task，按钮确认只建原 task。同 Run 唯一后继 attempt 的下一模型请求观察原批准决议和真实 task ID。                          |
| 拒绝、工具参数拒绝与错误状态 | 原批准拒绝后 Run 失败，非法工具参数得到真实拒绝。错 checkpoint、终态后新继续和旧 attempt 均不能推进执行。                                   |
| 取消与重放                   | 已提交取消中断实际模型连接，唯一 cancelled，迟到调用不产生效果。入站、继续、取消和补读的重放不生成额外 Run、attempt、工具或 task。          |
| 公共 DTO 与持久格式          | 公共入口拒绝额外权威字段。快照和结果延续版本、引用和结构校验。仓颉私有管道的帧级合同随进程退役。                                            |
| unknown 效果                 | 工作区工具效果发生后无法确认接受时，真实 Run 停止，不发送下一模型请求或重复执行。非事务动作的实际许可、效果、故障和重交由独立核心测试覆盖。 |

unknown 效果按领域事实判断。保留原调用的 unknown 状态和已发生的副作用，禁止把未知回执用于完成、暂停或自动重放。

`ci/gates.json` 的 D8 列出必需消费者 case ID。根入口要求本次 Bun 报告中每个 ID 唯一通过。缺报告、缺 case、重复、跳过或消费者失败均阻塞。报告使用本次唯一目录。`checks` 负责声明、证据文件和报告解析边界。

必要步骤负例在隔离临时源或构建上下文中运行。省略当前镜像构建或消费者执行步骤时，根入口必须失败。分别省略真实结果纳入和执行资格裁决后，对应消费者须因错误结果或越权效果变红。记录基线、单项变异和恢复后的实际结果。

有限 enforced 只覆盖 manifest 明列且本次正式消费者实测的行为。未列入的工具/连接器合同、真实 provider 任务质量、完整 R1 用户材料验收、任意崩溃恢复、unknown 的通用产品恢复及 external exactly-once 保持 partial/Deferred；不能由 scope 文案、文件存在或绿色 job 名升级。

### 4.3 R1 文件/MCP 扩展的证据准入（Required）

[14 §11](14-r1-document-task-loop.md) 的文件、文档批准和实际 MCP 消费者沿用既有根入口。case ID 与本次报告限定 `ci/gates.json` 的执行范围。消费者覆盖真实 SDK 观察、精确批准、唯一替换、独立新读、写前冲突的新批准链，以及写后接受失败的 unknown。已写入但缺少新读取时必须拒绝完成。取消先提交的零新增动作使用真实等待和竞争取证。真实 provider 任务质量、实际产物和用户材料验收分别取证。

## 引用

- B06§12 全文；01/02/09/10/11/12。

# 贡献指南（CONTRIBUTING）

> 本文件是 `AGENTS.md`「提交与 PR」与 `README.md`「任务与进度」的中文展开说明。
> 冲突按冲突矩阵裁决：行为/验收以 openspec/specs 为准，字段/路由/状态机/错误码以 docs/design+api+schema 为准，why 以 ADR 为准；矩阵见 `docs/README.md` 与 `openspec/README.md`。

## 1. 环境要求

- Bun 固定 `1.4.2`，使用 workspaces 与单一 `bun.lock`；不再通过独立任务编排器运行。Node.js `>= 22` 可用于调用兼容的 `scripts/verify.mjs`，不替代 Bun 安装、构建与测试。
- Lint 使用 Oxlint `1.89.0`，格式化使用 Oxfmt `0.74.0`；命令统一经根 `package.json` scripts 调用。
- 安装依赖：`bun install --frozen-lockfile`；锁文件与 manifest 不一致即失败，不在 CI 中改锁。需要 workspace `dist/` 的构建、开发、类型检查与测试入口须先构建依赖包，不依赖宿主机旧产物或其他 CI job 的文件。
- `bun run test:contracts` 在 Linux x64 / WSL 使用 Docker，从当前树构建正式 Bun/native 镜像，自建独立网络、全新 PG16 与测试身份 secret；不使用已有数据库或个人模型凭据。原 healthz/契约包及真实本地/签名 HTTP 消费者同跑，必需 case 必须出现在本次实际报告且唯一通过。成功/失败均清理本次容器、卷、网络和镜像标签；缺前置不跳过（design/13 §4.2）。

真实可用命令（以 `package.json` 为准，禁止自创）：

| 用途                | 命令                                                                                                 |
| ------------------- | ---------------------------------------------------------------------------------------------------- |
| 本地启动            | `bun run dev`（先构建依赖包；`apps/api` 3000 `ROLE=all`、`apps/web` 3100）                           |
| 类型检查            | `bun run typecheck`                                                                                  |
| 单元测试            | `bun run test:unit`（非数据库测试）                                                                  |
| 契约测试            | `bun run test:contracts`（正式 native + 隔离 PG 的本地/HTTP 合同、原 healthz 与契约包）              |
| 数据库测试          | `bun run test:integration`（全部真实 PG 集成文件）                                                   |
| 调度故障测试        | `bun run test:scheduler`（D9 指定集）                                                                |
| Lint                | `bun run lint`                                                                                       |
| 构建                | `bun run build:packages`（共享包）、`bun run build`（先包后应用）、`bun run build:api`（API 及依赖） |
| 依赖边界（D1）      | `bun run depcruise`                                                                                  |
| 统一门禁            | `bun run verify`                                                                                     |
| 格式修复 / 阻塞检查 | `bun run format` / `bun run format:check`                                                            |
| 契约校验            | `openspec validate <name> --strict`（如 `openspec validate v0-safety-contract --strict`）            |

数据库集成与调度入口、D8 契约入口使用每项 30 秒测试预算，涵盖真实迁移部署、行为执行与夹具清理；这不是应用 SLA，不改变各协议自身的 deadline 或业务断言。

环境变量占位（只占位，不写真实值）：`DATABASE_URL`、`TZDB_VERSION`（见 `.env.example`）。
缺 `TZDB_VERSION` 时 `/readyz` 返回 `503 TZDB_UNAVAILABLE`，属预期行为（D1/D7）。

## 2. 工作流：issue → 分支 → PR

1. 从 issue 领任务：标题和标签按下文填写，正文用 [通用任务模板](.github/ISSUE_TEMPLATE/task.md) 或 [决策事项模板](.github/ISSUE_TEMPLATE/decision.md)，Spec 路径 + 章节号必填。
2. `main` 禁止直推，一律走 issue → 分支 → PR。
3. 一个 PR 只做一件事；有行为契约先建 OpenSpec-only PR，再提实现 PR。
4. #44 为规范基线对齐，不改变有效业务行为：仓颉唯一 Harness、TS 长期能力/业务/存储；同步公共用例、只读投影、确认创建/取消单事务与异步 outbox 的适用范围见 [design/02 §1–§2](docs/design/02-modular-monolith-and-split-triggers.md) 与 [design/09](docs/design/09-agent-runtime-and-checkpoint.md)。历史 ADR/验收不冒充新目标已实现；行为变化仍先独立 OpenSpec-only。

### Issue 标题与标签

标题统一用 `type(area): description`：`type` 和 `area` 用英文小写，描述说清具体改动或待决定的问题，可用中文。不要加 `[Task]`、`[Decision]` 或把标签拼进标题。

- **类型**：`feat` → `enhancement`，`fix` → `bug`，`docs` → `documentation`，`refactor` → `refactor`，`decision` → `decision`。维护用 `chore`，CI 改动用 `ci`；没有对应类型标签时不以 `task` 代替。
- **领域**：从仓库现有的 `area:*` 标签里选择适用项，如 `area:api`、`area:governance`、`area:ci`；有明确优先级时再加 `priority:*`。
- **示例**：`docs(readme): 重写项目说明和快速开始`，标签用 `documentation`、`area:governance`。

用 `gh issue create` 等 CLI 创建时，仍按模板填写中文正文，并用 `--title` 和 `--label` 显式传入标题和标签。

## 3. 分支命名

- 通用格式：`<type>/<N>-<slug>`，如 `feat/7-commitments-migrations`。
- 仅改 OpenSpec（proposal/tasks/spec）不用实现代码：`docs/<N>-spec-<slug>`。
- `<N>` 为 issue 号，`<slug>` 为英文短横线小写。

## 4. 提交与 PR 标题（与 AGENTS/README 逐字一致）

提交信息与 PR 标题统一用英文，格式 type(area): description（如 docs(governance): add repo AGENTS (#16)）；issue/PR 正文用中文并套用 .github/ 模板。

- `type` 与 `area` 均为英文小写；`description` 用英文短语。
- 提交信息单行 ≤ 72 字符；一个提交只做一件事；合并一律 squash（PR 标题即 squash 后的提交信息）。

## 5. PR 要求（正文中文，用模板）

- PR 正文必须用 `.github/PULL_REQUEST_TEMPLATE.md` 原字段填写，不要自创格式，字段与模板一一对应：
  - `关联`：`Refs #N` 或 `Closes #N`。一个 issue 可对应多个 PR，**只有收口 PR 写 `Closes #N`**（收口含 `openspec archive`），其余一律 `Refs #N`。
  - `Before / After`：行为变化一句话 + 前后对比。
  - `Spec`：必填，`<路径> §章节`（如 `docs/design/03-v0-vertical-slice.md §2`），或 `openspec/changes/<name>/proposal.md`。
  - `Compatibility & Migration`：坏了什么、迁移/回滚路径；无则写"无"。
  - `Verification`：按 §6.1 说明测试策略、保护的行为及 Red/Green 或替代依据；记录实际命令、结果、真实路径验证和未跑项+原因，未跑项必填。
  - `验收证据`：CI 链接 / 测试输出 / 变红测试 PR 链接。
  - `Reviewer focus`：请 reviewer 重点看的风险点/不确定处。
  - `未触碰的 Deferred 声明`：明确列出没动的 Deferred（如鉴权/LLM/市场/推送/计费）。
  - `AI assistance`：用则写工具名+人工复核了什么，没用写"无"。
  - `OpenSpec change`：`openspec/changes/<name>` 路径，或写「无 + 原因」（纯文档/脚手架/CI 类按 config.yaml 可不建 change）。
  - `Checklist`：逐项勾选；收口 PR 勾选 `tasks.md 已勾选对应项` 与 `已 archive`，非收口 PR 不勾 archive。
- 改 `docs/design/` 的 PR 必须同步 `docs/prd/` 与 `docs/README.md` 索引。
- 引用外部蓝图一律用 B00–B06 / AF 代号，不复制外部产物原文。

## 6. 测试门槛（提交前必过）

- 提交前运行与改动范围对应的检查；完整范围须通过 `bun run verify`、`bun run test:contracts` 及相关数据库门。分类规则与 main 完整验证见 design/13 §4。
- 代码变更必须有对应行为覆盖；新增或改变行为、修复重要缺陷时补或改测试，保持行为的重构可复用已验证的充分覆盖。测试策略按 §6.1 自主选择。
- D1–D10 的业务不变量不变（见 `docs/design/13-p0-bootstrap-and-ci-rules.md §3`）；每条必有变红测试，按变更范围执行，跳过不视为本次通过。
- S0 冻结别名禁入：`outbox_events`、`schedule_confirmed`、`SERVICE_NOT_READY`、`C-XXXX`、整句文本确认。

- 一键 verify：`bun run verify`，保留 `scripts/verify.mjs`；也可用 `bun scripts/verify.mjs` 或 `node scripts/verify.mjs` 调用，内部统一执行 Bun 命令。按序跑 `lint → typecheck → depcruise → gate-manifest → gates-executable → frozen-names → copy-claims → test:unit → openspec validate --all --strict → format:check`，任一失败即停并报步名与非零退出码。`openspec/changes` 下无 active change 时 OpenSpec 步提示跳过，也可用 `--skip openspec` 主动跳过。
- 保留的 4 个共享工作区包（`time-core`、`contracts`、`stream-protocol`、`office-materials`）提供 `"bun": "./src/index.ts"` 条件导出与 `"types"`/`"default"` 编译产物导出：独立 `bun run test:unit`、`verify --skip typecheck` 的单元步骤与 `bun run test:scheduler` 直接消费共享包源码，不依赖预先生成的 `packages/*/dist/` 或 `apps/api/dist/`；开发态 API 源码启动时工作区 MCP 解析源码入口（`.ts`），编译态解析编译入口（`.js`）。需要编译产物或声明文件的入口（`typecheck`、`build`、`test:integration`、Web `@along/api/client-type`、`dev` 前置 `build:packages`、Docker 镜像及 CI 对应分域）仍先完成真实构建，不以旧 `dist/` 或跨 job 产物代替准备；`typecheck` 使用 `--sequential` 串行检查各 workspace，任一步失败即停、不消费失败构建。
- 红例含义：`lint/typecheck` 红=代码或类型坏；`depcruise` 红=越 D1 依赖边界；治理脚本红=门清单/执行证据/冻结名/文案断言坏（看输出行）；`test:unit` 红=单元坏；`openspec validate` 红=change 的 proposal/tasks/spec 不一致；`format:check` 红=跑 `bun run format` 后重提，不能作为非阻塞警告放行。
- 测试统一使用 `bun:test`，通过文件级并行提速，保留文件状态隔离与 mock/spy/时钟恢复；不把有共享状态的用例改成文件内 concurrent。单元入口排除数据库与正式 native 合同集；契约入口保留 healthz/契约包，并运行相同业务的本地公共用例与真实签名 HTTP/native 消费者。本次报告缺失、必需 case 漏跑/重复/跳过/失败均拒绝，不以声明或旧测试绿色代替。数据库与调度故障入口使用真实 PostgreSQL 16、原迁移和明确测试环境，不跳过唯一性、只追加或取消窗口断言。
- PostgreSQL 集成测试每文件用 `createIntegrationDatabase()` 创建随机独立 schema，并在其中应用原始迁移；连接的 `search_path` 不回退 public，worker 不能消费其他文件的夹具。新连接用该句柄的 `connect()`，子进程显式继承该句柄的连接串；结束时 `close()` 只清理本文件创建的 schema。测试角色需有数据库 CREATE 权限。
- 共享调度驱动放在非 `.test.ts` helper；测试文件不得互相导入来复用函数，避免重复注册套件。数据库夹具与临时故障注入只验证测试边界，不替代生产 Web、真实到点与强杀验收。
- 并发测试若要求指定先提交者，须在该业务事务已取得目标行写锁后设置可观察屏障，再启动并确认后写者等待；不能把“先调用”或“先等待第三方行锁”当作取得写入权。夹具同步仅放在本文件的隔离 schema，结束时清理，不修改生产锁或添加重试。

### 6.1 测试策略与测试先行

实现者（包括 agent）按每项行为自主选择策略，而非给整个 issue 贴一个方法标签；同一 issue 可以既有探索，也有测试先行。不向用户逐项询问是否使用 TDD；先查已有 Spec、代码与覆盖，只有业务合同存在实质歧义才升级确认。测试难写不是跳过行为验证的理由。

选择前先明确：保护哪项合同或不变量、什么可观察结果能区分正确与错误、是否已有有效覆盖。测试不能替代 Spec，也不能把实现碰巧具有的行为自动变成合同。

同一业务链路、运行入口和夹具下的回归用例优先加入已有测试文件。运行门槛或隔离需求不同的用例保留独立入口。

| 情况                                        | 默认策略                                                                         |
| ------------------------------------------- | -------------------------------------------------------------------------------- |
| 新增或改变明确、可验证的行为                | 测试先行：先表达一项预期，观察失败，再最小实现                                   |
| 可复现且值得长期保护的重要缺陷              | 先补失败回归，再修复；保护合同、现实可重现的问题或重大安全/数据完整性风险        |
| 保持行为的重构，已有充分覆盖                | 先确认相关覆盖有效，再在绿色保护下重构；不为凑流程新增测试                       |
| SDK、协议或外部能力未知                     | 先最小真实实验，确认能力后再为正式行为选择测试；实验不自动成为正确合同或永久测试 |
| 纯文档、labels 或无需新增行为覆盖的机械更新 | 不强套 TDD，执行对应内容、配置或运行检查并说明依据                               |

测试先行按小步循环执行：

1. **Red**：先写保护一项行为的测试，实际运行并确认因目标行为缺失而失败。环境、依赖、导入或编译失败须先定位；仅有这类失败不足以证明行为被保护。测试一开始就通过时，检查行为是否已存在或断言过弱，不制造假红。
2. **Green**：做满足当前合同的最小实现，使同一有效行为断言通过；不通过削弱验收、吞掉错误或扩建无关框架转绿。
3. **Refactor**：在绿色保护下整理职责和重复，再运行受影响覆盖；保持合同的内部重构不应迫使测试跟随私有实现大量改写。
4. 选择下一项边界或行为，重复循环；不要求一次写完整套测试后才允许实现。

永久测试保护长期有效的合同和可观察结果，例如权限决定、数据库状态、协议事件或文件内容；不测试源码文案、mock 回显或非合同的私有调用顺序。数据库事务、真实 HTTP、跨语言接口等应在能暴露问题的边界验证，不能为了方便只检查 mock 被调用。LLM 的权限、预算与停止规则可做确定性测试，开放式任务质量需真实场景评估，不锁死非合同的措辞或唯一工具顺序。

在现有 PR `Verification` 中简短记录：

- 保护的行为、所选策略和依据。复用覆盖时指出相关测试及保护范围；先探索时说明实际实验和后续正式覆盖；不适用时说明替代检查。
- 测试先行时记录 Red 的命令、目标失败原因，以及 Green 的命令与结果，并能对应测试及代码版本。实现后补测、变异或故障注入可证明回归检测能力，但不得伪称已经测试先行。
- 实际用户路径的验证和未覆盖项。测试通过不替代可达的真实 HTTP、数据库、Web、仓颉或工具产物验收；只报告实际执行的范围。

不要求单独提交红色 commit 或合入失败测试；CI 检查最终行为和回归，不能仅凭绿色结果证明开发顺序。沿用现有 issue、Spec、PR 字段和合并门，不新增 TDD 文档、labels、审批或独立 CI 门。

本人目标内委托的拟议合同见 [design/20](docs/design/20-goal-scoped-delegation.md) 与 #105 change。审阅/实现时区分正常自主、实际缺口、新增影响与硬拒绝；授权修订不证明后台或未交付能力，连接按冻结 request-bound/server-owned 分别验证，不用旧文案拒绝新目标或冒称后台已上线。保留 owner、纯时间、事务、append-only、取消/回执、文件版本/许可及 unknown 有效覆盖，不以源码字符串重钉实现。真实模型/消费者/产物与纯规范分别举证；规范不启用权限、不归档未实施 change。

### 6.2 测试金字塔、参数化、行为命名与生产级评审

测试代码按生产代码同等标准设计与评审：可读、可维护、有明确归属（见 `.github/CODEOWNERS`），遵循以下四条工程约束：

1. **测试金字塔分层**：
   - **单元测试（底层主力）**：毫秒级、零数据库/网络依赖，覆盖纯策略、校验、状态转移、权限交集、协议编解码与前端组件/视图模型行为；超时分支通过可注入短超时验证，并单独断言生产默认截止时间，禁止在单测里硬等十余秒。
   - **集成与契约测试（中层适量）**：聚焦真实 PostgreSQL 约束、事务原子性、行锁与并发竞争、回滚、跨进程 `NOTIFY`、MCP/文件 IO 与 `ci/gates.json` 声明的 D8 正式消费者合同；避免把本可单测的纯规则矩阵堆进千行 PG16 集成文件。
   - **真实浏览器 E2E（顶层少量）**：严格聚焦核心端到端用户旅程，不把细粒度业务分支矩阵堆进 E2E。
2. **共享夹具与参数化去重**：
   - 统一复用共享测试夹具（Web 端 `apps/web/test/helpers/`、API 端 `apps/api/test/helpers/`、历史升级 `scripts/test/fixtures/`），禁止跨测试文件复制粘贴 `happy-dom` `Window`、`globalThis` DOM 注入、`new Pool` 或 Bot 建表样板；复用夹具仍须保持文件级隔离，不共享可变全局状态。
   - 同类输入边界、错误码、权限组合与渲染状态矩阵优先使用 `test.each` / `it.each` 表驱动参数化合并，避免大段复制粘贴用例。
3. **行为导向命名与稳健断言**：
   - 测试标题表达用户或契约可观察的行为与边界条件（如“撤销工作区权限后拒绝新读取但保留历史回放”），不绑定内部函数名、私有字段或临时实现步骤。
   - 前端交互断言优先检查语义角色（role/ARIA）、禁用/可操作状态、实际网络请求载荷与关键数据字段，除 D10 安全口径红线与真实业务回执外不锁死易变的界面提示文案。
4. **按生产标准评审与覆盖保护**：
   - 重构、下沉或合并高风险测试时，须在 PR 正文中提供简明的行为迁移映射（原保护行为 → 新测试位置/参数行 → 保留的真实边界 → 验证证据），确保不削弱 D1–D10 与 `ci/gates.json` 声明的 D8 有效行为覆盖。

### D1 依赖边界与变红证据

- `bun run depcruise` 实际扫描 `apps packages`；`scripts/test/boundaries.test.ts` 使用 `bun:test` 运行真实 depcruise 的正反 fixture，属于 `bun run test:unit`，两者均由 `bun run verify` 执行。
- API 按执行目录下 `apps/api/src/features/` 的实际子目录发现业务所有者。功能跨所有者及 agent→功能的导入（含类型和再导出）只允许目标功能根目录的 `public.ts` 及配置中逐路径声明的窄入口；同一所有者的内部导入不受此限制。保留 confirm→tasks/public→cancel，直接引用 tasks/cancel 或 tasks/cancel-repository 均失败。
- Conversations 的 Run 所有权检查及 tasks 的通知来源读取是避免 barrel 循环的显式窄入口。仅实际 HTTP 适配器可以从功能层引用 HTTP 实现；对 agent 的适配器依赖按来源和目标路径逐一声明。业务、HTTP 和数据层均不得反向导入 bootstrap。
- Web 不得加载 API 运行时代码（`no-web-to-api`），类型导入只允许声明的 `dist/client-type.d.ts`（`no-web-private-api-types`）；普通 Web 源码与单测不得导入 `apps/web/e2e/` 或 `playwright-core`（`web-non-e2e-no-e2e-or-playwright`）。
- 共享包与内联纯规则依赖范围：`time-core` 仅自身源码；`contracts`、`stream-protocol` 仅自身源码与 `zod`；已内联的 `apps/api/src/features/tasks/scheduler/policy.ts`（`tasks-scheduler-policy-purity`）仅自身、`@along/contracts` 与 `@along/time-core`；已内联的 `apps/api/src/features/notifications/policy.ts`（`notifications-policy-purity`）仅自身与 `@along/contracts`。未声明的 workspace、应用、外部包和 Node 内置模块均拒绝。
- `scripts/fixtures/boundaries/` 保留扫描输入；测试复制到只读使用的临时目录并链接已安装的真实 zod/TypeScript，最多两个异步 CLI 同时运行，逐条断言 depcruise 退出码、违规规则名且无未解析依赖。绿例保留 err/JSON 两种真实扫描，清理前等待已排队及运行中的 CLI 结束；红例输出 `[red] exit=1 <规则>: <来源> → <目标>`，D1 evidence 由 `ci/gates.json` 登记。此并发仅用于边界 fixture，不改共享时钟、mock 或数据库用例的并发。
- D1 绿色仅证明上述静态导入规则，不解析 SQL 表归属、owner 过滤或事务原子性。公共函数中直接 SQL 仍需按模块所有权人工审查及行为验证；受控确认事务包含创建和取消分支，不是跨模块存储导入豁免（design/02 §1–§2，ADR 0009）。

## 7. AI 辅助声明

- 使用 AI 辅助（代码/文档/测试）须在 PR 正文 `验收证据` 或 `Deferred 声明` 附近加一行声明，例如：`AI 声明：本 PR 由 <工具名> 辅助起草，已人工复核 design 引用与测试证据。`
- AI 生成内容同样受 S0 冻结与 D1–D10 约束；不确定的服务端行为标 `[INFERENCE]`，不猜字段/路由。

## 8. Review 证据与合并门

- PR 必须附：① CI 全绿链接；② 关键测试输出（粘贴或 CI 日志链接）；③ 若触及 D1–D10，每条附变红测试链接或变异证明。
- Reviewer 只看证据合入：无验收证据、无 Deferred 声明、无 Spec 引用的 PR 直接打回，不进入代码细节评审。
- Required checks 为 `checks` 与 `integration`（后者统一核对 `database`、`history`、`runtime`、`browser`、`web-e2e` 与 `plan` 的预期状态），均须成功。按变更范围执行，分类规则见 [design/13 §4](docs/design/13-p0-bootstrap-and-ci-rules.md#4-ci-布局required)。
- 数据库检查使用 `bash scripts/ci/database.sh`，正式 native 合同使用 `bun run test:contracts`，独立 Web Playwright E2E 使用 `bash scripts/ci/web-e2e.sh`；分域静态检查使用 `bun scripts/ci/checks.mjs <web|api|packages|tooling>`。CI 仅执行受影响检查，沿用记录须关联输入未变化的原成功运行（`web-e2e` 不参与祖先复用）；D8 以对应实际报告为准。

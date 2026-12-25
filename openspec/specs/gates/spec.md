# gates Specification

## Purpose

定义 D1–D10 的机读声明、执行证据、统一验证入口及按变更范围选择的 CI 检查，使绿色结果对应实际执行的消费者和已限定的行为保证。

## Requirements

### Requirement: gate 清单机读可执行

清单 SHALL 让每条 enforced gate 可机读定位其 CI 执行位置，不靠人工对照。

#### Scenario: enforced gate 有执行指向

- WHEN 读取 `ci/gates.json` 任一 status 为 enforced 的 gate
- THEN 其 `enforced_by.job` 非空且等于 `.github/workflows/ci.yml` 中的 job 名，其 `evidence[]` 非空且每项为仓库内存在路径

#### Scenario: D8 的有限执行声明

- WHEN D8 声明有限范围 enforced
- THEN 清单包含 integration 执行指向、真实证据文件和唯一必需消费者 ID；未覆盖范围明确保留 partial，不以非空 scope 或旧 healthz 通过扩大保证（映射 D8；design/13 §4.2）

### Requirement: 缺执行即红

可执行检查 SHALL 在 gate 执行链缺失时失败，不静默放行。

#### Scenario: 删 job 必红

- WHEN 从 ci.yml 删除某 enforced gate 对应 job 名
- THEN `node scripts/check-gates-executable.mjs` exit 1 且输出含该 gate 名与缺失 job 名

#### Scenario: 删证据必红

- WHEN 删除某 enforced gate 任一 evidence 文件
- THEN `node scripts/check-gates-executable.mjs` exit 1 且输出含该 gate 名与缺失路径

### Requirement: 字样门同步验指向

清单字样检查 SHALL 与执行指向检查同进退，不出现字样绿但无执行。

#### Scenario: 缺 enforced_by 即红

- WHEN 某 enforced gate 缺 `enforced_by.job` 或空 `evidence[]`
- THEN `node scripts/check-gate-manifest.mjs` exit 1 且输出含该 gate 名

#### Scenario: 字样与执行一致

- WHEN 两脚本都通过
- THEN gates.json 中 enforced 条数等于 check-gates-executable 实际校验条数

### Requirement: D8 正式消费者与本次执行证据

完整范围的 CI 与根 `test:contracts` SHALL 运行同一正式合同入口，从当前树构建 Bun 生产镜像，在真实隔离 PG16 与签名身份上验证统一 `delegation/1` + `harness/v8` 生产者和消费者。保留 healthz 双跑与契约包。D8 正式消费者与 `ci/gates.json` 的 scope、evidence 及 `consumer_cases` SHALL 保持一致，并将批准与任务安全不变量拆分为三项独立可验证保证：

1. **文档批准恢复**：`delegation/1` 文档批准挂起并经显式批准后，同 Run 唯一后继 attempt 消费原批准执行精确替换并完成独立新回读（保留 pending 拒绝、并发恢复互斥与旧 attempt 拒绝）；
2. **文档拒绝当场终结**：文档批准拒绝在原拒绝事务内直接终结 Run（`cancelled`、零新 attempt、零文件写入），后续继续/恢复请求返回 `409 STATE_CONFLICT`；
3. **提醒直接创建与独立批准事务**：分别在本地与签名 HTTP 入口验证直接提醒创建与 `/api/v1/approvals/*` 独立批准接口的真实 task ID、`consumed` 状态、`task_events.created`、pending `outbox`、幂等确认、拒绝与取消回执门。

声明范围和执行证据 SHALL 一致，不以跳过、旧产物或旧报告替代。

#### Scenario: 三项核心业务保证在两入口消费真实结果

- **WHEN** 分别通过本地公共用例和真实签名 HTTP 执行统一 `delegation/1` + `harness/v8` 生产 Harness 场景与独立批准接口
- **THEN** 文档批准挂起后经唯一后继 attempt 完成精确替换与独立新回读；文档拒绝在原事务内终结 Run 且零新 attempt、零写入、再次恢复返回 `409`；提醒直接创建及独立批准确认分别验证真实任务引用、单事务原子性、幂等、拒绝与取消回执门；错误参数/状态、取消、重放、工作区直接编辑/冲突/未知/无回读与 6 份大文档上下文均遵守合同，读取不执行，取消后无新效果（映射 D8；design/13 §4.2）

#### Scenario: 严格边界与 unknown 子合同不冒充完整产品恢复

- **WHEN** 公共 DTO 收到伪造或不兼容输入（含已退役 `execution: 'business'`、非法 `authorization_revision` 或单数 `workspace_id`），或真实非事务调用的效果发生后无法确认是否已接受
- **THEN** 对应入口拒绝非法输入。Harness 遇到 unknown 效果后停止，保留原调用和实际效果，不再次预约或重发。独立非事务调用核心仍覆盖实际效果后的进程故障及重交。

#### Scenario: 省略消费者不能借旧集合变绿

- **WHEN** 本次构建/启动、消费者执行或必需 case 被省略，报告缺失、损坏、包含重复/跳过/失败的必需 case，或消费者进程失败
- **THEN** 根入口和完整范围的 integration 非零失败；只有本次实际报告中每个必需 ID 唯一通过且消费者成功才可通过，既有 healthz/契约包通过不能补足（映射 D8）

#### Scenario: 必要业务步骤缺失导致行为变红

- **WHEN** 在独立临时上下文省略真实结果纳入或执行资格裁决，重跑同一消费者
- **THEN** 对应具体错误结果或越权效果使行为断言失败，恢复后通过；缺依赖、协议损坏或超时不计为该业务 Red，不添加生产绕过开关（映射 D8）

### Requirement: verify 主链覆盖

一键 verify SHALL 保留 `bun run verify` 本地完整入口，按既有顺序执行 lint、typecheck、depcruise、gate-manifest、gates-executable、frozen-names、copy-claims、unit、OpenSpec 严格校验与阻塞式 format:check；CI 按受影响分域执行对应检查。构建前置不得省略门，任一步失败即停并报告步名及非零退出码。保留的 4 个共享工作区包（`time-core`、`contracts`、`stream-protocol`、`office-materials`）提供 `"bun"` 源码条件导出与 `"types"`/`"default"` 编译产物导出：Bun 源码消费入口（独立 `bun run test:unit`、`verify` 跳过 `typecheck` 后的 `unit` 步骤及 `bun run test:scheduler`）SHALL 直接消费共享包源码，不依赖预先生成的 `packages/*/dist/` 或 `apps/api/dist/`；需要编译产物或声明文件的入口（`build`、`typecheck`、`test:integration`、Web `@along/api/client-type` 消费路径、Next.js 开发前置 `build:packages`、Docker 镜像及 CI 对应分域）SHALL 在干净 checkout 上自行完成所需真实构建，不依据旧 `dist/`、跨 job 产物或持久完成标记判定已准备。在同一 CI `checks` job 内，仅当无 `dist/` 源码态门禁（`verify -- --skip typecheck`，且执行前后均断言目标 `dist/` 不存在）已实际成功完成覆盖范围等价的全仓 lint、depcruise、治理脚本与单元测试时，后续分域步骤 SHALL 仅跳过已被该前置步等价覆盖的子检查并继续执行各自独有的编译产物构建、`typecheck` 与应用 `build`，不再重复执行相同单测或第三次运行整条 `verify`；未执行源码态门禁时（如 Web-only 或祖先复用后仅剩 Web），选中分域 SHALL 保留原有完整检查；不允许跨 job 共享该状态，也不允许未实际验证的空步骤成为 `select-scope.mjs` 的独立成功证据。

#### Scenario: 本地完整验证与 CI 完整范围零重复验证

- **WHEN** 在干净安装后运行 `bun run verify`，或在 CI `checks` job 中选中包含 `api`/`packages`/`tooling` 的多个分域（含完整四分域）
- **THEN** 本地 `bun run verify` 完整顺序执行全部门禁且任一步失败即停；CI `checks` job 先在验证前后均无 `dist/` 的状态下运行一次全仓源码态 `verify -- --skip typecheck`，后续分域步骤仅执行尚未运行的构建、`typecheck` 与应用 `build`（`Check tooling` 明确关联前置步真实成功，不以空成功充当独立证据），零重复单测且保留全量覆盖（映射 D1/D2/D10）

#### Scenario: 未执行源码态验证的分域保留完整检查与祖先复用边界

- **WHEN** CI `checks` job 处于 Web-only 变更、祖先复用后仅剩 Web 分域，或全部分域均命中合法祖先复用，亦或无 `dist/` 源码态验证本身失败
- **THEN** Web-only 与祖先复用后仅剩 Web 分域时仍完整执行 Web/extension 的 lint、单测、依赖边界、typecheck 与构建；全部分域合法复用时仍执行 `common` 且不伪造本次分域执行；源码态验证失败时 `checks` 立即非零失败，不继续后续分域步骤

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

### Requirement: D 项变红映射

每条死规矩 SHALL 有删执行链即红的演练记录。

#### Scenario: D1/D2/D10 映射

- WHEN 删除 checks job，或分别删除 D1 的 .dependency-cruiser.cjs / D2 的 presentation.test.ts / D10 的 scan-copy-claims.mjs evidence（演练后恢复）
- THEN 脚本对受影响的 D1/D2/D10 报红；checks job 缺失时三项均红

#### Scenario: D3–D6 映射

- WHEN 删 integration job 或任一 scripts/db evidence（演练后恢复）
- THEN 新脚本对 D3/D4/D5/D6 报红（对应 D3 唯一约束、D4 后继唯一、D5 只追加、D6 不可变）

#### Scenario: D7/D9 映射

- WHEN 删除 integration job 或分别删除 compose-smoke.sh / scheduler-fault.test.ts（演练后恢复）
- THEN 新脚本对 D7/D9 报红（对应 D7 空环境冒烟、D9 取消后触发数=0）

### Requirement: API 模块存储实现隔离

依赖门禁 SHALL 拒绝 `apps/api/src/modules/<name>/` 对其他模块 repository、schema、schemas 实现的直接引用，包括同名文件、目录和以 `-repository`、`-schema`、`-schemas` 命名的实现；模块内引用与公共服务调用 SHALL 保持合法。此规则落实 design/02 §1–§2，映射 D1。

#### Scenario: 跨模块存储引用被拒绝

- WHEN 任一模块引用另一模块的 repository 或 schema 实现，包括嵌套路径与类型引用
- THEN depcruise 非零退出并指出违规边与规则名

#### Scenario: 合法公共调用与自身存储访问

- WHEN 扫描现有 conversations→tools/gateway、tasks→notifications/service、tools→approvals/create 或 presentation，以及模块内 repository/schema 引用
- THEN 依赖门禁通过

#### Scenario: confirm 事务保持合法但不扩大豁免

- WHEN approvals/confirm.ts 引用 tasks/cancel.ts，或尝试改为引用 tasks/cancel-repository.ts
- THEN 前者通过，后者仍作为跨模块存储引用被拒绝；不增加整个 approvals 模块的存储层豁免

### Requirement: Web 与 API 源码隔离

依赖门禁 SHALL 拒绝 `apps/web/**` 引用 `apps/api/**`，包括类型引用；Web 通过 HTTP 访问服务端的现有路径 SHALL 保持合法。映射 D1。

#### Scenario: Web 直接引用 API 被拒绝

- WHEN Web 源码引用 API 源码
- THEN depcruise 非零退出并报告跨应用违规边

#### Scenario: HTTP 访问保持合法

- WHEN Web 通过现有代理或 API 客户端发送 HTTP 请求而不引用 API 源码
- THEN 依赖门禁通过

### Requirement: 共享包依赖逐包声明

依赖门禁 SHALL 限制保留的共享工作区包与内联纯规则文件的静态依赖边界：`packages/time-core/src` 仅引用自身；`packages/contracts/src` 与 `packages/stream-protocol/src` 仅引用自身与 `zod`；已内联回业务所有者的纯调度策略文件 `apps/api/src/features/tasks/scheduler/policy.ts` 仅引用自身、`@along/contracts` 与 `@along/time-core`；已内联回业务所有者的纯通知口径策略文件 `apps/api/src/features/notifications/policy.ts` 仅引用自身与 `@along/contracts`。依赖门禁 SHALL 拒绝上述声明范围外的 workspace、应用或外部依赖，保留 design/01 §3 允许方向。映射 D1。

#### Scenario: 合法依赖通过

- **WHEN** 扫描包内引用、`contracts`/`stream-protocol`→`zod`、`tasks/scheduler/policy.ts`→`contracts`/`time-core`、`notifications/policy.ts`→`contracts`
- **THEN** depcruise 通过

#### Scenario: 越界依赖被拒绝

- **WHEN** 任一保留共享包或上述内联纯规则文件引用其声明范围外的包、应用内部模块或外部/内置模块
- **THEN** depcruise 非零退出并报告对应包或纯规则文件的边界规则

### Requirement: 边界规则的可执行证据

每条新增边界规则 SHALL 有运行真实 depcruise 的越界 fixture，断言非零退出与对应规则名，并有合法 fixture 防止误伤；这些测试 SHALL 纳入单元测试与 D1 evidence。映射 D1，不新增死规矩编号。

#### Scenario: 越界 fixture 变红

- WHEN 单元测试逐条执行新增规则对应的越界 fixture
- THEN 每个越界运行均失败于预期边界规则，而不是缺文件或解析错误

#### Scenario: 合法 fixture 保持绿

- WHEN 运行合法服务调用、confirm 单事务调用和模块内存储访问 fixture
- THEN depcruise 零退出

#### Scenario: 一键校验执行边界验收

- WHEN 执行 verify
- THEN 真实 apps/packages 依赖扫描和边界 fixture 测试均被执行；任一失败阻断校验，D1 evidence 缺失也报错

### Requirement: Bun 单一工具链入口

仓库 SHALL 固定 Bun 1.5.0、workspaces 与单一 bun.lock；本地、CI、Docker 的有效安装、构建和测试命令 SHALL 完成干净切换，不保留 pnpm/Turbo/ESLint/Vitest 活动调用或直接依赖。

#### Scenario: 冻结安装可复现

- WHEN 新环境按声明的 Bun 1.5.0 执行 `bun install --frozen-lockfile`
- THEN 使用已提交 bun.lock 安装全部工作区依赖；manifest 与锁文件不一致时失败，而非改写锁文件继续（映射 D1/D2/D8 的可复现门执行）

#### Scenario: 任一活动入口均走新工具链

- WHEN 检查根与 workspace scripts、verify、CI setup/workflow 和实际 Docker 构建/运行路径
- THEN 不存在 pnpm/Turbo/ESLint/Vitest 活动调用或相应旧配置入口，包依赖及测试仍由实际命令执行，历史归档文字不被误认为当前操作说明（映射 D1/D2/D7/D8 的执行链保护）

### Requirement: D2 Oxlint 语法边界等价

D2 SHALL 在 Oxlint 1.99.0 的 JS 插件内直接使用原 selector `NewExpression[callee.name='Date']` 与 `CallExpression[callee.object.name='Date'][callee.property.name='now']`，限定 `apps/web/**/*.{ts,tsx,js,jsx}` 并保持原全局忽略路径；不得回退 ESLint 或用独立扫描脚本替代。

#### Scenario: 四种源扩展名中的直接取时必红

- WHEN apps/web 中的 JS、TS、JSX、TSX fixture 含 `new Date()` 或 `Date.now()`
- THEN Oxlint 输出对应 D2 原错误文案并返回非零，所有四种扩展名均被覆盖（映射 D2 展示层禁算时间）

#### Scenario: 相近表达式遵守原 AST selector

- WHEN fixture 含 `new Date`、`new (Date)()`、被局部变量遮蔽的 `Date`、`Date[now]()`、`Date?.now()` 或 `Date.now?.()`
- THEN 对应原 selector 的表达式仍被拒绝；`Date()`、仅引用 `Date.now`、`Date['now']()`、`globalThis.Date.now()`、别名取时和 TS 包装导致 callee 不匹配的表达式不因迁移扩大禁令（映射 D2 语法边界正反例）

#### Scenario: 原允许路径与忽略路径不误报

- WHEN 同样的禁用表达式位于 apps/api、其他 packages、apps/webish、apps/web 的 mjs/cjs 文件，或任意 dist/node_modules/coverage/.next 路径
- THEN D2 插件不报告该表达式，apps/web 原覆盖路径中的对应 fixture 仍报告（映射 D2 路径边界正反例）

### Requirement: 非 D2 lint 质量约束显式迁移

工具替换 SHALL 盘点原 typescript-eslint recommended 规则与作用域，显式记录 Oxlint 对应规则、级别和差异；不得以只迁 D2、整体关闭正确性规则、静默扩大 ignore 或无关业务改写替代已有 lint 质量门。

#### Scenario: 现有未使用符号检查仍实际执行

- WHEN 在原 lint 覆盖范围放入违反已采用未使用符号策略的代表性 TS fixture
- THEN Oxlint 的对应配置规则使 lint 与 verify 失败；类型位置引用、参数忽略等语义差异有逐项记录与正反证据，不用 spike 的全局规则关闭配置掩盖差异（映射 D2 lint 执行门完整性）

#### Scenario: 迁移不借机改变展示与治理业务

- WHEN Oxlint 原生规则与旧推荐规则的行为存在差异
- THEN 实现说明该差异及采用的规则映射，保留展示投影和治理断言，不通过宽泛 disable、删除测试或改写业务来制造全绿（映射 D2/D10 的既有回归保护）

### Requirement: bun:test 保留测试集合与隔离

全部现有 27 个测试文件 SHALL 迁移至 bun:test，保留断言、文件级状态隔离、时钟/spy 恢复、单元与真实数据库分组以及进程内/HTTP 契约双跑；并行优化不得改变用例间共享状态语义或静默漏测。

#### Scenario: 非数据库测试集合完整运行

- WHEN 运行新 test:unit 入口
- THEN 现有非数据库测试文件实际执行，integration 不因删除 Vitest include/exclude 配置而误入默认单元发现；空包许可不能令应存在的测试集合静默为空（映射 D1/D2/D10 的单元门）

#### Scenario: 反向时钟与文件级并行仍隔离

- WHEN 时间内核测试通过 Bun jest API 设置反向系统时间并 spy Date.now，同时启用文件级并行
- THEN 原时间归一化断言通过、Date.now 的禁调用断言保留，mock/clock 按原生命周期恢复，不用文件内 concurrent 取代文件隔离（映射 D1 时间唯一权威）

#### Scenario: 契约入口真实包含两种传输

- WHEN 执行根 `bun run test:contracts` 或完整范围的 integration job
- THEN API contracts.test.ts 中进程内与 HTTP 两组测试以及既有契约包测试均实际运行；任一组失败即该入口失败，不因 API 缺少旧 test:contracts 脚本而漏掉 HTTP（映射 D8 契约双跑）

#### Scenario: 数据库与故障测试仍使用真实约束

- WHEN 执行 integration 与 scheduler 故障集合
- THEN 数据库集成文件在真实 PostgreSQL 16、原迁移和明确测试环境下执行；唯一性/只追加/取消窗口断言不跳过，重复注册的 case 与独立声明数明确区分（映射 D3–D6/D9）

### Requirement: D1 出边断言保留 Bun 执行路径

dependency-cruiser SHALL 在 Bun 下继续执行现有出边配置，保留 time-core 外部出边禁止、契约依赖限制和环检测，而非仅检查命令存在。

#### Scenario: 外部与内置模块依赖必红

- WHEN packages/time-core/src 新增对 agent-runtime 或 node:fs 的依赖，包括配置已覆盖的类型依赖
- THEN Bun 执行的 dependency-cruiser 报 time-core-zero-egress 并返回非零，verify 不继续（映射 D1 依赖边界）

#### Scenario: 现有允许依赖不扩大限制

- WHEN time-core 仅含现有合法源码与配置允许的内部模块依赖
- THEN 同一配置通过，不将工具迁移变成新的依赖规则设计（映射 D1 正向边界）

### Requirement: Docker 实际使用 Bun 工具链

Docker/Compose SHALL 使用固定 Bun 的冻结安装、工作区构建与服务运行路径，保持角色和 D7 健康/就绪行为。实际镜像内冻结安装和依赖优先构建不可因宿主依赖而省略。

#### Scenario: 从无旧产物的上下文构建服务镜像

- WHEN Compose 从干净源码、package manifests 与 bun.lock 构建实际 Dockerfile
- THEN 镜像完成 Bun 冻结安装和依赖优先构建，以 Bun 启动服务，不依赖宿主 node_modules/dist 或其他 job 产物

#### Scenario: Bun 镜像保持空环境冒烟语义

- WHEN 对新卷服务分别不给和显式给 TZDB_VERSION 执行 compose-smoke
- THEN /healthz 为 200，未登录 /api/v1/me 与 /api/v1/brief 为 401；缺 TZDB 的 /readyz 为 503 且带 TZDB_UNAVAILABLE，有 TZDB 时为 200，不通过部署或修改业务绕过

### Requirement: 门清单随执行证据同步

工具链迁移 SHALL 同步 ci/gates.json 的实际配置/插件/测试证据及当前贡献说明，保持既有缺 job/缺证据即红的机读检查；不得让旧 ESLint 文件名成为已删除的假证据。

#### Scenario: D2 新证据真实存在

- WHEN 读取迁移后 D2 的 enforced_by
- THEN job 指向 checks，evidence 指向存在的 Oxlint 配置、D2 插件及展示测试；可执行检查通过且原 ESLint 配置不再作为活动证据（映射 D2 执行指向）

#### Scenario: 删迁移后的执行证据仍红

- WHEN 在演练中移除受影响 gate 的 job、Oxlint 配置/插件或其他任一必需 evidence
- THEN gates-executable 报对应门与缺项并非零退出，恢复后通过，当前文档/模板的 Bun 命令与该执行链一致（映射 D1–D10 的证据完整性）

### Requirement: CI 按变更范围验证

CI 分支保护 SHALL 要求 `checks` 与 `integration` 两个必需状态通过，其中 `checks` 负责静态/单元/Web 构建与公共门禁，`integration` 统一核对 `plan` 与全部独立重型作业（`database`、`history`、`runtime`、`browser`、`web-e2e`）的实际结果：每个作业按计划选中时须为 `success`，未选中时须为预期 `skipped`，缺字段、意外跳过、失败或取消均阻塞合并。PR 按累计 diff、main push 按 before diff 计算受影响检查的并集；跳过或祖先沿用的检查不得记为本次执行。`database` 作业继续在独立无 `dist/` 状态下验证 `test:scheduler`（D9）与工作区 MCP 集成测试（`checks` 成功不得替代）。

#### Scenario: 文档与 Web 变更

- **WHEN** PR 仅修改允许的文档路径
- **THEN** 运行文案、OpenSpec 和格式检查，不构建应用或启动数据库、Compose、`browser` 或 `web-e2e`
- **WHEN** PR 或 main push 仅修改 `apps/web/test/**` 普通单测
- **THEN** 运行 Web 静态检查、单测、依赖边界与构建，不触发 `web-e2e` 或 `browser`
- **WHEN** PR 或 main push 修改 `apps/web/src/**`、`apps/web/e2e/**`、`apps/web/package.json`、`apps/web/vendor/**` 或 E2E 配置/锁文件
- **THEN** 运行 Web 静态/构建检查并触发独立 `web-e2e` 作业，不触发无关的 `browser`（`browser-runner` 沙箱）作业；Web 依赖清单、代理及 vendor 变化继续保留受影响的生产镜像校验

#### Scenario: 已知 API 业务源码或数据库测试变更

- **WHEN** PR 只修改已列出的非 identity API 业务模块 TypeScript 源码，可混合允许的文档或 API 集成测试
- **THEN** 保留数据库约束、完整 API 集成、调度（D9）、生产运行时合同及 Compose 检查，跳过不依赖这些源码的历史升级测试；若修改涉及 Web 端到端核心链路对应的 API 入口（`http`/`db`/`bootstrap`/`agent` 及 `features/{identity,conversations,approvals,tasks,workspaces}`），同步触发 `web-e2e`
- **WHEN** PR 只修改允许的独立 API 数据库集成测试，可混合允许的文档
- **THEN** 使用真实 PostgreSQL 和原迁移运行每个修改的测试文件，不运行未选中的测试、历史升级、生产运行时合同、Compose 或 `web-e2e`
- **WHEN** 修改 `ci/runtime-tests.txt` 列出的集成文件
- **THEN** 在生产镜像内执行。共享数据库及 identity 变更保留历史升级检查
- **WHEN** 同时修改多个已知范围（含 `apps/web/` 与 `apps/browser-runner/` 混合变更）
- **THEN** 执行各范围所需检查的并集（混合变更同时触发 `web-e2e` 与 `browser`，互不替代），不自动扩大为无关检查

#### Scenario: 未知或完整范围

- **WHEN** 涉及未知路径/状态、无效或不可用 base、空 diff，或非 push/PR 事件
- **THEN** 强制运行完整静态检查、Web 构建、真实数据库与调度（D9，含无 `dist/` 调度与工作区 MCP 验证）、历史升级（8 个历史入口）、生产运行时合同、Compose 全新卷及强制 `web-e2e` 检查
- **WHEN** PR 或 main push 只删除或重命名允许的文档
- **THEN** 同时检查新旧路径，运行文档检查，不因文件状态单独触发重集成

#### Scenario: 历史升级测试模板库等价复用与隔离

- **WHEN** `history` 作业在隔离 PostgreSQL 16 实例上并行执行现有全部 8 个历史升级测试入口（含 `local-116-convergence.test.ts` 与 7 个 `local-*-database.test.ts`）
- **THEN** 仅允许对与被测行为无关、迁移内容完全等价的历史公共前缀建立只读模板库（模板标识须区分实际 SQL 内容、换行与历史分支变体，不得仅按版本号缓存，更不得复用被测初始化、升级、分叉、失败回滚或只读重启之后的数据库状态）；模板准备完毕并关闭全部源库连接后才允许并行 `CREATE DATABASE ... TEMPLATE` 克隆，每个用例在独立可写库执行；模板准备、克隆、任一 worker 或必要清理失败均须显式报错，不得吞错或遗漏任一历史变体

#### Scenario: 完整范围任一检查失败

- **WHEN** 完整范围的数据库、历史升级、调度、契约、Compose、`web-e2e` 或静态检查中任一失败或取消，或 `integration` 核对发现计划与实际结果不符
- **THEN** 对应 job 与必需检查均不成功，合并条件不满足；数据库与正式镜像检查独立运行，不共享可变数据库，不用退出码吞并放行

#### Scenario: 未变化输入沿用已执行证据

- **WHEN** 同一 PR 的祖先版本已有成功检查，可确认其实际执行的合并树，目标分支 SHA、执行树中该检查相关输入及 CI 定义均未变化，且此前实际执行范围覆盖本次所需范围
- **THEN** 可省略该检查并关联原运行；当前变更的检查仍执行；`web-e2e` 在具备独立输入指纹与真实 E2E 成功证据前不参与祖先复用，且绝不允许以祖先 Web 静态检查或 `browser` 结果替代 `web-e2e`
- **WHEN** 原检查失败、跳过、未完成，或输入/目标分支变化、执行树未知、证据查询不可用或超时
- **THEN** 不得以该记录放行，正常执行受影响检查

### Requirement: 测试金字塔分层与生产级测试治理

仓库测试体系 SHALL 遵循测试金字塔结构与生产级代码质量标准：大量毫秒级单元测试覆盖纯规则、校验、状态转移、权限交集与组件行为；适量集成与契约测试聚焦真实 PostgreSQL 约束、事务锁序、回滚、跨进程通知、MCP/文件 IO 与 `ci/gates.json` 声明的 D8 正式消费者合同；少量关键真实浏览器 E2E 覆盖核心端到端用户旅程。新增与重构测试 SHALL 满足：① 复用共享测试夹具（Web `apps/web/test/helpers/` 与 API `apps/api/test/helpers/`），禁止跨文件复制粘贴 DOM/Pool/Bot 初始化样板，同时保持文件级隔离不共享可变状态；② 对同类输入/权限/错误矩阵采用参数化（`test.each`）合并相似用例；③ 测试命名表达可观察行为与边界条件而非内部实现细节，除 D10 安全口径红线与关键业务回执事实外避免依赖脆弱 UI 文案字符串；④ 测试目录具备明确代码归属（`.github/CODEOWNERS`）并按生产代码标准执行 Code Review；重塑与重构过程不得削弱 D1–D10 与 `ci/gates.json` 声明的 D8 有效行为覆盖，高风险测试下沉或合并须附行为迁移映射。见 `CONTRIBUTING.md` §6 与 `docs/design/13-p0-bootstrap-and-ci-rules.md` §4。

#### Scenario: 纯规则下沉单测与参数化不削弱数据库及安全边界

- **WHEN** 将纯策略、参数校验或权限组合用例从重型 PG16 集成测试下沉为 `test.each` 参数化单元测试，并收敛跨文件重复夹具
- **THEN** 单元测试毫秒级独立通过且不依赖数据库，保留的 PG16 集成测试继续覆盖真实事务、锁、并发与回滚边界，D1–D10 与 `ci/gates.json` 声明的 D8 必需消费者唯一通过且可通过行为迁移映射逐项核验无覆盖缺失

#### Scenario: 语义行为断言替代脆弱中文 UI 文案匹配

- **WHEN** 重构前端组件与交互测试，调整非安全红线的界面提示文案
- **THEN** 测试通过语义角色、禁用/可用状态、实际网络请求载荷与关键数据事实断言行为，不再因普通文案微调误红；D10 安全口径红线与真实业务回执仍由扫描门与对应语义断言严格守护

#### Scenario: 超时测试不以长真实等待拖慢单元测试套件

- **WHEN** 单元测试验证连接或请求截止时间（如 15 秒默认超时）与调用方主动取消的区分行为
- **THEN** 生产代码保持原默认截止时间（并由单元测试显式断言默认值），超时触发分支通过可注入短超时完成真实中断行为验证，不在每次单测中硬等待十余秒

### Requirement: 真实 Web 浏览器关键旅程 E2E 门禁与单测发现隔离

CI SHALL 提供独立的 `web-e2e` 作业运行 `apps/web/e2e/` 中的少量高价值真实浏览器 Playwright E2E 测试，覆盖真实 Next.js + API + PostgreSQL 16 + 本地受控模型服务闭环下的 5–6 条核心用户旅程（登录与 401 只读恢复、新对话实时 SSE 与刷新只读恢复、提醒直接创建与取消、受管资料与文档审批页批准/拒绝、在途显式停止与切页不断连）。Playwright E2E SHALL 仅由独立 E2E 入口发现与执行：根 `bun run test:unit`（`scripts/test-unit.mjs`）、无 `dist/` 源码态 verify 及 Web 分域单测（`scripts/ci/checks.mjs`）均 SHALL 显式排除 `apps/web/e2e/`，且不得借扩大 `oxlint`、`typecheck` 或 `depcruise` 忽略范围规避静态检查；普通 Web 单测继续完整发现。`web-e2e` SHALL 与现有 `browser`（`apps/browser-runner` 隔离沙箱服务）职责分离、按确定触发矩阵独立触发，并纳入 `integration` 严格核对；严禁把细粒度业务边界矩阵堆入 E2E。见 `docs/design/13-p0-bootstrap-and-ci-rules.md` §4。

#### Scenario: Playwright E2E 与 Bun 单测入口双向发现隔离

- **WHEN** `apps/web/e2e/` 包含 Playwright 测试文件时，分别运行根 `bun run test:unit`、无 `dist/` `bun run verify -- --skip typecheck`、Web 分域 `checks.mjs web` 以及独立 E2E 入口
- **THEN** 前三者完整执行所有普通 Web 单测且零加载 `apps/web/e2e/` 文件（不依赖浏览器、服务或数据库），同时 `oxlint`/`typecheck`/`depcruise` 仍正常检查 E2E 代码；仅独立 E2E 入口发现并运行真实 Playwright 旅程

#### Scenario: 核心端到端旅程命中触发矩阵并在真实浏览器验证

- **WHEN** PR 修改 `apps/web/src/**`、`apps/web/e2e/**`、共享契约、`infra/migrations/**` 或影响端到端旅程的核心 API 入口，或处于完整范围/无法可靠分类时
- **THEN** `select-scope.mjs` 输出 `webE2e: true`，`web-e2e` 作业以真实 Chromium 驱动 Next.js + API + PG16 完成 5–6 条核心旅程验证；任一旅程失败、取消或被意外跳过均导致 `integration` 失败阻塞合并

#### Scenario: Web E2E 与 browser-runner 沙箱独立触发且混合取并集

- **WHEN** PR 仅修改 `apps/web/src/**`、仅修改 `apps/browser-runner/**`、同时修改两者，或仅修改文档/`apps/web/test/**`
- **THEN** 仅改 Web 触发 `web-e2e` 不触发 `browser`；仅改 `browser-runner` 触发 `browser` 不触发 `web-e2e`；同时修改两者时两个作业同时运行且互不替代完成证据；仅改文档或普通 Web 单测两者均不触发

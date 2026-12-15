## MODIFIED Requirements

### Requirement: verify 主链覆盖

一键 verify SHALL 保留 `bun run verify` 本地完整入口，按既有顺序执行 lint、typecheck、depcruise、gate-manifest、gates-executable、frozen-names、copy-claims、unit、OpenSpec 严格校验与阻塞式 format:check；CI 按受影响分域执行对应检查。构建前置不得省略门，任一步失败即停并报告步名及非零退出码。保留的 4 个共享工作区包（`time-core`、`contracts`、`stream-protocol`、`office-materials`）提供 `"bun"` 源码条件导出与 `"types"`/`"default"` 编译产物导出：Bun 源码消费入口（独立 `bun run test:unit`、`verify` 跳过 `typecheck` 后的 `unit` 步骤及 `bun run test:scheduler`）SHALL 直接消费共享包源码，不依赖预先生成的 `packages/*/dist/` 或 `apps/api/dist/`；需要编译产物或声明文件的入口（`build`、`typecheck`、`test:integration`、Web `@along/api/client-type` 消费路径、Next.js 开发前置 `build:packages`、Docker 镜像及 CI 对应分域）SHALL 在干净 checkout 上自行完成所需真实构建，不依据旧 `dist/`、跨 job 产物或持久完成标记判定已准备。

#### Scenario: 本地完整验证与 CI 分域验证

- **WHEN** 在干净安装后运行 `bun run verify`，或 checks job 执行受影响分域
- **THEN** 对应检查均阻塞；本地完整入口中 gates-executable 位于 gate-manifest 之后，unit 直接通过共享包源码导出执行原完整测试集合，全部所需检查成功才返回 0（映射 D1/D2/D10）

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

### Requirement: 共享包依赖逐包声明

依赖门禁 SHALL 限制保留的共享工作区包与内联纯规则文件的静态依赖边界：`packages/time-core/src` 仅引用自身；`packages/contracts/src` 与 `packages/stream-protocol/src` 仅引用自身与 `zod`；已内联回业务所有者的纯调度策略文件 `apps/api/src/features/tasks/scheduler/policy.ts` 仅引用自身、`@along/contracts` 与 `@along/time-core`；已内联回业务所有者的纯通知口径策略文件 `apps/api/src/features/notifications/policy.ts` 仅引用自身与 `@along/contracts`。依赖门禁 SHALL 拒绝上述声明范围外的 workspace、应用或外部依赖，保留 design/01 §3 允许方向。映射 D1。

#### Scenario: 合法依赖通过

- **WHEN** 扫描包内引用、`contracts`/`stream-protocol`→`zod`、`tasks/scheduler/policy.ts`→`contracts`/`time-core`、`notifications/policy.ts`→`contracts`
- **THEN** depcruise 通过

#### Scenario: 越界依赖被拒绝

- **WHEN** 任一保留共享包或上述内联纯规则文件引用其声明范围外的包、应用内部模块或外部/内置模块
- **THEN** depcruise 非零退出并报告对应包或纯规则文件的边界规则

## MODIFIED Requirements

### Requirement: 共享包依赖逐包声明

依赖门禁 SHALL 限制保留的共享工作区包与内联纯规则文件的静态依赖边界：`packages/time-core/src` 仅引用自身；`packages/contracts/src` 与 `packages/stream-protocol/src` 仅引用自身与 `zod`；已内联回业务所有者的纯调度策略文件 `apps/api/src/features/tasks/scheduler/policy.ts` 仅引用自身、`@along/contracts` 与 `@along/time-core`；已内联回业务所有者的纯通知口径策略文件 `apps/api/src/features/notifications/policy.ts` 仅引用自身与 `@along/contracts`。依赖门禁 SHALL 拒绝上述声明范围外的 workspace、应用或外部依赖，保留 design/01 §3 允许方向。映射 D1。

#### Scenario: 合法依赖通过

- **WHEN** 扫描包内引用、`contracts`/`stream-protocol`→`zod`、`tasks/scheduler/policy.ts`→`contracts`/`time-core`、`notifications/policy.ts`→`contracts`
- **THEN** depcruise 通过

#### Scenario: 越界依赖被拒绝

- **WHEN** 任一保留共享包或上述内联纯规则文件引用其声明范围外的包、应用内部模块或外部/内置模块
- **THEN** depcruise 非零退出并报告对应包或纯规则文件的边界规则

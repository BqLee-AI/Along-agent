## ADDED Requirements

### Requirement: 消息接纳与工具调用账本模块化拆解

`apps/api/src/agent/run/admit-message.ts` 与 `apps/api/src/agent/tools/invocations/invocations.ts` SHALL 按清晰职责边界拆解为内聚子模块，同时保持对外导出符号、事务原子性、行锁顺序、幂等键、工具效果许可、unknown 阻断、历史只读保护（`db/legacy-history.ts`）与后端既有兼容接纳合同完全不变：
① `apps/api/src/agent/run/admit-message.ts` 将请求摘要/正文提取、扩展与页面上下文工具白名单窄化、澄清锚点继承与委托续接决议拆分至 `apps/api/src/agent/run/admission/`，主文件专注接纳事务编排并继续导出原有公共符号；
② `apps/api/src/agent/tools/invocations/invocations.ts` 按调用生命周期拆分为 `binding.ts`（运行绑定、权限校验与审计）、`reserve.ts`（持久预约与并发冲突）、`accept.ts`（结果接受、拒绝、闸门与快照读取）、`execute.ts`（本地/只读/非事务执行），并保留 `invocations.ts` 薄入口重导出全部既有符号；
③ 拆解 SHALL 不引入任何循环依赖或跨模块私有导入（D1 `depcruise` 0 violations），不修改 `infra/migrations/`，不改变既有 D8 正式消费者合同与安全内核 5 条。见 `docs/design/01-tech-stack-and-repo-structure.md` §2 与 `docs/plans/architecture-simplification-and-performance-plan.md` §3（阶段三）。

#### Scenario: 拆解后接纳编排与工具调用保持零行为回归与 D1 边界清洁

- **WHEN** 经拆解后的 `admit-message.ts` 与 `invocations.ts` 执行聊天/委托/兼容 `business`/扩展/文档/澄清续接接纳、并发工具预约、本地与非事务写入效果及 D1 依赖边界扫描
- **THEN** 全部既有公共导出、事务锁序、幂等重放、审批/unknown 阻断、`db/legacy-history.ts` 只读保护与 D8 正式消费者合同均与拆解前等价，且 `depcruise` 保持 0 violations、零循环依赖

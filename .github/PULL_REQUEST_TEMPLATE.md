## 关联

<!-- Refs #N；仅收口 PR 用 Closes #N。叠栈 PR 在正文顶部注明依赖、基线和合并顺序。 -->

## Before / After

- Before:
- After:

## Verification

<!-- 所有 PR 必填。按 CONTRIBUTING §6.1 记录策略和所保护的行为，先行测试写实际 Red 原因与 Green；其他策略说明替代依据。 -->

- 测试策略与证据：
- 实际命令与结果（含真实路径）：
- 未跑项及原因：

## AI assistance

<!-- 工具、参与范围、人工已复核与待核对项；未使用写无。 -->

## Reviewer focus

<!-- 请重点检查哪些风险或决策？ -->

## 核心架构与行为变更

<!-- 涉及业务行为、迁移、安全内核或 OpenSpec 时逐项填写；纯文档和不涉及这些边界的小修可写不适用，仍注明不建 change 的原因。 -->

- Spec（路径与章节）：
- Compatibility & Migration（兼容性、迁移与回滚）：
- OpenSpec change（路径或无及原因）：
- 未触碰的 Deferred 声明：
- 验收证据（CI、关键输出、受影响门禁的变红证据）：

## Checklist

- [ ] 单一职责，英文标题符合 `type(area): description (#N)`
- [ ] 未引入 S0 冻结别名，未猜待决字段，未提交敏感信息
- [ ] 调整文档结构时已同步 `docs/README.md` 并通过 `docs-links`
- [ ] 涉及 change 时已勾选对应 `tasks.md` 项
- [ ] 收口的 change 已 archive（非收口不勾）

## 关联

<!-- 有关联 Issue 时填 Refs #N；仅收口 PR 用 Closes #N。独立小修/内部重构/工具清理可写“无（直接 PR）”。叠栈 PR 在正文顶部注明依赖、基线和合并顺序。 -->
<!-- Windows / PowerShell 下发布或编辑 PR 正文一律走 UTF-8 无 BOM --body-file 并回读核验，严禁双引号内联 --body。 -->

## Before / After（可观察行为）

<!-- 描述用户、调用方或 CI 可观察到的行为变化；禁止只贴文件列表。 -->

- Before:
- After:

<!-- 仅重构填写下行，其他 PR 删除。按 CONTRIBUTING §5，修复效果与简化收益分开写。 -->

- 复杂度变化：同一场景下消除了什么（前 → 后，有何依据）？新增或保留的成本为什么必要？

## Compatibility & Migration

<!-- 说明是否破坏兼容性、是否涉及数据库迁移/回滚、是否影响既有配置或已发版契约；无影响写“无”。 -->

## Verification

<!-- 必填。禁止空泛写“tests pass”。列出实际命令、结果、未跑项及原因；按 CONTRIBUTING §6.1 说明测试策略（先行测试写 Red 原因与 Green 结果，或替代依据）。 -->

- 测试策略与证据：
- 实际命令与结果：
- 未跑项及原因：

## Reviewer focus

<!-- 请重点审阅哪些风险边界、并发/事务/权限点或取舍决策？ -->

## AI assistance & review

<!-- 工具、参与范围、AI/人工复核结论与待核对项；未使用写“无”。 -->

## 核心架构与 OpenSpec（仅涉及时填写）

<!-- 涉及跨边界业务行为、迁移、安全内核或 OpenSpec 时填写；不涉及可写不适用。 -->

- Spec（路径与章节）：
- OpenSpec change（路径或无及原因）：
- 验收证据（CI、关键输出、受影响门禁的变红证据）：

## Checklist

- [ ] 单一职责，英文标题符合 `type(area): description`（有关联 Issue 附 `(#N)`）
- [ ] 未引入 S0 冻结别名，未猜待决字段，未提交敏感信息，未改已合并迁移
- [ ] 调整文档结构时已同步 `docs/README.md` 并通过 `bun scripts/check-docs-links.mjs`
- [ ] 涉及 change 时已勾选对应 `tasks.md` 项；收口 change 已 archive

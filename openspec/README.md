# 行为契约与变更

[主规范](specs/)描述可验收行为。每条 Requirement 使用 SHALL 和 2–4 个 `#### Scenario`（WHEN / THEN），场景映射到 D1–D10 变红测试或 A1–A4 验收。字段查契约、控制器与迁移，机制查[技术参考](../docs/README.md)，取舍查 [ADR](../docs/adr/README.md)。不要在规范里复制路由和字段清单。

## 按能力定位

- 执行：[agent-runtime](specs/agent-runtime/spec.md)、[conversations](specs/conversations/spec.md)、[tool-gateway](specs/tool-gateway/spec.md)。
- 提醒与安全：[v0-safety-contract](specs/v0-safety-contract/spec.md)、[tasks-ledger](specs/tasks-ledger/spec.md)、[scheduler-delivery](specs/scheduler-delivery/spec.md)。
- 账号和运行：[identity](specs/identity/spec.md)、[local-lifecycle](specs/local-lifecycle/spec.md)、[gates](specs/gates/spec.md)。
- 资料、连接与订阅：[workspaces](specs/workspaces/spec.md)、[office-materials](specs/office-materials/spec.md)、[office-connectors](specs/office-connectors/spec.md)、[browser-public-page](specs/browser-public-page/spec.md)、[news-briefings](specs/news-briefings/spec.md)、[bot-result-wechat](specs/bot-result-wechat/spec.md)。

## 从提案到归档

1. 在中文 Issue 写明范围、Spec 路径与章节。按 [config.yaml](config.yaml)，纯文档、脚手架或 CI 不改变业务合同时不建 change，注明原因。
2. 行为变化先从 `docs/<N>-spec-<slug>` 提 OpenSpec-only PR。`changes/<动词>-<领域>/proposal.md` 首行写 `Issue: #N`，列非目标与待决边界；`tasks.md` 按可评审块安排实现、证据和归档。新增能力对应[模块所有者](../docs/design/02-modular-monolith-and-split-triggers.md)，不预建空目录。
3. 运行 `bunx --bun --no-install openspec validate <name> --strict`。实现 PR 用 `Refs #N`；同步相关设计及[索引](../docs/README.md)，仅待决事项变化时更新[待决清单](../docs/prd/04-acceptance-open-questions.md)。
4. 验收与证据齐备后由收口 PR 执行 `openspec archive <name>` 并写 `Closes #N`。历史增量进入 [changes/archive](changes/archive/)，不以文档整理代替归档决策。

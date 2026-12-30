# 文档中心

| 你要做什么       | 从这里开始                                                                                                                      |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| 安装、登录与维护 | [快速开始](../README.md) · [Compose 整套部署与数据保护](guides/local-lifecycle.md) · [浏览器服务部署](guides/browser-runner.md) |
| 判断助理能做什么 | [产品范围](prd/README.md) · [待决事项与重开条件](prd/04-acceptance-open-questions.md) · [术语表](references/glossary.md)        |
| 开发一个功能     | [贡献指南](../CONTRIBUTING.md) · [行为契约](../openspec/README.md) · [接口](api/README.md) · [数据所有权](schema/README.md)     |
| 复核架构与安全   | [决策记录](adr/README.md) · [安全政策](../SECURITY.md) · [机器约束](../AGENTS.md)                                               |

## 平台与服务边界

- [技术栈和目录](design/01-tech-stack-and-repo-structure.md)、[模块所有权与拆分判据](design/02-modular-monolith-and-split-triggers.md)：从功能定位公共入口、事务与依赖方向。Web 组件来源与许可见[第三方声明](../THIRD_PARTY_NOTICES.md)。
- [R1 剩余阶段：Web 状态归属与流程简化](design/web-state-and-flow-simplification.md)：区分内部重构、提醒与会话验证、权益和继续资格契约，按用户路径核对简化收益。
- [R2 测试分层与执行证据](design/test-layering-and-execution.md)：先核实 CI 执行与历史覆盖，再以提醒为样本，按领域拆分测试重构和验收。
- [本机生命周期](design/15-r1-local-lifecycle.md)、[管理员与正式登录](design/16-r1-account-access.md)、[受邀账户与恢复](design/21-invited-account-access.md)：区分部署身份、登录身份和资料权限。
- [HTTP 与 SSE](design/10-api-and-stream-design.md)、[CI 与 D1–D10](design/13-p0-bootstrap-and-ci-rules.md)：核对外部契约、错误语义和合并证据。文档改动可在仓库根目录运行 `bun scripts/check-docs-links.mjs` 检查相对链接。

## 对话、执行与个性化

- [运行时与检查点](design/09-agent-runtime-and-checkpoint.md)、[历史读取](design/17-r1-conversation-history.md)：何时只是重放记录，何时获得新的执行资格。
- [工具边界](design/04-five-seams-contract.md)、[本人目标内委托](design/20-goal-scoped-delegation.md)：谁能提议、批准和执行操作。
- [单次运行上下文](design/18-r2a-harness-context.md)、[会话暂停与压缩](design/23-r3-short-term-memory-and-compact.md)、[账号记忆检索与披露](design/27-memory-layer-unification.md)：运行上下文、暂停后的继续资格，以及账号记忆进入工具型任务后的披露限制。
- [个人 Bot 与技能](design/bots-and-skills.md)、[模型接入与选择](design/22-model-provider-settings.md)：配置如何进入一次运行，显式选择与按需加载如何约束工具范围。

## 时间、提醒与回执

- [提醒闭环](design/03-v0-vertical-slice.md)、[时间归一与重复提醒提案](design/05-time-core.md)、[批准与确认](design/06-approvals-confirmation-gate.md)：从原话到冻结内容、单次实例、跨期改期与截止条件。
- [事件账](design/07-task-events-ledger.md)、[调度与投递](design/08-scheduler-and-delivery.md)：为什么取消优先，如何区分排期、触发和回执。

## 资料、连接与浏览器

- [受管文档任务](design/14-r1-document-task-loop.md)、[纪要与任务表](design/24-native-office-delivery.md)、[办公与连接器](design/connectors-and-office.md)：资料来源、独立写授权提案、审批摘要披露、批准刷新与恢复资格、单次执行回执，固定 Learn 检索与受控远程 MCP 提案的边界。
- [多模态附件与代码沙箱](design/28-multimodal-attachments-and-code-sandbox.md)：聊天附件上传与回收、图片与办公文档受控解析、分页回取及无外网代码沙箱产物交付。
- [通用浏览器操作](design/26-general-browser-use.md)：云端隔离浏览器、融合感知与脱敏视觉、一键批准恢复与受限公网出口边界。
- [本机桌面伴侣（已退场）](design/desktop-computer-use.md)：不再提供本机操控；模型接入的实时连接探测独立保留。

## 主动服务与后台工作

- [主动事项、常事与行迹](design/proactive-and-oversight.md)：查看触发依据、私人草稿与行动提案的区别、暂停与用量边界。
- [每日新闻简报](design/25-daily-news-briefing.md)：订阅时间、来源采集、历史快照与微信投递。
- [统一外推通道与 IM 双向触达](design/channels-and-im.md)：通道绑定代次、一次许可与回执、提醒外推栅栏与微信私聊双向闭环。

## 复现实验

[提醒冒烟](demo/v0-slice-smoke.md) · [故障注入](demo/fault-injection-smoke.md) · [时间黄金用例](demo/time-core-golden-cases.md) · [表达式夹具](agent/06-eval-fixtures.md)

## 哪份资料说了算

1. 可验收行为以 [OpenSpec 主规范](../openspec/specs/) 为准，变更提案说明增量及其验收范围。
2. 设计解释机制，API 和 schema 解释接口及数据边界。字段查[共享契约](../packages/contracts/)和[控制器](../apps/api/src/http/app.ts)，DDL 查[迁移](../infra/migrations/)。
3. 选择原因和替代关系查 [ADR](adr/README.md)。历史材料是当时的快照，不覆盖现役参考。

维护时直接修改对应段落，按领域命名新设计并更新上方索引。只在待决边界变化时修订产品清单；实跑证据留在 PR、CI 或 Release。

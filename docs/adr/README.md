# ADR（架构决策记录）

这里记录架构取舍的原因。查行为验收请读 [OpenSpec](../../openspec/specs/)，查接口与数据请读 [API](../api/README.md) 和 [schema](../schema/README.md)。被取代的记录按原决策时点阅读。

## 机制

- **编号**：零填充四位、单调递增（`0001`、`0002`、…）；`0000` 为模板保留号。编号只增不减：不复用、不跳号、不改号，错了另起新号。
- **不可改**：状态 `Accepted` 的 ADR 正文冻结，只能被 supersede——新 ADR 头部写 `Supersedes: 旧号`，旧 ADR 头部追加 `Superseded by: 新号`并保留原文。
- **生命周期**：`Proposed` → `Accepted`（→ 被 supersede 后标 `Superseded`）。只有 `Accepted` 才可作为开工依据。
- **一页原则**：每份一页以内，只写 why，不复制表字段 / 路由表，细节一律链到 design 章节。
- **模板**：`0000-template.md`，正文四节 `Context / Decision / Consequences / References`，头部含 `Status / Date / Deciders / Supersedes`。
- **权威**：why 以 ADR 为准。冲突矩阵见 `docs/README.md`、`openspec/config.yaml`、`openspec/README.md` 三处（行为/验收以 spec 为准，字段/路由以 design 系为准）。

## 清单

| 编号                                            | 标题                               | 状态                                                            | 依据                                                                                |
| ----------------------------------------------- | ---------------------------------- | --------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| 0000                                            | 模板（不决策）                     | —                                                               | 本 README                                                                           |
| 0001                                            | 为什么用 ADR                       | Accepted                                                        | 本 README                                                                           |
| [0002](0002-pnpm-turbo.md)                      | 包管理与构建：pnpm + Turbo（历史） | Superseded                                                      | 被 [0006](0006-bun-ox-toolchain.md) 取代，正文保留                                  |
| [0003](0003-pg-source-of-truth-outbox.md)       | 唯一事实源 PG + outbox             | Accepted（局部由 0009 修订）                                    | PG/可靠异步投递保留；所有调用/outbox 与仅创建事务的绝对范围以 0009 为准，旧正文冻结 |
| 0004                                            | spec / design 权威关系             | Accepted                                                        | docs/README.md；openspec/config.yaml；design/13                                     |
| 0005                                            | S0 冻结                            | Accepted                                                        | AGENTS.md S0 条款；design/07、10、06、03；design/13 D10                             |
| [0006](0006-bun-ox-toolchain.md)                | Bun + Ox 工具链                    | Accepted                                                        | design/01 §1、§5；design/13 §3–§4；#13                                              |
| [0007](0007-ci-critical-path.md)                | CI 关键路径局部修订                | 历史编排                                                        | Bun/Ox 选型及构建复用保留；当前 CI 调度见 design/13 §4；#21                         |
| [0008](0008-static-scheduling.md)               | static 内部调度                    | Accepted（编排已修订）                                          | 内部并发边界和构建拓扑保留；当前 CI 分类见 design/13 §4；#24                        |
| [0009](0009-cangjie-harness-ts-capabilities.md) | Harness 与能力层分工               | 部分 Superseded by [0011](0011-inprocess-typescript-runtime.md) | 语言分工被替代，对 0003 调用与事务范围的修订保留                                    |
| [0010](0010-cangjie-backend-host.md)            | 生产服务宿主迁移                   | Superseded by [0011](0011-inprocess-typescript-runtime.md)      | HTTP、SSE、Run 与 Worker 的宿主选择                                                 |
| [0011](0011-inprocess-typescript-runtime.md)    | Bun 进程内 TypeScript 运行时       | Accepted                                                        | 宿主与 Harness 共用执行核心，领域用例与持久化资格保持独立                           |

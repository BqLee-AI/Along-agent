# Along-agent 文档中心

> 状态：草案（随 P0 决策冻结） / 范围：云端多租户 SaaS + Web 先行、后 Electron 套壳的全部文档索引 / 不包含：任何实现代码、外部产物原文、密钥与 DSN / 阶段：P0–P5

本文档体系对标 QuantAgent 文档细度：细到 API 路由表、表字段、状态机、错误码为止，不写实现代码。
`docs/design/` 为真源（design 为真源、prd 跟随），`docs/prd/` 为产品需求与验收口径。治理入口：[CONTRIBUTING](../CONTRIBUTING.md)（人类贡献唯一入口）、[ADR 决策记录](adr/README.md)（冻结决策可追溯）。

分类按用途区分：`plans/` 存实施与演进规划，`guides/` 存实际操作指南，`verification/` 存带日期的历史验收与实验记录，`demo/` 存可重复运行的 smoke、故障注入和黄金用例说明。`design/`、`api/`、`schema/`、`prd/`、`agent/`、`adr/` 与 `references/` 保持原有职责；规划、操作说明及历史证据不覆盖有效业务合同。

生产 Harness 在 Bun 进程内运行。迁移合同与固定回退制品见 [TypeScript Harness 迁移](../openspec/changes/migrate-production-harness-to-typescript/tasks.md)。
用户安全点暂停、显式继续和 compact 接口见 [conversations API §9–§10](api/conversations/conversations_routes.md#9-用户安全点暂停和继续)。记忆页手动录入和本人记忆管理见 [API §12](api/README.md#12-本人短期记忆) 与 [design/23 §6](design/23-r3-short-term-memory-and-compact.md#6-记忆写入查找与生命周期)。
个人技能的创建、导入、Bot 分配和对话版本见 [API §14](api/README.md#14-本人技能)。
腾讯文档的空间授权、会议资料搜索与新建纪要见[使用指南](guides/local-lifecycle.md#腾讯文档会议纪要)及[办公接口](api/README.md#15-腾讯文档空间)。
公开网页读取和通用搜索的部署、授权及隔离边界见 [浏览器 runner 指南](guides/browser-runner.md)；逐条搜索行为见 [OpenSpec](../openspec/changes/add-public-web-search/proposal.md)，一次授权后按需搜索见[变更提案](../openspec/changes/authorize-bot-web-search/proposal.md)。
公开任务表下载和原会话报告交付见[使用指南](guides/browser-runner.md#下载公开任务表并生成报告)。
聊天内连续操作网页、人工接手与精确批准见[通用浏览器操作](design/26-general-browser-use.md)及[使用指南](guides/browser-runner.md#通用浏览器操作)。
API 将业务能力放在 `features/`，将跨功能操作、Run 执行和进程内 Harness 放在 `agent/`，由 Elysia 组装唯一业务路由。职责与事务边界见 [design/01 §2](design/01-tech-stack-and-repo-structure.md#2-monorepo-布局observedv0-关键目录)。Web 的 JSON 调用由 Eden 推导类型，SSE 保留独立协议。
设计与 schema 中涉及仓颉进程、NDJSON 和原生比较镜像的描述用于理解旧版及历史数据。进程内执行边界见 [design/09](design/09-agent-runtime-and-checkpoint.md)，宿主与 Harness 的行为增量分别见 [宿主迁移](../openspec/changes/migrate-production-host-to-typescript/specs/agent-runtime/spec.md)和 [Harness 迁移](../openspec/changes/migrate-production-harness-to-typescript/specs/agent-runtime/spec.md)。
Microsoft Learn 公开资料搜索由普通对话的现有模型按需使用，无需连接或专用模式；固定服务、模型 query、来源和执行边界见 [Microsoft Learn 合同](api/microsoft-learn.md)，带日期的实验与验收见[验证记录](verification/remote-mcp-verification-2026-11-23.md)。
模型接入与单次 Run 的模型选择见 [design/22](design/22-model-provider-settings.md)，模块职责与事务内资格校验见 [design/02 §2](design/02-modular-monolith-and-split-triggers.md)。
一次性资料复查的接单、授权和通知边界见 [Harness 设计](design/09-agent-runtime-and-checkpoint.md#聊天接单与一次性跟进required245)；关页后到期、撤权和故障恢复见[验收记录](verification/agent-event-inbox-2026-12-04.md)。
热路径有界批次流式唤醒、全事件源后台调度、受控连接隔离与 Web 代理等价直通的阶段一（#309）已实施并归档至 [2026-12-17-optimize-stream-runtime-hotpath](../openspec/changes/archive/2026-12-17-optimize-stream-runtime-hotpath/proposal.md)（演进总览见 [架构瘦身与性能优化方案](plans/architecture-simplification-and-performance-plan.md)）；阶段二（R2-B 退场、微小核心包内联与源码消费提速，#314）已实施并归档至 [2026-12-15-retire-r2b-and-inline-packages](../openspec/changes/archive/2026-12-15-retire-r2b-and-inline-packages/proposal.md)；阶段三 P3-A（同进程运行态目录收敛与遗留进程间帧外壳退场，#319）已实施并归档至 [2026-12-15-consolidate-inprocess-agent-runtime](../openspec/changes/archive/2026-12-15-consolidate-inprocess-agent-runtime/proposal.md)；阶段三 P3-B（Web 全入口统一 `delegation/1` 与 `admit-message`/`invocations` 模块化拆解，#323）已实施并归档至 [2026-12-15-migrate-web-delegation-and-split-monoliths](../openspec/changes/archive/2026-12-15-migrate-web-delegation-and-split-monoliths/proposal.md)；后端旧执行路径、多版本运行协议与 `SSE v1` 彻底清退（#327）已实施并归档至 [2026-12-16-retire-legacy-execution-and-protocols](../openspec/changes/archive/2026-12-16-retire-legacy-execution-and-protocols/proposal.md)；测试金字塔重塑、公共夹具收编、CI 去重提速与关键 Web Playwright E2E（#332）已实施并归档至 [2026-12-16-reshape-test-pyramid-and-ci](../openspec/changes/archive/2026-12-16-reshape-test-pyramid-and-ci/proposal.md)。

## 一、PRD（产品需求，5 篇）

| 序号 | 文档                                                           | 作用                                                               |
| ---- | -------------------------------------------------------------- | ------------------------------------------------------------------ |
| 1    | [PRD 索引入口](prd/README.md)                                  | 依赖链：简报→卡片→对话→提议→确认→调度→通知→活动账；Required 列表   |
| 2    | [产品概览与范围](prd/01-overview-and-scope.md)                 | 定位、P0–P5 范围、非目标、差异化三点                               |
| 3    | [核心循环与页面](prd/02-core-loop-and-pages.md)                | 持续聊天、工作区导航、流式对话与精确批准/只读恢复                  |
| 4    | [风险约束与阶段门](prd/03-risk-constraints-and-stage-gates.md) | Top3 风险、指标、准入准出、不承诺口径                              |
| 5    | [验收与待决事项](prd/04-acceptance-open-questions.md)          | v0/R1/R2-A 验收、R2-B 路由及 R3 Proposed 合同、Deferred 与重开门槛 |

## 二、总体设计（真源，26 篇）

| 序号 | 文档                                                                     | 作用                                                                                                                               |
| ---- | ------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------- |
| 01   | [技术栈与仓库结构](design/01-tech-stack-and-repo-structure.md)           | 技术栈、Run 执行与持久事实归属、业务模块目录和 Web 职责边界                                                                        |
| 02   | [模块化单体与拆分触发](design/02-modular-monolith-and-split-triggers.md) | 模块和运行职责、确认/工具结果的限定原子事务、拆分判据与 D1 边界                                                                    |
| 03   | [v0 垂直切片](design/03-v0-vertical-slice.md)                            | 简报→卡片→对话→按钮确认→调度→站内通知详情投影→活动账；真实取消回执与七步证据边界                                                   |
| 04   | [五缝契约](design/04-five-seams-contract.md)                             | 稳定工具调用、原子接受结果、只追加审计与非事务未知边界；其余能力端口                                                               |
| 05   | [time-core 时间层](design/05-time-core.md)                               | 请求接纳日期锚/可信澄清来源、本地午夜边界、完整提醒与中文时钟映射、纯函数 normalize 和 typed 时间失败                              |
| 06   | [approvals 确认门](design/06-approvals-confirmation-gate.md)             | 版本化冻结回显、显式修改、按钮确认及工具批准/结果原子边界                                                                          |
| 07   | [task_events 事件账](design/07-task-events-ledger.md)                    | 只追加账本、取消优先、活动页读模型                                                                                                 |
| 08   | [调度与投递](design/08-scheduler-and-delivery.md)                        | 未排期过窗终结与遗留恢复、一次性调用许可、独立本地接收、未知不重发及取消栅栏                                                       |
| 09   | [Harness 与 checkpoint](design/09-agent-runtime-and-checkpoint.md)       | 聊天与到期复查接单、站内通知、服务端执行与中断、逐项工具决策、原子终态、有限批准恢复与只读补读                                     |
| 10   | [API 与流式通道](design/10-api-and-stream-design.md)                     | Elysia 控制器、请求准入、响应表示与 socket 边界、128KiB JSON 限制、SSE 背压与断连                                                  |
| 11   | [仓颉 Harness 历史基线](design/11-cangjie-runtime-spike.md)              | 原架构分工、锁定源码与回退基线、分级验收范围                                                                                       |
| 12   | [a13n 六思想落点](design/12-a13n-principles-landing.md)                  | harness/checkpoint/自托管/revision/AG-UI 投影/readyz                                                                               |
| 13   | [P0 开工与 CI 死规矩](design/13-p0-bootstrap-and-ci-rules.md)            | D1–D10、按影响分流、未变输入的验证沿用与生产运行时证据                                                                             |
| 14   | [R1 资料到简报任务闭环](design/14-r1-document-task-loop.md)              | 受管工作区与真实 MCP、legacy 精确批准、新委托精确编辑、一次许可及同 Run 新回读；设计不替代运行证据                                 |
| 15   | [R1 本地生命周期与配置复用](design/15-r1-local-lifecycle.md)             | #67 初始化/启停/升级目标合同、原配置与目录身份保留、数据库分流及 #68 接口；不代表运行验收                                          |
| 16   | [R1 账户与正式登录](design/16-r1-account-access.md)                      | #68 唯一管理员、原身份转正、库适配、固定会话、401 只读恢复及本机登记收尾合同；独立实验与验收                                       |
| 17   | [R1 会话历史与只读恢复](design/17-r1-conversation-history.md)            | 个人 Bot 与会话归属、服务端会话发现、原话和多 Run、稳定分页及零执行恢复                                                            |
| 18   | [R2-A 单 Run 有界上下文](design/18-r2a-harness-context.md)               | #83 四种额度、可信计量与未知输入的后验超额边界、不可变策略、来源投影/分页回取及有界批准恢复；实现、受控消费者、真实模型分级取证    |
| 19   | [R2-B 有限只读意图路由](design/19-r2b-readonly-intent-routing.md)        | #88：BGE INT8、三类只读、仓颉首轮决议、默认关闭；兼容 legacy 和本人委托，不自动接管                                                |
| 20   | [本人目标内委托与授权](design/20-goal-scoped-delegation.md)              | 统一 `delegation/1` + `harness/v8` + `compact-memory/1` + `SSE v2`、冻结能力与登记集合、资料编辑及有限创建、撞名恢复与执行生命周期 |
| 21   | [受邀账户准入与恢复](design/21-invited-account-access.md)                | #112 显式准入/有限管理、停用后的流式披露边界、邀请/恢复/会话与前向升级；#131 本机口令重置；隔离实现证据与真实外部放行分列          |
| 22   | [用户模型接入与运行绑定](design/22-model-provider-settings.md)           | Proposed：本人模型配置、各接入默认、加密凭据、冻结决议、SDK 受控流式出站与受限 Fake-IP 例外；真实外部验收独立                      |
| 23   | [R3 跨会话记忆与 compact](design/23-r3-short-term-memory-and-compact.md) | 通用暂停继续、摘要压缩、来源记忆、安全边界及最小 MVP 验收                                                                          |
| 24   | [原生会话资料处理与交付](design/24-native-office-delivery.md)            | Proposed：浏览器处理与下载、可选纪要摘要、复用站内提醒                                                                             |
| 25   | [每日新闻订阅与微信投递](design/25-daily-news-briefing.md)               | 手选地区、当地时间触发、Bun Worker 投递及历史简报                                                                                  |
| 26   | [通用浏览器操作](design/26-general-browser-use.md)                       | 聊天显式发起、独立站点范围、隔离浏览器、人工接手、精确批准及原回复交付                                                             |

活动列表为空与历史创建事实、批量请求部分完成及标题序号的证据边界见[design/09 §5](design/09-agent-runtime-and-checkpoint.md#5-toolgateway-交互required)。

R2-B 的完整目标及多轮自主查询边界见[design/19 §4、§6](design/19-r2b-readonly-intent-routing.md#4-白名单与规则)：有历史不等于依赖前文，“哪些”等完整问句仍须经过完整拒识和语义阈值判断；新增、外发、筛选和其他对象的请求不能被截取为白名单读取。

## 三、API（7 篇）

| 序号 | 文档                                                    | 作用                                                                                                            |
| ---- | ------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| 1    | [API 索引与约定](api/README.md)                         | 29 业务端点合同 + 2 探针、认证匿名例外、workspace/文档批准、Web 消费边界与错误码                                |
| 2    | [auth 与 me](api/auth/auth_routes.md)                   | Better Auth、GET /me、窄账户 API、本人时区保存/NULL清除边界、固定会话与来源/CSRF                                |
| 3    | [brief 简报与卡片](api/brief/brief_routes.md)           | GET /brief、card schema_version                                                                                 |
| 4    | [对话与 SSE](api/conversations/conversations_routes.md) | 统一 `delegation/1` + `harness/v8` 入站、`SSE v2`（历史 `v1` 过滤隔离）、RunView/GoalResult、退役停止与只读恢复 |
| 5    | [确认门](api/approvals/approvals_routes.md)             | 列表/详情/confirm\|reject\|revise、持久修改重放、重新确认                                                       |
| 6    | [任务与事件](api/tasks/tasks_routes.md)                 | 列表/详情/cancel 幂等/events 只读按 recorded_at                                                                 |
| 7    | [模型接入 API](api/model-providers.md)                  | Proposed：本人配置、模型发现、默认及 Run 选择；不代表路由已上线                                                 |

## 四、Schema（6 篇）

| 序号 | 文档                                                 | 作用                                                                                    |
| ---- | ---------------------------------------------------- | --------------------------------------------------------------------------------------- |
| 1    | [Schema 索引](schema/README.md)                      | 落地顺序、enum text+check、append-only、owner_id、敏感约定                              |
| 2    | [身份与租户](schema/identity-schema.md)              | users、sessions、auth_accounts、installation_admin 与本人时区窄用例原子接受结果         |
| 3    | [对话与运行](schema/conversation-and-runs-schema.md) | Run/attempt/checkpoint、冻结 trusted context、0021 根 goal_result、历史 NULL 与只读投影 |
| 4    | [承诺与账本](schema/commitments-schema.md)           | approvals/修改预约/tasks/task_events/outbox/notifications 全字段                        |
| 5    | [简报与卡片](schema/content-schema.md)               | briefs/cards 含 schema_version                                                          |
| 6    | [模型接入数据合同](schema/model-provider-schema.md)  | Proposed：版本化凭据、默认与 Run 冻结快照；不代表迁移已部署                             |

## 五、Agent（7 篇）

| 序号 | 文档                                                        | 作用                                                               |
| ---- | ----------------------------------------------------------- | ------------------------------------------------------------------ |
| 1    | [Agent 索引](agent/README.md)                               | 职责结论、LLM 只提议、白名单、确认门唯一入口                       |
| 2    | [助理总览](agent/01-assistant-agent-overview.md)            | 职责/非职责、对话→提议→确认主链                                    |
| 3    | [工具网关与 v0 工具](agent/02-tool-gateway-and-v0-tools.md) | 完整提醒/独立事项、持久身份/重放、批准原子结果与当前权限           |
| 4    | [简报与卡片生成](agent/03-brief-and-card-generation.md)     | 每日调度触发、输出 schema、校验降级、预算                          |
| 5    | [提议到承诺流](agent/04-proposal-to-commitment-flow.md)     | 分诊、可信时区补充/精确 fold 重提议、澄清问法与 time-core 错误映射 |
| 6    | [对话运行与预算](agent/05-chat-runtime-flow-and-budget.md)  | Run/attempt/调用边界、累计预算、同 Run 批准恢复与取消              |
| 7    | [评测夹具](agent/06-eval-fixtures.md)                       | 50 条时间表达集、200 卡片集版本化、指标口径                        |

## 六、实施与演进规划（13 篇）

规划保留各自基线、状态与取舍；历史计划或 Proposed 建议不代表能力已经上线。

| 序号 | 文档                                                                                      | 作用                                                                                                                            |
| ---- | ----------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| 1    | [R2-A 上下文工程合同入口](plans/r2a-context-engineering-plan.md)                          | 已收敛草案的正式设计、行为合同与分级验收导航，不维护第二套合同                                                                  |
| 2    | [v0 七步 smoke 收口计划](plans/v0-smoke-closeout-plan.md)                                 | 真实链路缺口、最小实施顺序、七步证据与完整 v0 验收边界                                                                          |
| 3    | [v0 完整收口计划](plans/v0-closeout-plan.md)                                              | A2 原子替代、A3 崩溃恢复与不确定窗口、A4 时间合同、镜像部署及完整验收门槛                                                       |
| 4    | [#91 对话内提醒确认收口计划](plans/inline-reminder-closeout-plan.md)                      | 已有证据的版本边界、真实文档/后继补验、隔离范围与独立归档 PR 要求                                                               |
| 5    | [助理能力与授权模型重构方案](plans/agent-capability-refactor-plan.md)                     | Proposed：委托内自主执行、可信上下文、真实工具/产物、必要澄清、停止与兼容迁移；不启用新权限                                     |
| 6    | [账户产品化与首个办公只读连接](plans/account-and-office-connectors-plan.md)               | Proposed：邀请入驻、真实邮件恢复、双用户隔离与无损迁移；飞书用户授权和单 Docx 只读，不接管 #104 执行重构                        |
| 7    | [R3 跨窗口短期记忆规划](plans/r3-short-term-memory-plan.md)                               | Proposed 演进背景；MVP 合并与安全门槛以 design/23、OpenSpec 和 PRD 为准                                                         |
| 8    | [持续对话与工作区](plans/desktop-experience-plan.md)                                      | 全应用双栏工作台、聊天与工作区切换、功能分层与验收范围                                                                          |
| 9    | [Hono API 与后端职责重构计划](plans/hono-backend-migration-plan.md)                       | Hono 路线的历史设计依据；目标框架与实施路线由 Elysia 全 API 模块化方案取代                                                      |
| 10   | [Elysia API 与全后端模块化重构方案](plans/elysia-api-modular-refactor-plan.md)            | Proposed：替换 Hono，重划全 API 功能、执行与事务边界，接入 Eden，并保全 HTTP/SSE、角色与历史合同                                |
| 11   | [API 内部结构重构计划](plans/api-internal-refactoring-plan.md)                            | 拟议。全 API 目标目录、业务链路实施顺序、文件归属、行为验收与仓颉迁移。                                                         |
| 12   | [主动助理：从新 Bot 的第一句话到关页后交付结果](plans/proactive-assistant-plan.md)        | 新 Bot 主动开场、账号记忆、后台发现与执行、适时触达和反馈的完整体验及联合验收。                                                 |
| 13   | [架构瘦身与热路径性能优化方案](plans/architecture-simplification-and-performance-plan.md) | 阶段一～三与清退已归档（#309/#314/#319/#323/#327），阶段四待立项：有界批次 SSE、全事件源调度、R2-B/仓颉壳/legacy 清退及前端减负 |

## 七、操作指南（1 篇）

| 序号 | 文档                                                | 作用                                                                         |
| ---- | --------------------------------------------------- | ---------------------------------------------------------------------------- |
| 1    | [本机生命周期与使用指南](guides/local-lifecycle.md) | 原安装初始化/启停/显式升级、正式账户与工作区登记、会话只读恢复及文档审阅操作 |

## 八、可复现实验与 Smoke（3 篇）

`docs/demo/` 保留可重复运行的 smoke、故障注入与黄金用例说明；带日期的运行结论与关联脱敏 JSON 统一归入 `docs/verification/`，由相应验收记录直接引用。

| 序号 | 文档                                                 | 作用                                                                                        |
| ---- | ---------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| 1    | [v0 全链路 smoke](demo/v0-slice-smoke.md)            | 7 步复现、断言取消后触发数=0                                                                |
| 2    | [time-core 黄金用例](demo/time-core-golden-cases.md) | 4 基准+DST+50 表达；第14条区分新请求/可信澄清锚、同日等待与真实午夜，纯函数不代替消费者验收 |
| 3    | [故障注入 smoke](demo/fault-injection-smoke.md)      | 真实强杀、取消竞争及规则故障；分别计数实际调用与持久结果                                    |

## 九、历史验收与实验记录

这些记录绑定各自日期、源码、环境与实际覆盖范围，不代替现行规范，也不证明新版本或 Proposed 方案已验收。

| 序号 | 文档                                                                                             | 作用                                                                                                |
| ---- | ------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------- |
| 1    | [2026-10-21 七步真实验收记录](verification/v0-smoke-evidence-2026-10-21.md)                      | 浏览器/通知/取消真实时窗、调用正控制与零调用、脱敏原始证据及未覆盖边界                              |
| 2    | [2026-10-21 A3 崩溃恢复验收](verification/v0-crash-recovery-evidence-2026-10-21.md)              | 六个真实强杀窗口、取消 COMMIT 后零调用、完整宽限与组合镜像适用边界                                  |
| 3    | [2026-10-22 A1 失败与部署恢复](verification/v0-a1-recovery-evidence-2026-10-22.md)               | 原始字面任务失败、新任务独立登记与容器重启策略实测                                                  |
| 4    | [2026-10-21 A4 时间错误与规则就绪](verification/v0-time-errors-evidence-2026-10-21.md)           | 真实资源故障、DB断开、未来DST错误及first-v2版本化修复与运行证据                                     |
| 5    | [2026-10-21 A2 修改与重新确认](verification/v0-approval-revision-evidence-2026-10-21.md)         | 真实原子替代、丢响应重放、明确新确认、原生双击及first-v2补充                                        |
| 6    | [2026-10-23 v0 完整验收记录](verification/v0-closeout-evidence-2026-10-23.md)                    | 新字面 A1 自然到点、真实页面/活动链、A1–A4 证据映射与收口保证边界                                   |
| 7    | [2026-10-27 本地生命周期验证](verification/local-lifecycle-verification-2026-10-27.md)           | 隔离安装、启停/升级、数据库分流与故障、受控合同及真实模型的分层证据                                 |
| 8    | [2026-10-27 账户与本机登记验收](verification/account-access-verification-2026-10-27.md)          | #68 库实验、真实 Web/PG、本机维护、固定会话与原身份两次重启保留                                     |
| 9    | [2026-10-28 会话历史验证](verification/conversation-history-verification-2026-10-28.md)          | 六项真实验收、四索引与单次事件聚合补证、只读恢复及版本化限制                                        |
| 10   | [2026-10-28—30 Web 体验验证](verification/web-task-experience-verification-2026-10-28.md)        | #70 生产页面矩阵、受控交互/分页/SSE、原安装及个人助理改版的分段证据                                 |
| 11   | [2026-10-31 R2-B 候选实验记录](verification/r2b-embedding-evidence-2026-10-31.md)                | 七版本离线CPU实测摘要、冻结材料与模型哈希、已知错误及独立性限制；不冒充正式服务或自然流量验收       |
| 12   | [2026-11-02 对话内提醒确认验收](verification/inline-reminder-verification-2026-11-02.md)         | #91 分版本证据、正式文档独立授权/继续、真实并发后继与 15/19 表只读核对                              |
| 13   | [2026-11-03 受邀账户库可行性](verification/invited-account-feasibility-2026-11-03.md)            | #112 锁定 Better Auth/隔离 PG16 的普通 credential、改密、撤销和事务/Cookie 接缝；不证明 P1 产品可用 |
| 14   | [2026-11-03 受邀账户外部前置](verification/invited-account-external-prerequisites-2026-11-03.md) | 邮件公开兼容性与真实通道、域名/HTTPS、受控邮箱、密钥托管和隐私缺口；没有外部发送或部署              |
| 15   | [2026-11-03 受邀账户实现验证](verification/invited-account-implementation-2026-11-03.md)         | #112 正式 API/隔离 PG、原生消费者、Web 与旧副本生命周期；真实邮件和生产 HTTPS 仍单独验收            |
| 16   | [2026-11-13 R3 阶段 0 实验](verification/r3-stage-zero-2026-11-13.md)                            | Run 静态边界、真实模型摘要试验及 PG16/pgvector 中文检索比较；不代替 R3 验收                         |
| 17   | [2026-11-16 R3 MVP 验收](verification/r3-mvp-acceptance-2026-11-16.md)                           | 真实模型、隔离检索、受控竞争与升级恢复证据及未覆盖边界                                              |
| 18   | [2026-11-02—03 桌面工作台验证](verification/desktop-experience-verification-2026-11-02.md)       | 工作台构建、真实浏览器与本机实测的分段证据及未覆盖范围                                              |
| 19   | [2026-11-18 Elysia API 重构验证](verification/elysia-api-modular-refactor-2026-11-18.md)         | 独立工作树的 HTTP/TLS、Eden、浏览器、PostgreSQL 与仓颉验证及未覆盖范围                              |

#169 的合成错误/歧义取消、实际 PG 撤销回执、撞名后精确字节与 MCP 新读见[2026-11-23 核对记录](verification/write-targets-169-verification-2026-11-23.md)；历史归因和真实模型未覆盖边界单列。

仓颉后端的生产镜像验收覆盖 [HTTP/SSE 与私有能力通道](verification/cangjie-host-2026-11-26.md)、[聊天提醒与 Worker 恢复](verification/cangjie-chat-reminder-2026-11-26.md)、[Run 编排、审批恢复与压缩](verification/cangjie-run-2026-11-26.md)、[账户与模型设置](verification/cangjie-account-2026-11-26.md)和[产品接口](verification/cangjie-product-2026-11-26.md)。

原仓颉生产入口、本地安装、升级与回滚的结果见[仓颉切换验收](verification/cangjie-cutover-2026-11-26.md)。Bun 迁移的受控验收与回退制品见 [TypeScript Harness 迁移记录](../openspec/changes/migrate-production-harness-to-typescript/tasks.md)。

## 十、References（3 篇）

| 序号 | 文档                                                             | 作用                                        |
| ---- | ---------------------------------------------------------------- | ------------------------------------------- |
| 1    | [CangjieMagic 能力参考](references/cangjiemagic-capabilities.md) | 已知/未验证项→design/11                     |
| 2    | [旧蓝图对账](references/blueprint-reconciliation.md)             | B00–B06 逐篇 verdict、8 冲突裁决、06 不变量 |
| 3    | [术语表](references/glossary.md)                                 | 术语、R/C→Task/Approval 旧称映射            |

## 十一、OpenSpec 行为契约与 ADR

- [OpenSpec 说明](../openspec/README.md)：`openspec/specs/` 为可验收行为契约真源（SHALL + Scenario），`docs/design/` 为设计真源；spec 只写行为并引用 design 章节，不复制字段/路由表。
- [本人目标内委托（#105）](design/20-goal-scoped-delegation.md) 定义目标合同，行为见 OpenSpec 主规范，[归档记录](../openspec/changes/archive/2026-11-12-refactor-assistant-capability-authorization/)与[证据矩阵](verification/assistant-delegation-104-evidence-matrix.md)分别保留范围和实际验收，要求见 [PRD](prd/04-acceptance-open-questions.md#本人目标内委托104105)。本人登记集合内的资料编辑、有限创建与 legacy 单工作区批准分别约束；授权修订、实际能力和生命周期独立，旧 Run 不随部署扩权。
- [会话与 Web 任务体验主规格](../openspec/specs/conversations/spec.md)约束入口、真实状态、显式动作、流式对话和一致首屏；[体验设计与实施归档](../openspec/changes/archive/2026-10-30-close-r1-web-task-experience/)保留方案、任务及分版本证据。
- [ADR 决策记录](adr/README.md)：0000 模板、0001–0005 种子 ADR、[0006 Bun + Ox 工具链](adr/0006-bun-ox-toolchain.md)（取代 0002）、[0007 CI 关键路径局部修订](adr/0007-ci-critical-path.md)及 [0008 静态检查调度](adr/0008-static-scheduling.md)；当前 CI 分类和调度以 design/13 §4 为准，历史决策保留其适用边界。
- [ADR0009](adr/0009-cangjie-harness-ts-capabilities.md) 记录原仓颉 Harness 与 TS 能力层分工，并修订 0003 的 outbox 与确认事务边界。同步公共用例、只读投影、确认创建或取消的单事务和可靠异步 outbox 仍分开适用。D1 不证明 SQL 所有权。
- [R1 文档任务合同（#62）](design/14-r1-document-task-loop.md) 定义 Web 选择工作区、真实 TS MCP 检索、文档批准、写入与回读；行为真源为 [workspaces](../openspec/specs/workspaces/spec.md)、[agent-runtime](../openspec/specs/agent-runtime/spec.md) 和 [tool-gateway](../openspec/specs/tool-gateway/spec.md)。[归档记录](../openspec/changes/archive/2026-10-26-define-r1-document-task-loop/tasks.md) 分列正式消费者、真实模型与受管资料副本验收，不把 #45–#47 的底座证据或混合模型的成功矩阵扩大为单模型可靠性证明。
- [R1 本地生命周期合同（#67）](design/15-r1-local-lifecycle.md) 的行为真源为 [local-lifecycle](../openspec/specs/local-lifecycle/spec.md)；[归档记录](../openspec/changes/archive/2026-10-27-close-r1-local-lifecycle/tasks.md)与[验证记录](verification/local-lifecycle-verification-2026-10-27.md)分列生命周期、受控合同和真实模型证据。[本机使用指南](guides/local-lifecycle.md)覆盖四入口、私有配置、原部署接入及停写维护，不将隔离身份验收冒充正式登录能力。
- [R1 账户合同（#68）](design/16-r1-account-access.md) 的行为真源为 [identity](../openspec/specs/identity/spec.md)；[归档清单](../openspec/changes/archive/2026-10-27-close-r1-account-access/tasks.md)与[验证记录](verification/account-access-verification-2026-10-27.md)分列库实验、行为覆盖、真实 Web/PG、本机登记和独立静态审阅。原身份保留、正式认证与本机收尾共同交付，不将账户验收扩大为 #66 全路径验收。
- [受邀账户（#112）](design/21-invited-account-access.md)与独立 [change](../openspec/changes/productize-invited-accounts/proposal.md)定义显式准入、加密联系邮箱、邀请/恢复和本人会话撤销；保留 #68 原身份与库认证，安装管理权不授予他人业务读取权。[PRD](prd/04-acceptance-open-questions.md#受邀账户112)、[API](api/auth/auth_routes.md)、[schema](schema/identity-schema.md)与[实现验证](verification/invited-account-implementation-2026-11-03.md)同步。代码/隔离浏览器、真实邮件、旧副本与生产 HTTPS 分层取证；外部材料不齐不放行真实邀请，不归档、不关闭 #112，也不接管执行重构或飞书连接。
- [R1 会话历史（#69）](design/17-r1-conversation-history.md) 的行为真源为 [conversations](../openspec/specs/conversations/spec.md)，覆盖服务端发现、可见原文/回复、全部批准和结果、旧深链与只读重登；[使用说明](guides/local-lifecycle.md#找回会话run-和真实结果)、[验证记录](verification/conversation-history-verification-2026-10-28.md)和[归档清单](../openspec/changes/archive/2026-10-28-close-r1-conversation-history/tasks.md)分别记录使用、版本化运行证据与六项验收。`0018` 四个非唯一查询索引含旧原话回退查找，新增索引和单次事件聚合有独立补证；不改变执行/工作区/身份主规格，不替代 #66 全路径验收。
- [对话内提醒确认（#91）](design/17-r1-conversation-history.md#7-web路由与登录衔接) 的行为真源为 [conversations](../openspec/specs/conversations/spec.md)；[收口计划](plans/inline-reminder-closeout-plan.md)、[验收记录](verification/inline-reminder-verification-2026-11-02.md)和[归档清单](../openspec/changes/archive/2026-11-02-confirm-reminders-inline/tasks.md)区分历史证据与当前隔离 Web/API/native/PG 补验。提醒确认只继续原等待点，文档与后继独立授权，business 保留独立批准页；不扩展免批准或 R2-B 接管。
- [R1 个人助理](design/01-tech-stack-and-repo-structure.md#6-r1-web个人助理与职责边界) 与[页面 PRD](prd/02-core-loop-and-pages.md#r1-个人助理)记录分组顶部导航、对话首页、简洁登录、LumenUI/Base UI/Tailwind v4、React 职责、精确批准和原 Run 显式继续；[Web 使用说明](../apps/web/README.md)与[本机任务流程](guides/local-lifecycle.md#开始任务与审阅文档)说明实际操作与原安装边界。[版本化验证记录](verification/web-task-experience-verification-2026-10-28.md)区分各轮源码、生产页面、受控交互与原安装实际验收，不把旧 CI 或页面示例当作新增迁移已验证。
- [R2-A 上下文合同（#83）](design/18-r2a-harness-context.md) 的行为真源为 [agent-runtime](../openspec/specs/agent-runtime/spec.md)、[tool-gateway](../openspec/specs/tool-gateway/spec.md) 与 [workspaces](../openspec/specs/workspaces/spec.md)，实施/分级验收记录见 [归档清单](../openspec/changes/archive/2026-10-30-manage-harness-context/tasks.md)。[schema](schema/conversation-and-runs-schema.md#r2-a-上下文策略83)、[API](api/conversations/conversations_routes.md#7-r2-a-上下文容量83)、[PRD](prd/04-acceptance-open-questions.md#r2-a-单-run-上下文83) 跟随。保留 accepted facts、snapshot2 全引用与精确批准，原事实回取不是新读取；纯合同校验不算正式 native/真实模型验收。
- [R2-B 路由历史设计（#88 → 已由 #314 退役）](design/19-r2b-readonly-intent-routing.md)：原默认关闭的只读意图路由运行时与 `apps/embedding/` 已随 [Issue #314](../openspec/changes/archive/2026-12-15-retire-r2b-and-inline-packages/proposal.md) 整体下线（原未归档变更 `define-readonly-intent-routing` 同步撤销，不将 #88 未完成的自然 shadow、受控接管或镜像许可清算标为已通过）；保留 `0020_conversation_readonly_routing.sql` 历史迁移与[历史离线证据](verification/r2b-embedding-evidence-2026-10-31.md)供追溯。
- [R3 记忆与 compact（#144）](design/23-r3-short-term-memory-and-compact.md)为 Proposed 设计，[行为增量](../openspec/changes/define-r3-short-term-memory/proposal.md)、[任务](../openspec/changes/define-r3-short-term-memory/tasks.md)、[PRD](prd/04-acceptance-open-questions.md)和[阶段 0 证据](verification/r3-stage-zero-2026-11-13.md)区分 MVP 合同、实验与实际交付；代表性检索质量和原安装真实数据试验不是本次合并前置，安全约束不放宽。不将未知 transport 失败归因于网络。
- [提醒请求日期锚（#92）](design/05-time-core.md#3-锚点冻结-required)按本轮服务端接纳事实建立新锚，可信且唯一/紧邻的原提醒澄清才继承；整条明确时区补充与带 `clarification_of_run_id` 的精确 fold 重提议之外，不明补充要求完整重述。同日等待不冒称跨日、真实午夜仍问具体日期，旧 Run/重放/恢复/历史保持冻结。[归档设计](../openspec/changes/archive/2026-11-02-anchor-conversation-time-per-run/design.md)具体化最小请求引用与既有不可变 JSON，无新表/迁移或旧数据回填；[API](api/conversations/conversations_routes.md#2-post-conversationsmessages-required)、[schema](schema/conversation-and-runs-schema.md#提醒请求日期来源92)、[Agent](agent/04-proposal-to-commitment-flow.md#澄清问法问一次问准)、[黄金第14条](demo/time-core-golden-cases.md#50-表达adaptation入口归一到秒的覆盖表节选写法)及[PRD](prd/04-acceptance-open-questions.md#v0-验收四条全部按自家可测指标)跟随，分层交付证据仅记入 [归档任务](../openspec/changes/archive/2026-11-02-anchor-conversation-time-per-run/tasks.md)，不以规范采纳代替运行验收。
- 冲突矩阵：行为/验收以 spec 为准，字段/路由以 design/api/schema 为准，why 以 ADR 为准。

## 维护约定

- 冲突矩阵：行为/验收以 spec 为准，字段/路由以 design/api/schema 为准，why 以 ADR 为准；先改真源 → 同步跟随（改 `docs/design/` 的 PR 同步 `docs/prd/`、本索引与 `openspec/` 行为契约）。
- 每篇头部固定四行：状态 / 范围 / 不包含 / 阶段标签；节内用 Observed / Required / Proposed / Deferred 标注断言级别。
- 未确认事项只出现在 `prd/04-acceptance-open-questions.md` 的 Deferred 清单，不写入 design 真源层。
- 不复制外部产物原文、token、DSN；引用蓝图一律用 B00–B06 / AF 代号。
- 不猜目标市场、推送、LLM 供应商、计费等待决项，范围和依据见 design/01 与 PRD 04。进程内 Harness 与可信执行会话分工见 design/09，真实 provider 与完整 R1 按各自验收范围取证。
- 仓库密钥、私有策略、真实 `.env`、用户数据一律不得提交。

## 断言四分标签约定

| 标签     | 含义                                                  | 可否作为开工依据               |
| -------- | ----------------------------------------------------- | ------------------------------ |
| Observed | 在外部可见证据 / 蓝图 / QuantAgent 样例中实际观察到的 | 可引用，不可当作服务端行为承诺 |
| Required | 本文档体系约定的硬约束，开工必须满足                  | 是                             |
| Proposed | 提议方案，待评审或待 Spike 验证                       | 否，需转 Required 后才可开工   |
| Deferred | 明确延后到某阶段的事项，正文不得假设其已决定          | 否，见 04 重开门槛             |

## 引用代号

| 代号    | 来源                                                |
| ------- | --------------------------------------------------- |
| B00–B06 | 自有蓝图 00-overview … 06-v0-spec（B06 为 v0 真源） |
| AF      | 开源 agent 框架参考                                 |

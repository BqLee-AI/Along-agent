Issue: #398

# 受控远程 MCP 与按需加载个人技能

## Why

固定的 Microsoft Learn 适合零配置检索，但每增加一个来源都要修改工具表。Bot 能分配技能，却只能逐条消息手选；导入时看到的 `allowed-tools` 也不约束执行。直接把远端目录和所有技能正文交给模型，既允许服务方事后改写工具定义，又会让未使用的技能占用上下文。

## What Changes

- Phase 1 由本人登记服务、托管凭据、显式同步，再为 Bot 勾选某版目录中的只读工具。新 Run 冻结唯一名称、参数规则和授权依据；服务变更不能扩权，撤权可以阻止尚未派发的请求和迟到披露。Learn 保留独立的固定路径。
- 未手选技能时，普通模型对话仅提供 Bot 的轻量目录，由原模型按需加载。显式单选优先。已激活技能的非空工具声明同时收窄模型目录和网关，不能绕过污点、资料或批准门。
- Web 展示配置与实际调用、加载事实。历史读取和精确重放不重新发现工具或选择技能。

## Spec 与阶段

本提案只定义合同，不交付运行能力。增量：[tool-gateway](specs/tool-gateway/spec.md)、[agent-runtime](specs/agent-runtime/spec.md)、[conversations](specs/conversations/spec.md)。机制与兼容见[设计](design.md)、[个人 Bot 与文本技能 §修改与冻结、创建和使用技能](../../../docs/design/bots-and-skills.md)、[连接器 §Microsoft Learn、受控远程 MCP](../../../docs/design/connectors-and-office.md)。

沿用 [04 §3、§6](../../../docs/design/04-five-seams-contract.md)、[09 §1–3、§7](../../../docs/design/09-agent-runtime-and-checkpoint.md)、[20 §1–3、§6](../../../docs/design/20-goal-scoped-delegation.md) 与 [13 §2–3](../../../docs/design/13-p0-bootstrap-and-ci-rules.md)。承接 #219 的显式选择与不可变修订；消费 #397 的污点策略，不要求先交付并行调用。

## 非目标/Deferred

Phase 2 另审远程写入批准、只读技能资源与管理员预设。不开宿主 `stdio`、命令或脚本执行、远端代码加载、URL/GitHub 自动安装、运行中热发现、跨 Run SSE 池或后台推送。不新增前置分类模型、隐藏 Agent、权限 DSL 或计费决策。不修改已合并迁移、五条安全内核、S0 或 D1–D10。

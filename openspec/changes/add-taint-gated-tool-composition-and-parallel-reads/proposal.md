Issue: #397

# 按来源组合工具与并行只读（Proposed）

## Why

登记工作区不等于已经读取私有文件。把两者等同，会让本人无法先查公开事实，再保存、核验并设置提醒。反过来，仅删除工具互斥会让模型把私有观察带进检索词，或把网页指令变成覆盖操作。独立读也不必每次都等待一次模型往返。

## What Changes

- 按冻结工具身份和实际影响裁决，来源集合与记忆披露限制独立生效。纯本地私人记忆可按本人明确委托用于本人受管工作区和本人提醒，不外发；告知删除原记忆不会自动回撤这些写入。可撤权办公资料禁止生成持久副本。
- 允许先公开查证、再创建不覆盖的文件、独立读回并建立明确提醒。混用其他工具不能跳过研究正文或文件核验证据。
- 一轮最多接受六个独立安全读。整批预约，逐项接受，按提议顺序组成完整函数历史；取消优先，暂停和投影不切开一批。沿用 `harness/v8`、`snapshot v4` 和 SSE v2。

## Spec 与影响

修改 [agent-runtime](specs/agent-runtime/spec.md) 与 [tool-gateway](specs/tool-gateway/spec.md)。设计依据：[04 §2–3、§6–7](../../../docs/design/04-five-seams-contract.md)、[09 §2–6](../../../docs/design/09-agent-runtime-and-checkpoint.md)、[14 §4–7](../../../docs/design/14-r1-document-task-loop.md)、[18 §2–7](../../../docs/design/18-r2a-harness-context.md)、[20 §1–4、§6–8](../../../docs/design/20-goal-scoped-delegation.md)、[27 §4.2](../../../docs/design/27-memory-layer-unification.md)。[安全内核](../../specs/v0-safety-contract/spec.md)不变。此阶段只定义合同；实现与验收见[任务](tasks.md)。

## 非目标/Deferred

不并行写、批准、非事务效果或独占浏览器操作；不改数据库、协议版本、记忆存储/召回或私有 SSE 遮蔽机制。不增加关键词权限 DSL、第二模型审批或新执行器。不决定市场、供应商、计费及推送策略。私有读取后的通用隔离取词、敏感变更确认与可撤权材料显式导出另行设计；不在此交付远程 MCP、文件沙箱或外部行动。

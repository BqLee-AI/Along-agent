# 23. 对话记忆、同 Run 暂停与 compact

暂停保留同一 Run 的进度；压缩为后续 Run 生成会话摘要。两者都不是任意崩溃恢复机制。原消息、工具账本、批准和领域回执始终是权威事实；摘要与[账号共享记忆](27-memory-layer-unification.md)不能授予操作权限。

## 1. 决定与实现范围

单个 Run 使用[有界上下文](18-r2a-harness-context.md)装配模型请求。投影工具观察不改变会话历史，压缩会话也不能替代完整当前输入、调用引用、失败或未知结果。压缩只接受空闲会话的显式请求，不由模型预算或暂停探针自动触发。

## 2. 责任与接口合同

普通暂停和继续由 `agent/run/pause.ts`、`agent/runtime/pause.ts` 处理。批准等待使用独立的 `/actions/resume`，不能以空批准绕行。GET、刷新、重连均不消费暂停点。`agent/compact/compact-conversation.ts` 负责隔离摘要调用，`features/conversations/compact/` 负责覆盖集合和冻结。见 [conversations API](../api/conversations/conversations_routes.md)。

## 3. 安全点、资格与并发

`harness_pauses` 持久记录 owner、conversation、Run、attempt、原因、用途、允许的继续来源和状态。`pending` 仅表示已登记，阻止新动作；在途模型先消费至正常结束或真实失败，保留已有 delta 和 usage。在途工具须取得已接受结果才确认安全点；unknown 按原失败终结。完整有序 v4 快照可保留已生成但尚未执行的模型提议，继续不重复模型或提前执行工具。

继续按 attempt、Run 顺序加锁，核验 pause_id、来源、用途、当前权限、取消、冻结生命周期、预算和实际容量。同点同键重放、不同键竞争最多一个后继；后继仍使用原 Run、调用号和累计预算。已生成且符合条件的最终 `finish_goal` 可在迭代边界继续提交，不再安排模型请求。

运行详情只对普通用户已确认的候选暂停点检查原绑定模型版本是否可用。撤销版本不擦除冻结的模型展示，但 `can_continue` 为 `false`。读取不消费暂停点或保留资格；显式继续仍在事务内复验。取消提交后不能继续，不以 abort 是否成功替代持久资格裁决。断订阅行为见 [20 §8](20-goal-scoped-delegation.md)。

## 4. 摘要、覆盖与继续

准备和发布都检查本人资格、会话开放状态，并拒绝存在 `running`、`paused` 或 `suspended_approval` Run 的会话。准备阶段读取最新摘要，按 `created_at, id` 选出未覆盖且 `source_run_id IS NULL` 的用户和助手消息。从最近一条用户消息开始保留原文，连续两条用户消息仍是两轮，开场白不单算一轮。若此前没有可分离的用户轮次，直接返回 `no_content`，不解析模型配置、不调用模型，也不写新修订。`no_content` 表示没有可进一步压缩的历史，不表示会话没有消息。

使用本人默认模型、独立 system 和空工具集，在数据库事务外调用一次；输入只有前一版摘要与最近用户轮之前的未覆盖前缀，输出上限为 1500 token。失败或空响应不发布；旧版已覆盖的内容不回填。压缩不创建控制 Run、不写伪消息、不消费暂停点。

发布事务锁定会话，比较最新摘要 ID 与准备时的前驱 ID。前驱改变则拒绝覆盖；否则在 `conversation_summaries` 记录新修订和累计覆盖的消息 ID，回执的 `covered_count` 也是累计值。发布不重读历史正文，保留尾部与准备之后新增的消息，不删除或改写原文。覆盖身份可追溯，不保证模型概括正确。

## 5. 新 Run 选择与历史隔离

普通接纳将摘要版本、覆盖 ID、未覆盖历史和完整当前输入冻结到 `agent_runs.r3_context`。保留的历史附件在冻结时按未覆盖消息 ID 生成占位；压缩不读取附件。容量预检仍统计符合条件的全部原消息，包括已覆盖消息；压缩不能保证解除容量限制。序列化及数据库 JSON 表示分别受 1 MiB 限制。IM 只纳入允许的渠道历史；到期复查单独冻结原用户消息，不读后续摘要或会话历史。

旧 `pause/1`、`pause-memory/1` 和旧协议等待点不补新摘要、工具、预算或授权以恢复；按 [09 §3](09-agent-runtime-and-checkpoint.md#3-事件词汇与内部快照) 和 [20 §9](20-goal-scoped-delegation.md) 只读或显式停止。

## 6. 账号共享记忆

账号共享记忆的冻结引用独立保存，不由会话摘要或压缩冻结管理。本人录入、来源学习、账号内检索、逐修订复验与工具披露见[账号记忆设计](27-memory-layer-unification.md)及[账号记忆 schema](../schema/conversation-and-runs-schema.md#账号共享记忆)。

## 7. 部署与数据边界

升级遵循备份、停止旧写者、前向迁移和协议兼容检查。恢复需考虑摘要来源、修订及失效和遗忘事实。不记录明文 prompt、正文或秘密到常规运行日志。

## 8. 验收

[压缩](../../apps/api/test/integration/compact.test.ts)、[暂停与继续](../../apps/api/test/integration/pause-http.test.ts)、[账号记忆](../../apps/api/test/integration/account-memory.test.ts)和[披露](../../apps/api/test/integration/account-memory-disclosure.test.ts)分别验证对应边界。受控测试不能替代代表性召回质量、规模性能或原安装数据恢复的验收。

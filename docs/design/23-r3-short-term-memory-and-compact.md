# 23. 对话记忆、同 Run 暂停与 compact

`r3_context_freezes` 是保留历史命名的会话上下文冻结表，不是长期记忆表。现役 `compact-memory/1` Harness 支持安全点暂停/继续、活动 Run 和空闲会话的手动 compact，以及合格 server-owned Run 的自动 compact。[账号共享记忆](27-memory-layer-unification.md)采用独立的来源、学习授权、推理目的地和遗忘规则。原消息和领域回执始终权威；摘要与记忆是低信任派生资料，不能授予操作权限。

## 1. 决定与实现范围

仅扩长模型窗口无法无限容纳历史；工具观察投影也不是对话摘要。运行时复用 [18](18-r2a-harness-context.md) 的有界装配，在安全点委托隔离的摘要用例；不借批准等待模拟普通暂停。账本、权限及预算仍属于原 Run。账号记忆学习是另行授权的后台流程，compact 不写入长期记忆。

## 2. 责任与接口合同

| 所有者                                              | 责任                                                         |
| --------------------------------------------------- | ------------------------------------------------------------ |
| `agent/run/pause.ts`、`agent/runtime/pause.ts`      | 请求、确认安全点、唯一继续及当前运行资格                     |
| `agent/compact/`、`features/conversations/compact/` | 手动/自动压缩、隔离模型调用、摘要发布、覆盖冻结与接续        |
| `agent/runtime/`                                    | 单 Run 模型/工具步骤、上下文装配、预算与状态，不把记忆当授权 |
| `features/memory/`                                  | 账号共享记忆修订、来源与召回、学习与遗忘                     |
| tools、approvals、领域模块                          | 原接受结果、批准、任务/文件等真实事实                        |
| Web                                                 | 显式暂停/继续/压缩、真实状态与错误、只读加载                 |

普通暂停通过独立 pause/continue action，批准继续仍是 `/actions/resume`，不能以空 approval 绕行。pause 返回 `pending` 或 `paused` 与 pause_id；pending 只表示已登记。普通用户暂停必须由用户明确继续，刷新/GET/重连不消费。活动 `/compact` 是控制动作，不作为普通用户消息；到安全点后隔离摘要，成功按请求授权受控继续同一 Run。自动 compact 只消费其自身登记的内部暂停。

会话空闲时，用户明确 `/compact` 可经 `start-idle-compact` 接纳控制 Run，`compactControl:true`、`input_message_id:null`、零业务工具权限，使用自己冻结的预算；压缩成功后终结控制 Run，不生成假用户消息、不冒充旧任务续跑。没有可压缩已经提交的消息时返回 `COMPACT_NO_CONTENT`；批准等待、已有暂停、退役 profile 或其他资格不符不绕过控制门。实际 HTTP 合同见 [conversations API](../api/conversations/conversations_routes.md)。

## 3. 安全点、资格与并发

暂停点独立于 `suspended_approval`。`harness_pauses` 持久记录 owner、conversation、Run、attempt、原因、用途、允许的继续来源和状态。pending 阻止新动作，在途模型先消费至正常结束或真实失败，保留已有 delta 和 usage；在途工具须取得已接受结果才确认安全点，unknown 按原失败终结，已进入批准等待亦不得通过普通暂停绕过。完整有序 v4 快照可保留已生成但尚未执行的模型提议，继续不重复模型或提前执行工具。

暂停、发布及唯一后继采用原 attempt→Run 资格锁及会话接纳/发布锁，不能持业务事务等待模型或 MCP。继续核验 pause_id、来源/用途、当前权限、取消、冻结生命周期、预算与真实容量。同点同键重放、不同键竞争最多一个后继；后继仍使用原 Run、原调用号和累计预算。已生成且符合条件的最终 `finish_goal` 可在迭代边界继续提交，不再安排模型请求。

运行详情只对普通用户已确认的候选暂停点检查原绑定模型版本是否仍可用。版本撤销不擦除冻结的模型展示，但 `can_continue` 为 `false`。该检查不读取密钥，也不为其它 Run 新增查询。读取不消费暂停点或保留继续资格；显式继续仍在事务内复验，拒绝时不产生后继 attempt。

取消先提交则迟到发布及继续均失权；发布先提交的摘要仍是真实派生事实，随后的取消阻止继续。不以 abort 是否成功替代持久资格裁决。server-owned 可断订阅继续；request-bound 按冻结连接合同收尾（见 [20 §8](20-goal-scoped-delegation.md)）。暂停和 compact 不提供任意进程崩溃恢复。

## 4. 摘要、覆盖与继续

### 4.1 输入、覆盖和来源

摘要基于同 owner/conversation、有权读取的原始可见消息有序前缀，先前摘要仅是低信任材料。完整当前输入、系统规则、工具接受结果及引用、当前批准、失败/冲突/unknown 等保护事实不靠摘要替代；精确资料仍经原来源回取。

`compact_summaries`、`compact_summary_sources` 与 `r3_context_freezes` 持有派生文本、版本、来源集合和覆盖身份。覆盖以明确有序消息 ID 为准，不用时间戳猜测；PG 精度及 ID tie-break 保持稳定。接纳与发布共享会话序列化边界，发布检查前驱摘要/coverage 版本及精确来源集合；并发发布输者不能覆盖赢家。新、迟到提交或不在冻结集合内的消息仍未覆盖；原消息不删除、不改写。摘要引用真实存在不等于模型概括正确，有疑义应核对原文及领域权威。

### 4.2 隔离调用和事务

摘要请求使用原 Run 冻结本人模型绑定和独立专用 system，原消息为资料，不提供执行工具。原始专用 prompt、中间输出和响应不进入普通会话流或历史。解析严格结构和容量后，短事务复核资格、覆盖与来源，原子发布摘要。

摘要使用独立 `HARNESS_COMPACT_COMPLETION_CAP`，默认普通 cap 与 4096 的较大值，但实际调用消耗同 Run 累计迭代/usage 并为继续预留额度；空闲控制 Run 则用自身预算。未知 usage 仍 unknown，不能从估算补值。保留 1 MiB、消息数、独立输出和完整请求计量规则（见 [18 §2](18-r2a-harness-context.md#2-四种额度与计量)）。手动压缩失败只有原安全点、原预算/容量和权限仍满足时才允许按原视图接续；自动压缩失败不静默回退、不透明重试。空闲控制 Run 的失败不伪装正常压缩。失败、撤权、取消、容量和来源冲突如实记账。

### 4.3 自动触发

`auto-compact-policy.ts` 冻结规划窗口、80% 触发阈值、计量依据和继续预留；仅实际 server-owned driver 可在下一模型请求前安全点评估。同一覆盖版本不反复发起。生产使用 `openai-json-utf8-estimate/1`，UTF-8 字节数每三字节估计一 token；窗口未知时使用 `HARNESS_AUTO_COMPACT_PLANNING_TOKENS`（默认 16384）的应用规划窗口，不是 provider 已测容量。计量不可用不按百分比触发；known window 若连摘要输出 cap、预留和非空输入都不能容纳，不自动发起必然失败的压缩。实际 compact 及继续请求仍须重测预算、字节和窗口。独立摘要 cap 与规划窗口环境变量直接启动 API 时可设；默认本地安装与 Compose 使用默认值。

## 5. 新 Run 选择与历史隔离

当前 `compact-memory/1` 接纳冻结有效摘要确切版本、明确已覆盖原消息 ID、接纳前已提交未覆盖消息及完整当前输入。不使用旧最近 63+1 的静默截断；空闲控制 Run 没有用户输入，后台复查可独立冻结原单消息而不读会话其他历史。现役 `r3-context.ts` 以持久有界 manifest 保存冻结集合，历史/来源条目上限 4096，另含本轮当前输入；正文、快照及模型实际装配仍受 1 MiB 等容量门约束，无法容纳如实失败。原始历史仍由有权的只读接口访问，摘要视图不替代原消息或已接受工具事实。

旧 `pause/1`、`pause-memory/1` 和旧协议等待点已退役，不补新摘要、新工具、预算或授权以恢复；按 [09 §3](09-agent-runtime-and-checkpoint.md#3-事件词汇与内部快照) 和 [20 §9](20-goal-scoped-delegation.md) 只读或显式停止。新 Run 或同 Run 的有效暂停点接续使用新摘要视图，原冻结事实不回写。

## 6. 账号共享记忆

账号共享记忆的冻结引用独立保存，不由会话摘要或压缩冻结管理。本人录入、来源学习、账号内检索、逐修订复验与工具披露见[账号记忆设计](27-memory-layer-unification.md)；相关存储见[账号记忆 schema](../schema/conversation-and-runs-schema.md#账号共享记忆)。

## 7. 部署与数据边界

PG 持久事实维护暂停、摘要及覆盖来源。升级遵循备份、停止旧写者、前向迁移和协议兼容检查；恢复需考虑摘要来源、修订及失效/遗忘事实，不能以重启冒充任意运行自动恢复。不记录明文 prompt、正文或秘密到常规运行日志。

## 8. 实现与待收口验收

[Compact 集成测试](../../apps/api/test/integration/compact.test.ts)覆盖摘要和接续；[账号记忆测试](../../apps/api/test/integration/account-memory.test.ts)与[披露测试](../../apps/api/test/integration/account-memory-disclosure.test.ts)覆盖来源代次、精确修订、遗忘与披露限制。受控测试不能替代真实接续、代表性召回质量、规模/性能或原安装数据恢复的验收。

# 23. 对话记忆、同 Run 暂停与 compact

> 术语说明：本文件及数据库表名前缀 `r3_*` 源于早期第 3 阶段（Release 3）排期代号，并非独立业务分层。其中 `r3_context_freezes` 属于会话压缩上下文（compact context），`r3_memories*` 属于显式/便签记忆（manual、对话工具写入及 compact 候选），`account_memory_*` 属于跨会话账号共享记忆。

现役 `compact-memory/1` Harness 支持安全点暂停/继续、活动 Run 和空闲会话的手动 compact、合格 server-owned Run 的自动 compact，以及显式/便签记忆。账号共享记忆另有独立来源、学习授权、推理目的地和遗忘合同。原消息和领域回执始终权威；摘要、记忆及召回候选是低信任派生资料，不能授予操作权限。

## 1. 决定与实现范围

仅扩长模型窗口无法无限容纳历史；工具观察投影也不是对话摘要。运行时复用 [18](18-r2a-harness-context.md) 的有界装配，在安全点委托隔离的摘要用例；不借批准等待模拟普通暂停，不在每轮普通聊天中隐式执行短期记忆提取。账本、权限及预算仍属于原 Run。账号级学习是另一条明确授权的后台流程，不能与本次 compact 的记忆候选混为一谈。

## 2. 责任与接口合同

| 所有者                                              | 责任                                                         |
| --------------------------------------------------- | ------------------------------------------------------------ |
| `agent/run/pause.ts`、`agent/runtime/pause.ts`      | 请求、确认安全点、唯一继续及当前运行资格                     |
| `agent/compact/`、`features/conversations/compact/` | 手动/自动压缩、隔离模型调用、摘要发布、覆盖冻结与接续        |
| `agent/runtime/`                                    | 单 Run 模型/工具步骤、上下文装配、预算与状态，不把记忆当授权 |
| `features/memory/`                                  | 本人记忆条目/修订、来源与召回；账号共享记忆、学习与遗忘      |
| tools、approvals、领域模块                          | 原接受结果、批准、任务/文件等真实事实                        |
| Web                                                 | 显式暂停/继续/压缩、真实状态与错误、只读加载                 |

普通暂停通过独立 pause/continue action，批准继续仍是 `/actions/resume`，不能以空 approval 绕行。pause 返回 `pending` 或 `paused` 与 pause_id；pending 只表示已登记。普通用户暂停必须由用户明确继续，刷新/GET/重连不消费。活动 `/compact` 是控制动作，不作为普通用户消息；到安全点后隔离摘要，成功按请求授权受控继续同一 Run。自动 compact 只消费其自身登记的内部暂停。

会话空闲时，用户明确 `/compact` 可经 `start-idle-compact` 接纳控制 Run，`compactControl:true`、`input_message_id:null`、零业务工具权限，使用自己冻结的预算；压缩成功后终结控制 Run，不生成假用户消息、不冒充旧任务续跑。没有可压缩已经提交的消息时返回 `COMPACT_NO_CONTENT`；批准等待、已有暂停、退役 profile 或其他资格不符不绕过控制门。实际 HTTP 合同见 [conversations API](../api/conversations/conversations_routes.md)。

## 3. 安全点、资格与并发

暂停点独立于 `suspended_approval`。`harness_pauses` 持久记录 owner、conversation、Run、attempt、原因、用途、允许的继续来源和状态。pending 阻止新动作，在途模型先消费至正常结束或真实失败，保留已有 delta 和 usage；在途工具须取得已接受结果才确认安全点，unknown 按原失败终结，已进入批准等待亦不得通过普通暂停绕过。完整有序 v4 快照可保留已生成但尚未执行的模型提议，继续不重复模型或提前执行工具。

暂停、发布及唯一后继采用原 attempt→Run 资格锁及会话接纳/发布锁，不能持业务事务等待模型或 MCP。继续核验 pause_id、来源/用途、当前权限、取消、冻结生命周期、预算与真实容量。同点同键重放、不同键竞争最多一个后继；后继仍使用原 Run、原调用号和累计预算。已生成且符合条件的最终 `finish_goal` 可在迭代边界继续提交，不再安排模型请求。

取消先提交则迟到发布及继续均失权；发布先提交的摘要/记忆仍是真实派生事实，随后的取消阻止继续。不以 abort 是否成功替代持久资格裁决。server-owned 可断订阅继续；request-bound 按冻结连接合同收尾（见 [20 §8](20-goal-scoped-delegation.md)）。暂停和 compact 不提供任意进程崩溃恢复。

## 4. 摘要、覆盖与继续

### 4.1 输入、覆盖和来源

摘要基于同 owner/conversation、有权读取的原始可见消息有序前缀，先前摘要仅是低信任材料。完整当前输入、系统规则、工具接受结果及引用、当前批准、失败/冲突/unknown 等保护事实不靠摘要替代；精确资料仍经原来源回取。

`compact_summaries`、`compact_summary_sources` 与 `r3_context_freezes` 持有派生文本、版本、来源集合和覆盖身份。覆盖以明确有序消息 ID 为准，不用时间戳猜测；PG 精度及 ID tie-break 保持稳定。接纳与发布共享会话序列化边界，发布检查前驱摘要/coverage 版本及精确来源集合；并发发布输者不能覆盖赢家。新、迟到提交或不在冻结集合内的消息仍未覆盖；原消息不删除、不改写。摘要引用真实存在不等于模型概括正确，有疑义应核对原文及领域权威。

### 4.2 隔离调用和事务

摘要请求使用原 Run 冻结本人模型绑定和独立专用 system，原消息为资料，不提供执行工具。原始专用 prompt、中间输出和响应不进入普通会话流或历史。解析严格结构和容量后，短事务复核资格、覆盖与来源，原子发布摘要；记忆候选随后按独立事务校验保存，候选错误可失败而保留已提交摘要，并如实返回候选状态，不能声称全部保存。

摘要使用独立 `HARNESS_COMPACT_COMPLETION_CAP`，默认普通 cap 与 4096 的较大值，但实际调用消耗同 Run 累计迭代/usage 并为继续预留额度；空闲控制 Run 则用自身预算。未知 usage 仍 unknown，不能从估算补值。保留 1 MiB、消息数、独立输出和完整请求计量规则（见 [18 §2](18-r2a-harness-context.md#2-四种额度与计量)）。手动压缩失败只有原安全点、原预算/容量和权限仍满足时才允许按原视图接续；自动压缩失败不静默回退、不透明重试。空闲控制 Run 的失败不伪装正常压缩。失败、撤权、取消、容量和来源冲突如实记账。

### 4.3 自动触发

`auto-compact-policy.ts` 冻结规划窗口、80% 触发阈值、计量依据和继续预留；仅实际 server-owned driver 可在下一模型请求前安全点评估。同一覆盖版本不反复发起。生产使用 `openai-json-utf8-estimate/1`，UTF-8 字节数每三字节估计一 token；窗口未知时使用 `HARNESS_AUTO_COMPACT_PLANNING_TOKENS`（默认 16384）的应用规划窗口，不是 provider 已测容量。计量不可用不按百分比触发；known window 若连摘要输出 cap、预留和非空输入都不能容纳，不自动发起必然失败的压缩。实际 compact 及继续请求仍须重测预算、字节和窗口。独立摘要 cap 与规划窗口环境变量直接启动 API 时可设；默认本地安装与 Compose 使用默认值。

## 5. 新 Run 选择与历史隔离

当前 `compact-memory/1` 接纳冻结有效摘要确切版本、明确已覆盖原消息 ID、接纳前已提交未覆盖消息及完整当前输入。不使用旧最近 63+1 的静默截断；空闲控制 Run 没有用户输入，后台复查可独立冻结原单消息而不读会话其他历史。现役 `r3-context.ts` 以持久有界 manifest 保存冻结集合，历史/来源条目上限 4096，另含本轮当前输入；正文、快照及模型实际装配仍受 1 MiB 等容量门约束，无法容纳如实失败。原始历史仍由有权的只读接口访问，摘要视图不替代原消息或已接受工具事实。

旧 `pause/1`、`pause-memory/1` 和旧协议等待点已退役，不补新摘要、新工具、预算或授权以恢复；按 [09 §3](09-agent-runtime-and-checkpoint.md#3-事件词汇与内部快照) 和 [20 §9](20-goal-scoped-delegation.md) 只读或显式停止。新 Run 或同 Run 的有效暂停点接续使用新摘要视图，原冻结事实不回写。

## 6. 记忆写入、查找与生命周期

### 6.1 本人短期记忆

`r3_memories` 及修订表记录本人手动内容、用户明确要求记住的聊天来源、成功 compact 提取的原消息候选。普通发消息不触发这一路的抽取。记忆来源校验同 owner、实际会话/消息、摘要及当前资格，保存具有幂等身份；更正新增修订，停止召回及过期记录立即影响检索，管理动作不删除原消息或工具账。本人可经 `/api/v1/memories` 管理、查看来源；工具 `remember_memory`、`recall_memories`、`read_memory_source` 按冻结工具和现时资格开放。手动内容不要求配置模型，也不自动成为账号共享记忆。

字面索引和 pgvector 是可重建派生索引，先过滤 owner、有效状态、可读来源和有效期才排序。精确编号优先于相近编号，语义候选结合字面结果；向量绑定实际修订、编码资产版本及维度。更正、停止召回或过期不能返回旧向量。`recall` 区分完整、降级和不完整：所需检索都成功且无候选才是真空；编码不可用但字面可用为 degraded，索引未覆盖全部或路径失败为 incomplete。top-k 不保证相关性或正确拒答，候选要结合来源核查。TTL 默认策略、全历史回填及代表性质量评估未确定，不承诺统一保存期限或全量自动学习。

### 6.2 本人账号共享记忆

`account-memory` 是账号级的可修订认识，由 `account-store.ts`、`account-learning.ts`、`account-recall.ts`、`account-run-memory.ts` 实现（迁移 `0062_account_memory.sql`），与短期条目及 compact 摘要分开。管理路由 `/api/v1/memories/account` 及 `/settings` 支持明确手动录入、查看、纠正、遗忘和学习设置。字段为 category、title、summary、scope，来源可为本人聊天、网页或可核验的办公资料。学习的 chat/office 开关和实际模型绑定分别保存 consent epoch、binding epoch；开启不默认回填全部历史，只有合格来源才进入带稳定来源指针的后台任务。模型只返回有来源摘录的有界结构化候选，不给业务工具；实际来源归属、当前 epoch、出站模型绑定、后台暂停/额度仍需复验。

账号共享召回使用本人当前修订和来源资格、Bot 范围与模型目的地，按字面主题/上下文选候选（普通 Run 至多冻结 4 个精确 id/revision），不把私人 R3 条目自动提升为共享认识。办公来源须确认当前可访问版本；不可核验与已撤权分开，不能由已有摘要绕过。新 Run 冻结确切修订及绑定 epoch，出站/披露时再核验；旧修订不静默替换，未交付输出按 [09 §8](09-agent-runtime-and-checkpoint.md) 遮蔽。账号共享遗忘与普通 R3 停止召回不同：遗忘清除该条修订文本并保留条目身份及来源抑制指纹，防止同一材料在重新授权或不同模型标签下再次学习；纠正抑制原来源并建立新修订。原用户消息、办公材料和领域回执不因记忆遗忘而被删除。

## 7. 部署与数据边界

PG 持久事实及前向迁移 `0029`–`0037`、`0044`、`0062` 等维护暂停、摘要/覆盖、记忆与索引。语义召回可选外部编码器（`features/memory/recall/semantic.ts` 读取 `MEMORY_ENCODER_URL`，经 `platform/encoder.ts`），不依赖仓内自带编码服务。模型资产绑定、维度、有效索引及部署扩展能力须匹配，失败降级如实报告，不把索引缺失写成空记忆。索引重建不改变原内容。升级遵循备份、停止旧写者、前向迁移和协议兼容检查；恢复需考虑摘要来源、修订及失效/遗忘事实，不能以重启冒充任意运行自动恢复。不记录明文 prompt、正文、向量或秘密到常规运行日志。

## 8. 实现与待收口验收

代码已有上述暂停、压缩、记忆与共享认识路径。`apps/api/test/integration/pause-http.test.ts`、`r3-compact-http.test.ts`、`r3-context.test.ts`、`compact-driver-recovery.test.ts` 及 `memory*.test.ts` 包含受控安全点、并发继续、取消、未执行提议、未知效果、覆盖、来源及降级用例。`account-memory.test.ts`、`account-memory-disclosure.test.ts` 等覆盖账号来源 epoch、精确修订、遗忘与未交付披露约束。

[define-r3-short-term-memory/tasks.md](../../openspec/changes/define-r3-short-term-memory/tasks.md) 尚未收口，真实 Web/模型/PG、编码器与 pgvector 的端到端接续/召回、竞争组合覆盖、旧安装升级与备份恢复证据仍按该 change 清单核定。不能用已有代码、受控 transport 或小样本实验代替验收；代表性召回质量、统计保证、规模/性能、原安装数据恢复不由当前实现推定。

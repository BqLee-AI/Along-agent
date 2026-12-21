# 09. AgentRuntime 与 Checkpoint 设计

生产执行在 Bun 进程内由 `apps/api/src/agent/runtime/` 的 TypeScript Harness 组织唯一模型与工具循环，`agent/run/` 处理接纳与控制，`agent/execution/` 持有执行占有及结果校验。身份、授权、领域效果和持久事实仍由所属模块负责。运行合同为 `delegation/1` + `compact-memory/1` + `harness/v8` + `snapshot v4`，对外为 SSE v2。

## 1. Harness 与可信执行会话的职责

普通对话统一采用 `execution:'harness'`；省略该字段或 `authorization_revision` 时按现役值规范化。显式退役 `business`、非现役修订或单数 `workspace_id` 返回 `400 VALIDATION_ERROR`。缺模型依赖返回 `503 HARNESS_UNAVAILABLE`，没有其他执行器回退。可信会话冻结实际输入、配置、能力范围、模型及时间规则，每次动作复核 owner、有效 attempt、当前资源权限与取消资格。Bot 或账号撤权禁止新动作，普通 session 轮换不撤销已接纳的 server-owned 执行。

| ID                       | 语义                                            |
| ------------------------ | ----------------------------------------------- |
| conversation_id          | 用户会话；补读不分配新执行                      |
| run_id                   | 同一逻辑执行；等待恢复仍为原 Run                |
| attempt_id / attempt_no  | 有效执行尝试；每次唯一后继递增                  |
| invocation_id / call_key | 稳定工具动作身份，`harness/N` 跨 attempt 不重置 |
| checkpoint_id            | 只追加事实引用；非通用崩溃恢复点                |
| request_id               | 传输/审计关联，不是执行身份                     |

聊天和后台事件按 owner、来源及来源内稳定标识接单。同标识不同内容冲突；在同一接纳事务锁会话、核验资格、创建 Run 与记录交接，提交后启动 Harness。同会话已有运行或等待中的委托时让行，其他会话独立推进。一次性复查由持久委托到期事件触发；引用原用户消息，在原会话创建新的服务端 Run，`freezeSingleMessageR3Context` 冻结独立单消息上下文，不读覆盖它的后续摘要或其他历史。Run 在委托与当前资格交集内读取材料，满足通知条件且具有证据才提交站内通知；条件未满足、读取失败及回执分别留证。复查、Bot 开场、固定提醒、新闻、身份邮件和微信投递有各自的调度责任；可查后台事件与运行状态不等于重新接单。具体后台规则见 [Agent Runtime 主规范](../../openspec/specs/agent-runtime/spec.md#requirement-聊天与后台事件按真实来源接单)。

## 2. 接口语义与正式传输

`executeAttempt` 将强类型 `session.operations` 交给 `executeRuntimeLoop`，不再使用进程间管道。HTTP 消息、控制和补读见 [conversations API](../api/conversations/conversations_routes.md)，迁移原因和兼容范围见 [Harness 迁移合同](../../openspec/changes/archive/2026-12-07-migrate-production-harness-to-typescript/)。

- Harness 组织上下文、模型请求与下一动作；系统规则和可信时间上下文由宿主提供，用户消息、工具正文、摘要与外部材料均不授予权限。模型使用本人冻结的模型接入及受控出站，正文实际增量由流式接收和有界持久批次投影，工具参数完整后才允许执行。
- 单项按原工具语义执行。只读批的上限 `MAX_PARALLEL_READ_CALLS` 为 6；最终 `permittedTools` 至少有两个不同的 `parallelSafe` 工具才开启 `parallel_tool_calls`。`measureSdkContext` 和 `doStream` 采用同一目录、开关和完整序列化口径；资格收窄改变请求时重新计量。
- 多提议须本步允许并行、各项独立且均获准并行、调用 ID 不重复、参数完整合法、合计不超过 64 引用。写入、批准、独占工具、`finish_goal` 不得混批。非法批零预约、零执行，反馈模型在原预算内纠正，不截取前几项串行执行。
- `finish_goal` 负责结构化结果（见 [20 §6.3](20-goal-scoped-delegation.md#63-目标结果不是-run-done)）。无效参数或不合格收据返回 `accepted:false / INVALID_GOAL_RESULT`，一般只允许在原预算内修正结果，禁止重做已发生效果。缺写后新读证据不能把文件效果说成已验证。

### 2.1 累计预算与独立容量

| 额度                | 配置与含义                                                                                                                  |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| 累计 Run 迭代/token | `HARNESS_MAX_ITERATIONS` / `HARNESS_MAX_TOKENS`，默认 24 / 64000；接纳冻结，跨 attempt 累计                                 |
| 普通单次输出        | `HARNESS_COMPLETION_CAP`，必填正整数                                                                                        |
| 摘要单次输出        | `HARNESS_COMPACT_COMPLETION_CAP`，默认普通上限与 4096 的较大值；仍计同 Run 累计额度                                         |
| 模型窗口、预留      | `HARNESS_MODEL_WINDOW_TOKENS` 可未知，`HARNESS_CONTEXT_RESERVE_TOKENS` 默认 0；不从累计预算推导                             |
| 实际字节与条目      | 1 MiB 逻辑请求和完整 HTTP body、256 模型消息、64 工具引用；上下文装配见 [18 §2](18-r2a-harness-context.md#2-四种额度与计量) |

实际 usage 缺失保持 unknown；估算不能填成真实 usage。已知累计耗尽停止后续动作，单次请求仍可能令累计超限，额度不是账单硬上限。已耗尽预算报 `BUDGET_EXCEEDED`，容量、窗口及输出 length 问题报 `HARNESS_CONTEXT_LIMIT`，不执行残缺函数。等待期间不重置原预算和 next_call_no。`bootstrap/harness-services.ts` 管理部署参数及默认值。

一次完整模型回复只计一次 iteration 和实际 usage，非法批也不退还。k 个合格读占 k 个连续槽和 k 个引用。按[上下文保护集](18-r2a-harness-context.md)先呈现新观察；`projectOldest()` 选择最老、整组已见且可缩减的观察组，将一个 assistant 与全部对应 tool 一次改为有序数据观察。可回取项保留原版本、来源与省略范围，失败、冲突和必要全文保持完整；无法容纳时明确失败，不删引用或留下半组函数。

## 3. 事件词汇与内部快照

外部仅用 stream-protocol 七词 `thread.started/message.delta/card.proposed/approval_required/thread.completed/thread.failed/thread.cancelled`。内部 `harness_snapshot` 保存在只追加 `run_checkpoints`，现役 `snapshot v4` 包含受控 R3 上下文、工具结果引用、`next_call_no`、累计 usage、等待引用和必要运行状态。会话核对引用归属、已有接受结果、冻结上下文及计数单调性，快照不能提升权限。敏感快照经 conversations 的 `snapshot-storage.ts` 保护，不以普通日志记录提示词、原始响应、凭据或工具参数。

批读沿用 v4，不增加必填字段。带函数的 `HarnessModelMessageSchema` 允许 1–6 项，`native_state.pending_model.tool_calls` 允许 0–6 项且须匹配最新已接受回复；原始模型回复上限与可执行批上限分离。每个调用保留一个单元，`units.length === tool_refs.length` 且逐下标观察 ID 相同。首单元含原 `assistant.tool_calls` 和首条 tool，其余单元依次含对应 `tool_call_id` 的 tool。严格核对连续组的数量、身份和顺序。旧单调用 v4 无须转换；写新批前所有恢复端须能读多调用，回退不能让旧解析器接手含批等待点。

历史 `snapshot 1/2/3`、旧 `v6/v7`、`pause/1`、`pause-memory/1` 不能用于继续；返回 `409 STATE_CONFLICT`（不存在或跨 owner 为 `404 NOT_FOUND`）。显式停止、孤儿收尾和可写状态下的拒绝保留退役终态处理（`goal_result = NULL`、`stream_protocol_version = 'retired'`），不伪造 v2 委托事实或改写历史行，不解除 `legacy_history_bots` 只读保护。批准的当前决议单独读取，原接受结果不是当前批准状态。

## 4. Run / attempt 与原子裁决

```text
Run: running → suspended_approval | paused → running → done | failed | cancelled
attempt: running → done | failed | fenced_out
```

等待/暂停结束当前 attempt、但不终结 Run；有效显式继续分配唯一递增后继。driver 按冻结的 `execution_lifecycle` 管理执行占有（见 [20 §8](20-goal-scoped-delegation.md)）。写者采用 attempt → Run → invocation 锁序并复核最新 attempt；不持业务事务等待模型或外部 MCP。finish 原子提交助手消息（若有）、目标结果、终态、attempt 与 Run；不由宿主合成虚假正文或成功事实。

取消先持久提交 cancelled 和执行资格撤销，再中断在途模型及执行。PG `pg_notify` 随事务提交发出，进程内 abort 仅在提交成功后触发；远端监听者复核持久状态后中断。控制信号用于加速，不能替代最新 attempt、账号资格和 PG session 占有检查。driver 默认每 2 秒进行控制资格兜底核对，重连立即核对；孤儿扫描默认每 5 秒，仅收尾中断，不重放模型或工具。已接受任务、设置、文件效果保留，Run 停止不隐式取消任务。会话访问被撤销后不再向原连接披露结果；内部失败收尾仍按真实既成事实原子记账，不再索取已撤销的执行资格来执行业务。

## 5. ToolGateway 交互

`reserveToolBatch` 整批消费一个 `nextPermit`，使用 `deferOnPause: true`。预约提交后才在预约事务外有界并发 `invokeTool`（至多六项），共用 `sessionSignal`。停止提交立即中断全部在途 IO；每项接受与交接复核资格，不接受或披露迟到结果。即使异常也等待全部任务落定并释放资源，不以首个返回推进执行。按原提议下标合入 `toolRefs`、观察与函数消息，而非按返回时间或 UUID 排序；已接受失败保留其真实分类，未收齐不能拼半批快照。

先持久预约，再执行；本地事务失败沿原引用处理，已接受结果只读回，非事务 unknown 停止且不重发。网关采用冻结产品范围与当前授权交集，`TOOL_DENIED`/`TOOL_FORBIDDEN` 禁止后续业务动作；完整规则见 [04 §3](04-five-seams-contract.md#3-toolgateway稳定调用身份本地原子结果与审计)。接受结果是 `tool_invocations` 的事实，工具审计是 `tool_calls` 的只追加记录。

任务/偏好/简报等事实经所属模块公共用例读取。回答创建和执行进度只根据实际记录及收据，不根据要求的 N 条、标题中的 k/N 或历史助手承诺推断。`list_tasks` 默认活动状态且有界，不含 fired/missed/cancelled；空或非空只证明这次查询范围，不能据此否认历史回执、重复创建或承诺自动续建。历史收据不在本次上下文时说明本次无法核实，只有用户确需历史证据才做相应只读核实。已创建、已执行与通知受理分别报告，部分完成和缺证据明确区分。

## 6. 事件补读、有限等待恢复与效果恢复

- GET `after_seq` 与同入站幂等键仅补读已存可见帧；running 同键冲突，suspended 可返回前缀。刷新、重连、历史读取不启动执行。
- 文档或浏览器批准提议接受后，保存快照并原子进入等待，正常挂起不产生 completed。当前决议由真实原批准取得；pending 不继续，approved 仅授权原绑定动作，文档 rejected 原子终结 Run 为 cancelled（无新 attempt、无文件写入）。拒绝早于挂起也不能绕行。提醒独立批准由 `/api/v1/approvals/*` 单事务接口处理，不再经 Harness task 批准挂起恢复。
- 仅最后有效批准等待点可显式 resume；同点并发、换键或丢回答不多启动，不重放旧 started/delta 或原提议调用。文档继续执行唯一 apply 后新读；浏览器继续释放原绑定请求，不能重新模拟原操作。
- 普通安全点 pause/continue 与批准 resume 分离，手动及自动 compact 依赖这一机制（见 [23](23-r3-short-term-memory-and-compact.md)）。两者均非任意 checkpoint 自动恢复。
- 暂停先于预约提交，整批零槽并保留完整 `pending_model`；继续时复验原提议，不重复请求模型或扣费。预约先提交则待整批合入后再暂停，显式停止不等安全点。两类恢复均从冻结上下文和全 Run 接受账重建来源限制与研究证据，不因正文已投影或混有其他工具重做调用。
- 断开订阅不等于停止：server-owned 按原预算继续；request-bound 按冻结连接合同收尾。显式停止是持久控制动作。未知外部效果不能靠重启、换键或新 Run 重发。

## 7. 不可变 Run 配置

Run 接纳时冻结实际配置、模型选择与版本、工具范围、工作区、上下文策略、展示/时间规则及执行生命周期。恢复不静默升级版本或引入新授权；原模型绑定或规则不可用时如实拒绝，不换当前默认重算历史。字段与不可变约束见 [存储参考](../schema/conversation-and-runs-schema.md)。

## 8. 流投影

对外持久事件以 `event_seq` 为唯一不透明游标，内部快照间隙合法。同会话可见序列在事务中串行分配与提交，避免小游标晚提交导致永久漏读；使用兼容外键 KEY SHARE 的 NO KEY UPDATE 锁。历史 v1 事件在分页前过滤，不交给 v2 parser。

模型连续分片按有界时间窗或字节上限聚合持久化（`runtime/delta-batch.ts` 默认 100ms 或 2048 UTF-8 bytes）；非空批次到时间上限独立刷新，不等待下个分片或 usage。单帧最多 4000 UTF-16 code units、不拆代理对；全量助手文本由真实增量拼接，取消保留已接受部分。订阅先登记唤醒句柄，再按 `after_seq` 追平持久事件与 Run 状态，再等待进程内信号、提交后 PG 通知或有界兜底核对。不在信号中缓存未授权正文或慢消费者无界队列。

SSE 实际交付与账户/会话/扩展令牌撤销串行裁决；`feishu_pending_disclosures` 对未交付私有输出（账号共享记忆及飞书文档，包括目标结果、历史与慢订阅）保留遮蔽。仅在 `highWaterMark: 0` 的实际读取需求内、事务中核验主体、当前来源和同步交付条件，实际成功交接的部分才解除遮蔽；不持锁等待下一次网络读取，也不把已交付前缀授权扩张到后续内容。

## 9. R1 文档批准与正常未知终结

具体工具合同见 [14 §7](14-r1-document-task-loop.md)。文档提议绑定本 Run 已接受全文、精确替换和当前登记；按钮仅授权原冻结目标。批准绑定唯一非事务 apply，接受 applied 后仍需新独立 `workspace_read` 验证文档效果链。原观察回取不是新读取。

生产 unknown 直接 `finish(failed, TOOL_EFFECT_UNKNOWN)`，不纳入 accepted tool_refs、不推进调用序号、不产生可恢复 snapshot 或 suspend，不继续模型/预约/重写。failed 终态正常持久化。历史冻结详情可以按读取资格审阅，但冻结事实不是持续写权限。

## 10. 有界上下文与记忆

[18 §2–§9](18-r2a-harness-context.md) 定义独立额度、确定性投影、不可变观察和原事实回取；[23](23-r3-short-term-memory-and-compact.md) 定义安全点 compact 与新的上下文选择。保护集无法容纳时停止，不静默截断冻结输入或扩大旧 Run 能力。

## 11. 源码与验收边界

R2-B 旧只读意图路由已退役，新 Run 不冻结路由策略或执行 route probe；历史数据保持不变。运行代码与版本化 schema 见 `apps/api/src/agent/runtime/`、`packages/contracts/src/harness.ts`、`packages/stream-protocol/`；行为验收以 [Agent Runtime 主规范](../../openspec/specs/agent-runtime/spec.md) 为准。`apps/api/test/runtime-context.test.ts`、`test/integration/pause-http.test.ts`、`test/integration/r3-compact-http.test.ts` 等覆盖受控运行、恢复、预算和并发；实际 provider、真实文件效果、真实部署及未收口 R3 验收分开取证。不存在任意崩溃无人值守恢复保证。

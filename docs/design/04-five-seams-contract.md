# 04. 五缝契约

AgentRuntime、ToolGateway、Scheduler、Notifier 和连接凭据管理是单体内五类重要能力边界，而不是所有跨模块调用的唯五入口。同步公共用例、明确的 DTO、只读投影及受控共事务合法；只在确实需要可靠异步交付时使用 outbox（见 [02](02-modular-monolith-and-split-triggers.md)）。

## 1. 职责总览

| 能力                       | 责任                                           | 代码归属                                                      |
| -------------------------- | ---------------------------------------------- | ------------------------------------------------------------- |
| AgentRuntime               | 模型和工具循环、上下文、预算、等待及停止       | `apps/api/src/agent/runtime/`                                 |
| ToolGateway                | 工具目录、参数校验、调用绑定、权限、效果和审计 | `apps/api/src/agent/tools/`                                   |
| Scheduler                  | 排期、认领、fencing、取消与对账                | `features/tasks/scheduler/`                                   |
| Notifier                   | 通道发送、接收回执、未知结果核对               | `features/notifications/`                                     |
| ConnectorVault（凭据边界） | 本人连接配置、凭据保护、当前来源授权           | 各连接器及 `features/model-providers/`，非独立通用 Vault 服务 |

## 2. AgentRuntime

唯一生产循环是 Bun 进程内 TypeScript Harness。Run 采用 `delegation/1`、`compact-memory/1`、`harness/v8`、`snapshot v4`，向可信 `session.operations` 请求模型、工具、快照、等待及终结。业务模块持有真实领域条件，不在工具内建立第二套 Agent 循环。身份、资源、预算在接纳时冻结其范围，每次新动作仍受当前资格约束。运行、预算与恢复见 [09](09-agent-runtime-and-checkpoint.md)，委托见 [20](20-goal-scoped-delegation.md)。

按来源组合工具时，Harness 负责按本步有效目录计量、检查完整提议、组织独立读及按原序合入；ToolGateway 负责定义策略、锁内预约、执行前复验和逐项接受。模型只能提议，不能指定安全等级、并行资格或声称已清除来源限制。

## 3. ToolGateway（稳定调用身份、本地原子结果与审计）

```text
reserveToolInvocation(pool, trustedContext, {callKey, toolId, args})
  -> 持久预约 invocationId
reserveToolBatch(pool, trustedContext, inputs, {deferOnPause: true})
  -> 单事务返回与输入同序的 invocationIds，或整批暂停
invokeTool(pool, trustedContext, {invocationId, toolId, args})
  -> 校验运行绑定、当前授权及参数
  -> 原接受结果重放，或按可信执行分类执行并接受结果
```

### 3.1 目录与当前资格

`tools/catalog.ts` 生成模型可见工具名、描述、JSON Schema 和 `low/medium/high` 风险元数据；`tools/schemas.ts` 的严格校验与 `tools/definitions.ts` 的静态处理器/执行分类才是运行时边界。risk 不是授权引擎，也不等于批准要求。模型不能自报 owner、attempt、allowlist、执行分类或宿主 root；网关使用可信运行上下文及 conversations 的资格门裁决。Bot 当前范围、当前用户与资源资格可以收窄 Run 冻结范围，不能扩大它。

| 工具组                                                                                                                               | 当前能力与执行边界                                                                                      |
| ------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------- |
| `get_user_prefs`、`set_user_timezone`                                                                                                | 读取本人事实；窄用例保存/清除默认时区，与接受结果共事务                                                 |
| `list_tasks`、`get_task`、`read_brief_cards`                                                                                         | 有界只读领域投影；默认活动任务，非完整历史；分页能力与 `get_task`、`cancel_reminder` 同时授予的资格一致 |
| `create_reminder`、`cancel_reminder`                                                                                                 | 明确委托内直接调用 tasks 公共事务，不模拟批准；时间由可信锚及 time-core 决定                            |
| `register_followup`、`list_followups`、`cancel_followup`                                                                             | 登记、查询、取消本人一次性复查；登记/取消及接受原子提交                                                 |
| `workspace_list`、`workspace_grep`、`workspace_read`                                                                                 | 在冻结且当前有效的工作区范围读取真实版本、失败及内容；事务外 MCP IO                                     |
| `workspace_replace`、`workspace_create`                                                                                              | 委托内精确编辑、有限创建；非事务一次许可                                                                |
| `workspace_propose_replace`、`workspace_apply_replace`                                                                               | 新增影响的精确冻结批准（local）及唯一写入调用（non_transactional）                                      |
| `read_run_observation`                                                                                                               | 同 Run 原接受事实分页；不重跑源操作（见 [18 §7](18-r2a-harness-context.md#7-原接受观察的网关回取)）     |
| `remember_memory`、`recall_memories`、`read_memory_source`                                                                           | 受权记忆保存、有限召回与来源回查（见 [23](23-r3-short-term-memory-and-compact.md)）                     |
| `feishu_docx_read`、`learn_docs_search`                                                                                              | 受控连接器读取；当前来源权限、固定目的地及有限结果                                                      |
| `browser_read_public_page`、`browser_download_public_csv`、`browser_use`、`browser_search_public_web`、`browser_research_public_web` | 受控网页能力，各自的出站、成本、范围、批准和证据规则见 [26](26-general-browser-use.md) 及对应 OpenSpec  |

不是所有工具都对每个 Run 开放。已退役的 `propose_task`、`request_cancel_task` 不注册；独立提醒批准接口仍走原单事务确认/拒绝合同。`finish_goal` 是控制出口而非业务副作用工具。工具参数、结果和执行分类以代码与共享 contracts 为准。

网关按本 Run 冻结的工具身份解析组合策略。内置工具按精确 ID 查 `definitions.ts` 静态表；动态工具按完整模型名查本 Run 冻结的唯一映射，绑定服务、原工具名、目录修订与输入 Schema，使用宿主声明的策略。不得按前缀猜权限、反解远端名、用最新目录替换冻结项或接受远端自报的安全特征。未知、冲突、缺失策略或映射不符均拒绝，不回退到通用工具。

`policyClass` 分 L0 本人只读、L1 受控公开读、L2 本人受控写、L3 批准或特殊隔离；`parallelSafe` 单独决定并行资格。类别不替代以下特征，也不改变 `local/read_only/non_transactional` 的提交语义：

- `producesTaint: ReadonlySet<RunTaint>` 是观察贡献的来源集合。网关把固定来源与可信输入、原观察继承的来源取并集，不覆盖已有标签。本人附件同时贡献 E（外部不可信）和 P（本人私有），可撤权外部资料同时贡献 E 和 R（可撤权私有）。
- `freeFormEgress` 表示可将自由参数发往外部，外部 MCP 即使只读也属于此类；`createsPersistentCopy` 表示可留下独立业务副本，含批准预览、文件、提醒与可下载产物。两者均在产生影响前裁决，不能等接受结果后再拦截。
- `contextOnly` 仅标记不取业务证据、不执行外部动作的纯上下文加载（如 `load_skill`）。只在判断 `find_sources` 是否混合业务调用时排除它，不免除权限、计量、来源或审计检查。普通只读工具不因此豁免。

首批仅允许工作区 list/grep/read、任务 list/get、复查列表、简报和偏好读取并行。记忆及来源回取、连接器、公开出站和全部写入仍单步；`browser_use`、`browser_download_public_csv` 各自要求唯一业务工具，不能因执行分类为只读就混用。

`deriveRunTaint(client, context, states)` 归并冻结输入、memory 复验投影及同 Run 全部 attempt 的已接受观察。原始 `disclosureScope` 另行保留。模型目录、预约、执行与出站前将[来源限制](20-goal-scoped-delegation.md#3-自主澄清授权升级与硬拒绝)、[记忆披露限制](27-memory-layer-unification.md#42-工具型任务使用长期记忆的安全边界)和冻结、当前资格取交集。P/R 均阻断自由参数外发；R 禁止持久副本，纯本地 `private_readonly` 的派生写入仅限本人明确委托的本人受管工作区与本人提醒。仅预约不算已读；在途批结束前不能开始下一动作。来源集合不是新授权、持久状态或客户端参数。

提醒输入区分原时间表达 `raw_time_text`、独立事项 `note`、`occurrence:'once'` 和可选 `timezone_hint`；严格 elapsed 另含 `time_kind:'elapsed'` 和正整数 `duration_seconds`，不得直接传入定案 UTC 或 owner。`list_tasks` 的 limit 为 1–50（默认 20），默认活动状态而非历史全量，分页参数不授予只读受限 Bot。具体时间、接续与直接创建见 [20](20-goal-scoped-delegation.md)。

工作区 list/grep/read 仅使用登记内规范相对路径；全文读取保留 BOM、CRLF、原字节 hash 和版本。编辑提议和直接替换都引用同 Run 原完整读取。完整工具结果超限不截断为伪全文；文档提议还须满足完整确认 HTTP body 再序列化（含 JSON 转义、冻结预览、hash 等）的 131072-byte 上限。

### 3.2 预约、重放与原子接受

- 预约在效果前独立提交，`(run_id, call_key)` 唯一，绑定首次时间上下文、工具及原始参数摘要。带版本 domain 的 SHA-256 对象键排序、数组顺序和字符串不改；缺省和显式默认值可以不同。不以参数 hash、provider call ID、request ID 或 attempt ID 代替逻辑动作身份。新动作才分新 slot；同引用改工具或参数为 `STATE_CONFLICT`。
- 批读共用一个安全点许可。按 attempt、Run、原提议顺序的 invocation 加锁，锁内核对无未决前批、当前资格、暂停、各项绑定和 64 引用余量。自下一连续 `harness/N` 起按下标一次提交全部预约，任一冲突不留前缀；暂停先提交则不占槽。整批原样重取返回原 ID，不重复效果。批内各项分别接受和审计，不承诺跨来源同一时刻的快照。
- 本地 `reserved → completed`：锁序 attempt → Run → invocation，沿公共用例核验最新执行资格，与取消/终结串行。领域写入（含批准创建）、接受结果及只追加审计由同一事务提交；任一步失败回滚，预约保留。证实本地效果已回滚时，可另接受脱敏失败。提交回答丢失查原引用，不补造动作。
- 只读外部 IO 采用短事务资格检查、事务外读取、短事务首次接受；不持 Run 锁等待网络。并发首次接受只能选定一个安全快照，取消或失权时不交付迟到私有结果。新引用才刷新数据。
- 已接受结果不可覆写或删除。重放当前资格允许时返回原安全结果，不重新归一、执行或生成批准；批准当前状态另由所属用例读取。撤权可遮蔽历史、不改事实，恢复权限仍读原结果；最初 accepted denied 不因放权而执行。
- allowlist 外返回 `TOOL_DENIED`，失去资格/跨归属为 `TOOL_FORBIDDEN`，拒绝不产生新领域效果。成功、批准等待、澄清、typed 错误、明确失败与 unknown 必须分开；`operation_error` 等已接受观察不等于操作完成。接受结果全体 JSON UTF-8 限 240000 bytes。

### 3.3 非事务一次许可

`tools/invocations/` 的 `executeNonTransactionalInvocation` 在动作前独立提交 `reserved → unknown` 和 dispatch 审计；只有明确收到本次许可 COMMIT 回答的当前执行栈可以执行。取消先提交则无许可，许可先提交则记录实际已发生/未知效果，不能假装撤回。并发、进程中断、丢回答后不再执行；只有与原调用、摘要及目标绑定的可信证据可以完成。普通文件内容相等不是效果证据。

原文档批准只能绑定一个 apply invocation，许可时复验原 Run、approved、精确 grant 和绑定。直接编辑与创建复用同一非事务边界。写入接受后还须独立新全文读取才能证明 verified；已接受的明确零写版本冲突允许新读和新目标绑定，新增影响须重新批准。unknown 正常失败并停止，不能换 slot 或 Run 盲重发，也不承诺通用外部 exactly-once。完整文件闭环见 [14](14-r1-document-task-loop.md) 与 [20 §7](20-goal-scoped-delegation.md#7-工作区资格有限创建与精确写入)。

### 3.4 审计与脱敏

`tool_invocations` 持有调用身份、摘要、首次时间上下文与接受结果；`tool_calls` 是只追加提交审计，关联 invocation、Run、attempt、request、tool、摘要、决定、记录种类和结果/错误码。不将旧参数 hash 唯一性或审计成功作为动作去重依据；不记录原始参数、明文 secret 或异常栈。真实已发生且取得证据的非事务效果即使在撤权后也须如实接受并审计，但不向已撤权连接披露。

## 4. Scheduler

PG lease 认领、预期状态版本 fencing 和取消优先，详见 [08](08-scheduler-and-delivery.md)。登记或撤销没有回执不能进入对应终态；未完成排期的 `saved/pending_schedule` 超原到点 15 分钟按 missed 合同处理，不伪造回执。不以 Redis 或另一进程作为实现前提。

## 5. Notifier

发送结果以实际通道接收回执为准。`ACK_UNKNOWN` 只核对，不盲重发；明确未接收才按通道合同退避。超过原到点 15 分钟不派发新的提醒请求，历史接收核对不算补发。应用内通知、微信等渠道各自的授权和回执边界不互相替代；接口受理不证明用户看见，详见 [08](08-scheduler-and-delivery.md)。

## 6. 连接凭据管理

真实模型、飞书、腾讯文档及邮箱接入由各自模块拥有连接配置、安全存储、目的地与授权范围；业务引用不携带明文凭据。工具只经预定处理器访问有权资源，不能由模型指定任意连接 secret 或任意 MCP 服务。当前连接、允许学习、模型出站及执行资格是独立事实；撤销后不从历史输出、派生内容或缓存绕过限制。

公开搜索的当次出站许可不由预约替代。私有来源出现后，自由参数搜索与研究不得发出请求；已获准的 Learn 只从本轮原用户指令独立取词，直接读页只接受原指令的完整公开 HTTPS 链接。两者不为飞书私有读取 Run 新增权限。记忆召回若经外部编码器发送自由文本，也必须遵守出站限制。

## 7. 跨模块数据规则

- 模块所有权、ID-first、公共 DTO、读取投影及受控事务见 [02](02-modular-monolith-and-split-triggers.md)。D1 检查实现导入边界，SQL 所有权仍需审查。outbox 是状态可变的可靠异步交付记录，不等同于只追加 task_events。
- 账号记忆的冻结修订、披露范围、绑定与来源复验归 memory。网关只消费范围和是否含可撤权办公证据的只读投影，不直接查询记忆私表、不在 Run 锁内等待远端核验。执行资格与未交付 SSE 的披露资格分别裁决。
- `agent_runs`、`run_attempts`、`run_checkpoints` 记录执行与只追加事实，`tool_invocations` 记录稳定调用及结果，`tool_calls` 记录提交审计，关联字段、约束和所有权见 [Schema](../schema/conversation-and-runs-schema.md)。历史已接受结果和快照不因恢复或升级回写。
- Run 冻结模型、Agent/Bot/技能配置、实际工具、上下文及时间规则；批准和提醒冻结展示版本及真实时间字段。SSE 只投影共享 stream-protocol 合法事件。缺依赖、规则或容量时如实拒绝，不用另一执行器或新时间规则偷偷代替。

## 8. 维护边界

`openspec/specs/tool-gateway/spec.md` 定义稳定调用、原子接受、当前权限及 unknown 的行为验收。`apps/api/test/integration/tool-invocations*.test.ts`、`workspace-create-invocations.test.ts`、`tool-projections.test.ts` 等覆盖真实数据库事务、并发、权限与文件效果合同；受控测试不能代替真实供应商、真实材料和端到端产物的专项验收。

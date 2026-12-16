# 09. AgentRuntime 与 Checkpoint 设计

## 文档状态

- **状态**：Bun 进程内 Harness 与可信执行会话的设计合同
- **范围**：统一 `delegation/1` + `harness/v8` + `compact-memory/1` 模型与工具循环、文档/浏览器批准等待恢复、R1 受管 workspace、`SSE v2` 事件投影及退役历史 Run 显式停止边界
- **不包含**：实际供应商选型、完整 R1 真实产物验收结论、任意崩溃无人值守恢复或通用 external exactly-once
- **阶段标签**：受控合同、真实模型、实际生产安装分别取证。

> 现役执行栈已统一收敛至 `execution:'harness'`、`authorization_revision:'delegation/1'`、`execution_profile:'compact-memory/1'`、`harness/v8`、`snapshot v4` 与 `SSE v2`（`start-idle-compact` 控制 Run 同运行于 `compact-memory/1` + `harness/v8` + `SSE v2` 且保持零业务工具权限）。可信上下文、目标结果和 `server-owned` 执行边界见 [design/20 §1、§4–§9](20-goal-scoped-delegation.md)；旧 `business`、`v6/v7`、`snapshot 1/2/3`、`pause/1`/`pause-memory/1` 与 `SSE v1` 已退役，历史记录保持不可变与只读隔离。

> R3 演进（#144，Proposed）：[design/23](23-r3-short-term-memory-and-compact.md)拟新增与批准等待分离的安全点暂停/继续及 compact；现行批准恢复、旧 Run 与取消/未知效果语义不变，设计不代表通用暂停已实现，也不承诺任意崩溃恢复。

## 标记约定

Observed / Required / Proposed / Deferred 同 01；运行记录只写进对应验收记录或 PR，不混作长期能力保证。

## 1. Harness 与可信执行会话的职责

- TypeScript Harness 与单次 attempt 可信会话收敛在 `apps/api/src/agent/runtime/`，在 Bun 进程内独占模型和工具循环、上下文、工具观察、行动选择、迭代与 usage 计数、等待及停止；Harness 直接经强类型 `session.operations` 调用模型、预约与调用工具、写 `v4` 快照、挂起与提交结果（已移除跨进程传输帧外壳与已退役的 `v6/v7`、`snapshot 1/2/3`、`pause/1`/`pause-memory/1`、`SSE v1` 兼容层，保持 `HARNESS_MAX_FRAME_BYTES`、职责边界校验与 D8 合同不变）。业务模块负责身份权限、ToolGateway、批准、时间、任务、调度和通知。Run、checkpoint、结果和事件以 PostgreSQL 提交事实为准。
- 所有普通对话入站（Web 四类入口、浏览器扩展与 HTTP API）统一按 `execution=harness` + `authorization_revision=delegation/1` + `compact-memory/1` 接纳（HTTP 省略 `execution` 或 `authorization_revision` 时默认同上）；显式提交已退役的 `execution=business`、非法修订或单数 `workspace_id` 返回 `400 VALIDATION_ERROR`。`mode=chat` 不触发隐式分派；依赖缺失时返回 `503 HARNESS_UNAVAILABLE` 且绝不回退其他执行器。独立 `/api/v1/approvals/*` 单事务按钮确认/修改/拒绝接口（安全内核 #1）与 `db/legacy-history.ts` 只读保护继续保留。
- Run 接纳时冻结 revision、工具范围、输入与时间规则。会话绑定有效 attempt，每次动作重新核验 owner、当前权限、Run/attempt 与取消状态。用户停用或明确撤权拒绝新动作，普通 session 轮换不自行取消已接受 Run。

### 聊天接单与一次性跟进（Required，#245）

行为合同见 [OpenSpec：Agent Runtime](../../openspec/specs/agent-runtime/spec.md#requirement-聊天与后台事件按真实来源接单)。

聊天消息可以即时触发 Run。用户约定时间、材料、判断条件和通知范围后，助理保存一次性委托。定时器到期才在事务内登记就绪事件。固定提醒、新闻和身份邮件由各自的 Worker 处理。

聊天和定时来源均以 owner、来源和来源内的稳定标识识别事件。同标识对应不同内容时拒绝接纳。在同一事务内锁定会话、核验资格、接纳 Run 并记录交接。提交后才能调用 Harness。其他会话可以独立推进，显式继续、批准和取消按各自控制入口裁决。

委托型聊天和后台复查遇到同会话运行或等待中的 Run 都须让行。旧版请求绑定聊天之间保留原并发与审批等待合同；手动暂停或已有委托型 Run 时，新聊天仍被阻止。

复查 Worker 现行基线每 500 毫秒扫描一次，按进程剩余执行容量接纳一批到期事件。每个事件独立完成接单事务，生产宿主驱动本轮已交接的各个 Run。等待同一会话或执行容量的事件留在收件箱，后续扫描仍按原有效期裁决。复查与固定提醒、新闻、身份邮件、微信结果投递各自轮询，互不等待。

- [Proposed · #309] 复查与 Bot 开场调度改由分源事件唤醒与动态休眠驱动（兜底 10–15s）：数据库状态变化（新待办入队、前序 Run 终结、待核对结果写入）在事务内发 `pg_notify` 并于提交后唤醒本地；本进程 `RunDriver` 执行槽位在实际 `finally`/获取失败释放后直接唤醒本地调度器；时间到期、租约到期与超单批上限（16）积压由本地计时或调度循环直接推进。

后台复查引用原用户消息，在原会话创建新的服务端 Run（统一采用 `compact-memory/1` 并经 `freezeSingleMessageR3Context` 向 `r3_context_freezes` 持久化独立单消息冻结，允许原消息已被会话后续摘要覆盖，不读取摘要也不混入后续会话消息；空历史复查 Run 的手动压缩请求返回 `409 COMPACT_NO_CONTENT`）。该 Run 只能在委托和当前授权的交集内读约定材料。断开聊天连接后，Worker 仍可办理委托。重复领取已交接事件时只查询原 Run。执行者丢失时按既有中断合同收尾。

材料满足通知条件时，只有取得本次授权读取的证据才能提交站内通知。条件不成立时留下可查询结果，读取失败时记录原因。已受理的通知会出现在本人工作区的全局入口，可跳转到原会话。站内受理回执证明本地渠道已接收，用户是否阅读不在该回执中记录。

### 不信任三原则（Required）

1. 用户原话按不可信输入解析，工具参数在 TS 通过每工具 strict zod schema 重验。
2. 模型输出不确定时间、批准或业务事实；时间由 time-core，承诺只经冻结按钮确认。
3. 执行资格由可信会话从 Run 及当前授权取得。模型只提供工具提议与参数。

## 2. 接口语义与正式传输

HTTP 消息及 Run 读、取消、恢复接口见 [conversations API](../api/conversations/conversations_routes.md)。`executeAttempt` 将 `session.operations` 交给 `executeRuntimeLoop`，用进程内强类型调用代替仓颉 NDJSON 管道，并以统一逻辑模型输入与有界流式批次路径执行。现有快照与调用引用保留版本兼容，详见 [Harness 迁移合同](../../openspec/changes/migrate-production-harness-to-typescript/specs/agent-runtime/spec.md)。

- 模型 transport 使用 Run 冻结的本人接入和受控出站路径。Harness 组装上下文、解析提议并选择下一步。实际模型依赖缺失时拒绝新 Harness Run。
- 模型使用 `stream:true`。现行基线按单个增量接受并保存后拉取下一步；[Proposed · #309] 区分原始 provider 分片接收与有界输出批次持久化接受：模型流读取在批次累积期内连续接收原始分片，到达有界时间窗或字节上限（非空批次到达时间上限独立刷新而不依赖下一分片或 usage）后一次性持久化为 `message.delta` 批次再推进对外投影，批次内由进程内 `AbortSignal` 提供即时取消中断。完整结果用于工具决策、历史与用量，正文只投影一次。参数未完整时不执行工具，取消关闭在途 reader。
- 每步最多执行一个工具提议。供应商返回多个提议时，整批不预约、不执行，由模型在原预算内重新选择。模型收到真实观察后才决定下一步。已接受或效果未知的调用不能重做。
- 标准函数历史成对保留 `assistant.tool_calls` 与 `role=tool` 的 `tool_call_id`。快照保留完整事实引用，后续尝试按来源恢复有限上下文。
- 部署默认预算为 24 迭代、64000 token，由 `HARNESS_MAX_ITERATIONS` 与 `HARNESS_MAX_TOKENS` 配置并在接纳时冻结。Harness 跨 attempt 强制累计上限。缺失的 usage 保持未知，超限后不安排后续模型或工具。

## 3. 事件词汇与内部快照

对外只使用 `packages/stream-protocol` 的七词：`thread.started/message.delta/card.proposed/approval_required/thread.completed/thread.failed/thread.cancelled`。内部快照不是新 SSE 事件，不把内部词交给 `ThreadEventSchema`。

- `harness_snapshot` 复用只追加 `run_checkpoints`，现役统一采用 `snapshot v4`（`compact-memory/1`），内容为版本、受控 R3 上下文与工具结果引用、`next_call_no`、累计 usage 与批准/暂停等待引用；不存密钥、完整推理链、原始 provider body 或工具参数副本。
- TS 核对消息属于已接受 Run 输入、工具引用属于同 owner/conversation/Run 且已有接受结果；计数与 call_no 不倒退。快照不能提升权限。
- 历史 `snapshot 1/2/3` 与旧协议（`v6`/`v7`、`pause/1`/`pause-memory/1`）已退役：不重写历史行，对其发起继续/恢复统一返回 `409 STATE_CONFLICT`（跨 owner / 不存在保持 `404 NOT_FOUND`），同时经共享 `isActiveV2Run` 判定将显式停止、孤儿恢复、暂停压缩中断与退役文档等待点拒绝收敛至内部退役终态（`goal_result = NULL`、`stream_protocol_version = 'retired'`，不伪造 `v2` 委托事实、不解除 `legacy_history_bots` 只读保护）。
- 批准当前决议另由 approvals 公共只读 DTO 取得；不能把不可变的原 `approval` 接受结果当成当前已确认状态。

## 4. Run / attempt 与原子裁决

```text
Run:     running → suspended_approval → running → done | failed | cancelled
attempt: running → done | failed | fenced_out
```

- 挂起结束该 attempt，不终结 Run；显式恢复分配递增新 attempt。同等待 checkpoint 唯一有效恢复，旧 pipe 不重新获得执行权。
- 写者采用 `attempt → Run → invocation` 锁序，锁内验证最新 attempt、预期状态与引用。cancel 遇到 resume 改变当前 attempt 时重新定位，不重做工具效果。
- finish 将已接受助手 delta 合并的消息、唯一终态 checkpoint、attempt 与 Run 同事务提交；错误全回滚。没有助手输出的结构化失败只存终态事件，不由 TS 合成助手回合。保留已接受工具事实，未完成/unknown/failed 或未决批准不能伪装 done。
- cancel 先原子提交 cancelled、撤销执行资格和唯一取消事件，再通知/终止进程并 abort 模型 HTTP。工具先提交则事实保留，取消先提交则拒绝新动作。Run 取消不撤销独立按钮确认已建任务，也不篡改批准决定。
- [Proposed · #309] 进行中 Run 的取消与账户停用严格遵循提交后中断顺序：① 在业务事务内写入持久取消/停用事实并调用 PG `pg_notify`；② **仅在事务成功提交后**触发进程内 `AbortController`；③ 远端监听者收到提交后通知并复核持久化状态后再中断；④ 事务回滚绝不触发任何本地或远端中断。控制信号仅作加速中断，不替代 PG session 独占与最新 attempt 资格校验；控制连接断开期间保持 2–5s 有界兜底核对，重连后立即核对一次；模型流读取循环的数据库资格校验收敛到有界输出批次、工具预约/调用、暂停与终态边界；孤儿 Run 兜底扫描调整为 5s 以维持既有 6–8s 故障恢复窗口。普通退出登录仅撤销会话访问，不得误杀已冻结为 `server-owned` 的执行。
- 模型/pipe 等待不持 DB 事务。进程/协议失败脱敏为 `HARNESS_EXITED/HARNESS_PROTOCOL_ERROR`，不得覆盖已经提交的取消、挂起或终态。

## 5. ToolGateway 交互（Required）

- 工具范围为 Run 冻结产品策略与当前授权的交集；allowlist 外调用 `TOOL_DENIED`，执行资格拒绝遵循工具绑定合同。
- 先独立持久预约 `invocation_id`，再执行。native 单调分配 `harness/N` slot，恢复沿原引用与已用计数；hash/provider call id/request/attempt 不替代动作身份。同参数新动作才分配新 slot。
- `tool_invocations` 是身份/冻结上下文/接受结果事实源，`tool_calls` 只追加提交审计。本地批准、接受结果及审计同一 client 事务；原冻结结果不可变，当前权限可遮蔽但不能删除事实。
- tasks 的候选/列表、brief 的卡片投影、identity 的偏好通过各自公共 query-client 用例读取，保留原字段、过滤、排序、limit 与 caller 事务。不在 gateway 查询其他模块私表。
- 原生回答按实际回执与工具查询范围解释证据：用户要求 N 条不等于已创建 N 条；标题/备注中的第 k/N 条只是用户内容，不是数量或后续计划回执，历史助手承诺也不是回执。创建/执行进度仅据实际已消费的创建批准、任务记录和执行回执陈述，并区分已创建与已执行。部分完成或缺证据时区分已完成、未完成/未知，不承诺自动继续，不擅自补建或重跑。
- `list_tasks` 是有界当前状态查询，默认只读活动状态，不包含 fired/missed/cancelled。空列表只说明该范围内无匹配；空或非空都不能证明历史创建失败、剩余请求已存在或稍后会出现，不能否定已确认的批准/任务回执或据此建议重复创建。当前上下文未携带原回执也不等于原回执不存在，不能仅因缺失或本次查不到就声称先前明细虚构、没有真实回执；只能说明本次读取无法核实先前创建/执行。回答确需补证时，仅按目标做相关明确状态或既有回执的只读核实；否则说明未知，不为回答列表反复查询无关状态。此约束不改变原按钮确认、批准消费与调度执行回执合同。
- 普通当前列表问题只报告本次匹配、过滤与上限，不主动评判旧回答或推测历史任务。只有用户询问批量完成情况时才按可核实记录区分已确认数量与未知部分；标题中的序列标签不形成自动续建安排。
- 已接受结果只读回，不再执行；reserved 按原身份重交，本地事务回滚不产生脱节批准。非事务 unknown 只能核对或停下，不盲重发。完整规则见 design/04 §3、agent/02 与调用 schema。

## 6. 事件补读、有限等待恢复与效果恢复

- GET `after_seq` 与同入站幂等键只补读已存外部帧。running 同键返回 409，suspended 可读已存前缀。同 owner/key 改变 execution 会冲突。
- Harness 接受真实批准提议后，先写有限快照，再请求挂起。会话核对同 Run 的接受调用和批准，原子保存等待引用。正常挂起结束流时没有 completed，也不触发取消。
- 用户确认可能早于挂起。现役批准等待覆盖 `delegation/1` 新增影响文档批准与浏览器受控动作批准：文档 `pending` 拒绝继续，`approved` 作为授权观察交给 Harness 选择唯一 apply 与独立新读取，`rejected` 在原拒绝事务内直接原子终结 Run 为 `cancelled`（零新 attempt、零文件写入），后续恢复返回 `409 STATE_CONFLICT`；浏览器批准沿用其现役决议与恢复合同；提醒独立批准由 `/api/v1/approvals/*` 单事务安全内核接口独立执行，不再经 Harness 挂起恢复。恢复沿用原预算与计数，保留原提议回执。
- 只允许最后有效 `v8` 批准等待 checkpoint 的显式恢复。同键丢回答可定位原新 attempt，同点换键不多启动；不重放旧 started/delta，不重做原 invocation。
- 浏览器运行中真实断连请求持久取消，Next 代理转发实际 abort；Web 的显式停止更可靠。刷新仅查询/补读；`SSE v1` 历史事件行保持不可变并在查询分页前按 `stream_protocol_version = 'v2'` 过滤隔离。
- [Deferred] 自动重启、任意 checkpoint 和无人值守崩溃恢复仍需独立工具、授权与并发证据。design/08 的通知专属许可和回执仅覆盖对应通知路径。

## 7. 不可变 revision（Required，对标 a13n）

- Agent、prompt、skill 的已发布 revision 不可变，新版递增，不原位改旧定义。
- 每个 Run 冻结实际 agent revision、presentation/time 规则版本及工具范围；续跑不能升级。支持范围外的旧时间规则不可用时类型化拒绝，不偷偷用新规则重算。
- revision 冻结只证明选择与解释边界，不单独证明供应商、模型质量、成本或完整 R1 验收。

## 8. 流投影（SSE，Required；WS 延后）

- 在线消息与显式 resume 使用既有 SSE 版本/schema，事件落库再投影；持久 assistant 与终态原子一致。合法长回答按每帧最多4000个 UTF-16 code units 分块，不拆开代理对；拼接保持原文本，不扩大七词 schema。
- [Proposed · #309] 为消除逐字写放大、逐片事务放大与 500ms 轮询延迟，模型连续产生的 `message.delta` 按有界时间窗与字节上限（起步值 ~100ms 或 2 KiB，非空批次到达时间上限独立刷新而不依赖下一分片或 usage，单帧 ≤ 4000 UTF-16 code units 且不拆代理对）聚合为有界输出段后落盘 `run_checkpoints`，保持数据库 `event_seq` 为唯一恢复与去重游标。所有新增可见持久事件及改变订阅结束条件的状态事务（完成、失败、取消、批准挂起、安全点暂停、孤儿收尾）均在**事务内**发出跨进程可达的轻量 `pg_notify` 唤醒（提交后同步唤醒本进程 `RunEventHub`）；`RunEventHub` 仅传递可合并、不因未进入等待而丢失的唤醒信号（不缓冲未授权私有内容或慢消费者无界队列，订阅关闭/撤权/异常退出时注销句柄）。SSE 订阅遵循「先注册唤醒句柄 → 再按 `after_seq` 追平持久事件与 Run 状态 → 等待唤醒或有界兜底核对」，避免跨进程/挂起永久等待、交接期丢帧与重连重复拼接。
- [Proposed · #309] 保留实际交付与账户/会话撤权的数据库串行化以及 `feishu_pending_disclosures` 对未交付私有输出（`account_memory` / `feishu_docx`，含 `goal_result`、历史与慢订阅）的遮蔽边界：在 `highWaterMark: 0` 单次已就绪读取需求内，允许按一次授权事务同步交接单个已聚合输出段，或将多个合法 SSE 帧合并为单个有界传输块同步写出；事务内完成当前主体/会话有效性（含 `expires_at > clock_timestamp()`）、当前私有来源授权核验与同步交接，**仅对本次实际同步交接成功的内容解除披露遮蔽**（绝不在单次需求内多次写失败或持锁等待下一次网络读取需求）；已交付前缀不得自动授权后续未交付后缀。账户停用、会话撤销与扩展 Token 吊销在业务事务内调用 `pg_notify` 作为加速断流机制，不替代交付时的串行资格检查。
- `event_seq` 是不透明全局游标。内部快照造成间隙合法；同 conversation 对外追加序列化分配和提交，避免小游标晚提交被 GET 永久漏读。游标锁采用与外键 KEY SHARE 兼容的 NO KEY UPDATE，避免并发终态消息写者升级锁死锁。
- WS/ws-ticket、Web Push 和其他推送按各自阶段推进。

## 9. R1 文档批准与正常未知终结（Observed / Required）

task/document 批准判别、有限 workspace 上下文和同 Run 文档批准恢复见 [14 §7](14-r1-document-task-loop.md)。五个 workspace 工具负责文件能力，`read_run_observation` 回取原接受事实。可信会话提供授权与工具事实，Harness 决定操作顺序。

- document 提案绑定本 Run 接受的全文 read 和精确替换，按钮只授权原冻结内容。恢复 DTO 使用 `kind=document`、`approval_id`、`pending|approved|rejected`、可空 `apply_invocation_id`，不携带伪造 task_id；等待快照只存原 invocation/approval 身份。
- 每个批准仅绑定一个 `non_transactional` apply invocation；批准与写入分离，接受 applied 后仍需新 `workspace_read` 证明实际内容。done 前 TS 核对真实文档效果链，不把批准或模型自述当完成。
- 生产 unknown 正常 `finish(failed,TOOL_EFFECT_UNKNOWN)`，不加入 accepted tool_refs、不推进调用号、不造 snapshot/checkpoint 或 suspend，也不再调用模型/预约/重写。这里禁止的是 unknown 恢复快照，不是禁止持久 failed 终态；已接受 denied/failed 仍可保存其有限事实快照后失败。
- 冻结批准/历史结果仍可审阅；新 attempt 恢复及每次新动作仍核验当前 workspace 登记、owner、权限与取消资格。冻结事实不是持续授权，不能因已批准而绕过当前登记。

完整 R1 验收需要真实 Web、生产 Harness、实际工具调用、文档产物和写后新读取。受控合同与隔离模型探针各自记录覆盖范围。

## 10. R2-A 有界上下文合同（#83）

[Required] [18](18-r2a-harness-context.md) §2–§9 定义累计预算、窗口、单次输出、字节容量、不可变 Run 策略与来源投影。Harness 选择上下文及动作，可信会话计量完整请求并查询已接受来源。保留冻结输入、快照完整引用、用量、调用号和等待身份。保护集无法容纳时停止，旧 Run 不自动扩大工具范围。精确修改、新读取与未知效果按 §9 和 design/14 处理。

## 11. R2-B 只读意图路由（已由 #314 退役）

[Retired · #314] 原 R2-B 首步只读路由已整体下线，新 Harness Run 不再冻结路由策略、执行 `route_probe` 或写入 `harness_routing_*` 检查点；`0020_conversation_readonly_routing.sql` 历史迁移保留不变，只读查询与恢复安全忽略历史 `harness_routing_*` 行。模型路径的正文仅接受与当前 provider delta 一致的内容；GET、同入站键补读与有效 `v8` 批准 resume 保持原语义。历史设计见 [design/19](19-r2b-readonly-intent-routing.md)。

## 引用

- B02§2/B04/AF§4–§7、B06§8 仅作机制参考，不复制外部产物。
- [API](../api/conversations/conversations_routes.md)、[存储](../schema/conversation-and-runs-schema.md)、[仓颉历史基线](11-cangjie-runtime-spike.md)。

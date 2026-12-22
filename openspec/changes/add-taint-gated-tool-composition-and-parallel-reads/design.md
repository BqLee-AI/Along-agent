# 工具组合与批读的裁决点

## 1. 为什么要同时改接纳、执行和终结

基线中，`run/admission/allowlist.ts` 以登记非空排除公开搜索，直接读页替换整份名单；`runtime/model.ts`、`tools/invocations/reserve.ts` 和 `runtime/runtime-loop.ts` 又分别限制首个或唯一工具。只改目录既不能解开预约和恢复限制，也不能防止旧提议越权。`execution/result/goal-result.ts` 更在任一行不是研究工具时跳过研究校验。改为冻结候选能力、按已接触来源逐步收窄、按实际调用分别验收。

多调用也不是把循环改成 `Promise.all`：单个 `nextPermit`、按 completed 数分配下一槽、单调用快照和逐单元投影都依赖串行。只把**预约**做成原子批，保留每个调用自己的身份和接受事务；不引入批表、跨 IO 事务或第二条执行队列。

## 2. 网关统一解析策略与裁决权限

### 从冻结身份解析工具策略

网关按本 Run 冻结的精确身份解析策略。内置工具按 `ToolId` 查 `agent/tools/definitions.ts` 的 `Record<ToolId, ToolDefinition>`。动态工具只查本 Run 冻结的完整模型名映射，由宿主按绑定类型赋予策略。例如受管 MCP 必须唯一对应本人的服务 ID、远端原名、目录修订和输入 Schema；当前服务授权只能收窄，不能换成最新目录的同名工具。前缀仅能路由，不能反解身份或授予权限。未知、冲突、缺映射或缺策略一律拒绝，不入目录、不预约、不派发；恢复及终结也不能忽略无法解析的账目。

每项策略显式声明以下字段，不从 `risk`、`executionKind`、远端标注或模型声明推断，也不为新增业务扩充 L3 特例：

- `policyClass` 描述影响类别，`parallelSafe` 单独决定是否允许独立并发。
- `producesTaint: ReadonlySet<RunTaint>` 表示本次观察贡献的来源。解析时取静态集合与可信绑定输入、原接受观察所带来源的并集。固定项可直接复用只读集合，回取按原调用身份继承，不用单值或特殊字符串表示继承。空集只表示不新增来源，不清除旧标签。E、P、R 分别表示 `external_untrusted`、`private_local`、`revocable_private`。
- `freeFormEgress: boolean` 表示这条执行路径能向外部发送自由参数。搜索、研究、外部 MCP 以及使用外部编码器的记忆检索均为真。隔离取词或锁定链接必须由宿主证明，不能相信模型声称参数安全。
- `createsPersistentCopy: boolean` 表示可能留下独立业务副本，包括写文件、冻结写入预览、建提醒、保存记忆和沙箱导出。按实际能力在派发前裁决，不能先落盘再遮蔽下载入口；受原权限保护的调用账本不算另存。
- `contextOnly: boolean` 只用于区分纯上下文加载与业务调用。加载本人冻结技能可为真；业务读取、出站、写入和产物交付均为假。该标记不豁免授权、计量、审计或来源归并。

下表列出首期内置工具的分类、并行资格与来源，所有列出的业务工具均非纯上下文加载。

| 类别                    | ToolId                                                                                                                                                        | parallelSafe | producesTaint                            |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------ | ---------------------------------------- |
| L0 本人只读             | `workspace_list`、`workspace_grep`、`workspace_read`、`list_tasks`、`get_task`、`list_followups`、`read_brief_cards`、`get_user_prefs`                        | 是           | P                                        |
| L0 来源回取             | `read_run_observation`、`read_memory_source`                                                                                                                  | 否           | 前者继承原来源，后者 P                   |
| L0 本人记忆检索         | `recall_memories`                                                                                                                                             | 否           | P；可外发 query 的编码路径另受出站门限制 |
| L1 受控公开读           | `browser_search_public_web`、`browser_research_public_web`、`browser_read_public_page`、`learn_docs_search`                                                   | 否           | E                                        |
| L2 本人受控写           | `workspace_create`、`workspace_replace`、`create_reminder`、`cancel_reminder`、`set_user_timezone`、`remember_memory`、`register_followup`、`cancel_followup` | 否           | P                                        |
| L3 冻结批准及应用       | `workspace_propose_replace`、`workspace_apply_replace`                                                                                                        | 否           | P                                        |
| L3 独立授权的私有连接器 | `feishu_docx_read`                                                                                                                                            | 否           | R                                        |
| L3 独占浏览器           | `browser_use`、`browser_download_public_csv`                                                                                                                  | 否           | E                                        |

`finish_goal` 不在业务矩阵。L3 不是一律新加按钮；飞书按既有来源资格，交互浏览器和固定 CSV 各自独占。L0 只描述业务目标，若记忆检索会把自由文本交给外部编码器，在 P/R 下只能走可证明不外发的路径，否则不提供、不派发。公开读即使 `read_only` 也可能另耗模型轮次、计费或改变可用来源，不混入本地批。

### 来源归并与 #395

`deriveRunTaint(client, context, states): Promise<ReadonlySet<RunTaint>>` 是可信边界，`RunTaint = 'external_untrusted' | 'private_local' | 'revocable_private'`。`client` 只读取本事务内已绑定的事实；集合并集是纯计算，不写库、不看时钟或模型声明。`context` 来自冻结 `agent_runs`，`states` 是同 owner、conversation、Run 的 `readRunInvocationStates` 全量结果，不限最新 attempt 或模型仍能看到的引用。

- `page_context` 起始即 E，本人提交的 `files` 和二进制附件接纳冻结即 E+P；飞书私有绑定保持专属收窄。工作区登记和工具可见不是已读事实。实际接受并可携带资料的观察按矩阵累加，含空结果及可见的操作错误；不能仅凭 `reserved` 声称已读。失败不解除既有标签，未决、拒绝、unknown 仍走原阻断。回取、压缩、暂停、批准、切换 attempt 均不减集合。
- #395 在 `run/admit-message.ts` 按请求选择冻结范围。工具型请求只取本人确认的 `work_preference`，不扩大召回；旧 `account_memory_run_context.refs` 缺 `disclosureScope` 按 `private_readonly`。`readAccountMemoryForRun` 提供模型投影，`assertAccountMemoryScopeForRun` 锁内返回范围或 `null`，**均不直接返回是否含 office**。`null` 表示没有冻结记忆，不是复验失败。
- memory 公共入口在原复验中提供最小只读投影 `{ disclosureScope, hasOfficeEvidence } | null`。核验冻结主项（含近期背景）及目录引用的原修订、绑定 epoch、披露范围和来源证据，不从过滤后的正文或是否发起远端请求推断来源。保留目录本地证据要求、事务外远端核验及交接前锁内复验，agent 不直读 memory 私表。无法核实来源或任一复验失败即拒绝，不得返回 `null` 继续。
- 冻结记忆按以下规则归并，不清除其他来源已产生的标签。实际读取工作区、任务、`get_user_prefs` 或私有记忆，仍按工具矩阵独立加 P。
  - 仅含经完整复验、本人确认的纯本地 `work_preference`：不新增 P/R，不因此禁用已获准的公开搜索、研究或外部 MCP。偏好仅供回复风格参考，不得作为搜索词、MCP 参数或业务授权来源。
  - 纯本地 `private_readonly`（含缺级别的旧记录）：加 P。
  - 任一共享记忆含 `office` 证据：加 R，即使另有本地依据也不得降级。

**来源与披露是两个独立维度。** 同一裁决复用一次 memory 复验投影，除 `deriveRunTaint` 的集合外，还须将原始 `disclosureScope` 和 `hasOfficeEvidence` 交给策略判断。P 可能只来自文件，不能反推读过私人记忆；无 P/R 也不能区分未注入和已注入工作偏好。模型交接、预约、执行、接受及恢复均核对原绑定和披露范围；范围降级或原投影消失即使集合没变也拒绝。保留飞书与账号记忆独立接纳、历史和未交付 SSE 的来源遮蔽。

按 [design/27 §4.2](../../../docs/design/27-memory-layer-unification.md#42-工具型任务使用长期记忆的安全边界)，仅有纯本地 `private_readonly` 账号记忆时，允许在本人明确委托且目标合格时派生写入本人受管工作区、创建本人提醒，不允许其他持久副本。回执须告知删除原记忆不会自动回撤文件或取消提醒。不开放公开搜索、研究、外部 MCP、自由参数外发或外部通道；提醒也不得把私人内容投递到外部。没有明确委托不得写。混入 E 仍受覆盖批准约束，混入 R 则两项写入均禁止。

### 能力交集与跨线接口

接纳保留 Bot、后端、原消息、入口和冻结授权；去掉仅因已登记工作区拒绝搜索的条件，读页按资格追加。扩展最后仍取 `EXTENSION_MINIMAL_TOOL_ALLOWLIST` 交集，零隐式工作区；附页只扩展合格只读协作，提醒仍须原文明确肯定。飞书私有读取 Run 不借例外新增 Learn 或浏览器权限。模型计量/发送、预约及实际执行（含出站许可）用同一策略复验，新增动作取冻结与当前权限交集再减去**所有**适用禁止项；拒绝先于效果或出站。重放不发起新动作，仍验披露资格。

- P 或 R：拒绝所有 `freeFormEgress` 路径。已获资格的 `learn_docs_search({})` 只从原用户指令隔离取词；`browser_read_public_page` 只能精确使用本轮原指令 HTTPS URL，不接受正文链接、拼参或附件内容。登记摘要不是检索词来源，不得把标签、路径或工具观察拼入查询。`page_context` 与附件保留自由搜索入口排除，不能因 E 本身不禁止公开补查而开放。
- E：不向模型提供静默 `workspace_replace`，直调拒绝，不偷偷改写调用；改走同 Run 全文基线、`workspace_propose_replace`、真实按钮、显式恢复唯一 `workspace_apply_replace` 和新读。拒绝取消提醒、取消复查、改时区、记忆写和登记复查；仍可在本人明确委托下独占不覆盖创建、按真实时间规则建提醒。
- R：禁止任何持久化业务写入及 `createsPersistentCopy` 路径，避免批准预览本身固化撤权资料；不得经提醒、复查或外部投递复制。E 的例外不能覆盖 R。拒绝/撤权后不凭历史或按钮恢复资格。
- #398 的动态 MCP 是自由参数外发读，不继承 Learn 例外；私有、飞书、附件或附页排除，结果加 E。#399 本人附件切片保留 E+P；沙箱输出继承全部已核验输入的来源再加 E，禁止并行，导出属于持久副本。#400 外部邮件、文档、日历加 E，可撤权来源同时加 R；外写须先满足来源与披露限制，再按独立合同形成待核对提案，未经本人核对 `seen_content` 与 `presentation_hash` 不派发。未注册工具不因本设计取得执行或并行资格。

## 3. 结果以同 Run 接受账为准

`validateResearchCompletion` 的退出条件为**不存在** `browser_research_public_web` 调用，而非存在其他工具。对 `completed` 按实际调用账触发，不靠模型挑选的引用触发；在通过归属、当前 Bot 授权和成功校验的 `receipt_refs` 内找证据。首次成功搜索按 `accepted_at, invocation_id` 固定用途。仅纯链接发现可用 `find_sources` 的非空来源；复合研究或默认核实必须引用同 Run `action=read` 且至少一项 `page.text` 非空的研究回执。普通搜索不伪造研究回执。恢复按研究子序列重建候选和用途，不能因夹入其他观察跳过或报互斥冲突。

`RuntimeResearch.missingEvidence` 与服务端一致；缺证据在预算与资格仍允许时先补查，否则只能如实 partial/blocked，不绕过结果纠正或硬拒绝。先取正文再读私有材料；一旦 P/R 生效，缺证据不恢复出站权。文件写后独立新全文、提醒实际创建及研究正文分别核对，不互相替代。

`RuntimeResearch` 与 `validateResearchCompletion` 按同一冻结身份和策略判断“复合”：本 Run 调用账中研究之外还有其他业务工具即为复合。排除控制出口 `finish_goal` 和明确标为 `contextOnly` 的纯加载；仅加载 `load_skill` 不改变 `find_sources`，也不能充当来源回执。普通只读和外部 MCP 仍算业务调用。核实目的不能因加载上下文降级。该检查只证明 Run 级最低证据，不证明每项自然语言结论；来源集合也不是任意文本的语义脱敏器。

## 4. 从提议到安全点

1. 对最终 `permittedTools` 按不同工具名计数。至少两个 `parallelSafe` 才在 SDK 请求设 `parallel_tool_calls: true`；`measureSdkContext` 与 `doStream` 用同一序列化选项，目录变化重新计量。单调用沿原路径。原始 `HarnessModelReplySchema` 保留最多 64 项以识别超批；业务批限 `MAX_PARALLEL_READ_CALLS = 6`。多调用必须在允许并行的该步内，ID 唯一、参数各自完整合法、彼此独立、全部在有效目录且可并行、无控制或写入，已有引用加批长不超过 64。非法提议整批零预约、零执行，原余额内反馈纠正；额度耗尽或输入截断不执行。
2. `session.operations.reserveToolBatch` 接收有序 `{call_key, tool_id, args}[]`，成功返回同序 `{invocation_ids: string[]}`，暂停返回 `{pause_requested: true}`。会话对照最新完整提议核对批长、顺序、工具和参数，整批只消费一个 `nextPermit`。网关 `reserveToolBatch(pool, ctx, inputs, {deferOnPause:true})` 取有序 `{callKey, toolId, args}[]`，返回 `{invocationIds: string[]} | {pauseRequested: true}`，共享单项事务内预约逻辑，而非循环提交单项 API。按 attempt、Run、原序 invocation 加锁；锁内复查资格、阻断、污点、暂停、全部参数及余量。无未决前批时 `n = 已接受连续槽数 + 1`，校验 `harness/n` 至 `harness/(n+k-1)`，逐项绑定摘要与执行分类，一次提交。原批精确重放取原 ID，不分新槽；部分重叠、异参或错序冲突全回滚。
3. 暂停先提交则不占槽，保留已计费的完整 `pending_model`；继续复验后使用同一提议，不再请求模型。预约先提交则批内不暂停、不写半批快照。提交后在预约事务外并发 `invokeTool`，上限六，共享 `sessionSignal`，每项独立核验与接受；不持 Run 锁等 IO，也不承诺多源同一时刻快照。停止先提交撤销资格再中断全部 IO；在途撤权、迟到结果不得接受或披露。已提交事实不撤销。异常也等待全部 settle、收回资源，不以最先完成者推进循环。
4. 正常收齐后按原下标合入 `toolRefs`、观察及上下文，`next_call_no` 增 k；一轮只计一次模型 iteration，逐项审计。真实失败仍按原分类处理，不能伪造成功；缺失回执、未决或终止时不拼半批、不重派。排序不依赖同事务时间戳、UUID、完成顺序或槽号字符串字典序。

## 5. v4 表示、上线与回退

`HarnessModelMessageSchema` 的函数消息允许 1–6 项，`native_state.pending_model.tool_calls` 允许 0–6 项，`latestModelMessage` 与快照复验同步；拒绝的超批不入快照。保留 `units.length === tool_refs.length` 及逐下标相同的观察 ID。首单元放一次原 assistant 和首条 tool，后续各放一条对应 tool；用原 `tool_calls` 数及 ID 校验连续组，无新必填字段。新观察必须有实际呈现机会。`projectOldest()` 对最老可投影且整批已见的组先准备全部数据视图，再整体替换：可回取的正文保留原版本和来源，失败及不可省略事实保留全量，任何成员都不留函数半边。保护集本身放不下则明确容量失败。恢复和再次投影不重跑来源。

无迁移。先交付策略与混合证据，再部署兼容读取和批执行；写多调用 v4 前所有可恢复该 Run 的进程必须能读。旧单调用 v4 原样可读，旧冻结名单不扩权。回退先停新批、保留兼容读取与污点门，待含批等待点安全收尾再退旧写者；不把多调用快照交给仅懂单调用的旧进程，不改历史账。验收与归档条件见[任务](tasks.md)。

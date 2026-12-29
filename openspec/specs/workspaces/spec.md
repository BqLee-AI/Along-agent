# workspaces Specification

## Purpose

规定本人受管工作区的有限文件授权、真实 MCP 检索与全文基线、冻结文档批准、唯一文件替换及独立回读合同。批准只授权，不等于保存；冲突与未知效果保留各自事实，不以受控模型或当前文件相同代替真实任务交付证明。

## Requirements

### Requirement: 可信工作区选择与有限文件授权

系统 SHALL 由服务端登记并统一以 `workspace_ids` / `workspaceGrants[]` 集合冻结本人资源资格，不再接受消息入站上的已退役单数 `workspace_id` 或保留 `frozen_context.workspaceGrant` 单工作区双轨。省略 `workspace_ids` 时的默认冻结集合 SHALL 严格取当前身份、Bot 授权、本人有效登记与原目标授权的交集：澄清接续不扩大原授权范围，一次性复查仅保留原登记与精确路径，显式传入 `workspace_ids` 仅允许收窄该集合。工具目标按操作性质绑定：`workspace_list`、`workspace_grep`、`workspace_read`、`workspace_create` 显式传入 `workspace_id`；`workspace_replace` 与 `workspace_propose_replace` 经同 Run 完整读取 `read_invocation_id` 解析目标工作区；`workspace_apply_replace` 经精确冻结批准 `approval_id` 解析目标工作区。不因缺少手动“资料模式”阻断合法委托，不接受模型自报 root/owner。见 `docs/design/20-goal-scoped-delegation.md` §7。

#### Scenario: 自主选择、入口交集收窄与单数入站拒绝（D1/D8）

- **WHEN** 普通委托请求省略 `workspace_ids` 或显式传入 `workspace_ids` 子集，或调用方提交已退役的单数 `workspace_id`
- **THEN** 普通委托按有效交集检索与执行（真正多义时只问位置缺口且不默选首项）；单数 `workspace_id` 被直接以 `400 VALIDATION_ERROR` 拒绝

#### Scenario: 越界与链接（D1/D6/D8）

- **WHEN** 请求登记外路径/owner，或 symlink/硬链接/目录身份替换破坏边界
- **THEN** 拒绝读取/写入，不披露范围外字节，不因前缀相同或确认按钮放行

#### Scenario: 登记变化与容量（D8/D9/D10）

- **WHEN** 登记撤销、digest 或 root 变化、新登记加入，或集合不能在预算内完整表达
- **THEN** 原 Run 不静默扩权，新动作重验当前资格；超界明确限制不悄悄截成权限事实，原接受事实按历史资格读取

#### Scenario: 重叠登记（D1/D8）

- **WHEN** 不同登记指向同 root 或祖先/后代
- **THEN** 冲突登记不启用，不借两个 workspace 锁覆盖同一目标；无工作区业务仍可用

### Requirement: 真实有限检索及可恢复读取观察

TS 工具 SHALL 对授权文件实际列目录、搜索和全文读取，提供版本与明确失败；仓颉把观察纳入下一轮选择，不用固定 TS 调用序列或隐藏 Agent 替代。工具与错误合同见 design/14 §4、§7。

#### Scenario: 资料位置或读取失败变化（D8）

- **WHEN** 授权资料的位置/可读性改变，第一次读取失败或搜索仅取得部分结果
- **THEN** native 后续模型请求包含真实位置/失败观察，并允许由模型选择不同检索/查证；不把失败说成空结果或继续使用编造内容

#### Scenario: 搜索与全文版本（D8）

- **WHEN** 同一文件在两个新逻辑读取之间改变，或试图用搜索片段代替修改全文基线
- **THEN** 新读取反映实际字节版本；原 invocation 重放保持原快照，非全文/不属本 Run 的引用不能作为写入基线

#### Scenario: 有界结果（D8/D10）

- **WHEN** 文件、搜索或预览无法满足现有传输/接受结果安全边界
- **THEN** 系统明确报告超界，不静默截断、不把部分结果当穷尽，也不对未完整核验内容执行替换

### Requirement: 文档批准绑定精确基线与完整目标

文档修改 SHALL 绑定本 Run 真实完整读取、精确基线及完整目标。`delegation/1` 正常编辑、明确整篇重写与输出目录有限创建直接绑定 invocation 执行，不创建虚假批准；真实新增影响使用统一的 `workspace_propose_replace`（`{ read_invocation_id, change: { kind: 'literal', old_text, new_text } | { kind: 'full', new_content } }`）提出冻结预览并允许一次精确授权并继续或显式同 Run 恢复，决议自身零文件写入，单次调用上下文仍保留解析出的唯一目标授权证据。已退役的旧版顶层 `{ read_invocation_id, old_text, new_text }` 提议参数格式不再接受。见 `docs/design/20-goal-scoped-delegation.md` §3、§7。

#### Scenario: 正常精确修改或明确重写（D2/D6/D8）

- **WHEN** `delegation/1` Run 收到登记内明确编辑/整篇重写且对象与影响唯一
- **THEN** 编译并绑定全文基线和确切目标直接执行，不逐文件批准；局部编辑保留无关字节，全文重写只改变获委托内容

#### Scenario: 新增影响精确预览、批准恢复与非法引用拒绝（D6/D8/D10）

- **WHEN** 动作引入未获委托的新增影响而提出精确替换批准，或提交旧顶层 `old_text`/`new_text` 形态、非全文基线、不属本 Run 引用、无匹配/多匹配或预览 hash 不符
- **THEN** 合法批准仅授完整冻结的精确动作，决议本身零文件写入，拒绝在原拒绝事务内直接终结 Run（零新 attempt、零文件写入，后续恢复返回 `409`），unknown/迟到失效不推进；旧顶层参数形态、非法引用或 hash 不符一律拒绝且零写入

### Requirement: 版本冲突与无关内容保留

实际编辑 SHALL 验证当前基线版本并只写冻结目标字节；冲突需真实零写证据，不能以 unknown/未尝试替代。`delegation/1` 内已确定零写冲突可在原目标内重新读取、重算并绑定新调用，不沿旧精确许可写新版本；新增影响批准后的版本冲突须返回明确冲突且零替换，重新读取后的不同目标须重新批准。见 `docs/design/20-goal-scoped-delegation.md` §7。

#### Scenario: 可信零写冲突自主修正与精确回读（D2/D6/D8/D10）

- **WHEN** 直接编辑因当前版本变化返回零写 conflict，或在合法版本完成写入
- **THEN** 零写冲突可在原目标内新读并绑定新调用修正，原冲突事实保留；成功写入字节等于冻结目标且无关内容与换行不变，须经后续真实独立新读取核验

#### Scenario: 批准后内容变化与未知/拒绝阻断（D8/D9/D10）

- **WHEN** 文档批准后目标文件版本发生变化，或原动作处于 unknown/未尝试/被拒状态
- **THEN** `workspace_apply_replace` 返回明确冲突且零替换，不同目标须重新批准；unknown 或被拒动作绝不借冲突修正绕过或报告完成

### Requirement: 非事务写入唯一许可与诚实未知

文件效果 SHALL 复用稳定invocation、动作前持久unknown与一次许可；直接写入绑定精确目标/版本，批准路径同批准只绑定一个apply。仅明确取得许可提交回答的当前执行栈执行。见 [design/20 §7](../../../docs/design/20-goal-scoped-delegation.md#7-工作区资格有限创建与精确写入) 及tool-gateway未知合同。

#### Scenario: 重交与许可丢回答（A3/D3/D8）

- WHEN 原调用重交、同批准换新apply、许可已提交但执行栈未确认或进程终止
- THEN 原引用只重放结果/unknown，新重复apply拒绝；即使实际可能零写也不盲执行，不换slot绕过

#### Scenario: 已写但接受结果丢失（A3/D8/D10）

- WHEN 文件可能已改变而没有绑定的已接受成功，当前内容恰好等于目标
- THEN 保持unknown，不重写、不补造原调用成功；可报告当前内容事实但不等于原动作verified

#### Scenario: 确定写前失败（D8）

- WHEN 可信执行器证明写前冲突或失败
- THEN 接受明确零效果观察，实际字节不变；原调用重交不重新执行，正常冲突修正仍需新的完整绑定

以下保留原合同场景：逐项批准及旧预检属于 legacy，其他安全约束适用新旧 profile；新授权按 design/20 执行。

#### Scenario: 批准换新调用或重复提交（D6/D8）

- **WHEN** 原 apply 重交，或同批准试图取得另一个 invocation
- **THEN** 原引用仅重放接受结果/unknown，新引用被拒绝，不产生第二次文件替换

#### Scenario: 写入后接受结果丢失（D8/D10）

- **WHEN** 替换可能已发生但绑定结果未被接受，重启/重交时当前内容恰等于目标
- **THEN** 原调用仍未知且不重写；相同 hash 只可证明当前产物，不制造该调用执行过的回执或成功终态

#### Scenario: 确定写前未生效（D8）

- **WHEN** 可信执行器在写前证实冲突或未生效失败
- **THEN** 接受对应明确观察/失败，实际字节不变；重交不会重新执行该逻辑动作

### Requirement: 实际 TS MCP 消费与正式文档结果

系统 SHALL 经正式 TS MCP Client/Server 消费真实文件工具结果，并经现有 Web/native/TS 链完成真实文档产物；受控模型合同不等于真实模型验收。选择及证明边界见 design/14 §8–§11。

#### Scenario: 真正 MCP 文件读取（D8）

- **WHEN** native 在现有 Web 任务中选择文件读取工具
- **THEN** 实际 SDK Client 经协议调用 TS Server 并把真实文件结果交给 native；省略调用/结果纳入会使同消费者验收失败，不以 echo/mock/工具列表代替

#### Scenario: 真实模型与独立回读（D8/D10）

- **WHEN** 获授权的真实模型完成有冲突的项目资料整理及已批准简报更新
- **THEN** 仓颉依据实际证据选择查证/修改，并以新的真实读取核对保存内容；只有原绑定写入和相符回读都被接受，才可报告任务成功

### Requirement: 历史上下文片段不替代完整基线与新回读

系统 SHALL 区分 context_slice、原完整 workspace_read 和 apply 后新的全文读取；投影/回取不能改变精确批准、唯一 apply、零写 conflict 或 unknown 效果规则。见 `docs/design/18-r2a-harness-context.md` §4、§7–§9 与 `docs/design/14-r1-document-task-loop.md` §4–§7。

#### Scenario: 旧片段帮助精确修改（D6/D8）

- **WHEN** 模型从旧观察回取 old_text 后提出精确替换
- **THEN** 提案仍须引用同 Run 原完整 read，TS 核对完整基线/唯一匹配/当前版本，context_slice 引用不能作全文基线；完整目标和无关原字节不由投影改写

#### Scenario: apply 后回取旧事实（D8/D10）

- **WHEN** apply 已接受后模型仅回取旧读或旧片段并声称完成
- **THEN** 不满足 verified/done，必须 apply 后新创建且接受的真实 workspace_read 核对产物；批准本身仍零写且不算效果

#### Scenario: 大资料真实任务与错误事实（D6/D8/D10）

- **WHEN** 正式模型处理至少六份大资料、冲突日期与一次读取失败，发生投影/原来源回取后批准继续
- **THEN** 原 Run 以真实证据查证并唯一写入/新回读，保留冲突与失败的区别；unknown 不重写、不转成功，小任务不因新增机制无谓增加模型调用

### Requirement: 有限输出目录内真实创建

系统 SHALL 仅在冻结登记输出目录内创建普通文件，沿 [design/20 §7](../../../docs/design/20-goal-scoped-delegation.md#7-工作区资格有限创建与精确写入) 提供真实原子no-replace发布、目录/链接资格及一次许可；不开放任意mkdir/move/delete或覆盖降级。

#### Scenario: 创建产物与新回读（D6/D8/D10）

- WHEN 用户委托生成并保存简报且输出目录/对象明确
- THEN 模型可自主生成创建，不逐动作批准；真实文件写入接受后独立新全文read相符才verified，产物不是briefs/cards新表

#### Scenario: 撞名不覆盖（D3/D8）

- WHEN 创建目标已存在或并发其他创建抢先
- THEN 零覆盖；未固定文件名可选不覆盖别名并报告，固定名涉及未授权无关内容才问新增影响，明确授权覆盖也不能伪装成no-replace创建

#### Scenario: 别名恢复的事实与语义边界（D8/D10）

- WHEN 模型将真实零写撞名和后续改名创建作为同一自然语言目标的恢复提交
- THEN 服务端核验原始用户消息来源、同 Run 冻结工作区和目录、零写冲突、后续创建及独立新全文回读；不按相同内容自动推断替代，不消除 unknown，原冲突仍如实保留
- AND 固定名称的独立目标不因相同内容自动合并；是否允许改名由模型理解，引用及内容不能独立证明语义正确

#### Scenario: 发布前提不满足（D1/D8/D10）

- WHEN 目标在登记外、目录/链接身份不符或文件系统不支持真实排他发布
- THEN 不写范围外/已有内容并准确报不可用，不以普通覆盖rename充当创建；不宣称PG锁是OS级沙箱

### Requirement: 资料草稿选择随当前授权和有效登记失效

Web SHALL 清空不再属于当前 Bot 授权或已确认不在有效登记中的草稿资料选择。查询失败或未完成 SHALL NOT 被视为登记撤销；选择失效后 SHALL 由用户重新选择，且不影响待确认原发送。

#### Scenario: 撤下单个授权后重新授权（D8）

- **WHEN** 已选择 A 的草稿仍在，Bot 授权由 A、B 缩减为 B 后又重新允许 A
- **THEN** A 的旧选择已清空，必须重新选择才可提交

#### Scenario: 登记读取失败与真实缺失（D8）

- **WHEN** 读取有效登记失败、之后成功且仍包含已选择的 A，或成功确认登记已无 A
- **THEN** 前者恢复后仍保留 A，后者清空 A，登记恢复也不自动选择 A

### Requirement: 统一刷新原会话的文档批准决议和恢复资格

会话 SHALL 使用按会话、运行和批准标识核验的当前文档详情展示卡片决议和等待面板，不让旧响应覆盖新状态。授权、写入或回读证据以及原运行的恢复资格是独立事实；读取状态不执行文件动作。

#### Scenario: D6/D10 跨标签页授权后刷新原会话

- **WHEN** 用户在独立标签页批准冻结预览，然后在原会话读取一次最新状态
- **THEN** 卡片显示「已授权」且移除「授权并继续」，面板根据原等待点的最新资格允许明确继续；仍未执行文件写入或回读

#### Scenario: D6/D10 已授权但不可恢复

- **WHEN** 已知原等待点的文档批准已获授权，但运行当前不可恢复
- **THEN** 面板显示「已授权，当前无法继续执行」而非「等待确认后继续」，不根据批准回执推导文件已保存或恢复资格

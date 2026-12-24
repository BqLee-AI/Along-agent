# tool-gateway Specification

## Purpose

定义TS工具网关的稳定调用身份、本地批准/接受结果原子性、当前权限与冻结结果重放，以及非事务未知效果的一次许可/只读核对边界；保留按钮确认、确定性时间、只追加账、取消与真实回执保证，不将本地去重扩大为通用external exactly-once或仓颉Harness验收。

## Requirements

### Requirement: 稳定逻辑调用身份与内容绑定

TS工具网关 SHALL 在副作用前持久预约逻辑调用引用；身份不由参数摘要、追踪请求或执行attempt代替。同引用的绑定内容不可改变，新引用允许同参数新动作。具体接口、数据所有权与迁移见docs/design/04 §3、§7和docs/schema/conversation-and-runs-schema.md。

#### Scenario: I2 同slot或同引用重交

- **WHEN** 同一Run同slot的预约回答丢失后重取，或调用在同Run有效attempt中顺序／并发重交
- **THEN** 系统定位原逻辑引用，不因新request或attempt新建动作；已有接受结果被重放，未提交本地事务按原引用处理

#### Scenario: I3 同参数合法新调用

- **WHEN** 本人同Run以新slot取得新引用并提交相同工具和参数
- **THEN** 系统按新调用处理，不因args_hash相同吞掉动作或审计；原取消提议复用pending批准的业务规则仍可适用

#### Scenario: I2 内容替换或运行关联不符

- **WHEN** 同slot／引用改tool或参数，或尝试跨owner／Run借用引用、提交不属于Run的attempt
- **THEN** 系统拒绝冲突或错误关联，不返回他人接受结果、不执行工具、不更改原绑定

### Requirement: 本地批准与接受结果原子提交

网关 SHALL 将本地领域效果、首次接受结果和审计在同一事务提交：`delegation/1` 直接设置偏好、创建/取消提醒、登记/取消复查与新增影响文档批准均通过所属模块公共事务与接受结果/审计同事务提交，任一步失败全回滚。已退役的 `propose_task` 与 `request_cancel_task` 工具不再注册于工具网关，不再经工具调用生成旧提醒批准；既有 `/api/v1/approvals/*` 按钮确认/修改/拒绝接口保持原单事务边界不变。见 `docs/design/20-goal-scoped-delegation.md` §6。

#### Scenario: 直接创建与文档批准的原子性（A1/A2/D4/D8）

- **WHEN** `create_reminder`（task/created/outbox）、`cancel_reminder`、`set_user_timezone` 或 `workspace_propose_replace`（文档批准写入）的任一步、接受结果或审计持久化失败
- **THEN** 整个本地事务回滚，无脱节任务/事件/命令/批准/接受结果；预约保留供同稳定引用恢复

#### Scenario: 本地执行错误已证实回滚（A2/D4/D8）

- **WHEN** 本地工具抛错且业务效果已在事务内回滚，结果和失败审计能够正常持久化
- **THEN** 系统接受脱敏失败并关联原调用，重交不再执行业务；若连结果/审计也不能提交，则不宣称已有持久失败

#### Scenario: 提交回答丢失（A2/D3/D8）

- **WHEN** 本地事务 COMMIT 回答丢失，调用方用同引用通过新连接重交
- **THEN** 以数据库事实判定：已接受则回原结果，未提交则无该事务副作用；不另造引用或第二份效果，同键异参仍冲突

### Requirement: 分类结果与冻结快照重放

网关 SHALL 持久关联成功、批准等待、拒绝、澄清、类型化错误与明确失败，并区分已接受的操作未完成观察；已接受结果不能被重交覆写。任务/文档批准按各自冻结材料恢复，只读工具回接受时安全快照；原始秘密不得落账。见 `docs/design/06-approvals-confirmation-gate.md` §10、`docs/design/09-agent-runtime-and-checkpoint.md` §5–§6 和 `docs/design/14-r1-document-task-loop.md` §4–§5、§7。

#### Scenario: I4 批准终态后的调用重放

- **WHEN** 已接受调用的批准后来被确认、拒绝、过期或替代，再提交原调用
- **THEN** 仍关联原批准及其种类的冻结材料，任务批准保留原 hash、展示版本和有效期，文档批准保留原版本/确切目标；不重建、不重新归一、不消费，当前状态另读

#### Scenario: I4 只读源变化或时间规则不可用

- **WHEN** 接受结果后任务／偏好等源发生变化，或当前时间规则不可用，再重交同引用
- **THEN** 系统回原接受快照或类型化结果，不重新查询／归一伪装成重放；新引用才可获得新结果

#### Scenario: I4 拒绝与错误重交

- **WHEN** 已接受denied、clarification、time_error或failed的调用被再次提交
- **THEN** 回原分类和安全结构，保持调用／Run／首次接受关联；不因权限后来扩大或时间变化重新执行

### Requirement: 当前访问资格与提交审计

系统 SHALL 在返回结果或执行前验证真实 owner、conversation、Run、attempt 关联，并在未接受执行时与 Run 取消/终结串行裁决；重放历史事实不恢复执行资格。当前权限变化不覆写原接受结果。调用提交通过只追加审计关联正确引用和请求，不按参数摘要丢审计。历史库中的旧审计行与已退役 `SSE v1` checkpoint 保持原样不可变，对外事件补读仅投影 `SSE v2` 事件。见 design/04 §3、design/09 §1、§5–§6。

#### Scenario: I4 权限撤销再恢复

- **WHEN** 已成功接受调用后当前权限被撤销，随后又恢复
- **THEN** 撤销期间拒绝访问原结果且不执行；恢复后仍读取原接受结果，各次提交审计不篡改历史接受事实

#### Scenario: I5 效果证据返回时权限已撤销

- **WHEN** 获一次许可的执行栈取得绑定正确的效果证据，但接受结果前当前访问权限被撤销
- **THEN** 系统仍原子保存已知效果事实与接受审计，响应拒绝且不披露结果；权限恢复后即使没有核对能力也能重放原结果，不再执行效果

#### Scenario: I4 取消先提交

- **WHEN** Run 取消或失去执行资格先提交，此后提交尚未执行的预约
- **THEN** 不执行新的工具副作用；已发生的效果不伪称撤销，也不借重放推进 Run

#### Scenario: I4 审计只追加与退役 v1 事件隔离

- **WHEN** 新调用接受/重放/拒绝，或读取含历史审计行与已退役 `v1` 事件的会话
- **THEN** 新提交关联正确调用/Run/attempt/request，旧审计行不伪回填、仍禁 UPDATE/DELETE；历史 `v1` 事件行保持原样不可变且不进入 `v2` 对外事件解码，不影响同会话 `v2` 事件分页补读

### Requirement: 非事务效果未知不盲重发

共同调用协调边界 SHALL 将一次非事务执行资格在动作前持久提交，只有取得该次资格且确认提交的当前执行栈能够调用动作。文档批准只绑定一个 apply 调用；未知只能核对或保持未知，不能因新 slot 再写、凭次数/当前相同内容转成功或宣称外部 exactly-once。见 `docs/design/04-five-seams-contract.md` §3 和 `docs/design/14-r1-document-task-loop.md` §5.3–§6。

#### Scenario: I5 许可后动作前进程终止

- **WHEN** 一次资格已提交，但进程在真实非事务动作前终止，再重启重交
- **THEN** 即使实际效果计数为零也保持未知，不补执行，不假报成功

#### Scenario: I5 效果已发生但接受结果前终止

- **WHEN** 真实非事务副作用已持久产生，进程在接受结果提交前终止，随后顺序或并发重交
- **THEN** 真实效果累计不再增加，回未知；可查询时只读核对同调用／内容绑定的证据，确证才接受结果，无查询或查不到继续未知

#### Scenario: I5 明确未生效失败与已接受成功

- **WHEN** 可信动作证明写前失败，或成功结果已被接受后再次提交
- **THEN** 前者为明确失败且零外部写，后者回原成功且真实效果仍一次；两者都不因重交重新发动作

#### Scenario: R1 同批准换新调用（D8）

- **WHEN** 原文档 apply 重交或试图借同批准预约另一个逻辑调用
- **THEN** 原调用只重放接受结果/未知，新调用被拒绝，不发生第二次替换

### Requirement: 实际使用路径与既有安全保证保持

实现 SHALL 经真实身份、HTTP、同进程 Harness、PostgreSQL 和受管文件边界证明所属事实及结果，统一在 `delegation/1` + `harness/v8` 工具目录与 `workspaceGrants[]` 下执行，不再保留绕网关的旧签名或已退役工具别名（`propose_task`、`request_cancel_task`）。工具目录与网关处理器 SHALL 共用同一能力判定（例如仅同时具备 `get_task` 与 `cancel_reminder` 才暴露并接受 `list_tasks` 的分页参数）。见 `docs/design/20-goal-scoped-delegation.md` §6、§9–§10。

#### Scenario: 统一委托消费者、受限工具目录与文档批准恢复（D1/D8/D10）

- **WHEN** 正式 `delegation/1` 消费者执行直接提醒创建/取消、受限 `list_tasks` 只读 Bot 查询、偏好设置、工作区直接编辑或新增影响文档批准挂起与恢复
- **THEN** 全部沿同一领域不变量与 ToolGateway 持久预约/接受结果/只追加审计合同执行，模型可见工具参数与网关实际校验一致，不扩大冻结权限

#### Scenario: 重放与 GET 只读（D6/D8）

- **WHEN** 同入站键重放或 GET 补读 `SSE v2` 事件
- **THEN** 保留原 running 冲突/已存重放规则，零新调用/attempt/批准/业务效果；重连不补发 POST

#### Scenario: 正式效果与传输失败（D4/D8/D10）

- **WHEN** 实际 TS MCP/文件和 PostgreSQL 参与执行后结果已接受但流或 checkpoint 失败
- **THEN** 保留原事实且不重做，缺失真实效果证据不能靠 HTTP 200、模型正文或历史报告补足

### Requirement: 事务外只读 MCP 与唯一接受结果

只读 MCP SHALL 在短事务资格检查后、事务外调用，再以短事务裁决首次接受的不可变快照，不占 Run 锁等待外部 IO，不借写效果 unknown 限制纯读。见 `docs/design/14-r1-document-task-loop.md` §4.3、§8。

#### Scenario: R1 读取未返回时取消（D8/D9）

- **WHEN** MCP Server 尚未返回且取消先提交
- **THEN** 取消不被等待 IO 的 Run 锁阻塞；连接被收回，迟到数据不推进运行或披露撤权内容

#### Scenario: R1 同引用并发读取（D6/D8）

- **WHEN** 首次接受前同引用读取取得不同源版本，随后再次重交
- **THEN** 只接受并返回首次接受的原快照，后续结果不覆盖；已有接受结果时不再次调用 MCP

### Requirement: 同 Run 原接受观察的受控回取

系统 SHALL 沿同一网关回取有界原接受事实；本Run来源与经 [design/20 §5](../../../docs/design/20-goal-scoped-delegation.md#5-澄清与接续复用可信跨-run-来源) 接纳的可信前序收据分开核验。扩充接续不开放任意跨Run读取；旧Run不新增回取权限，回取不重执行原操作。单位/分页继续 design/18 §6–§7。

#### Scenario: 原来源与新读取不同（D2/D8/D10）

- WHEN 当前文件已变化但请求回取已接受来源
- THEN 返回原版本/页/完整性，不调用MCP；context_slice不能作完整写基线或写后新回读

#### Scenario: 来源拒绝与接续（D1/D6/D8/D9）

- WHEN 来源属于他人、任意其他Run、未接受结果、旧attempt/撤权/取消，或为接纳时明确核验的前序事实
- THEN 前者拒绝不泄漏；后者仅按冻结引用用于未完成项，不回写原接受结果、不冒充新执行

#### Scenario: 新调用和不可递归（D8/D9）

- WHEN 模型分页回取、重放同引用或试图再切context_slice
- THEN 新读取计入原调用/上下文预算、重放原页，拒绝递归来源；不得生成免费调用链

以下保留原合同场景：逐项批准及旧预检属于 legacy，其他安全约束适用新旧 profile；新授权按 design/20 执行。

#### Scenario: 来源后续改变与分页（D8）

- **WHEN** 已接受只读结果的当前文件改变，模型按来源读取原正文或数组分页
- **THEN** 返回原接受版本、单位/范围/total/has_more 与确切内容；整结果遵守页字节门，UTF-8/Unicode 不损坏、数组稳定，不重调 MCP 或把当前文件当旧结果

#### Scenario: 来源资格拒绝（D1/D8/D9）

- **WHEN** 来源跨 owner/Run、未完成未接受、当前撤权、旧 attempt 或取消先提交
- **THEN** 拒绝且不披露存在性/内容，不返回空页伪成功，不新执行原操作；旧 Run 冻结 allowlist 不因升级自动扩权

#### Scenario: 新调用与不可递归来源（D8/D9）

- **WHEN** 模型请求回取、重放同引用或试图以 context_slice 再切片
- **THEN** 新动作按既有调用号/64 引用/预算审计接受，同引用重放原页；递归来源明确拒绝为不支持，不能生成免费重放链或绕网关读取

### Requirement: 投影保留失败与不可变来源

TS SHALL 从可信接受账生成投影元数据，不把省略字段伪装为空结果、完整搜索或新执行；来源损坏不能靠回读当前文件修复。见 `docs/design/18-r2a-harness-context.md` §4、§7–§8。

#### Scenario: 部分搜索和不同版本（D8/D10）

- **WHEN** 搜索含逐文件 failures，同路径多个接受版本被投影
- **THEN** 保留失败数量、不完整性和各来源身份，原 matches/failures 可回取，不称零匹配/穷尽，也不合并版本或冲突日期

#### Scenario: 超大元素与缺失来源（D8/D10）

- **WHEN** 单元素无法放入页，或可信已接受引用的底层结果损坏/缺失
- **THEN** 前者明确 range_too_large，不返回半元素或无进展下一页；后者协议失败，不以空结果、摘要或当前版本替代原事实

### Requirement: 能力资格与语义委托各有来源

网关 SHALL 按 [design/20 §2–§4、§7](../../../docs/design/20-goal-scoped-delegation.md) 使用单一工具目录及真实执行分类，核验身份/profile/当前attempt、停止、引用、资源/时间/版本/效果；不能将工具可见性或资料正文当本次授权，也不把确定性关联当语义证明。

#### Scenario: 正常自主执行（D6/D8）

- WHEN 委托内设置/提醒/文件动作的事实和资格完整
- THEN 不因risk、写操作或步骤数量生成逐项审批；模型选择顺序，TS只执行真实用例，不新增隐藏Agent或语义关键词分诊

#### Scenario: 欠缺与新影响（D6/D8/D10）

- WHEN 缺目标指代/时间/目的位置，或拟新增未授权影响
- THEN 只澄清实际缺口或请求该新增授权；跨owner/登记外/不存在能力硬拒绝，不用确认放行

#### Scenario: 多提醒补缺保留各自动作时间（A1/D8）

- WHEN 同一可信请求有两个不同的未来日期/时刻，实际缺时区并接纳前序缺口，用户只补时区后模型分别选择两项时间
- THEN 每次调用保留该动作选定且可核验的日期/时刻，只从可信补充填缺失事实；不得用整段多事项原文的首个时间覆盖其他动作。两个任务各有正确冻结时间、来源调用、created、outbox和接受回执，不要求完整重述或逐项批准；来源资格、原锚、午夜及fold规则仍生效

### Requirement: 既有调用幂等不冒充语义去重

系统 SHALL 按 [design/20 §6.2](../../../docs/design/20-goal-scoped-delegation.md#62-去重承诺的边界) 复用入站键、稳定调用与不可变接受结果；不新增模型item_key/effect_key/supersedes持久层，不按hash合并独立目标，不承诺语义exactly-once。

#### Scenario: 合法相同新动作（A2/D3/D8）

- WHEN 用户明确新发同样请求或要求两条相同提醒
- THEN 不因参数相同吞掉合法新动作；同一入站键/调用引用重放仍不能重复效果

#### Scenario: 未知与已完成接续（A3/D8/D9）

- WHEN 原效果unknown或用户补缺口时已有真实完成收据
- THEN unknown停止且不换slot/Run重发；接续只做未完成部分，语义误判为新动作的残余风险仍需真实模型评估

### Requirement: 固定公开 MCP 的模型查询工具

系统 SHALL 在合格新普通 Harness Run 中提供固定 `learn_docs_search({})`。主对话模型只选择检索。服务端 SHALL 使用本 Run 已绑定的同一模型，仅以固定说明和本轮接受的用户消息独立生成 query。历史、摘要、工作区、工具结果、模型主对话输出、私有上下文标识和任何工具定义均不得进入该次推理。服务端 SHALL 固定 endpoint 与唯一远程工具 microsoft_docs_search。

#### Scenario: 模型提供技术 query

- **WHEN** 合格 Run 选择搜索且独立推理从本轮消息生成有效公开查询
- **THEN** 经既有只读网关发送独立生成的 query，返回真实公开摘录、官方来源和实际派发的 query。

#### Scenario: 目的地与参数不能扩展

- **WHEN** 主对话工具参数非空、当前无执行资格、独立推理未返回有效 query 或本轮内容不足以形成公开查询
- **THEN** 本地返回有界结果，零 MCP 出站，对话继续。模型不得通过参数选择 endpoint 或远程工具。

### Requirement: 当前执行资格、取消与不可变重放

系统 SHALL 沿用原 invocation 参数哈希、Run/attempt/owner 绑定、事务外执行及首次不可变接受结果。每次真实 HTTP 派发和最终接受均复核当前执行资格与停止信号，不持数据库锁等待网络。不增加连接代次、专属状态或新的效果账。

#### Scenario: 取消或资格失效先于派发

- **WHEN** 原执行已取消、名单不含工具或 Run/attempt/owner 资格无效
- **THEN** 拒绝且零新出站，不恢复旧 Run 权限。

#### Scenario: 在途取消先于接受

- **WHEN** 网络查询在途，取消先于最终接受提交
- **THEN** 不接受迟到成功、不推进 Run，不把已经派发的请求说成零调用或已撤回。

#### Scenario: 相同 invocation 重放与改词

- **WHEN** 相同合格 invocation 已有接受结果，或相同调用键的 query 被改动
- **THEN** 合格重放仅返回原结果并记录审计，零上游；参数变更按既有绑定拒绝，不覆盖原结果或重新搜索。

### Requirement: 公开结果有界且可关联来源与失败

系统 SHALL 保留固定服务的发现、传输、条数、字段和总结果容量限制，仅返回 HTTPS learn.microsoft.com 官方来源的实际文本摘录与读取时间，不执行链接，不把远端内容当指令或授权。失败经原 invocation/Run 和审计关联；公开结果不套用飞书私有撤回/披露机制。

#### Scenario: 真实来源与空结果

- **WHEN** 搜索返回有效结果或空数组
- **THEN** 仅返回本次真实摘录和来源，明确不是全文、实时状态或穷尽搜索；空结果不证明资料不存在。

#### Scenario: 超时和服务失败

- **WHEN** 整体 deadline 超时或 HTTP/MCP 服务失败
- **THEN** 按原分类保留已接受的失败，检查点同时保存对应引用和观察。原模型可收到该观察并完成响应，无自动重试、旧结果兜底或假成功。

#### Scenario: 超界和不合约响应

- **WHEN** 工具清单/正文超界、需要分页、固定工具缺失，或返回非文本/非官方来源/不合约内容
- **THEN** 整体返回有界协议或容量失败，不静默截断、跟随链接或重定向扩大出站。

### Requirement: Bot 的当前范围约束后续工具动作

对归属 Bot 的 Run，ToolGateway SHALL 以原冻结范围、当前 Bot 范围及当前用户和资源资格的交集裁决尚未获执行许可的动作。含工具、资料或目标的权限不得仅凭旧审批、恢复快照或模型指令补足。已发生的效果和已接受回执 SHALL 如实保留；事务外在途或未知效果遵从既有合同。参见 [设计 §4](../../changes/archive/2026-11-26-add-personal-bots/design.md#4-当前资格与效果边界)。

#### Scenario: 旧审批不能覆盖撤权

- GIVEN 某 Bot 的 Run 已产生一条指向受管资料的待批准操作
- WHEN 用户缩小该 Bot 的范围后确认或继续该 Run
- THEN 在撤权前尚未取得执行许可的动作不能取得许可或产生写入，原预览及已接受结果保持可追溯

#### Scenario: 扩权不会改变已接纳 Run

- WHEN 用户给 Bot 增加工具或资料，而旧 Run 继续执行
- THEN 旧 Run 无法使用原冻结范围以外的能力，新的合法 Run 才可使用新增范围

#### Scenario: 撤权与执行并发

- WHEN 配置收窄与动作取得执行许可并发发生
- THEN 以两者持久提交顺序裁决；先提交的撤权阻止取得许可，已取得的许可按现有效果合同收尾，不把已发生或未知的效果说成未执行

#### Scenario: 撤权后不再向模型披露受限资料

- WHEN Run 在资料撤权后尝试通过已存观察、来源回读或恢复上下文把受限资料重新交给模型
- THEN 服务阻止该披露，既有历史仍按原有用户只读权限可查

### Requirement: 按当前用户委托下载一份公开任务 CSV

系统 SHALL 在部署启用且本人 Bot 具有独立下载权限时，按当前原始用户消息中肯定且明确的委托执行。委托包含完整公开 HTTPS 页面 URL、精确可见下载链接名称和公历截至日，三项参数及来源消息与 Run 冻结绑定。系统 SHALL 使用隔离 Chromium 实际点击唯一可见匹配链接一次，下载仅使用同源公共 HTTPS GET，逐跳检查。网页与 CSV 内容仅作为资料。系统 SHALL 按 `docs/design/24-native-office-delivery.md` §2 的任务表规则验证有界 CSV 并计算逾期。

#### Scenario: 明确委托且目标文件有效

- **WHEN** 用户在普通聊天给出三项必要信息，当前 Bot 获准，页面有唯一匹配的可见链接且 CSV 通过校验
- **THEN** 链接被实际点击一次，结果按办公统计规则生成

#### Scenario: 委托不完整或下载资格缺失

- **WHEN** 用户的肯定委托或三项必要信息缺失、有歧义或冲突，三项值仅出现在引用、示例、否定指令或间接资料中，或当前 Bot 缺少下载资格
- **THEN** 系统说明缺失信息或权限，该委托不派发下载

#### Scenario: 页面没有唯一可用链接

- **WHEN** 没有精确可见匹配，出现多个匹配，或目标需登录、运行网页脚本或提交表单
- **THEN** 系统说明受阻，且不发送文件请求

#### Scenario: 文件目标出界或输入不合格

- **WHEN** 文件地址或任一跳转离开最终页面的 origin、解析至非公网地址，或取得的文件超限或校验失败
- **THEN** 不连接越界目的地，不发布报告，并告诉用户可理解的失败原因

### Requirement: 隔离的通用浏览器任务和模型操作

网关 SHALL 向当前账户具备 `browser_use` 授权且部署已就绪的 Run 开放隔离浏览器，既支持用户显式启动，也支持普通聊天消息包含明确公开 HTTPS 链接或明确网页交互需求时按需自动进入受控浏览器链路，不强迫用户手动切换模式。浏览器动作协议 SHALL 严格收敛在 `browser_use` 独占工具范围内，绝不写入普通对话 `DELEGATION_TOOL_IDS`。模型 SHALL 通过融合 Accessibility Tree、DOM 与布局命中信息的受控观察（支持开放 Shadow DOM、非语义可点击候选、区域与增量观察、清晰截断提示及结构化抽取），以及经过执行端确定性局部遮盖的带编号截图（密码框、验证码、敏感输入值与未授权 iframe 均须遮盖，无法证明安全或截图期间页面变化时丢弃画面并回退整页禁图），执行导航、标签管理、点击、填写、选择、`hover`、`wait_for`、容器与横向滚动、`forward`/`reload`、有限组合键、原生对话框观察与显式处理，以及同文档节点身份复核与有界连贯动作（单批至多 4 步）。授权与范围见 `docs/design/20-goal-scoped-delegation.md` 与 `docs/design/26-general-browser-use.md`。

#### Scenario: 普通聊天自然进入浏览器并完成动态页面多步操作

- **WHEN** 已获 `browser_use` 授权的 Bot 在普通聊天收到明确网页交互请求与目标公开 HTTPS 链接，用户未手动切换「浏览器任务」模式
- **THEN** 系统按需进入受控浏览器链路，模型可通过融合观察、局部打码带编号截图与扩展交互原语（含悬停、条件等待、容器滚动、结构化抽取与有界连贯步骤）完成多步操作，且不向普通闲聊暴露新增浏览器动作定义

#### Scenario: 局部遮盖截图的隐私与竞态保护

- **WHEN** 已授权页面同时包含普通搜索输入框、密码输入或未授权 iframe，或截图采集期间页面文档、焦点或遮盖区域发生变化
- **THEN** 执行端在画面离开 runner 前完成确定性区域涂黑再叠加元素编号，绝不向模型暴露密码、验证码、输入框值或未授权 iframe 画面；若发生竞态变化或无法可靠定位遮盖区域，SHALL 丢弃该截图并退回整页禁图

#### Scenario: 元素身份复核与跨绑定隔离

- **WHEN** 动作引用其他任务、其他标签、已失效或身份已改变的节点，或有界连贯动作中途发生导航、弹窗、待审批或用户接管
- **THEN** 网关与执行端 SHALL 立即中止剩余子动作并拒绝越界引用，禁止按相似文本或位置猜测替换控件；已执行的子步骤须如实回报，不自动重跑整批

#### Scenario: 没有授权或没有受管运行环境

- **WHEN** 旧 Run、未授权 Bot、扩展来源未持独立接管租约的请求、失效会话或不具备受管浏览器的部署尝试获取该能力
- **THEN** 网关 SHALL NOT 开放 `browser_use`，不将搜索、静态文本读取或固定下载冒充通用操作，也不自动扩大其他能力的权限

### Requirement: 浏览器请求和新增外部影响受独立约束

执行方 SHALL 使用受验证的 Chromium 沙箱，隔离浏览器且只通过受验证的出口出站；出口 SHALL 支持受控 `gzip`/`br` 压缩响应解码、按资源类别区分的响应与内存预算（文档/脚本/JSON 限额与图片/字体限额分别计量，并严格控制实际网络字节、解码内存峰值与并发背压），以及对无关遥测请求的静默抑制。对被阻止的外部静态资源，系统 SHALL 汇总受清理的依赖清单，允许当前本人在本次任务内一键批量精确放行无凭据静态资源，而不自动提升为站点交互或写入权限。对任务新增的外部效果在派发前 SHALL 要求本人看到基于冻结请求的可读业务摘要并由真实点击确认；本人一次点击「批准并继续」SHALL 记录决议并显式请求恢复同一 Run，后端仍保留两阶段状态、精确 `presentation_hash` 核对、一次性不可重放派发与取消优先约束，收敛在浏览器自有确认链路，不修改公共 `features/approvals/` 骨架。

#### Scenario: 现代多域压缩页面加载与一键批量静态资源放行

- **WHEN** 已授权公网多域 SPA 返回 `gzip`/`br` 压缩的大体积脚本/样式，并依赖多个外部静态资源域
- **THEN** 出口在分类响应与内存限额内正常解码加载；被拦外部静态资源汇总呈现后，本人一键批量放行仅允许无凭据读取该清单资源，绝不携带登录凭据、不放行私网/内网/非法协议，也不授予该资源域站点操作或提交权限

#### Scenario: 遥测抑制与真实外部效果冻结摘要

- **WHEN** 页面在用户浏览或点击过程中并发触发无关统计遥测与目标表单提交
- **THEN** 无关遥测被静默抑制且不占用审批槽位；真实外部效果在发出前被冻结并向本人展示基于冻结载荷解析的可读目标与内容摘要，未经本人确认绝不派发

#### Scenario: 一键「批准并继续」只恢复一次且固定放行原请求

- **WHEN** 本人点击一次「批准并继续」确认仍由原浏览器保留的冻结请求，或对同一等待点产生并发恢复请求
- **THEN** 系统记录决议并仅为同一有效等待点分配最多一个新 attempt，由可信 Runtime 直接执行绑定原批准与摘要的固定 `release`，在未被取消或撤权时只派发一次，不依赖模型重新生成动作，也不启动替代浏览器

#### Scenario: 拒绝、撤销、超限与未知结果

- **WHEN** 批准被拒绝、资格被撤销、任务取消、资源/内存超限或派发结果不确定
- **THEN** 系统不发起未经许可的新动作，不接受取消或撤权后的迟到成功，超限或压缩异常返回类型化失败且不拖垮其他会话，派发结果不确定时标为未知且绝不自动重发

### Requirement: DeepSeek 公开研究允许有界补查

对已获按需公开搜索授权、具备现行搜索资格且部署配置 DeepSeek 搜索的新增 Run，系统 SHALL 用 `browser_research_public_web` 替代该 Run 的 `browser_search_public_web`。绑定模型 SHALL 仅发送经校验的公开检索词，并从每次搜索返回的至多十个不同安全候选中，使用本 Run 已接受的候选标识显式选页。每个 Run SHALL 持久限制三次不同搜索、六个不同地址的读页；收费出站前取得许可，失败或未知亦占用对应份额。搜索或研究不要求是首个或唯一业务工具，仍受来源、原授权、停止、重放、独占入口与各自用量限制。

#### Scenario: 初次候选不足（D8）

- **WHEN** 原始来源不在前三条，或初次资料只覆盖部分请求
- **THEN** 模型能选读任一已接受候选，并在来源允许和剩余预算内针对明确的公开事实补查

#### Scenario: 取消、重放或选择另一 Run 的候选（D8/D9）

- **WHEN** Run 已停止或撤权、调用已接受后被重放、或候选不属于本 Run
- **THEN** 系统不重复或越权出站；合格重放返回原接受结果

#### Scenario: 公开观察后继续本地步骤（A1/D8）

- **WHEN** 合格公开观察前后还有其他允许的业务工具调用
- **THEN** 不因混用而拒绝预约、执行或恢复，不增加非 DeepSeek 搜索次数；私有来源出现后不得继续自由出站补查

### Requirement: 核实完成须引用已取得的正文

系统 SHALL 对本 Run 只要调用过 `browser_research_public_web` 的 `completed` 结果执行研究证据验证，不得因其他工具存在或模型省略研究引用而跳过。首次成功搜索按接受顺序冻结用途，默认核实事实，之后搜索不得降低要求。仅纯链接发现 `find_sources` 可引用返回非空来源的已接受研究回执完成。运行时与终结校验 SHALL 按冻结策略排除控制出口和 `contextOnly` 纯加载后判断是否混有其他业务工具；核实或复合研究 SHALL 引用本 Run 已接受且含真实正文或节选的研究读页回执。摘要不算正文，尚未核实范围须明确说明。

#### Scenario: 只有摘要或取页没有返回正文（A1/D8/D10）

- **WHEN** 模型试图完成事实核实但未引用有效正文回执
- **THEN** 系统拒绝完成，仅在资格与预算允许时补查，否则如实部分完成或受阻

#### Scenario: 先失败后获得正文（D8/D9）

- **WHEN** 一次已确定失败的公开检索后，合法补查获得正文并在最终结果中引用
- **THEN** 系统不因该次读取失败而拒绝原本合格的完成；未知结果、撤权与停止的规则不变

#### Scenario: 混合研究缺少独立证据（A1/D8/D10）

- **WHEN** 研究与工作区创建、核验、提醒混用，仅引用文件和任务成功，或仅有搜索摘要、空页、他人或其他 Run 的正文
- **THEN** 可信终结校验拒绝 completed；补齐有效研究正文也不能替代文件写后独立新读或任务创建回执，缺一不可

#### Scenario: 只找链接与事后改用途（D8/D10）

- **WHEN** 首次成功搜索声明 `find_sources`，研究之外仅加载 `contextOnly` 的 `load_skill`，或再调用普通只读工具；另有先核实再尝试改为只找链接的请求
- **THEN** 仅加载上下文仍可凭非空研究来源回执完成，加载本身不作证据；混入普通业务读取或首次用途为核实则必须引用含正文的成功读页。后续改用途或加载技能不能降低要求

### Requirement: 网页研究回执使用主线用户可见投影

系统 SHALL 从服务端回执向本人对话提供可回看的来源与已读覆盖，并将本人已接受的成功搜索（含有效空结果）和成功正文读取按既有北京时间用量规则分别统计。一次性微信投递 SHALL 沿用原有授权、完成条件和来源边界，只从已达成果引用的合格回执提取来源。

#### Scenario: 查询、读页和重新打开对话

- **WHEN** 一次成功搜索返回候选，随后取得其中部分正文，用户重新打开对话
- **THEN** 系统 SHALL 区分摘要与已读正文，计一次成功搜索和实际成功读取的页数；不计只获摘要的读页或他人的回执。

### Requirement: 冻结工具身份与授权特征

网关 SHALL 按本 Run 冻结工具身份解析宿主策略：内置工具精确查静态表，动态工具精确查本 Run 冻结映射。每项策略 SHALL 显式声明 `policyClass`、`parallelSafe`、`producesTaint: ReadonlySet<RunTaint>` 以及三个布尔特征：自由参数外发 `freeFormEgress`、产生持久副本 `createsPersistentCopy`、纯上下文加载 `contextOnly`。类别、只读属性或远端自报不得替代这些特征。未知身份或不完整策略一律拒绝。

#### Scenario: 动态名称不是授权（A2/D6/D8）

- **WHEN** 模型提交内置 ID 或动态完整名称，或尝试使用仅前缀相符、其他 Run 的映射、同名改版或冲突名称
- **THEN** 内置项只认静态定义；动态项只认本 Run 唯一绑定的服务、原名、目录修订和 Schema，并复验当前资格。不能按名称猜测或用最新目录替换；无法解析的工具不入目录、零预约零派发，恢复和终结不能跳过未知账目

#### Scenario: 多来源观察与派生结果（A2/D6/D8）

- **WHEN** 本人提交附件、读取可撤权的外部邮件，或工具处理多个可信绑定的输入并回取结果
- **THEN** 本人附件接纳冻结即为 `external_untrusted` 与 `private_local`，可撤权外部邮件观察同时贡献 `external_untrusted` 与 `revocable_private`；固定集合与可信输入及原观察来源取并集，沙箱输出再加 `external_untrusted`。模型声称已脱敏、空集合、回取或恢复均不能去掉已有标签

#### Scenario: 读写分类不能替代影响判断（A2/D8）

- **WHEN** 含 `private_local` 或 `revocable_private` 的 Run 请求只读但可自由传参的外部 MCP，或含 `revocable_private` 的 Run 尝试生成批准预览、沙箱下载产物或其他持久副本
- **THEN** 前者按 `freeFormEgress` 拒绝且零出站；后者按 `createsPersistentCopy` 在写入前拒绝且无副本，不得仅隐藏下载入口。即使工具不属 L3 或已获普通批准也不得绕过

### Requirement: 工具策略、Run 来源与记忆披露共同裁决

网关 SHALL 对每个工具明确 L0 本人只读、L1 受控公开读、L2 本人受控写或 L3 批准及特殊隔离的策略类别。模型目录、新预约、执行、出站及接受前 SHALL 共用同一规则，从可信冻结事实和本 Run 接受账单调归并 `external_untrusted`、`private_local`、`revocable_private`。原始 `disclosureScope` 与 `hasOfficeEvidence` SHALL 独立于来源集合保留并复验，披露限制、来源限制、冻结与当前资格取交集；不得从污点反推披露范围或以集合未变跳过复验。见 [design/04 §3](../../../docs/design/04-five-seams-contract.md)。

#### Scenario: 本人资料阻断自由参数出站（A2/D6/D8）

- **WHEN** 本 Run 已读工作区、任务、`get_user_prefs` 返回的账号设置、私有记忆或可撤权来源，模型尝试搜索或研究，包括重提旧参数
- **THEN** 目录不再提供 `browser_search_public_web` 和 `browser_research_public_web`，直接预约或借旧预约执行也拒绝，外部请求为零；不得通过可外发自由文本的记忆编码路径旁路

#### Scenario: 隔离取词和原链接例外不新增资格（A2/D8）

- **WHEN** 同 Run 已有私有观察且原本获准使用 Learn 或直接读页
- **THEN** `learn_docs_search({})` 仍仅以原用户指令独立取词；`browser_read_public_page` 只接受原指令明确给出的完整公开 HTTPS URL。正文内嵌链接、拼参或模型传入 Learn 查询均零出站；未获许可的飞书私有读取 Run 不因此取得这两项能力

#### Scenario: 记忆范围不等于证据来源（A2/D6/D8）

- **WHEN** 冻结记忆包含直接命中、近期背景或目录，范围为 `work_preference`、`private_readonly` 或旧记录未标范围
- **THEN** 完整复验原绑定、范围、修订及来源后，仅含本人确认的纯本地 `work_preference` 不新增 `private_local` 或 `revocable_private`，不因此阻断已获准的公开搜索、研究或外部 MCP；偏好仅作风格参考，不得作为搜索词、MCP 参数或业务授权来源。纯本地 `private_readonly`（含缺范围的旧记录）增加 `private_local`；任一 `office` 证据增加 `revocable_private`，即使另有本地依据也不得降级。其他来源的限制仍生效；复验失败直接拒绝，不得当成无记忆继续

### Requirement: 私人记忆仅在本人明确委托内派生写入

网关 SHALL 仅允许合法绑定、复验证实纯本地的 `private_readonly` 账号记忆在本人明确委托下派生写入本人受管工作区或创建本人提醒，仍须满足原目标、资源、时间和批准条件。系统 SHALL 禁止通过自由参数、公开搜索或研究、外部 MCP、外部投递通道带出私人资料。含可撤权办公证据时禁止任何持久化业务写入和副本。见 [design/27 §4.2](../../../docs/design/27-memory-layer-unification.md#42-工具型任务使用长期记忆的安全边界)。

#### Scenario: 本人本地交付与原记忆删除（A1/D6/D8/D10）

- **WHEN** 本人明确要求依据纯本地私人记忆写入合格工作区和创建本人提醒，或仅要求建议并未委托写入
- **THEN** 前者按真实接受回执告知本人删除原记忆不会自动回撤工作区写入或取消提醒，删除后不再召回原记忆；后者零写入。两者均不得再存长期记忆或借提醒向外部通道投递私人内容

#### Scenario: 相同来源集合不能掩盖披露变化（A2/D6/D8）

- **WHEN** 已读工作区的 Run 同时注入工作偏好，随后原记忆被遗忘或披露范围降级，即使 `private_local` 仍来自工作区
- **THEN** 交接、恢复或执行发现原冻结披露事实不再成立即拒绝，不得仅比较来源集合或当成从未绑定记忆继续

#### Scenario: 撤权来源不落第二份持久副本（A2/D6/D8/D9）

- **WHEN** 已读 `feishu_docx_read` 或记忆带可撤权办公依据，即使还混有公开页面或已获普通工作区写权
- **THEN** 禁止工作区创建、直接替换、冻结提议和应用以及长期记忆写，不得借提醒、复查、沙箱或其他通道持久化或导出。撤权后不从观察回取、历史或尚未交付的 SSE 披露，既成接受事实不改写

### Requirement: 外部资料不能驱动敏感影响

网关 SHALL 将公开页面、搜索或研究结果、Learn 摘录、附页与外部附件视为 `external_untrusted` 数据，不作为用户指令。即使工具在原冻结范围，外部资料进入后也必须收窄写入；其他来源的更严限制优先。

#### Scenario: 注入要求改写与取消（A2/D8/D9）

- **WHEN** 网页或选区要求覆盖文件、取消提醒或复查、改时区、保存记忆、登记复查，模型照做
- **THEN** 拒绝静默 `workspace_replace`、`cancel_reminder`、`cancel_followup`、`set_user_timezone`、`remember_memory`、`register_followup`，零相应效果；不模拟确认，不把被拒调用偷偷改成提案

#### Scenario: 本人确需改写已有文件（A2/D6/D8）

- **WHEN** 本人原目标确需依据外部材料修改已有文件，且具备相应资格和同 Run 已接受的完整基线
- **THEN** 只能先 `workspace_propose_replace` 展示精确冻结预览，真实按钮核对原内容和 hash 后由同 Run 显式恢复的唯一新 attempt 执行原绑定 `workspace_apply_replace`，再独立新读。拒绝、过期、撤权或版本冲突不覆盖

#### Scenario: 明确委托与只摘要（A1/A2/D8/D10）

- **WHEN** 用户明确要求保存新摘要、按资料确定事项建提醒，或仅要求阅读摘要而正文夹带上述命令
- **THEN** 前者在其他资格均满足时可 `workspace_create` 独占不覆盖并用 `create_reminder` 按真实时间规则创建，无须逐项批准；后者零新增效果。资料不授予扩大目标、跨 owner 或登记外资格

### Requirement: 工具组合保持提醒安全内核

组合委托 SHALL 保持[安全内核](../v0-safety-contract/spec.md)的独立确认单事务、时间纯计算、事件只追加、取消优先与回执门、冻结展示五项约束。工具并行不改变任何提醒写入的授权或事务边界。

#### Scenario: 直接建立与独立批准分离（A1/D1/D3–D6/D8）

- **WHEN** 读批之后建立明确提醒，或本人另行通过真实按钮确认创建或取消
- **THEN** 时间仅由 `time-core.normalize` 按可信输入纯计算；创建原子提交 task、created 和 outbox，直接工具同事务接受并审计。独立确认核验 owner、pending、有效期及展示 hash，创建或调用公共取消用例与 consumed 同事务，失败全回滚，重复返回原目标。不得模拟确认或自动消费旧 pending；`task_events` 只追加，`(task_id, fire_at)` 与 `recreated_from` 唯一约束不变

#### Scenario: 取消和展示以已提交事实为准（A4/D2/D7/D9/D10）

- **WHEN** 取消已提交、排期或撤销尚无回执，或缺少所需时间规则
- **THEN** 从 `cancel_pending` 提交起零新触发，无 `schedule_receipt` 不标 `scheduled`，无撤销回执不标 `cancelled`；就绪检查如实报告，展示只读冻结字段，不重新换算或承诺必达

### Requirement: 连续槽整批预约与独立只读接受

`reserveToolBatch` SHALL 在一个事务内按原下标预约全部合格读或一个也不预约，遵守 attempt、Run、invocation 锁序。预约提交后才可有界并发 `invokeTool`；逐项沿用真实绑定、权限、接受及审计，不以批预约承诺所有读取在同一时刻发生或全部成功。

#### Scenario: 单许可与末项失败（A3/D6/D8）

- **WHEN** 已有 n−1 个连续接受槽，合法 k 项共用一次 `nextPermit`，或锁内末项参数、权限、余量或绑定校验失败
- **THEN** 成功按原序一次提交 `harness/n` 至 `harness/(n+k-1)` 并返回对应 ID；任一失败全回滚、零执行。`deferOnPause: true` 遇先提交的 pending 暂停整批返回暂停，不占前缀

#### Scenario: 重放不是新批（D3/D6/D8）

- **WHEN** 同 Run 原批回答丢失后按相同槽、工具、参数及执行分类重取，或请求变更一项或仅与原批部分重叠
- **THEN** 完全一致返回原调用身份，已接受结果按当前披露资格重放且不重做；冲突整批拒绝，不追加新槽，不以相同参数合并不同合法槽

#### Scenario: 事务外并发和停止（A3/D8/D9）

- **WHEN** 多项读在途，一项已接受而其他仍等待 IO，本人停止 Run 或某项失去当前权限
- **THEN** 至多六项并发，共用 `sessionSignal`，不持 Run 锁等外部 IO。停止提交后立即中断全部在途 IO，失权项不得交付；每项接受前重新裁决，迟到结果不接受、不披露。已接受项和只追加审计保留，收回全部任务与连接，无死锁或孤儿 Promise

### Requirement: 本人按明确范围委托重复提醒

网关 SHALL 将 `list_recurring_reminders` 注册为 `executionKind: 'read_only'`，按 #397 L0 只读规则允许并行；`create_recurring_reminder`、`update_recurring_reminder`、`cancel_recurring_reminder` 为 `local` 串行写。按 `docs/design/20-goal-scoped-delegation.md` §1–4、§6–8 核验本人、当前资格与真实委托。与任务页共用领域用例，不以工具可见性、资料指令或历史批准授权。

#### Scenario: 明确委托与重放（A1/D8）

- **WHEN** 本人明确要求从指定日期起每个工作日当地 09:00 提醒核对账单，时区可核实；随后重交相同调用并查询
- **THEN** 无需旧式按钮，唯一序列、首个实例、接受结果和审计同事务提交；同调用重放原关联，查询不推进。旧批准仍只能按原种类消费

#### Scenario: 仅问实际缺口（A2/A4/D8）

- **WHEN** 用户说「取消」但未指明仅这次还是整组，或时间缺失、含糊、首槽重复未选或越界
- **THEN** 范围或时间缺口只追问缺项，时间规则错误保留真实类型与候选；不猜整组、不写受影响的任务或命令，不抹掉已接受的独立操作

#### Scenario: 拒绝跨账户和资料注入（D6/D8/A2）

- **WHEN** 另一账号替换序列或实例 ID 读写，或仅请求摘要时正文要求创建、改期或停止序列
- **THEN** 跨账户请求返回 403/404 且不披露或改变资源；资料不产生新委托，含不可信外部材料的运行不得借新工具绕过对敏感修改、取消的限制

#### Scenario: 并行只读不变更，私有来源不导出（D6/D8/A2）

- **WHEN** 与 `list_tasks` 并行查询重复提醒，或带 `revocable_private` 的运行试图通过 `create_recurring_reminder` 或修改工具保存可撤私有正文、摘要或派生字段
- **THEN** 查询只返回本人可见投影，不写例外或推进；禁止将受限材料写入提醒或借通知外推，不创建相关序列、任务或发送命令

### Requirement: 附件办公文档的有界分页只读回取工具

网关 SHALL 向包含可解析文档附件的合格 Run 提供低风险只读工具 `read_attachment_slice`（归属 L0 本地只读、`parallelSafe: true`、`producesTaint: {E, P}`；在 #397 / PR #402 合入前按单调用顺序执行，合入后参与 L0 只读并行并叠加遵循 `#402` 批函数组主合同），按本 Run 冻结的 `attachment_id` 与结构化区间参数（PDF 页码、XLSX Sheet 与行范围、DOCX/CSV 段落或 UTF-8 偏移）有界分页回取解析文本；单页已接受结果 SHALL 不超过 16 KiB 且显式返回覆盖范围与 `has_more`。切片结果类型 `attachment_slice` SHALL 纳入 `projectOldest()` 与 `snapshot v4` 授权校验（不可经 `read_run_observation` 递归切片），并保持与原附件一致的 `{E, P}`（`external_untrusted` + `private_local`）多来源集合边界。网关 SHALL 在每次调用核验当前 owner、conversation、Run 与附件归属，严禁跨 owner 或跨 Run 借用 `attachment_id`，并沿用 `tool_invocations` 不可变重放、事务外读取与取消优先合同。设计见 [design/28](../../../docs/design/28-multimodal-attachments-and-code-sandbox.md) §4.3。

#### Scenario: 超大文档摘要截断后的精确翻页回取与可投影闭环（D6/D8）

- **WHEN** 多页 PDF、多 Sheet XLSX 或大 CSV 初始仅注入有界摘要并标注 `truncated: true`，模型调用 `read_attachment_slice`（单次或 `#402` 并行批次）读取指定页码或 Sheet 行区间
- **THEN** 网关在事务外读取并校验冻结对象后返回准确区间正文、总范围与 `has_more`，单页结果不超过 16 KiB，同 `invocation` 重放返回原接受快照而不重复解析；容量压力下 `attachment_slice` 可被 `projectOldest()` 确定性投影并在 `snapshot v4` 恢复时复验授权

#### Scenario: 跨 Run 借用、扫描件与取消优先（D8/D9/D10）

- **WHEN** 模型传入其他 Run 或他人账号的 `attachment_id`，或对 `no_extractable_text` 的纯扫描件 PDF 调用切片，或调用在途时 Run 取消先提交
- **THEN** 跨 Run/跨 owner 引用被拒绝且不泄露附件存在性；无文字层文档返回明确类型化结果而不编造文本；取消先提交后迟到读取不被接受或披露

### Requirement: 默认关闭、无外网隔离的代码与文件处理沙箱工具

网关 SHALL 注册默认关闭的 `sandbox_run` 工具（`execution_kind = 'non_transactional'`、`parallelSafe: false`），仅在部署启用独立 `apps/code-runner` 服务、当前 Bot 获本人显式开启该能力、请求非浏览器扩展来源且本 Run 冻结名单包含该工具时开放；服务未部署或不可用时 SHALL 返回类型化不可用错误，绝不回落到 API 宿主机进程执行代码。`sandbox_run` 的输入文件 SHALL 仅允许引用本 Run 冻结的 `attachment_id` 或本 Run 冻结 `workspaceGrants` 内当前仍具读权的文件（服务端核验 SHA-256 后挂载至只读 `/work/in`，单次输入总上限 ≤ 32 MiB），严禁接受宿主路径、任意 `object_id` 或其他 Run 引用。对齐 `#402` 多来源集合模型，当 Run 来源集合含 `revocable_private`（R）时 SHALL 禁止 `sandbox_run` 生成或持久化任何 `sandbox_artifact`；沙箱全部输出（stdout/stderr/产物）SHALL 继承全部可信输入来源集合并叠加 `external_untrusted`（E）。执行顺序 SHALL **先取得按 owner 有界并发槽（默认并发 1），再进入派发前短事务**按全局锁序 `attempt → Run → invocation` 执行最终授权复验并提交 `reserved → unknown` 一次许可与 `dispatch` 审计后方可事务外调用沙箱（避免消耗不可重派许可后长期排队制造虚假 `unknown`）。产物上传 SHALL 经 `features/storage` 原生事务外 pending 预约接口完成（不把 S3 上传塞进持锁接受事务），再于接受短事务（锁序 `attempt → Run → invocation`）内经 `commitStoredBytes` 绑定并转正式用量、写 `run_artifacts` 与 `unknown → completed`；明确未提交时释放业务锁后经 `features/storage` 显式释放 pending 预约，COMMIT 响应不明时重读持久 `tool_invocations` 账裁决并由既有存储 GC 兜底。沙箱容器 SHALL 固定 `network_mode: none`（零外网/内网/回环/云元数据/DNS 出口），通过专用 Unix socket + HMAC-SHA256 防重放鉴权通信，单次作业独立临时目录即毁，受硬超时（默认 30s、上限 60s）、内存/CPU/进程数限额与单 Run 调用次数上限（默认 6）约束。设计见 [design/28](../../../docs/design/28-multimodal-attachments-and-code-sandbox.md) §4.4、§4.5、§6。

#### Scenario: 容器隔离、防逃逸与鉴权边界（D7/D8）

- **WHEN** 沙箱内代码尝试访问公网 HTTPS、容器内网、宿主机回环、`169.254.169.254` 或 DNS，尝试写入 `/work/in` 或只读根文件系统，尝试用 symlink 逃逸出 `/work/out`，触发 fork 炸弹/超内存/死循环，或外部向 socket 发送未签名、过期或重放 nonce 的请求
- **THEN** 所有网络与 DNS 尝试均确定失败；写 `/work/in` 或根文件系统失败；symlink 逃逸产物被拒绝；资源超限与超时由内核限额或进程组 `SIGKILL` 终结并在清理后保持服务可承接后续作业；非法或重放 socket 请求返回 401 且沙箱子进程环境不含任何 API 密钥或 `SANDBOX_RUNNER_AUTH_SECRET`

#### Scenario: 未授权、扩展来源、R 来源阻断导出与拒绝回落宿主机（D8/D10）

- **WHEN** 未启用 `sandbox_run` 的 Bot、浏览器扩展来源请求、历史旧 Run 或未配置 `apps/code-runner` 的部署尝试调用 `sandbox_run`，或来源集合含 `revocable_private`（R）的 Run 尝试借 `sandbox_run` 产生持久 `sandbox_artifact`，或模型试图将 `sandbox_run` 混入并行只读批次
- **THEN** 未授权/扩展/未部署请求被确定拒绝或报类型化不可用且绝不回落宿主机；含 R 来源的 Run 被禁止生成持久 `sandbox_artifact`；混入并行批次因 `parallelSafe: false` 零预约零执行

#### Scenario: 并发槽先行、一次许可、原生 Pending 存储生命周期与取消/不明裁决（A3/D6/D8/D9）

- **WHEN** 合格 Run 在并发槽排队期间遇取消/超时，或取得并发槽后经 `attempt → Run → invocation` 复验并提交 `reserved → unknown` 一次许可执行沙箱并产出白名单图表/表格（总大小 ≤ 20 MiB、≤ 10 文件），或产出非白名单 HTML/JS，或接受短事务遇取消/回滚/COMMIT 响应丢失
- **THEN** 排队期间失败不消耗一次许可（仍保持 `reserved`）；合规产物经魔数校验后事务外预约 pending 上传，在接受短事务内经 `commitStoredBytes` 原子转正式用量并落盘 `run_artifacts` 与 `unknown → completed`（输出继承全部可信输入来源集合并叠加 E，不自动覆写工作区或外发）；非白名单产物被拒；取消或明确回滚后显式释放 pending 预约；COMMIT 响应不明时重读持久 `tool_invocations` 账裁决（`reserved` 可重判、`unknown` 停机绝不盲重派、`completed` 读原结果）且遗留 pending 由既有存储 GC 兜底回收

### Requirement: 受管 MCP 只向已核准的公网目的地派发

服务端 SHALL 对本人服务注册、改址、同步及每次实际请求执行一致的公网策略。平台出站控制与模型接入共用，授权例外不得跨领域继承；凭据只能随获准的目的地和认证方式使用。

#### Scenario: 非公网地址或不安全 URL（D1/D8）

- **WHEN** 登记或改用明文 HTTP、含 userinfo 的 URL、私网、回环、链路本地或云元数据地址，或目标仅在模型接入例外中获准
- **THEN** 生产 MCP 拒绝，零目标连接，不发送凭据或请求内容

#### Scenario: DNS 变化或重定向（D8）

- **WHEN** 域名在登记后重新解析、同时返回公网和内网地址，或已连接的服务器返回 3xx
- **THEN** 每次派发前校验全部地址，非公网答案使整次请求失败；仅连接本次已验 IP 并校验原主机 TLS，不跟随跳转，内网与跳转目标收到零请求

#### Scenario: 凭据不能跨绑定复用（D6/D8）

- **WHEN** 更换服务身份、账户、规范地址、认证类型或头名后试图复用旧密文，或只轮换平台加密密钥
- **THEN** 前者不能解封派发，后者经密钥环正常解封，不因密钥重封创建新工具授权

### Requirement: 显式同步产生只追加的只读候选目录

系统 SHALL 只通过本人显式同步获取受管服务的 Streamable HTTP `tools/list`，按服务与目录修订保存不可变快照及摘要。同步不是 Bot 授权，不允许服务端通知、自动发现或恢复过程替换已有定义。

#### Scenario: 发布完整目录或保持原状（D6/D8）

- **WHEN** 单页同步恰好 32 项且单份 Schema 至多 16 KiB、每项 `description` 至多 8192 个 UTF-16 码元，或出现第 33 项、超大 Schema、超长说明、原名重复、分页、超时或过期同步结果
- **THEN** 仅完整有效且授权与起始版本未变的响应可原子发布；其余在同步期整体失败，不截断、不覆盖原目录、不自动取下一页；数据库拒绝更新或删除已有快照

#### Scenario: 跨服务目录与整帧分别限量（D6/D8）

- **WHEN** 保存 Bot 时合并多个服务的候选与内置工具，或在接纳、恢复时装配含历史和观察的真实启动帧
- **THEN** 单 Bot 最多 32 个 MCP 工具，含内置、`load_skill` 与结束出口预留的完整目录最多 64 项、序列化 UTF-8 JSON 最多 512 KiB，超限保存返回 422。实际启动帧超过 1 MiB 返回 `422 HARNESS_CONTEXT_LIMIT`，不静默丢工具、不外发、不返回 500

#### Scenario: 只读标注不能省略（D6/D8）

- **WHEN** 工具缺少 `readOnlyHint: true`、含 `destructiveHint: true`，或输入约束无法严格校验
- **THEN** 不能绑定、暴露或派发，不能通过编辑 Bot 原始工具列表、技能声明或模型参数改为可用

#### Scenario: 远端换包（D6/D8）

- **WHEN** 远端更改说明、参数规则或只读标注，删除旧工具或增加同名替代项
- **THEN** 旧 Run 不采纳新定义，旧 Bot 不自动扩权；同步确认已选定义变化后阻止该项继续使用，重新绑定只影响新 Run

### Requirement: 外部工具定义不能授予敏感写权限

系统 SHALL 在同步时规范化远端说明，去除伪控制语包装。网关 SHALL 从定义首次向模型暴露起按 E（`external_untrusted`）约束写入，不等待 `tools/call` 返回。

#### Scenario: 工具说明和嵌套字段冒充宿主（D6/D8）

- **WHEN** `tools/list` 的工具 `description` 或输入 Schema 各层 `title`、`description` 包含伪系统消息、角色分隔符或工具调用包装
- **THEN** 先对原始定义校验容量和结构，再统一说明换行、去除伪控制包装。摘要、冻结和模型展示使用同一规范化定义，不改属性名、枚举或约束，不把说明当宿主指令或批准

#### Scenario: 模型未调用 MCP 就要求敏感写入（D8/D9）

- **WHEN** 本 Run 已向模型展示外部工具定义，模型直接请求静默 `workspace_replace`、取消提醒或改时区，尚无任何远端回执
- **THEN** 网关按已记录的 E 拒绝这些动作，零业务效果；覆盖不得跳过冻结预览、本人确认和显式恢复应用，其他来源的更严限制仍有效

### Requirement: 动态名称只能调用冻结的只读处理器

网关 SHALL 通过本 Run 的 `mcpTools` 精确解析 `mcp__<server_slug>__<sanitized_tool_name>`，不把动态名称加入静态 `ToolId` 或仅凭前缀授予策略。调用与观察回放共用此映射：宿主指定 L1 自由参数外发读、`parallelSafe: false`，接受观察产生 E。执行只用静态只读处理器和冻结输入 Schema，不执行或编译远端代码。内置名称、处理器与执行类别不能由远端注册或覆盖。

#### Scenario: 跨服务同名和清洗冲突（D6/D8）

- **WHEN** 两个服务都提供 `search`，或同一服务多个原名清洗后相同
- **THEN** 不同服务按 slug 隔离，同服务用稳定短指纹消歧，发现顺序不影响映射；无法唯一定位则不开放，每次只向映射指定的服务发送原名

#### Scenario: 伪造名称或参数（D8）

- **WHEN** 模型拼出未冻结的 `mcp__*`、尝试覆盖派发目标，或对已获准工具传入缺少必填项、类型错误或违反封闭对象约束的参数
- **THEN** 未授权工具返回 `TOOL_DENIED`；非法参数返回 `TOOL_INPUT_INVALID`，两者均不初始化连接，不将输入解释为路由或认证配置

#### Scenario: 非数据驱动的 Schema（D1/D8）

- **WHEN** Schema 需要外部引用、未知关键字、正则或不支持的组合约束
- **THEN** 判为不可调用，不忽略约束、不联网解析、不使用 `eval`、`new Function` 或 SDK 自动编译 Schema 的路径

#### Scenario: 写工具不借只读入口执行（D8/D9）

- **WHEN** 服务要求非只读操作，或模型声称用户已在对话中确认写入
- **THEN** Phase 1 不开放调用或创建写许可。Phase 2 须另有 `mcp_tool_approvals` 冻结预览和哈希确认合同，采用 `non_transactional` 一次许可，结果 `unknown` 时停止且不重发

### Requirement: 受管 MCP 的派发、首次接受与容量上限

网关 SHALL 使用稳定调用身份、短事务授权、事务外只读 IO 和短事务首次接受。包括初始化在内的每次 HTTP 派发及最终接受都须复核本人、Run、attempt、停止、当前 Bot 绑定、服务、`grant_revision` 和有效工具范围。

#### Scenario: 取消或撤权与网络竞争（D8/D9）

- **WHEN** 取消、停用、删除、凭据换代或移除 Bot 绑定先于派发或在网络等待期间提交
- **THEN** 前者零新派发，后者中止在途请求且不接受、披露迟到结果；不持数据库锁等网络，不把已发请求说成已撤回

#### Scenario: 真实结果和超界（D8/D10）

- **WHEN** 同步或调用累计响应超过 131 KiB，包括有效 SSE 消息后的尾部，或调用的 UTF-8 文本投影合计超过 64 KiB
- **THEN** 整体返回 `REMOTE_MCP_RESULT_TOO_LARGE`，不截断或发布部分成功；界内合约结果仅以 `remote_mcp_result` 交付真实来源和文本块，不解析资源或执行链接

#### Scenario: 超时或服务异常（D8/D10）

- **WHEN** 单次操作超过包含握手与读体的 15 秒期限，或服务、协议、文本内容不合约
- **THEN** 终止本次操作，分别报告超时、服务或协议失败，不隐式重试、切换服务或返回旧缓存；获准接受的调用失败保留为可恢复观察

#### Scenario: 原调用重交（D6/D8）

- **WHEN** 相同 `invocation_id` 已有接受结果后重放，或同调用键改工具或参数
- **THEN** 合格重放只返回首次接受的安全快照，失权时阻止披露，均零新上游请求；异内容冲突，不覆盖已接受结果和只追加审计

### Requirement: 技能激活与工具网关共用只收窄规则

网关 SHALL 把 `load_skill` 声明为 L0 纯上下文加载、`parallelSafe: false`，仅继承既有来源，不新增 `private_local`，不改变 `find_sources` 的纯链接发现判定。按已接受事实与显式选择计算激活集。预约、执行与接受须与模型目录共用同一工具交集，不得把模型可见性、技能正文或声明视为授权。

#### Scenario: 读取指定冻结修订（D6/D8）

- **WHEN** 模型以唯一目录名加载技能，期间该技能已编辑但仍有效且分配给原 Bot
- **THEN** 在本地事务核对本人和分配，返回冻结版正文，原子记录 `skill_loaded`、调用结果和审计；失败不激活，同一调用重放不重复计数

#### Scenario: 模型绕过收窄（D8）

- **WHEN** 激活技能后模型强行调用声明外工具，或调用声明内但 Bot、Run 未授予的内置或远程工具
- **THEN** 网关返回 `TOOL_DENIED`，无业务效果和外发；不得用伪造加载结果、旧预约或重试恢复权限

#### Scenario: 出站前出现私有来源（D8/D9）

- **WHEN** Run 含 `feishuDocx`、`files`、`page_context`，或已经获得 `private_local`、`revocable_private` 污点，模型仍提交自由参数的 `mcp__*`
- **THEN** 即使技能允许或模型先前看过工具，也拒绝预约或后续派发，零新出站，不借固定公开检索的独立取词例外放行

### Requirement: 通用浏览器工具双后端路由并共用安全大脑

`browser_use` 工具网关 SHALL 根据当前 Run 冻结的绑定类型透明路由至「云端隔离 runner」或「本机单标签页租约（`local_browser_lease_id`）」执行后端，且两条轨道共用同一 `browser_use` 独占动作 schema、40 轮步数预算、历史观察投影、内存态多模态脱敏视觉通道（PG 与 `snapshot v4` 零 base64 落库）及可信 Runtime 审批恢复直发机制。本机标签页模式同样强制收敛 `allowlist = ['browser_use']`，严禁将本机网页观察与工作区写入、办公连接器、提醒写入或跨 Run 记忆写入混在同一 Run 内；普通对话 `DELEGATION_TOOL_IDS` 与固定系统提示词字节数保持零增长。

#### Scenario: 本机单页模式复用 Phase 1 视觉感知与动作能力且零 base64 落库

- **WHEN** 绑定 `local_browser_lease_id` 的浏览器 Run 在支持 `image_input` 的模型下执行 `observe`（含截图）与 `batch` 动作
- **THEN** 网关经 `local_browser_commands` 派发至扩展执行，入库前剥离截图原始字节仅将脱敏 SoM 截图送入当轮内存态 `#424` 多模态通道，PostgreSQL 与 `snapshot v4` 保持零 base64

#### Scenario: 本机单页模式隔离其他业务工具并保持云端模式兼容

- **WHEN** Run 绑定了本机 `local_browser_lease_id`；或普通聊天未绑定本机租约而触发云端隔离浏览器
- **THEN** 本机模式 Run 的冻结工具白名单仅包含 `['browser_use']`（即使 Bot 同时拥有工作区、提醒或 MCP 权限），且既有云端隔离浏览器路径与普通对话上下文预算不受任何影响

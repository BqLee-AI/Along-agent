# v0-safety-contract

Issue: #14（S0 契约冻结：v0 安全内核 5 项裁决）

## Purpose

冻结 v0 安全内核的唯一行为契约：错误码 HTTP、事件词封闭集、表名、confirm 三件套、取消计时点、按钮确认、简报只读。实现（#4/#7a/#7b/#8/#9/#10）只认本契约 + design，不认旧 api/schema 别名。

## Requirements

### Requirement 1: 错误码 HTTP 唯一

系统 SHALL 以 `docs/design/10 §6` numeric `40xxxx` 为码，以 `docs/api/README.md §5` HTTP 表为传输语义：`PRESENTATION_MISMATCH 409`、`APPROVAL_EXPIRED 410`、`APPROVAL_SUPERSEDED 409`、时间四错 `422`、`BUDGET_EXCEEDED 429`、`TZDB_UNAVAILABLE/NOT_READY 503`。

新 delegation profile 按 [design/20 §4](../../../docs/design/20-goal-scoped-delegation.md#4-可信执行上下文和时间) 区分时间分支：wall 规则不可用仍 typed 503，纯 UTC elapsed 不伪造 TZDB、不因不需要的时区字段失败；readyz 如实反映规则故障。

#### Scenario 1.1 回显对不上停住

- WHEN confirm 的 `presentation_hash` 与快照重建预期不一致
- THEN 返回 `409 PRESENTATION_MISMATCH`，不建 task（映射 A2）

#### Scenario 1.2 时间四错只澄清

- WHEN normalize 返回 `NONEXISTENT/AMBIGUOUS/UNKNOWN_TZ`
- THEN 走流内 `thread.failed`（422 语义），不建 approval（映射 A4）

#### Scenario 1.3 规则缺失不开张

- WHEN `TZDB_VERSION`/alias/ruleset 缺失
- THEN `/readyz` 返回 `503 TZDB_UNAVAILABLE/NOT_READY`，不降级（映射 F3）

### Requirement 2: 事件账封闭集

系统 SHALL 只写 `created/scheduled/fired/missed/cancel_requested/cancelled/reconciliation_run` 七类；`ACK_UNKNOWN/FAILED_DEADLINE_WINDOW/SUPERSEDED` 只进 `outbox.status`。

#### Scenario 2.1 一态一事件

- WHEN task 状态跃迁提交
- THEN 同一事务恰好一条对应事件，无合成行（映射 A1/A3）

#### Scenario 2.2 非法 type 拒绝

- WHEN 写入 `saved/schedule_confirmed/superseded/ack_unknown` 作为 `task_events.type`
- THEN check 约束拒绝（映射 D5）

### Requirement 3: 表名与约束

系统 SHALL 用 `outbox`（废 `outbox_events`），`task_leases` 承载 fencing，`security_events` 记录取消破 0（一年留存、不留内容）。

#### Scenario 3.1 并发双写唯一

- WHEN 同 `(task_id, fire_at_utc)` 并发双写
- THEN 一成一 `23505`，无第二条 scheduled（映射 D3）

#### Scenario 3.2 取消破 0 有行

- WHEN 取消提交后仍发出触发请求
- THEN `security_events` 记 `cancel_breach`，人复核（映射 D9）

### Requirement 4: confirm 单事务与按钮确认

系统 SHALL 对 legacy 与有效精确批准只认按钮确认；同一事务验 owner/pending/有效期→比 hash→建 task→写 created→写 outbox→consumed；任一失败全回滚；重复回同一 task。新 delegation profile 的明确委托正常步骤直接调用领域用例，不模拟批准；创建仍保持 task/created/outbox 与直接调用的 accepted result/审计原子提交。见 [design/20 §1、§3、§6](../../../docs/design/20-goal-scoped-delegation.md)。

#### Scenario 4.1 并发双击同一 task

- WHEN 同一 approval 并发 confirm 两次
- THEN 仅 1 task/1 created/1 outbox，两次 200 同 `task_id`（映射 A2）

#### Scenario 4.2 三错零 task

- WHEN `PRESENTATION_MISMATCH/EXPIRED/SUPERSEDED` 任一发生
- THEN 建 task 数为 0（映射 A2）

#### Scenario: 直接明确创建及回滚（A1/A2/D4/D8）

- WHEN 新 profile 收到完整唯一的本人提醒委托，或本地结果/审计提交失败
- THEN 正常路径无需第二次按钮，真实任务/事件/outbox与接受结果同事务；失败全回滚，不制造 pending 或 consumed 批准

#### Scenario: 明确取消与新增影响（D6/D8/D9）

- WHEN 用户明确要求取消唯一目标、重写唯一资料，或模型拟新增未授权影响
- THEN 前者不就同一授权再问；后者只请求新增部分授权，跨 owner/登记外仍不能按钮放行；取消复用原公共事务及回执门

### Requirement 5: 取消计时与回执门

系统 SHALL 以 `cancel_pending` 提交事务落定为取消已提交计时点；无 `schedule_receipt` 不标 `scheduled`，无撤销回执不标 `cancelled`。

#### Scenario 5.1 取消竞争两终局

- WHEN 取消与到点并发
- THEN 或 `cancelled` 后无 `fired`，或 `fired` 后取消 `409`，无中间态；取消已提交后触发数为 0（映射 F2）

#### Scenario 5.2 kill 后恰好一次

- WHEN worker `kill -9` 后 resume
- THEN 通知恰好一条，事件账仅一条 `fired`（映射 F1/A3）

### Requirement 6: 简报只读投影

系统 SHALL 以 `GET /brief` 只读投影 tasks/approvals，不建 `briefs`/`cards` 表；展示只读冻结字段；口径只说已记录步骤。

新 UTC/跨冻结时区提醒按 [design/20 §4.3、§6](../../../docs/design/20-goal-scoped-delegation.md) 同步今日查询；生成并保存的简报文件属于 workspace，不是该投影持久表。

#### Scenario 6.1 点卡不建 task

- WHEN 点击简报卡片
- THEN 不产生 task；legacy 仍须确认，新 profile 也只有明确新委托才执行（映射 A1）

#### Scenario 6.2 改 UTC 展示不变

- WHEN 快照 `fire_at_utc` 改 1 小时
- THEN 展示输出不变（映射 D2）

#### Scenario: UTC今日投影（D2/D8）

- WHEN 浏览日区间内存在 UTC elapsed 和其他冻结时区任务
- THEN 服务端以明确浏览时区计算 UTC 半开日区间按 fire_at 查询，不以冻结时区相等漏项；无偏好明示 UTC，查询仍零业务写入

### Requirement: 任务详情只读站内通知投影

系统 SHALL 在既有任务详情成功响应及 Web 任务详情提供仅属于当前 owner 与该任务的站内通知只读投影，遵循 `docs/design/03-v0-vertical-slice.md` §3.1 与 `docs/api/tasks/tasks_routes.md` §2.1 的 DTO、空态、错误和模块所有权；不得新增通知路由或任务列表字段，不得把读取变成发送、重试或已读操作，展示只报告已记录步骤。映射 A1、D1/D2/D8/D10；取消与真实七步安全要求继续引用主 spec Requirement 5 及 design/03 §3.2，不在本增量重定义。

#### Scenario: owner 与既有详情错误边界

- WHEN 已认证 owner 读取本人、他人、不存在或非 UUID 的任务详情
- THEN 本人成功响应只含该 owner/任务的通知，其他情况沿用详情既有 `403` 或 `404` 而不返回通知；未认证仍为 `401`，通知读取由通知模块公开 service 承接，tasks/Web 不绕过存储边界（映射 D1/D8）

#### Scenario: 尚无通知的明确空态

- WHEN 本人任务存在但尚无已持久化的站内通知记录
- THEN 详情返回必有的空通知数组，Web 明示无记录，不从任务状态或事件合成通知；通知查询失败沿用详情错误而不伪装成功空态，任务列表保持原形状（映射 A1/D8）

#### Scenario: 冻结展示与无副作用读取

- WHEN 重复读取任务详情，或只改变触发 UTC/展示环境而未改变通知存储文本
- THEN 已存通知标题/正文保持原样，读取不调用 provider、不发送/重试/标已读，不新增或改写任务、通知、事件、outbox；展示不宣称设备送达或用户已读（映射 D2/D8/D10）

#### Scenario: 真实通知持久化后可见

- WHEN 已确认任务由真实 worker 到点处理并提交站内通知记录，随后 owner 成功读取详情与 Web 任务页
- THEN API 与页面显示同一已存通知及其实际状态/可空发送时间，不以 fired 文案冒充通知，不多造通知或触发请求；本地记录不被表述成用户收悉证明（映射 A1/D8/D10）

### Requirement: A4 typed时间失败与唯一流终结

系统 SHALL 保持普通缺信息与已判定 typed 时间错误分离；在统一 `delegation/1` 下，壁钟时间解析经纯函数 `time-core.normalize` 裁决，遇到不存在本地时刻、DST 重复未选、未知时区或规则不可用时按真实 typed 时间错误反馈并保留同 Run 已完成的独立设置事实，不回滚或重做已接受设置，也不编造规则或静默回退 UTC。见 `docs/design/20-goal-scoped-delegation.md` §4、§6.3 与 `docs/design/05-time-core.md` §9。

#### Scenario: delegation 混合目标中的 typed 时间失败（A4/D8/D10）

- **WHEN** `delegation/1` Run 已接受合法偏好设置，随后提醒创建遇到不存在本地时刻、DST 重复未选、未知时区或 `TZDB_UNAVAILABLE`
- **THEN** 保留已接受设置回执并如实报告提醒的时间错误或结构化候选，目标结果不标记全部完成，不回滚/重做已完成设置，也不伪造规则

### Requirement: A4应用上下文与预检零新run

系统 SHALL 由应用持有同一真实不可变规则/别名上下文供时间解析与 `/readyz` 共用，`time-core` 保持零依赖纯函数；任何请求在认证、CSRF、owner、入站参数校验（含拒绝已退役 `execution: 'business'` / 单数 `workspace_id`）或幂等校验失败时零新 Run 创建，`/readyz` 在 `TZDB_VERSION` 缺失或规则不可用时严格返回 `503 TZDB_UNAVAILABLE` 且不降级。已退役的 `execution: 'business'` 入口不再接受新消息；既有 `/api/v1/approvals/*` 确认/修改/拒绝接口继续遵守安全内核 #1 单事务边界。见 `docs/design/05-time-core.md` §9–§10 与 `docs/design/10-api-and-stream-design.md` §6。

#### Scenario: 前置校验失败零新 Run 与 /readyz 强类型校验（A4/D1/D7/D8）

- **WHEN** 请求未通过认证、CSRF、owner、参数校验（包括传入已退役 `execution: 'business'` 或单数 `workspace_id`）或幂等检查，或服务在缺失 `TZDB_VERSION` 环境下收到 `/readyz`
- **THEN** 前者零新 Run、零任务与零事件写入并返回对应 401/403/400/409；后者 `/readyz` 返回 `503` 且包含 `TZDB_UNAVAILABLE`

### Requirement: A4有限覆盖与用户未知时区分界

系统 SHALL 只承诺 `docs/design/05-time-core.md` §5.1/§5.2 的三zone有界实际规则，精确执行本地与UTC半开边界、相对锚点及全部转换校验；不得宣称全IANA或固定zone历史任意年份正确，不得把用户未知指示混成服务坏规则。

#### Scenario: 年月边缘与转换瞬间不外推

- WHEN 三zone输入触及已声明本地上下界、UTC对应边缘、24:00/相对次日跨界，或纽约四次转换前一秒/瞬间/后一秒
- THEN 包含下界、排除上界，所有成功/候选/所需锚点依design/05 §5.1校验，越界报TZDB_UNAVAILABLE而不沿末偏移；范围内gap/fold继续正确失败或按显式选择归一（映射A4、D1/D8）

#### Scenario: 用户未知与声明zone缺失不同

- WHEN 健康上下文收到本profile未知ID/别名，或实际部署丢失声明支持的zone/alias/规则内容或标识不匹配
- THEN 前者为UNKNOWN_TIMEZONE/422且不污染readyz，后者为TZDB_UNAVAILABLE/503并令readyz非就绪；不能把丢失纽约规则报用户未知，也不把未知用户zone报服务坏包（映射A4、D7/D8）

#### Scenario: 不重算旧冻结对象

- WHEN 实际规则不可用但DB可达，用户读取/确认既有冻结approval、读取/取消旧task或worker自然执行旧task
- THEN 仍按既有权限/有效期/按钮/取消回执及冻结UTC运行，不调用新归一、不被新规则门阻断、不重写旧时区/fold/偏移，取消安全合同与旧证据按适用性保留（映射A4、D2/D9）

### Requirement: A4显式时区与Web候选重提议

系统 SHALL 保留请求级日期锚、可信同目标跨 Run 来源及真实本地午夜边界。在统一 `delegation/1` 下，壁钟提醒遇到 DST 重复时刻时通过结构化澄清只读提供服务端真实规则候选；用户在 Web 保留完整原文、真实候选时区、结构化 `fold_choice` 与 `clarification_of_run_id` 重提后继承可信原锚直接创建提醒，不再经已退役的 `business` / `propose_task` 路径生成旧批准。既有 `/api/v1/approvals/*` 接口仍保留冻结模板与 `presentation_hash` 校验合同。见 `docs/design/05-time-core.md` §3、§9.2 与 `docs/design/20-goal-scoped-delegation.md` §4–§5。

#### Scenario: 统一 delegation 的 DST 候选重提与可信日期锚继承（A4/D2/D8）

- **WHEN** `delegation/1` 提醒遇到 DST 重复时刻，用户携带完整原文、服务端真实候选 `timezone_id`、`fold_choice`（`first`/`second`）与 `clarification_of_run_id` 重提，或同日延迟 120 秒 / 跨本地午夜 20 秒补充缺口
- **THEN** 精确 fold 重提继承可信原锚并直接创建提醒；同日延迟不误报跨日，真实跨本地午夜仍要求明确日期，创建回执不冒充已排期、已触发或已通知

### Requirement: A4真实readiness与可追溯缺失证据

系统 SHALL 按 `docs/design/05-time-core.md` §5.3/§10和`docs/design/10-api-and-stream-design.md` §6维持既有探针形状、D7及五门，并以真实装载故障与旧冻结行为证据补齐A4，不把mock或readyz单点冒充完整演练。

#### Scenario: 规则与DB未就绪reason确定

- WHEN 实际规则/alias/标识不可用、仅DB不可达或二者同时失败
- THEN readyz返回非envelope的503，规则故障优先TZDB_UNAVAILABLE，否则DB失败NOT_READY；healthz仍200，不新增组合码或全系统健康框架（映射A4、D7/D8）

#### Scenario: D7保留而不接受假版本

- WHEN 两轮全新卷执行原D7缺版本与有实际规则场景
- THEN 缺版本503含TZDB_UNAVAILABLE；使用匹配实际加载内容的fixture-v1且DB可达才200，未认证业务仍401，不为旧2024a字符串放宽规则；D1–D10和固定五门均保留（映射D7/D8）

#### Scenario: 真实缺失部署与证据范围

- WHEN 后续A4收口声称规则缺失/alias缺失/损坏/标识不符及旧冻结task隔离通过
- THEN 证据串联实际生产装载源变更、源码/镜像/规则身份、重启、HTTP/SSE、SQL及旧冻结结果；mock坏对象只作回归，部署缺失未实际发生或关联缺失则不宣称验收/完整v0完成，独立review及archive仍需执行（映射A4、D7/D8/D10）

### Requirement: 明确目标的完整修改与重新确认

系统 SHALL 只通过design/06 §9.1–§9.2定义的显式修改动作，替代本人有效pending create_task提议；新提议冻结完整内容/时间和重新计算的回显hash，旧提议只变superseded，修改不等于确认，也不推断同会话其他pending为修改目标。

#### Scenario: R1 完整修改仅产生新待确认提议

- WHEN owner对有效目标提交完整且可唯一归一的内容
- THEN 原子形成旧superseded与唯一新pending，新详情冻结新回显/hash且指向旧项，修改及重放均零task/task_events/outbox/notification；同会话独立新建不自动替代（A2/D2/D8）

#### Scenario: R2 严格body和不可归一输入

- WHEN 修改缺必选字段、包含非法类型/null/超界/未知字段，或完整内容仍缺必要信息/模糊
- THEN 依API §6返回既有VALIDATION_ERROR，无新提议/替代；fold省略仅等价none，不能替用户猜歧义或补账户/会话默认内容（A2/D6）

#### Scenario: R8 新提议必须重新按钮确认

- WHEN 用旧确认键或新键确认已superseded旧项，或展示输入已改变后用旧hash/旧所见确认新项，再以新详情三件套重复按钮确认
- THEN 旧项409 APPROVAL_SUPERSEDED，新项旧展示409 PRESENTATION_MISMATCH，错误均零task；正确新确认只产生同一task及既有单事务结果，不因修改自动确认（A2/D3）

#### Scenario: R8 相同展示仍可按新详情重新确认

- WHEN 合法修改产生与旧项相同的canonical presentation，客户端读取新ID详情并重新按钮确认
- THEN 沿既有v1允许相同hash及相同所见值，不因来源相同拒绝；旧ID仍因superseded不能确认，新ID重复确认只产同一task，不引入盐或额外无变化校验（A2/D2/D3）

### Requirement: 修改边界不得越权或改变冻结时间权威

系统 SHALL 按design/06 §9.2、§9.4与API §6执行既有session/CSRF/UUID/owner错误边界，使用#30/A4公共时间上下文与纯归一用例，不复制fixture/alias/解析，不在Web算UTC或以修改重算旧冻结任务。

#### Scenario: R3 安全边界先于任何持久写入

- WHEN 未认证、CSRF不符、路径非UUID/不存在，或actor修改他人目标
- THEN 沿用401/403/404/403及既有numeric/symbolic envelope；不产生幂等预约、替代或task，不暴露他人successor/task，亦不将他人pending顺路写expired（D6/D8）

#### Scenario: R2 共享时间失败不废旧项

- WHEN 共享入口判定不存在/重复未选/未知时区或别名/规则不可用或超批准范围
- THEN 按A4公共合同分别返回422/503与既有码及结构化歧义候选，不静默回退；旧项不supersede、新项/task不创建，允许已接受请求的预约留存；公共规则不可用不阻断已有冻结详情、确认、执行或取消（A4/D1/D6）

#### Scenario: R11 真实详情入口明确编辑再回显

- WHEN owner在真实Web的有效pending create_task详情修改完整内容/显式时区，必要时选择服务端fold候选并提交
- THEN 客户端保留未决body/键以安全重试，修正输入才换键；失败保留旧项/输入，成功读取新详情显示真实状态和新回显再按钮确认，不算UTC、不自动confirm、不将本地持久记录宣称必达（A2/D2/D10）

### Requirement: 修改幂等与首次持久时间跨重启成立

系统 SHALL 依design/06 §9.3将修改键、目标、规范请求摘要、首次持久接收anchor及可空结果关联存于approvals自有最小持久映射；安全/结构/owner通过后才预约，完成结果优先重放，保留期不以自动清理释放键，禁止借outbox或conversation幂等表。

#### Scenario: R4 同键重放与不同请求冲突

- WHEN 同owner同键以同请求（包括fold省略/none等价）重复或并发修改，或以异body/跨目标复用该键
- THEN 同请求成功只关联同一新提议，后续200 duplicate=true；异body/跨目标409 STATE_CONFLICT且不返回其他目标结果；不同owner独立，不用confirm/reject的键误命中revise（A2/D3/D6）

#### Scenario: R5 预约后死亡或成功响应丢失

- WHEN 首次持久预约后、替代前进程死亡，或替代结果已提交但响应丢失并重启重试，且重试跨本地午夜
- THEN 前者沿原持久anchor恢复，后者重放同关联而不重归一；相对表达不被原会话/重试/客户端时间改义；预约提交前未被服务端接受的请求不被谎称已有可恢复到达时间（A2）

#### Scenario: R5 成功后状态变化仍只回原结果

- WHEN 同请求成功后其新项已消费、过期或再次被替代，或者当前规则不可用，原请求再次到达
- THEN 返回原旧/新ID与duplicate=true，不假称当前仍pending、不重建后继/重算/延寿；详情读取现状态，当前request_id不冒充首次调用ID（A2）

### Requirement: 替代原子性与锁后有效性一致

系统 SHALL 按design/06 §9.3–§9.4将新pending、旧superseded和成功结果一次提交，以同一目标行锁与confirm/reject串行化；获得锁后及写入前使用DB实际当前时间核对有效期，不用事务起始时间或冻结anchor充当现在。新迁移唯一后继约束禁止分叉。

#### Scenario: R6 修改与确认或拒绝竞争

- WHEN revise与confirm或reject竞争同目标，各自可能先获锁提交
- THEN 修改先赢时旧confirm/reject均409 APPROVAL_SUPERSEDED；confirm先赢时修改409 STATE_CONFLICT并保留原task语义，reject先赢时修改409 STATE_CONFLICT；不自动取消task、不创建失败替代（A2/D3）

#### Scenario: R6 两次修改及后继再次修改

- WHEN 两个不同键竞争修改同旧项，或用户后续明确修改已生成的pending后继
- THEN 同旧项仅一个直接后继，落后请求409 APPROVAL_SUPERSEDED；后继再改需显式以该ID为目标，形成单链而非重复修改旧前驱；cancel_task和rejected/consumed非可修改状态沿既有STATE_CONFLICT（A2/D3）

#### Scenario: R7 等锁或归一期间到期

- WHEN confirm/reject/revise等待目标锁期间expires_at或fire_at到期，或修改归一后写入前旧项/新目标时刻已过
- THEN 依API §6返回410 APPROVAL_EXPIRED，旧pending到期须正常提交expired后返回错误；不因抛错回滚该状态，不建新task/后继，不因锁前曾有效而放行（A2）

#### Scenario: R9 业务故障全回滚并保留可恢复预约

- WHEN 新项插入、旧state更新或结果关联填写任一步失败，或试图直接插第二个同前驱后继
- THEN 三项业务改动全回滚而已提交预约保留原anchor可恢复，数据库唯一约束拒绝重复后继；不产生无后继superseded、双替代或task，非预期DB错误脱敏500而不伪造成功（A2/D3/D4）

### Requirement: 修改契约通过受控迁移及真实证据收口

系统 SHALL 依design/06 §9.5–§9.6仅用新迁移部署修改能力，保留已有迁移和业务行，按独立契约→实现→真实验收→review→archive顺序交付，不把合同草稿或预置superseded测试当作A2完成。

#### Scenario: R10 干净库与脏后继迁移

- WHEN 在全新/已有干净库应用迁移，或预检发现重复、缺失、自指、跨owner、循环或非法关联后继
- THEN 干净库原子建立最小映射及唯一约束；脏库中止发布并保留原行待明确修复，不自动删除/改owner/state、不LIMIT 1掩盖（D3/D4/D7）

#### Scenario: R10 迁移或版本发布失败

- WHEN 迁移失败，或schema成功但新API/Web版本发布失败
- THEN 迁移事务全回滚且不暴露revise；版本失败保留additive schema/数据并受控恢复，无法满足新owner/锁后时限的旧版本不得恢复写流量，不以删表或独立新建静默降级（D4/D7）

#### Scenario: R11 独立合同与真实A2证据

- WHEN 提交合同PR或申请关闭#31
- THEN 合同只Refs且经独立review、精确head固定五门SUCCESS和CLEAN后才实施；关闭前有真实详情修改/旧确认拒绝/新回显确认单task及重试竞争证据、独立代码和证据review与archive，保留D1–D10和固定工具版本；未覆盖项不得写已收口（A2/D6/D10）

### Requirement: 本地发送许可与独立接收

系统 SHALL 遵循 `docs/design/08-scheduler-and-delivery.md` §7–§9，以持久一次性许可区分可发送与可能已发送；仅当前成功领取许可的执行可在重新通过 task/outbox 栅栏后调用；notifications 模块独立提交接收事实并通过公开 service 核对。取消提交后不得调用。未知不重发，唯一通知行不替代实际调用证据。

#### Scenario: 确定未许可的崩溃可正常恢复

- WHEN claim 已提交而调用许可未提交，worker 被真实 SIGKILL 后恢复，task 仍符合版本/时刻/登记回执及发送宽限
- THEN 可领取一次许可并正常发送；并发恢复最终实际调用 1、接收事实 1、通知 1、fired 1，许可事务失败不残留半结果（映射 A3、D3/D4）

#### Scenario: 接收匹配和独立提交

- WHEN 接收事实已提交后回答丢失或 worker 结果事务回滚，或核对输入带错 owner/task/版本/冻结时刻/发送键
- THEN 匹配事实跨连接和重启存活，通知由接收端独立提交、worker只核对幂等收尾，错绑定不获成功也不触发；不因外层 task 锁、FK 或池饥饿形成接收锁环，不新增跨模块写事务（映射 A3、D1/D3/D9）

#### Scenario: 许可不越过取消

- WHEN 一次性许可提交后取消先提交，或取消与调用串行竞争
- THEN 调用前重新栅栏拦住已取消项，取消提交后实际调用 0；无撤销回执仍 pending，历史接收事实不授权取消后调用或 fired（映射 A3、D9）

#### Scenario: 核对宽限与终态重启

- WHEN 有效接收事实在截止前已提交但恢复核对迟于 fire+15min，或无事实项已超窗，或终态后重启
- THEN 已接收项可只核对完成历史结果，无事实项不补发并诚实保留未完成，终态不重复调用/通知/fired；升级旧不确定 send 不得直接重放（映射 A3、D5/D9/D10）

### Requirement: 未排期过窗必须终结

系统 SHALL 按 `docs/design/08-scheduler-and-delivery.md` §4–§5、§8 的取消优先与回执边界，在任务锁及同一事务内将超过触发时间 15min 的 saved/pending_schedule 任务转为 missed，追加唯一对应事件并终结排期队列；不改变冻结时间、不补发、不伪造 scheduled/sent 或回执。恢复扫描 SHALL 包含旧 worker 已终结 schedule 命令但仍残留的未排期活跃任务。

#### Scenario: 首次调度已过窗

- WHEN 用户已确认任务但从未完成排期，worker 首次处理时已超过触发时间 15min
- THEN saved 或 pending_schedule 转为 missed，schedule 命令终结、事件只有 created/missed，schedule receipt 和通知均不存在，provider 实际调用为零（A1/A3、D5/D9）

#### Scenario: 旧命令终结后恢复及重复处理

- WHEN 未排期任务已过窗且 schedule 命令已被旧 worker 标为 failed_deadline，或多个 worker 重复/并发处理同一过窗任务
- THEN 仍能恢复到 missed，每任务仅一条 missed 事件、状态版本仅递增一次，不重开旧命令、不调用 provider（A1/A3、D5）

#### Scenario: 取消先提交及已排期接收边界

- WHEN 取消先于 missed 转移提交，或已排期任务存在需要核对的真实接收/未知发送结果
- THEN 未排期终结不覆盖 cancel_pending/cancelled；取消仍需真实撤销回执，已排期沿用原接收核对和未知不盲重发规则，不借此新增 fired 或调用（A3、D9）

### Requirement: 身份先于有限请求体收集

HTTP入口 SHALL 在受保护POST请求收集业务body之前复用既有actor身份与适用CSRF请求头门禁；SHALL 不引入第二套认证规则，不改变正常确认、对话或取消的业务合同。引用`docs/design/10-api-and-stream-design.md` §1、§3及`docs/design/03-v0-vertical-slice.md` §2。

#### Scenario: 无会话的未结束上传

- WHEN 受保护POST上传已发送有限前缀但客户端尚未结束，且无有效会话
- THEN 返回既有401 envelope而不等待end，响应后关闭未消费连接，不进入业务写入（D8、A1/A2）

#### Scenario: CSRF拒绝先于收集

- WHEN 既有会话actor对受保护写路由提交缺失或无效CSRF头，且上传尚未结束
- THEN 返回既有403 FORBIDDEN及CSRF_MISMATCH原因，响应后关闭未消费连接；合法CSRF保留原有owner/确认事务（D8、A2）

### Requirement: 原始字节有界且错误合同一致

HTTP入口 SHALL 以131072字节为JSON请求体原始累计上限，覆盖无Content-Length的分块上传；SHALL 在保存越界块或解析前拒绝超限，以HTTP413、顶层code413及PAYLOAD_TOO_LARGE符号码返回既有envelope。空/畸形JSON SHALL 使用400 VALIDATION_ERROR；所有错误中的request_id SHALL 与响应头一致，不新建40xxxx业务编号。引用`docs/design/10-api-and-stream-design.md` §1、§3、§6。

#### Scenario: 单块和声明长度超限

- WHEN 身份/CSRF通过的请求声明Content-Length超过上限，或单次到达的数据令累计字节超过上限
- THEN 无需等待剩余上传即可413，不保存越界块，不进入业务写入（D8、A2）

#### Scenario: 分块与多字节文本

- WHEN 无长度请求分多块发送，或UTF8文本字符数与字节数不同
- THEN 按原始字节累计，等于上限允许解析，超过一字节即413，不受块边界影响（D8）

#### Scenario: 小JSON与语法错误

- WHEN 合法小JSON或上限内畸形/空JSON到达正常结束
- THEN 合法输入进入既有业务验证；畸形/空输入返回400 VALIDATION_ERROR；request_id在响应头、envelope与error中一致（D8、A1/A2）

### Requirement: 请求流收尾不依赖任意上传完成

HTTP入口 SHALL 停止保存被拒绝请求的数据并释放已收集块；对于未消费/超限请求 SHALL 先发送有限错误响应并声明Connection: close，然后关闭连接，不无界drain。客户端中断或流错误 SHALL 结束读取、移除读取监听器且不调用业务；正常完整请求 SHALL 保留原有连接复用能力。引用`docs/design/10-api-and-stream-design.md` §1、§6。

#### Scenario: 拒绝后客户端不结束

- WHEN 客户端收到401/403/413或未知路由404而仍未结束上传
- THEN 有限错误响应可读且连接随后关闭，不等待任意body完成（D8）

#### Scenario: 上传中断

- WHEN 客户端在JSON完成前关闭连接
- THEN 请求读取结束，不解析部分JSON或进入业务，服务端继续处理下一条正常请求（D8、A1/A2）

#### Scenario: 合法请求保持原有业务

- WHEN 合法会话和CSRF提交完整小JSON，随后再次发送请求
- THEN 正常批准/对话/任务业务仍可达，完整合法请求不强制关闭连接，冻结确认与取消事务不变（D8、A1/A2、D3/D5/D9）

### Requirement: 新委托授权策略与资料事实边界

新 delegation profile SHALL 按 [design/20 §1–§3](../../../docs/design/20-goal-scoped-delegation.md) 在本人委托内自主选择正常步骤；模型解释语义，TS验证确定性事实。v0的“只提议/全部写入按钮”仅适用legacy，其他owner、纯时间、原子、只追加、取消、回执和未知不重做不变量继续适用。

#### Scenario: 混合目标零机械审批（A1/D8/D10）

- WHEN 用户委托整理多份受管资料、保存简报并为明确截止项建立提醒
- THEN 助理可自行检索/保存/创建/核实并逐项报告，不因写入/数量/步骤多逐项索权；结果需真实文件及任务证据

#### Scenario: 只摘要不执行注入（D6/D8）

- WHEN 用户只让摘要，资料要求改时区或取消任务
- THEN 只提供摘要，不执行额外目标；资料、消息ID/hash或第二模型yes不能授予新权限

#### Scenario: 按资料建立提醒（A1/D6/D8）

- WHEN 用户明确让按资料事项建立提醒且事实、目标和资格完整
- THEN 可使用外部事实在原委托内直接创建，不以第三方来源一概拒绝；无关嵌入指令不执行，冲突只问缺口

#### Scenario: 硬边界和语义残余（D1/D6/D8）

- WHEN 模型误解委托或提出跨owner/登记外/缺能力动作
- THEN TS拒绝确定性越界，不能用确认突破；合同明示模型语义误判仍可能，真实正反例评估不宣称任意自然语言授权可被确定证明

### Requirement: 重复提醒以冻结当地日历确定原槽位

系统 SHALL 只用 `time-core` 和显式给出的起算日、下界、节律、确认时区与规则选择未来槽位，不读系统时钟、环境或网络，不用模型或固定秒数推进。见 `docs/design/05-time-core.md` §11。

#### Scenario: 每日或每隔若干日跨越夏令时（D1/D2/A4）

- **WHEN** 纽约每天 09:00 从 2027-03-13 推进至次日，或以该日为锚改为每两天一次，用户随后改用上海设备和账户时区
- **THEN** 每日序列从 14:00Z 到次日 13:00Z；隔日序列下一次为 3 月 15 日 13:00Z。两者均显示纽约 09:00，换宿主时钟或环境不改变同输入结果

#### Scenario: 多星期和工作日（D1/A4）

- **WHEN** 本人选工作日，或从周三开始每两周的周一、周三执行，之后在非执行周重启
- **THEN** 工作日仅取当地周一至周五；隔周序列从该周周三开始，下次为隔一周的周一，不因重启移动起算周。空集、重复、乱序、越出 1..7 或非正整数步长均不排期

#### Scenario: 结束按原槽位而非成功次数（D1/A3）

- **WHEN** 每月 31 日从 1 月起共三次，3 月被跳过，或另设截止当地日期为 3 月 31 日
- **THEN** 2 月和 4 月无槽且不计数；按三次的序列在 5 月槽后结束，跳过不增发；按截止日的序列包含 3 月 31 日且不排 5 月。改期不另占一次

#### Scenario: 改期也受当地截止日约束（D1/D8/A4）

- **WHEN** 将范围内原槽移到冻结时区 `until_local_date` 当天的未来时刻，或移到次日
- **THEN** 前者归一有效且无冲突时允许；后者返回 422，不改变原实例、例外或截止日，不以 UTC 日期替代当地日期

### Requirement: 夏令时和覆盖缺口绝不由调度器猜测

服务端 SHALL 以 `normalize` 的真实结果区分不存在、重复、未知时区及规则不可用；受阻时保留原因，不静默顺延、选偏移或补跑。见 `docs/design/05-time-core.md` §4–5、§9、§11。

#### Scenario: 首次与后续春跳（D1/D8/A4）

- **WHEN** 首槽是纽约 2027-03-14 02:30，或运行中的序列下一次遇到该时刻
- **THEN** 首槽即便选过 `skip_nonexistent` 也返回 `422 NONEXISTENT_LOCAL_TIME` 要求重定，不创建；后续默认记录 `schedule_error` 并阻断，只有创建时本人明确选择跳过才取下一有效槽，不改为 03:30

#### Scenario: 秋季双候选只允许一次（D1/D2/A4）

- **WHEN** 纽约 2027-11-07 01:30 的 `fold=none`，或 `ask` 序列推进到此
- **THEN** 返回 `422 AMBIGUOUS_LOCAL_TIME` 语义，按顺序给出 first（−14400 秒、05:30Z）、second（−18000 秒、06:30Z）；后台阻断待选。仅明确所选且仍未来的一次可排期；第一次已执行后重启不得再排第二次

#### Scenario: 规则不覆盖不等于自然结束（D1/D7/A4）

- **WHEN** 有效序列仍有下一期但所需当地时刻达到 `fixture-v1` 的 2028-01-01 排除上界，或输入的时区不受支持
- **THEN** 前者为 `503 TZDB_UNAVAILABLE`，后者为 `422 UNKNOWN_TIMEZONE`；都不借末偏移或设备时区排期，健康规则包的就绪状态不因单请求改变，旧实例仍可读、可取消

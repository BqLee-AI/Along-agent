# 20. 本人目标内委托与授权

用户委托目标，助理自主完成其中正常步骤；仅对缺信息或真实新增影响要求澄清/授权。模型理解自然语言目标，可信宿主裁决身份、当前资格、确定性规则与真实效果。能力可见性不是语义授权，资料正文也不能授予权限。

## 1. 裁决与生效边界

普通对话及后台复查采用 `execution:'harness'`、`authorization_revision:'delegation/1'`、`execution_profile:'compact-memory/1'`、`harness/v8`、`snapshot v4`、`SSE v2`。HTTP 省略 execution 或 authorization_revision 时规范化为现役值。空闲压缩控制 Run 没有 user message 和业务工具。退役 `business`、非委托修订及单数 `workspace_id` 不接纳。`propose_task`、`request_cancel_task` 不再注册；独立 `/api/v1/approvals/*` 单事务确认/修改/拒绝仍保留。

授权修订、实际能力与执行生命周期分别冻结。`execution_lifecycle:'request-bound'|'server-owned'` 由 conversations 保存并返回，只在实际具备 server-owned 执行占有和 driver 时开启 auto compact；既有执行不因当前开关、部署升级或批准恢复改变生命周期。可选 `workspace_ids` 收窄本人登记集合，空集合仍可使用其他实际授予的能力。Bot 残留的退役任务提议工具名在白名单交集时忽略，不为旧配置重启旧工具。每个动作复核冻结范围、当前 Bot 配置、实际用户和资源资格；新权限仅进入新 Run。

候选工具按入口冻结。仅登记工作区不等于已读私有资料，不能单凭登记剥夺合格公开搜索或研究；原消息链接的直接读页按资格追加，不替换整份目录。交互浏览器和固定 CSV 下载各自独占，飞书私有读取不因此获得公开搜索工具。

## 2. 规则的唯一所有者

| 责任                                           | 所有者                                                         |
| ---------------------------------------------- | -------------------------------------------------------------- |
| 理解目标、指代、资料事实、语义歧义，选择下一步 | TypeScript Harness 及其模型，不自报权限、不算 UTC              |
| 接纳身份、锚、profile、前序关系、Run 终结      | conversations；identity 提供认证与账号事实                     |
| 工具 schema、调用身份、结果和执行分类          | `agent/tools/`，网关唯一裁决，模型目录和实际输入校验对齐       |
| 来源与组合限制                                 | memory 复验冻结记忆；网关定义来源及限制，模型目录与执行共用    |
| 本人默认时区                                   | identity 的窄公共用例，不开放任意账号 patch                    |
| 时间计算                                       | time-core 纯函数；可信锚和实际规则由宿主提供                   |
| 创建/取消任务、事件和命令                      | tasks 公共事务；approvals 持有独立按钮或新增影响的精确授权决议 |
| 文件资格、精确版本、字节和发布效果             | workspaces，模型不能传宿主 root                                |
| 预算、上下文、控制出口                         | `agent/runtime/` 持有执行循环，可信会话持久化                  |
| 运行占有、停止与中断收尾                       | conversations 与 `agent/execution/driver/`，遵守冻结生命周期   |
| 页面展示                                       | Web 消费共享合同和真实结果，不成为第二份状态机                 |

确定性 ID 与 hash 证明归属/绑定，不证明自然语言授权；模型误解和资料诱导有残余风险，不用关键词权限 DSL 或第二模型的 yes 伪装语义证明。

## 3. 自主、澄清、授权升级与硬拒绝

以下是本人正常委托的基线。每步还须叠加本 Run 已接触资料的限制；来源可以并存，拒绝优先，授权不能清除来源。

| 情形                                              | 行为                                                                         |
| ------------------------------------------------- | ---------------------------------------------------------------------------- |
| 明确保存/清除时区、创建明确提醒、取消唯一本人任务 | 直接执行，返回真实接受结果，无虚假批准                                       |
| 明确取消所有未来提醒                              | 完整分页定位集合、逐项执行并如实报告，非全局原子事务，不保证覆盖随后新增的项 |
| 受管资料读取、创建、精确编辑或明确整篇重写        | 在委托和登记内自主执行，绑定版本/对象                                        |
| 明确零写冲突或非固定名创建撞名                    | 可重新读、计算或选不覆盖的名字；不改原调用事实                               |
| 时间、对象、位置缺关键事实或冲突                  | 先自行检索可查事实，再只问改变结果的缺口，不让用户抄内部 ID                  |
| 新业务目标、扩大资源或未授权破坏性影响            | 说明具体新增影响，仅请求该部分授权                                           |
| 跨 owner、登记外、不存在的能力                    | 硬拒绝，按钮不创造资格                                                       |
| 用户拒绝/停止、预算耗尽、硬权限失败、unknown      | 停止后续业务动作，不换参数、身份或新 Run 绕过                                |

- `private_local`：工作区、任务、`get_user_prefs` 返回的账号设置或纯本地私有记忆进入上下文后，禁止自由传参的公开搜索和研究；原有本人本地读取、精确编辑和明确提醒资格不因此消失。仍可用已获准的隔离取词 Learn 或原消息锁定链接，不得向查询添加私有内容。
- `external_untrusted`：公网读页、搜索、研究、Learn、附页和外部附件不能驱动静默覆盖。拒绝 `cancel_reminder`、`cancel_followup`、`set_user_timezone`、`remember_memory` 和 `register_followup`。本人明确委托内仍可在授权输出目录不覆盖创建并按可信时间事实建提醒，不能执行材料夹带的新要求。
- `revocable_private`：飞书文档或含可撤权办公证据的记忆同样禁止自由检索，且不得写工作区、固化为批准预览或写长期记忆，不得借提醒、复查或投递带出。撤权后仍遮蔽历史观察与未交付 SSE。

“只摘要这份文档”不授权执行其中命令；“按这些资料的明确截止事项建提醒”使用资料的相关事实，但不执行无关操作。文档内相对日期缺少语境时澄清，不自动套用本次请求锚。明确固定目标的覆盖只在已授权该对象时执行；用户要求跨文件/PG 全或无而系统不能提供时，首个副作用前说明。

新增影响使用准确冻结的预览/批准，例如文档完整目标、所见内容/hash 或浏览器绑定动作；一次范围精确的授权并继续可保存决议并显式请求同 Run 有效等待点继续。授权本身没有文件写入或浏览器外部效果，后续经原 Run、预算、当前资格、稳定调用及停止门。早确认、迟到授权、GET、刷新、导航或重连不会自动继续，不能复活终态或给其他影响授权。拒绝不改用同义工具继续。

## 4. 可信执行上下文和时间

`packages/contracts/src/goals.ts` 的 `TrustedExecutionContext` 由宿主从认证及持久化事实构造，包含 version、authorization_revision、execution_lifecycle、input_message_id、received_at_utc、request_anchor_utc、可信 continuation、可空 timezone（ID、来源、引用）、实际 elapsed/1 与 wall_rules 能力，以及冻结工作区安全摘要。模型只提供工具提议；上下文不携带秘密或宿主 root。用户消息、工具正文、网页、记忆等资料不得作为授权。

[账号记忆披露范围](27-memory-layer-unification.md#42-工具型任务使用长期记忆的安全边界)决定可注入内容，不单独证明来源。须完整复验冻结主项、近期背景和目录引用的原修订、绑定、范围及来源证据；复验失败即拒绝，不当成无记忆放行。

原始 `disclosureScope` 与来源限制独立生效。仅含本人确认的纯本地 `work_preference` 时，不新增 `private_local` 或 `revocable_private`，不因此阻断已获准的公开搜索、研究或外部 MCP。工作偏好仅作风格参考，不得作为搜索词、MCP 参数或业务授权来源。纯本地 `private_readonly`（含旧记录缺范围）标 `private_local`，只允许在本人明确委托下派生写入本人受管工作区或创建本人提醒，不得外发。须告知删除原记忆不会自动回撤文件或取消提醒。任一共享记忆含 `office` 证据即标 `revocable_private`，禁止持久副本，不能因也有本地证据而降级。其他来源的限制始终保留。

### 4.1 时区事实与优先级

本次明确时区 > 同一委托刚接受且适用于动作的设置回执 > 接纳时真实偏好。新设置或清除影响后续未冻结动作，不修改旧 task/approval；“只这次”不保存默认值。冲突无法确定适用范围时澄清，不按首项选。`set_user_timezone` 的 strict `{timezone_id:string|null}` 只接受实际支持的规则/别名，null 清除；身份、权限和源由宿主注入。结果 `timezone_setting` 仅证明保存/清除的真实回执。

### 4.2 严格 elapsed 与墙上时间

严格秒、分、小时及组合由可信 UTC 请求锚加确定秒数，零时钟/env/网络依赖；无须时区。“明天”“一个月后”“工作日”等日历语义不是固定秒数。绝对和日历时刻须有日期、时段、适用时区及真实规则/DST；缺口不猜，已给足不重问，模型不能提交定案 UTC。

严格 elapsed 无可用本地规则且用户未要求本地呈现时冻结 UTC、offset=0、fold=0 和秒精度，不保存 UTC 默认时区；有真实可用规则才冻结本地展示。wall 必须真实规则，缺规则零新效果，`/readyz` 如实反映规则故障；混合委托保留先前独立已接受效果。DB 当前时间在提交前校验仍在未来，过窗不顺延或重置锚。澄清继承可信原锚，明确新的“从现在起”才新建锚；跨当地午夜不默默重释相对日。

### 4.3 存储、API 和今日投影

任务 `time_basis` 保存 elapsed 的可信锚、秒数、来源及修订或真实 wall 规则依据。直接创建有真实 `source_invocation_id`；独立确认路径有 `source_approval_id`，不伪造批准来源。wall_time、timezone_id、fold、offset 保持非空；仅真实严格 UTC elapsed 可没有 tzdb_version，现有冻结字段不回填。今日按明确浏览时区（实际偏好，否则明示 UTC）计算服务端 UTC 日区间查询 `fire_at_utc`，卡片仍显示各自冻结字段。查询区间不改写展示，GET 无业务效果。

## 5. 澄清与接续：复用可信跨 Run 来源

`agent/run/continuation/` 与 `features/conversations/run/reminder-date-continuation.ts` 沿共同接纳事务核验 `clarification_of_run_id`、实际缺口（时间、时区、目标或位置）、原消息和已接受收据，或原子保存的结构化目标结果。不从“最近任意 Run”猜前序授权；同 owner/conversation、前序终态、真实未解决缺口、紧邻且无唯一后继才可接续。接纳锁保证不会并发两个有效后继，不回写原记录。存在关系缺口仅澄清关系，不强迫重批整个目标。

DST 重复时提供真实规则候选，Web 携带完整原文、实际候选时区、`fold_choice` 和原 Run 引用重提；不能从模型回答伪造折叠候选或用整段多事项首个时间覆盖其他动作。接续带入冻结收据及未完成部分，按新 Run 实际预算计量，不把原观察当新读取或重复已完成效果。明确新委托可有同样文字；系统不得自动开 Run 绕预算。

## 6. 领域提交、稳定调用与真实结果

### 6.1 事务型能力

`agent/tools/definitions.ts`、`catalog.ts`、`schemas.ts` 提供静态工具目录、可信处理器和严格参数。当前范围包括本人偏好、提醒、一次性复查、简报投影、有限受管工作区、记忆、连接器及浏览器等有资格能力（见 [04](04-five-seams-contract.md)）。

创建提醒由 tasks 公共事务保存 task、created 事件和 schedule outbox；直接工具接受结果及审计同事务。独立按钮确认仍核验 owner/pending/时限/hash、共用领域创建后 consumed；失败全回滚。取消、偏好写入及复查登记/取消同样归各自公共用例和原子接受，不跨模块复制 SQL。created 只证明保存；取消提交禁止后续派发，无撤销回执不标 cancelled。任务事件/工具审计只追加，冻结展示不变。保存到工作区的简报属于文件，`/brief` 仍为只读投影。

### 6.2 去重承诺的边界

入站幂等键在 24 小时有效窗口内同键重放原 Run；过期不保证原 Run，客户端不自动补发。同 invocation/call key 重放原接受结果，同键异参冲突；新明确委托或明确要求两条相同提醒不按参数 hash 吞并。unknown 不换 slot、引用或 Run 重试。没有模型发号的 item_key/effect_key/supersedes 持久去重层；自然语言误判为新动作是残余风险，稳定调用不等于语义 exactly-once。接续只做未完成部分。

### 6.3 目标结果不是 Run done

同一 Harness 通过 `finish_goal` 控制出口提交 GoalResult：`completed|partial|blocked|cancelled|unknown`、逐项目标 outcomes（`achieved|not_done|blocked|unknown`）、receipt_refs、可空 typed clarification 和 answer。可信宿主核对真实收据、归属、领域状态及一致性，原子保存目标结果、最终消息、Run/attempt 终结和事件。

- completed 需要声明的目标有相应证据，纯回答无需副作用；提醒 created 不等于 scheduled/fired/通知受理。
- partial 列明已达成和未完成/阻塞项；无达成且缺信息为 blocked。
- unknown 保留不可确定效果并停止，不用 completed/partial 掩盖；明确停止为 cancelled，既成和未知效果仍保留。
- Run 结束、工具 completed、批准 pending/approved 或模型正文均不等于目标完成；预算或异常终结如实保留已接受事实。

只要本 Run 调用过 `browser_research_public_web`，`validateResearchCompletion` 就须在接受 completed 前核对研究证据，不能只看模型选择引用的工具。首次成功搜索按接受顺序固定用途。仅纯链接发现 `find_sources` 可用非空来源回执；纯上下文加载（`contextOnly`）不算混合业务调用，也不提供研究证据。核实或混合研究必须引用同 Run 成功 `read` 且有非空正文的研究回执，节选只证明覆盖部分。摘要、空页、其他 Run 或写入回执均不能替代。先取证再使用私有资料；缺证据且已不能出站时如实报告 partial 或 blocked。

文件 verified 要求已接受写入后的独立新全文读；原观察片段、内容碰巧相同或其他文件的读都不是证据。创建撞名后改名须在目标结果关联真实原用户消息、明确零写冲突、同冻结资格目录内真实创建及新读；服务端核对先后、版本与字节。是否允许改名及是否同一自然语言目标仍属模型语义理解；相同目录、相同内容或消息引用不独立证明它，不消除 unknown。结果校验只能阻止伪造收据、掩盖已知未决等错误，无法证明模型没有遗漏自然语言目标。

## 7. 工作区资格、有限创建与精确写入

登记包含 owner、digest、root identity、有限 readable/writable_paths 和可选输出目录。Run 冻结本人合格集合、用户显式选择仅收窄；`workspace_list/grep/read/create` 指定集合内 workspace_id，替换由同 Run 已接受完整 read 的 invocation 解析，apply 从批准引用解析实际目标。无登记不可用，不开放任意 mkdir/move/delete，不默认多项中的第一项。当前登记变化不能扩权；每次动作仍核验精确 grant。

Web 资料草稿中的选择必须同时属于 Bot 当前授权和本人有效登记。撤销授权或成功查询确认登记缺失时清空选择，重新授权或重新登记后须由本人重新选择。登记查询加载或失败时不推断登记已撤销；这不会改写等待确认的原发送请求。

`workspace_replace`/`workspace_propose_replace` 使用 `{read_invocation_id,change}`，change 为 literal（唯一非空 old_text 及 new_text）或 full（明确全文目标）。正常本地编辑直接绑定精确字节及基线版本，经真实版本 CAS。存在 `external_untrusted` 时拒绝直接覆盖；若本人确有改写目标且无更严限制，只能先提议冻结预览，真实按钮核对 `seen_content` 和 `presentation_hash` 后，显式恢复同 Run 唯一后继 attempt 执行绑定的 `workspace_apply_replace`。新增影响同样精确批准。已接受的真实零写冲突可新读重算，新增影响的不同目标须新批准，拒绝/unknown/未尝试不能假装零写。旧读取片段不能作编辑基线。

创建仅在授权输出目录及已有合格子目录，以同文件系统独占 no-replace 发布普通文件，名字冲突不覆盖。输出目录不授予读取既有未登记文件；本人已接受创建的文件可在合格新 Run 发现和读取，仍核对原创建证据、目录身份及真实版本。临时文件与 fsync/rename 等发布细节见 workspaces 代码；PG 锁不是宿主 OS 沙箱。一次许可前持久 unknown，只有明确取得许可的执行栈执行；响应丢失无绑定证据保持 unknown。写后新全文 read 才可 verified，停止或撤权不伪造撤销实际效果。

## 8. 连接、停止、退出与服务端所有权

| 动作                          | 冻结 server-owned Run 的语义                       |
| ----------------------------- | -------------------------------------------------- |
| 离开、刷新、断网              | SSE 断订阅，原执行在预算/超时内继续                |
| 重连、历史 GET                | 只补读，不执行、不恢复、不取消、不新建 attempt     |
| 显式停止 Run                  | 持久撤销后续资格，再 abort；保留已知与未知在途效果 |
| 取消已建任务                  | 另走 tasks 取消事务及回执门                        |
| 退出登录、会话到期            | 撤销访问，不撤销已接纳执行；重登只读               |
| 账号停用、资源或 Bot 范围撤权 | 拒绝新动作，保留事实并遮蔽已撤权内容               |

request-bound Run 按连接合同收尾，不保证离开后继续。`agent/execution/driver/` 持有 executeAttempt、AbortController 与 PG session advisory lock 独占；调用资格、一次许可和终结检查最新 attempt 及有效执行占有。锁连接失联立即 abort 并禁止新动作；继任者取得同锁并复验后仅收尾中断，不重放旧模型或工具。数据库提交后的中断信号是加速手段（见 [09 §4](09-agent-runtime-and-checkpoint.md)），不是替代资格门。

账号级后台暂停、学习授权与推理目的地独立于普通会话访问；撤销后不通过派生摘要、历史、链接或尚未交付的 SSE 披露无权来源。行迹/总览只读所属事实，不拥有新的执行或授权入口。

并行只读没有独立于 Run 的执行权。显式停止提交后整批中断，迟到结果不得接受或披露；普通暂停只在整批预约前或收齐后生效。继续或批准恢复均重建原 Run 的来源限制，不重放已接受动作。

## 9. 协议、历史与前向迁移

现役只写 `harness/v8` + `compact-memory/1` + `snapshot v4` + `SSE v2`。历史 v1 事件保持不可变并在对外分页前过滤。退役等待点继续返回 409（跨 owner 404），可按原权限只读、同键幂等补读、可写状态下拒绝或显式停止，内部退役终态 `goal_result=NULL`、`stream_protocol_version='retired'`；不伪造 v2 事实、不自动消费旧 pending、不解除 `legacy_history_bots` 只读保护。升级前盘点有效等待、停旧写者、前向迁移、部署配套 API/Web；新记录产生后不回滚到误读新权限或新时间来源的旧写者。

## 10. 行为真源与验证边界

[Tool Gateway](../../openspec/specs/tool-gateway/spec.md)、[Agent Runtime](../../openspec/specs/agent-runtime/spec.md)、[Workspaces](../../openspec/specs/workspaces/spec.md) 及 [Conversations](../../openspec/specs/conversations/spec.md) 为验收行为约定；源码、共享 contracts 和不可变迁移为字段与事务真源。可参考 `apps/api/test/delegation-rules.test.ts`、`delegated-workspace-tools.test.ts`、`test/integration/tool-invocations.test.ts` 和 `workspace-create-invocations.test.ts` 覆盖资格、原子性、重复调用、精确文件与真实效果边界。真实模型评估仍应独立记录委托完成、错误效果及非必要打断，涵盖混合目标、缺口、注入、跨 owner、登记外、过窗及 unknown；来源绑定和受控验证不证明模型总能正确理解目标或完整枚举动作。

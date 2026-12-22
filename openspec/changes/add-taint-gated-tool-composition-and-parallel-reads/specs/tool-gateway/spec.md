## ADDED Requirements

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

网关 SHALL 对每个工具明确 L0 本人只读、L1 受控公开读、L2 本人受控写或 L3 批准及特殊隔离的策略类别。模型目录、新预约、执行、出站及接受前 SHALL 共用同一规则，从可信冻结事实和本 Run 接受账单调归并 `external_untrusted`、`private_local`、`revocable_private`。原始 `disclosureScope` 与 `hasOfficeEvidence` SHALL 独立于来源集合保留并复验，披露限制、来源限制、冻结与当前资格取交集；不得从污点反推披露范围或以集合未变跳过复验。见 [design/04 §3](../../../../../docs/design/04-five-seams-contract.md)。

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

网关 SHALL 仅允许合法绑定、复验证实纯本地的 `private_readonly` 账号记忆在本人明确委托下派生写入本人受管工作区或创建本人提醒，仍须满足原目标、资源、时间和批准条件。系统 SHALL 禁止通过自由参数、公开搜索或研究、外部 MCP、外部投递通道带出私人资料。含可撤权办公证据时禁止任何持久化业务写入和副本。见 [design/27 §4.2](../../../../../docs/design/27-memory-layer-unification.md#42-工具型任务使用长期记忆的安全边界)。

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

组合委托 SHALL 保持[安全内核](../../../../specs/v0-safety-contract/spec.md)的独立确认单事务、时间纯计算、事件只追加、取消优先与回执门、冻结展示五项约束。工具并行不改变任何提醒写入的授权或事务边界。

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

## MODIFIED Requirements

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

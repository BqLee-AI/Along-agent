## MODIFIED Requirements

### Requirement: 面向用户目标的确定入口

系统 SHALL 默认提供真实Agent对话；Web 全部对话发送入口（普通对话 `chat`、提醒快捷入口 `reminder`、资料快捷入口 `document`、浏览器任务 `browser`）SHALL 统一按 [design/20 §3、§7](../../../docs/design/20-goal-scoped-delegation.md) 的 `delegation/1` 契约（`{ execution: 'harness', authorization_revision: 'delegation/1' }`）接纳，不让手动资料模式/工具选择成为合法目标前置。选择与填写本身不执行；显式选择已读取真实资料登记、不可用失败、历史 Run 只读查看与后端既有兼容接纳合同保持不变。

#### Scenario: 统一目标委托入口、委托权限判定与显式资料登记（D6/D8/D10）

- **WHEN** 用户直接发送普通对话，或通过提醒/资料/浏览器快捷入口明确发送消息
- **THEN** 全部 Web 新发送均以 `{ execution: 'harness', authorization_revision: 'delegation/1' }` 接纳；普通对话不要求先选工具或资料登记；提醒快捷入口的菜单可见性、直接 query 进入、发送资格与不可用提示统一按 `delegation/1` 提醒创建能力（`create_reminder`）判定（不沿用 legacy `propose_task`），不再退回 `business` 或禁止搭配已选个人技能，且帮助文案如实说明 `delegation/1` 行为而不承诺“批准前不会登记提醒”；资料快捷入口仍须用户显式选择已读取的真实登记（不得默选首项），以 `workspace_ids: [workspaceId]` 提交并在发送前拦截与本地文件附件的非法组合，同时展示 `readable_paths`、`writable_paths` 与 `output_directories` 并在文案中明确区分“委托范围内直接执行修改/创建”“范围外新增影响经精确预览后一次授权并继续（授权不等于已保存）”与“legacy 文档批准独立审阅并显式继续”；表单入口 query 不修改历史 Run，不因目标切换继续旧 Run 或重发旧消息

#### Scenario: 普通时间澄清显式接续与 DST 歧义重提（D1/D8/D10、A4）

- **WHEN** 用户在 `delegation/1` 对话或提醒/资料入口收到普通 `time`/`timezone` 缺口澄清（或 `destination`/`target_selection` 澄清），或收到 DST 重复时刻候选，亦或直接发起独立新请求
- **THEN** 普通时间/时区缺口允许用户显式关联可信前序 Run 并携带 `clarification_of_run_id`（兼容同日延迟、跨本地午夜、来源不唯一拒绝与部分完成后仅补未完成事项），独立新请求不自动关联最近一次 Run；DST 重提保留完整原文、真实候选 `timezone_id`（作为 `confirmed_timezone`）、`fold_choice`（`first`/`second`）与 `clarification_of_run_id`；除 DST 歧义澄清重提外不再由前端覆盖已持久化的个人档案时区

#### Scenario: 跨版本遗留待重试请求的只读核对边界（D6/D8/D10）

- **WHEN** 浏览器从 `sessionStorage` 恢复旧版本遗留的待确认发送记录（`execution: 'business'`、缺少 `authorization_revision: 'delegation/1'` 或携带旧单数 `workspace_id`）
- **THEN** 新版 Web 识别该遗留待确认记录，保留只读历史核对与事实状态说明，禁止自动重发、同键改写授权范围或静默换键，且在核实原结果前不引导用户重复执行同一目标；既有 `delegation/1` 待确认记录继续支持原请求体同键显式重试

#### Scenario: 没能力和真正多义（D1/D8/D10）

- **WHEN** 没有可用登记/依赖不可用/当前资格拒绝，或有多个合理目的位置
- **THEN** 准确说明不可用或只问位置，不假报空资料、默选第一项、切换执行器或接收任意宿主root

#### Scenario: 模型或资料不可用（D8/D10）

- **WHEN** Agent 路径缺模型/运行依赖，或资料路径没有可用登记、登记读取失败、当前授权被拒绝
- **THEN** 展示有事实依据的不可用原因和配置/读取指引，不假报空资料或成功，不切换到提醒或其他模型，不允许输入任意宿主 root 扩权

### Requirement: 当前 Harness 提醒等待点的就地明确确认

系统 SHALL 允许用户在当前选中的 Harness 提醒批准等待点完整审阅冻结内容，再通过明确的“确认创建并继续”或“确认取消并继续”按钮授权这条提醒并继续原 Run。确认只使用所见原冻结正文与展示校验信息，不以摘要、聊天回复或 DOM 重建授权内容；一次点击不是免批准，也不授权文档或后继提议。沿用 design/09 §6、design/17 §5–§7 与既有批准/恢复 API，不新增执行事实或前端领域状态机。

#### Scenario: 完整审阅后明确创建或取消（D2/D5/D8）

- **WHEN** 当前选中 Harness Run 已挂起于提醒批准等待点，用户在桌面或约 375px 窄屏审阅提议
- **THEN** 原话、冻结时间与时区、完整冻结正文、有效期和通知边界可读，明确创建或取消按钮可由键盘操作；只有点击该按钮才提交对应原批准的确认，普通聊天肯定语不产生授权

#### Scenario: 已确认结果不冒充调度终态（D8/D10）

- **WHEN** 原提醒确认返回经核验的 consumed 决议与真实任务引用
- **THEN** 页面展示该任务的真实结果入口，不再显示这条已消费提议的待确认按钮；确认成功不等于已调度、已送达或已取得取消回执，运行终态和任务状态分别读取

#### Scenario: 历史或兼容 business 与文档路径不扩展（D5/D8）

- **WHEN** 用户查看历史或兼容接口产生的已完成 business 提议，或审阅文档批准
- **THEN** business 继续使用既有独立提醒批准页，不虚构挂起 checkpoint 或继续；历史/legacy 文档批准仍独立审阅与显式继续，`delegation/1` 新增影响文档批准沿用精确预览后的一次授权并继续合同，提醒按钮不批准或执行文件修改，独立批准详情链接保留新标签页路径

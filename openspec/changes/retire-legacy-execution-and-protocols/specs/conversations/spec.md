## MODIFIED Requirements

### Requirement: 面向用户目标的确定入口

系统 SHALL 统一所有普通对话入站（Web 全部四类入口 `chat`/`reminder`/`document`/`browser`、浏览器扩展与 HTTP API）按 `execution: 'harness'` 与 `authorization_revision: 'delegation/1'` 接纳（HTTP 省略 `execution` 或 `authorization_revision` 时默认同上），直接拒绝已退役的 `execution: 'business'`、非 `delegation/1` 修订与单数 `workspace_id`（返回 `400 VALIDATION_ERROR`）。各入口继续遵守各自最小权限边界（例如浏览器扩展不隐式继承 Bot 工作区且保持扩展最小工具白名单，澄清接续不扩大原范围）。选择与填写本身不执行；显式选择已读取真实资料登记、不可用失败、独立 `/approvals` 页面与 `db/legacy-history.ts` 只读保护保持不变。见 `docs/design/20-goal-scoped-delegation.md` §1、§3、§7。

#### Scenario: 统一目标委托入口、入口最小权限与退役参数拒绝（D6/D8/D10）

- **WHEN** 用户经 Web 四类入口、浏览器扩展或 HTTP API 发送消息，或调用方提交已退役的 `execution: 'business'`、非法 `authorization_revision` 或单数 `workspace_id`
- **THEN** 合法发送统一按 `execution: 'harness'` + `authorization_revision: 'delegation/1'` + `SSE v2` 接纳；提醒快捷入口按 `create_reminder` 判定可见性与发送资格；资料入口显式选择已读取登记并以 `workspace_ids: [workspaceId]` 提交且前置拦截本地文件附件，同时展示 `readable_paths`/`writable_paths`/`output_directories`；浏览器扩展来源即使省略 `workspace_ids` 仍冻结空工作区集合与扩展最小工具白名单；已退役参数被 HTTP 入口直接返回 `400 VALIDATION_ERROR` 且零 Run 创建

#### Scenario: 普通时间澄清显式接续与 DST 歧义重提（D1/D8/D10、A4）

- **WHEN** 用户在 `delegation/1` 对话或提醒/资料入口收到普通 `time`/`timezone` 缺口澄清（或 `destination`/`target_selection` 澄清），或收到 DST 重复时刻候选，亦或直接发起独立新请求
- **THEN** 普通时间/时区缺口允许用户显式关联可信前序 Run 并携带 `clarification_of_run_id`（兼容同日延迟、跨本地午夜、来源不唯一拒绝与部分完成后仅补未完成事项），独立新请求不自动关联最近一次 Run；DST 重提保留完整原文、真实候选 `timezone_id`（作为 `confirmed_timezone`）、`fold_choice`（`first`/`second`）与 `clarification_of_run_id`；除 DST 歧义澄清重提外不再由前端覆盖已持久化的个人档案时区

#### Scenario: 没能力和真正多义（D1/D8/D10）

- **WHEN** 没有可用登记/依赖不可用/当前资格拒绝，或有多个合理目的位置
- **THEN** 准确说明不可用或只问位置，不假报空资料、默选第一项、切换执行器或接收任意宿主 root

#### Scenario: 模型或资料不可用（D8/D10）

- **WHEN** Agent 路径缺模型/运行依赖，或资料路径没有可用登记、登记读取失败、当前授权被拒绝
- **THEN** 展示有事实依据的不可用原因和配置/读取指引，不假报空资料或成功，不允许输入任意宿主 root 扩权

### Requirement: 常驻输入与连续会话

系统 SHALL 在首次发送、运行中和运行结束后保留可达的对话输入面；完成后可在同一会话明确发送下一轮。连续消息来自已存可见消息与原运行 `SSE v2` 事件，不凭文本相似度猜测关联或重复拼接最终档案与同一流式回复。所有新用户 Run 统一按 `compact-memory/1` 冻结会话摘要及未覆盖可见消息与本轮完整输入，按冻结顺序执行和批准恢复，不再保留旧 63+1 窗口实现；不是永久记忆，不重放旧工具调用。

#### Scenario: 不选工具的多轮交流与 R3 有界上下文（D5/D8/D10）

- **WHEN** 用户直接发送普通问题并在原页面追问，或原批准等待后会话出现后来消息
- **THEN** 输入保持可达，第二轮沿原 `conversation_id` 新建 `compact-memory/1` Run 并冻结当次可见上下文及完整当前输入；批准恢复沿原 `v4` 快照冻结上下文，不混入后来消息、不截断当前输入，超 1 MiB 聚合帧明确失败

#### Scenario: 刷新后明确追问与在途保护（D8/D9）

- **WHEN** 用户刷新、重登或从历史发现原会话，或原运行仍在执行/等待批准/结果待核实/效果未知
- **THEN** 加载和历史恢复只有 GET；在途或未解决状态展示真实不可发送原因，不能用新消息绕过原运行，也不自动重发旧消息或恢复旧执行

### Requirement: 精确批准与显式继续原运行

系统 SHALL 在 `delegation/1` 下对委托范围内的正常资料编辑/创建直接执行，不生成虚假批准；对真实新增影响的精确文档修改与浏览器受控动作，提供完整冻结预览、一次范围精确的授权并继续及显式同 Run 恢复。授权决议自身零文件写入，不等于保存，后续执行仍受原 Run、等待点、停止、预算与当前资格约束。独立 `/approvals` 提醒确认页及 `/api/v1/approvals/*` 单事务确认/修改/拒绝接口继续保留。见 `docs/design/20-goal-scoped-delegation.md` §3、§7。

#### Scenario: 正常写入不造批准，新增影响精确授权并继续（D6/D8/D10）

- **WHEN** `delegation/1` Run 执行登记内正常编辑/明确重写/有限文件创建，或因未获委托的新增影响提出精确文档替换批准
- **THEN** 正常步骤直接执行并经独立新回读核验；新增影响经完整冻结 before/after 预览与哈希核对后授权并继续原等待点，决议本身零文件写入，不把 `approved` 当作 `saved`

#### Scenario: 拒绝停止未知与迟到（D8/D9/D10）

- **WHEN** 已拒绝、停止、终结、效果 unknown、预算耗尽、失去资格或等待点失效时收到早到或迟到授权
- **THEN** 绝不绕过拒绝/停止/unknown 推进原动作或重提同义动作

### Requirement: 冻结profile界定旧交互策略

系统 SHALL 以 Run 冻结的能力集合与 `execution_lifecycle`（`request-bound` / `server-owned`）裁决页面交互与连接状态展示；所有新 Run 均运行在 `delegation/1` 与 `SSE v2` 之上，不再维护新旧双协议并存展示逻辑。通用布局、可达性、明确发送、真实流式增量、owner、只读历史和在途/unknown 不可绕过不变。见 `docs/design/20-goal-scoped-delegation.md` §1、§8。

#### Scenario: 能力与连接限制真实可见（D6/D8/D10）

- **WHEN** Web 展示 `request-bound` 与 `server-owned` 的 `delegation/1` Run，或用户展开工具菜单、选择收窄范围与浏览历史
- **THEN** `request-bound` 如实显示断连取消限制，`server-owned` 显示离开继续；选择与浏览零业务执行，只有明确发送才接纳新委托

## REMOVED Requirements

### Requirement: 当前 Harness 提醒等待点的就地明确确认

**Reason**: 提醒工具已全面收敛至 `delegation/1` 的直接创建（`create_reminder`）与直接取消（`cancel_reminder`），旧 `propose_task` / `request_cancel_task` 工具与非委托用户 Harness 路径整体退役，不再产生挂起于提醒批准等待点的 Harness Run；独立 `/approvals` 页面与 `/api/v1/approvals/*` 单事务确认/修改/拒绝接口（安全内核 #1）继续保留。
**Migration**: 新提醒请求统一经 `delegation/1` 直接执行；新增影响文档批准与浏览器批准沿各自精确授权与恢复合同运行。

### Requirement: 仅按原授权与等待点衔接恢复

**Reason**: 该要求专用于已退役的旧 Harness 提醒批准等待点内联确认并衔接恢复链；文档批准等待点与浏览器批准等待点的等待点绑定、唯一有效 attempt 恢复与并发互斥约束由 `agent-runtime`、`workspaces` 及 `conversations` 的精确批准恢复要求继续覆盖。
**Migration**: 文档与浏览器等待点恢复沿用既有 `resume` 与授权并继续合同。

### Requirement: 失败重试与历史读取不重复授权

**Reason**: 该要求专用于已退役的旧 Harness 提醒内联确认与恢复重试链；通用只读历史、重登不自动 POST、同键幂等与文档/提醒确认幂等分别由 `conversations`、`v0-safety-contract` 与 `workspaces` 既有要求覆盖。
**Migration**: 既有 `/api/v1/approvals/*` 确认幂等与 `POST /conversations/:id/runs/:runId/resume` 幂等键合同保持不变。

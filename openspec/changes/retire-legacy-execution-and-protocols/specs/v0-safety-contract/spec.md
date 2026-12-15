## MODIFIED Requirements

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

### Requirement: A4显式时区与Web候选重提议

系统 SHALL 保留请求级日期锚、可信同目标跨 Run 来源及真实本地午夜边界。在统一 `delegation/1` 下，壁钟提醒遇到 DST 重复时刻时通过结构化澄清只读提供服务端真实规则候选；用户在 Web 保留完整原文、真实候选时区、结构化 `fold_choice` 与 `clarification_of_run_id` 重提后继承可信原锚直接创建提醒，不再经已退役的 `business` / `propose_task` 路径生成旧批准。既有 `/api/v1/approvals/*` 接口仍保留冻结模板与 `presentation_hash` 校验合同。见 `docs/design/05-time-core.md` §3、§9.2 与 `docs/design/20-goal-scoped-delegation.md` §4–§5。

#### Scenario: 统一 delegation 的 DST 候选重提与可信日期锚继承（A4/D2/D8）

- **WHEN** `delegation/1` 提醒遇到 DST 重复时刻，用户携带完整原文、服务端真实候选 `timezone_id`、`fold_choice`（`first`/`second`）与 `clarification_of_run_id` 重提，或同日延迟 120 秒 / 跨本地午夜 20 秒补充缺口
- **THEN** 精确 fold 重提继承可信原锚并直接创建提醒；同日延迟不误报跨日，真实跨本地午夜仍要求明确日期，创建回执不冒充已排期、已触发或已通知

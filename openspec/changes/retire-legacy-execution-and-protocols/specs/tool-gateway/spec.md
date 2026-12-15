## MODIFIED Requirements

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

### Requirement: 实际使用路径与既有安全保证保持

实现 SHALL 经真实身份、HTTP、同进程 Harness、PostgreSQL 和受管文件边界证明所属事实及结果，统一在 `delegation/1` + `harness/v8` 工具目录与 `workspaceGrants[]` 下执行，不再保留绕网关的旧签名或已退役工具别名（`propose_task`、`request_cancel_task`）。见 `docs/design/20-goal-scoped-delegation.md` §6、§9–§10。

#### Scenario: 统一委托消费者与文档批准恢复（D1/D8/D10）

- **WHEN** 正式 `delegation/1` 消费者执行直接提醒创建/取消、偏好设置、工作区直接编辑或新增影响文档批准挂起与恢复
- **THEN** 全部沿同一领域不变量与 ToolGateway 持久预约/接受结果/只追加审计合同执行，不扩大冻结权限

#### Scenario: 重放与 GET 只读（D6/D8）

- **WHEN** 同入站键重放或 GET 补读 `SSE v2` 事件
- **THEN** 保留原 running 冲突/已存重放规则，零新调用/attempt/批准/业务效果；重连不补发 POST

#### Scenario: 正式效果与传输失败（D4/D8/D10）

- **WHEN** 实际 TS MCP/文件和 PostgreSQL 参与执行后结果已接受但流或 checkpoint 失败
- **THEN** 保留原事实且不重做，缺失真实效果证据不能靠 HTTP 200、模型正文或历史报告补足

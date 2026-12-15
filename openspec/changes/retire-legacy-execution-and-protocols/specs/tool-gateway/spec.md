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

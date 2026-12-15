## MODIFIED Requirements

### Requirement: D8 正式消费者与本次执行证据

完整范围的 CI 与根 `test:contracts` SHALL 运行同一正式合同入口，从当前树构建 Bun 生产镜像，在真实隔离 PG16 与签名身份上验证统一 `delegation/1` + `harness/v8` 生产者和消费者。保留 healthz 双跑与契约包。D8 正式消费者与 `ci/gates.json` 的 scope、evidence 及 `consumer_cases` SHALL 保持一致，并将批准与任务安全不变量拆分为三项独立可验证保证：

1. **文档批准恢复**：`delegation/1` 文档批准挂起并经显式批准后，同 Run 唯一后继 attempt 消费原批准执行精确替换并完成独立新回读（保留 pending 拒绝、并发恢复互斥与旧 attempt 拒绝）；
2. **文档拒绝当场终结**：文档批准拒绝在原拒绝事务内直接终结 Run（`cancelled`、零新 attempt、零文件写入），后续继续/恢复请求返回 `409 STATE_CONFLICT`；
3. **提醒直接创建与独立批准事务**：分别在本地与签名 HTTP 入口验证直接提醒创建与 `/api/v1/approvals/*` 独立批准接口的真实 task ID、`consumed` 状态、`task_events.created`、pending `outbox`、幂等确认、拒绝与取消回执门。

声明范围和执行证据 SHALL 一致，不以跳过、旧产物或旧报告替代。

#### Scenario: 三项核心业务保证在两入口消费真实结果

- **WHEN** 分别通过本地公共用例和真实签名 HTTP 执行统一 `delegation/1` + `harness/v8` 生产 Harness 场景与独立批准接口
- **THEN** 文档批准挂起后经唯一后继 attempt 完成精确替换与独立新回读；文档拒绝在原事务内终结 Run 且零新 attempt、零写入、再次恢复返回 `409`；提醒直接创建及独立批准确认分别验证真实任务引用、单事务原子性、幂等、拒绝与取消回执门；错误参数/状态、取消、重放、工作区直接编辑/冲突/未知/无回读与 6 份大文档上下文均遵守合同，读取不执行，取消后无新效果（映射 D8；design/13 §4.2）

#### Scenario: 严格边界与 unknown 子合同不冒充完整产品恢复

- **WHEN** 公共 DTO 收到伪造或不兼容输入（含已退役 `execution: 'business'`、非法 `authorization_revision` 或单数 `workspace_id`），或真实非事务调用的效果发生后无法确认是否已接受
- **THEN** 对应入口拒绝非法输入。Harness 遇到 unknown 效果后停止，保留原调用和实际效果，不再次预约或重发。独立非事务调用核心仍覆盖实际效果后的进程故障及重交。

#### Scenario: 省略消费者不能借旧集合变绿

- **WHEN** 本次构建/启动、消费者执行或必需 case 被省略，报告缺失、损坏、包含重复/跳过/失败的必需 case，或消费者进程失败
- **THEN** 根入口和完整范围的 integration 非零失败；只有本次实际报告中每个必需 ID 唯一通过且消费者成功才可通过，既有 healthz/契约包通过不能补足（映射 D8）

#### Scenario: 必要业务步骤缺失导致行为变红

- **WHEN** 在独立临时上下文省略真实结果纳入或执行资格裁决，重跑同一消费者
- **THEN** 对应具体错误结果或越权效果使行为断言失败，恢复后通过；缺依赖、协议损坏或超时不计为该业务 Red，不添加生产绕过开关（映射 D8）

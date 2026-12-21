## ADDED Requirements

### Requirement: 本人飞书写用途分别授权并按精确目标执行

系统 SHALL 复用本人 OAuth 或设备授权流程，将 `calendar_write`、`document_write` 各自可撤的 `grant_revision` 存入独立 `office_write_grants`，与只读学习及机器人身份隔离。写入逐项通过外部行动批准和回执门，严禁走遇 `reconnect` 会重调操作的 `grantStore.use()`。仅可在 `dispatching` 许可提交前、事务外预刷新 token，提交后真实写调用至多一次。见 `docs/design/connectors-and-office.md`「外部行动」。

#### Scenario: 读写与用途不可替代（A2/D8）

- **WHEN** 只有个人只读或机器人权限，或只有日历写授权却尝试写文档；之后本人撤销并重授日历写权限
- **THEN** 越权提案或执行被拒，旧日历批准不能使用新代次；写用途不进入 `office_learning_grants`、`office_learning_roots` 或 `readConnectedOfficePurposes` 结果，不开启学习或主动服务，不改变其他用途授权

#### Scenario: 飞书凭据过期与写后要求重连（D8/D9/A3）

- **WHEN** 预刷新后授权换代，或已取得许可的写请求返回 `reconnect`、超时或失联
- **THEN** 前者锁内复验失败，零写调用；后者不刷新、不重调，明确拒收记 `failed`，无法确认是否受理记 `unknown`，重启也不补写

#### Scenario: 日历新建与更新（A1/A4/D1/D8）

- **WHEN** `propose_feishu_calendar_event` 提议创建或更新事件，涉及邀请他人，或出现歧义时刻、伪造定案 UTC
- **THEN** 起止由 `time-core` 归一，缺口或时间错误先解决，不信模型 UTC。本人核对日历、操作、事件、时区、起止、参与人和邀请影响后，才可按批准调用一次并核对上游事件回执

#### Scenario: 写入目标变更（A2/D8/D10）

- **WHEN** `propose_feishu_doc_write` 冻结文档、写入位置、基线和全文变化后上游被编辑，或待更新日程版本改变
- **THEN** 基线冲突不覆盖、不另行新建；无法约束版本的覆盖不执行。重新读取和批准新内容后才可写入，成功须核对该目标对应的上游回执 ID

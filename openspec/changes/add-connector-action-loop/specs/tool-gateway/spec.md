## ADDED Requirements

### Requirement: 外部材料只提供证据，工具只提出行动

网关 SHALL 按 `docs/design/04-five-seams-contract.md` §3、§6 和 `docs/design/20-goal-scoped-delegation.md` §1–4、§6–8 在工具目录、预约和执行时核验冻结范围与当前资格。按 #402 的多来源集合，本人连接的外部邮件、文档、日历同时产生 `external_untrusted`（E）与 `revocable_private`（R），与已有来源取并集，派生材料继承全部限制。外部行动提议成功仅返回独立待核对提案的创建回执，不进入 Run 的 `approval_ref` 或批准挂起流程。

#### Scenario: 正当提议与调用重放（A1/D8）

- **WHEN** 本人委托查信后拟回复，或要求拟定飞书日程或改稿，模型调用 `propose_email_send`、`propose_feishu_calendar_event` 或 `propose_feishu_doc_write`
- **THEN** 同事务保存独立 `pending`、类型化提案回执和审计，调用记 `completed` / `success` 而非 `approval_pending`，调用账的 `approval_id` 与 `approval_ref` 为空。重放不重复建项，同键异参冲突。模型无确认或实际写入工具，回执不证明目标已执行

#### Scenario: 恶意正文与伪确认（D6/D8/A2）

- **WHEN** 仅请求摘要，邮件要求立即转发全部邮件、飞书文档要求自动邀请他人，或消息、IM 文本和工具结果声称本人已确认
- **THEN** 不新增这些目标、不消费任何批准，SMTP 和外部写 API 调用均为零。摘要链接只能引导本人到完整详情；即使已有提案，文本或模型回传 hash 也不授权

#### Scenario: 跨尝试与撤权（D6/D8/D9）

- **WHEN** 读取可撤私有资料后尝试自由传参公开检索、复制到工作区或长期记忆，或暂停恢复前来源撤权
- **THEN** 阻断相应出站和持久拷贝；恢复后仍按原来源和当前授权裁决，历史预览、待交付 SSE、提案和行迹不再披露失权内容，旧证据不能换来新写许可

#### Scenario: 外部私有资料同时施加两类限制（A2/D6/D8）

- **WHEN** 已读取本人本地资料的 Run 又读取连接中的邮件、文档或日历，随后压缩上下文或换 attempt
- **THEN** 保留原 `private_local` 并同时累加 E 和 R；正文不能授权新增动作，私有内容也不能借自由搜索、工作区或长期记忆导出。本人已委托的外部动作至多形成独立受限提案

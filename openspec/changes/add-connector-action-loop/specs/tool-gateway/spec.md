## ADDED Requirements

### Requirement: 外部材料只提供证据，工具只提出行动

网关 SHALL 按 `docs/design/04-five-seams-contract.md` §3、§6 和 `docs/design/20-goal-scoped-delegation.md` §1–4、§6–8 在工具目录、预约和执行时核验冻结范围与当前资格。按 #397 将邮件、文档、日历及派生材料视为 `external_untrusted`，可撤私有来源同时受 `revocable_private` 限制；不得以摘要、恢复或模型自报洗掉来源。

#### Scenario: 正当提议与调用重放（A1/D8）

- **WHEN** 本人委托查信后拟回复，或要求拟定飞书日程或改稿，模型调用 `propose_email_send`、`propose_feishu_calendar_event` 或 `propose_feishu_doc_write`
- **THEN** 只按原调用原子保存 `pending`、接受结果和审计，重放不重复建项。同键异参冲突，模型无确认或实际写入工具，不能把提案回执当作目标已执行

#### Scenario: 恶意正文与伪确认（D6/D8/A2）

- **WHEN** 仅请求摘要，邮件要求立即转发全部邮件、飞书文档要求自动邀请他人，或消息、IM 文本和工具结果声称本人已确认
- **THEN** 不新增这些目标、不消费任何批准，SMTP 和外部写 API 调用均为零。摘要链接只能引导本人到完整详情；即使已有提案，文本或模型回传 hash 也不授权

#### Scenario: 跨尝试与撤权（D6/D8/D9）

- **WHEN** 读取可撤私有资料后尝试自由传参公开检索、复制到工作区或长期记忆，或暂停恢复前来源撤权
- **THEN** 阻断相应出站和持久拷贝；恢复后仍按原来源和当前授权裁决，历史预览、待交付 SSE、提案和行迹不再披露失权内容，旧证据不能换来新写许可

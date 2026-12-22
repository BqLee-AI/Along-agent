# 批准的是一次具体影响，不是一个连接器

## 责任与来源

复用 `document_approvals` 的完整预览与只追加决议模式，不复用其文件 apply、同 Run 恢复或旧提醒 consumed。外部结果可能在对话结束后才出现，常事也没有前台 attempt；由 `features/approvals` 持有独立的决议和效果状态，连接器只提供按授权用途复核及执行冻结动作的公共用例。业务模块只传 ID 和受限投影，不跨模块直读凭据或私表。

- 对话通过 `propose_email_send`、`propose_feishu_calendar_event`、`propose_feishu_doc_write` 创建本地提案。按 attempt、Run、invocation 锁序复验范围，来源绑定真实已接受证据，提案、工具接受结果和审计同事务。只读 `email_search_read` 则按短事务检查、事务外读取、短事务接受处理。
- 常事由 `standing-tasks` 在接受运行结果时调用相同提案用例；按常事 Run 与本次结果内序号唯一，对话按原 invocation 唯一。重放回同一批准，不能靠模型自报键决定身份。源 Run 正常结束不触发执行或要求复活；停止、撤权、策略变更后旧资格不再有效。
- 沿用 #402 的多来源集合：本人连接的外部邮件、文档、日历同时产生 `external_untrusted`（E）和 `revocable_private`（R），不是二选一。对话由 `deriveRunTaint` 从冻结上下文和全 Run 已接受观察取并集，常事从冻结来源与本次材料按同一规则归并；保留已有 `private_local`（P）。摘要、压缩、重放、换 attempt 或重新绑定不减标签。目录、预约、调用与披露累加所有限制：材料不能授予行动，撤权后不得披露；仅允许本合同约束的独立私有提案，不得借此写工作区、长期记忆或直接外发。

## 提案回执不挂起 Run

`agent/tools/invocations/run-state.ts` 的 `approval_ref` 只表示 `task | document | browser`，`agent/execution/result/goal-result.ts` 会阻止未解决的 `approval_pending` 被报为完成。三种提议工具成功的事实是**已创建一条待本人核对的独立外部行动提案**。同事务写入 `pending` 和独立提案回执：`accepted_result` 中以 `approval_kind = 'external_action'`、`approval_id` 定位提案；调用账为 `state = 'completed'`、`outcome_kind = 'success'`，`tool_invocations.approval_id` 与 `approval_ref` 均为空。重放返回原创建事实，当前决议与效果另查本人可见投影。

不新增第四种 `approval_ref`，不因提案产生 `approval_pending`、批准等待或恢复用 checkpoint，不阻塞源 Run 正常终结。常事亦不创建挂起点。后续确认、拒绝、过期和上游回执只更新独立行动账，不恢复或改写原 Run。其他工具的真实挂起与终结校验保持不变。

`finish_goal` 以本 Run 已接受的 `invocation_id` 作为 `receipt_refs`，服务端只允许该回执证明「提案已创建」。只要求拟案时可报 `completed`；若目标还要求实际发信、建日程或改文档，只有提案时分别记录拟案 `achieved`、外部效果 `not_done`，报 `partial`，不得把提案 ID、本人决议或工具成功当作执行证据。外部效果的 `unknown` 也不反写为工具调用未知。

## 跨 Run 的业务动作关联

来源唯一键解决同一次调用重放，不能识别下一次运行仍在处理同一件事。`approvals` 在 `external_action_approvals` 冻结 `action_correlation_key`，按 `(owner_id, action_correlation_key)` 建非唯一索引。宿主依据已核验的业务事实，按动作种类、稳定的业务账户或资源命名空间和下列自然身份确定键，不接收模型自报键：

- 回复邮件按原邮件的稳定标识，按线程处理的委托用稳定线程 ID；更新日程按目标日历与事件 ID，改稿按目标文档与基线版本。创建日程、主动发信等尚无上游目标 ID 时用稳定的来源事项及动作，例如常事持续跟踪的同一事项，而非每期运行 ID。
- 同一事项沿用原关联依据，重试、编辑措辞、换 Run、invocation、槽位、批准 ID 或授权代次都不得换键。自动路径无可靠身份时不建案，只保留获准的私人产出并提示本人核对。本人明确发起的独立新委托没有自然身份时，按可追溯的本人指令与动作区分；不是给原动作重试换键。**不做全局收件人加正文 hash 去重**，相同内容不等于同一动作。

原调用幂等重放只回原关联。新建、编辑替换、领取写许可、记录未知及登记解除均先按下述 `lockOwner` 串行，同一事务在锁后重查关联项，不能只靠先查后插。已有同键 `dispatching` 或未解除 `unknown` 时，禁止同一动作另建提案或发放另一许可，包括未知前已排队的其他提案。命中时只报告需核对原项，不生成新批准或成功回执。常事据实记录阻断原因，不把它当无变化或自动改用别的键。

本人在 Web 核对原 `unknown` 项和上游事实，确认无在途且未生效后，才可按原批准 ID、关联键、本人和核对依据追加解除结论。解除只针对这一项；同键仍有未解除项则继续阻断。解除后须新提案、新批准，旧许可及被拦下的旧提案不复活。查不到、不确定、已生效或仅重连均不能登记为未生效；匹配的成功回执只按原项收尾，不授权重复行动。

## 独立写授权与迁移

- 邮箱只读 provider 和 `assertReadOnlyImapCommand` 不变。另建 `email_write_grants`，SMTP 密文以 `emailCredentialKey` 绑定本人、连接、用途、发件身份、主机、端口与 TLS 模式，禁止挪用 IMAP 密文。在 `email-connectors/rotation.ts` 为写表接入 `rotateCredentialTable`，按原绑定解密、以新密钥重封；纯密钥轮换不改变 `write_grant_revision`，目标、身份或授权变更则换代。
- `0061` 的 `office_learning_grants` 只允许 `documents`、`calendar`，`readConnectedOfficePurposes` 读取全部有效用途。新建 `office_write_grants` 独立保存本人 `calendar_write`、`document_write` 的身份、加密凭据、范围、状态与 `grant_revision`，写授权流程独立绑定用途与代次。不扩充学习表枚举，不写 `office_learning_roots`，不让写授权参与学习或主动服务的来源判定。
- 追加迁移时对批准、决议、写授权及其他新业务表逐表设置 `owner_id`、同 owner 外键、`ENABLE ROW LEVEL SECURITY` 和 `FORCE ROW LEVEL SECURITY`。按 `0074` 的 `owner_isolation` 在 `USING` 和 `WITH CHECK` 中匹配 `app.current_owner_id`。既有授权不覆盖新表：按角色存在性给 `along_app`、`along_worker` 分表最小 `GRANT`，分别限本人提案/决议/授权管理和后台提案/执行/轮换所需操作；决议只允许本人路径插入，禁止两角色更新或删除，数据库同时强制只追加。Worker 跨账户发现不替代按 owner 复核。

## 冻结与决议

`external_action_approvals` 绑定 `owner_id`、来源种类和 Run、来源证据及授权代次、目标连接 ID 与用途的 `grant_revision`、动作、完整目标和正文、有效期、`presentation_version` 与 `presentation_hash`。邮箱的目标代次取独立 `write_grant_revision`，不是 IMAP 修订。来源和目标分别可能撤权，不能只核对目标。可变状态不覆盖冻结列。

- `email_send` 展示发件身份、信封实际收件人及 To/Cc/Bcc、主题和全文；不得在许可后从原信追加收件人或改正文。`email_draft` 仅表示远端保存草稿，不含发送权；只有独立写适配器能提供该动作和回执时才可提议。SMTP 不支持远端存草稿，不改用只读 IMAP。私人 Markdown 不属于这两种动作。
- `feishu_calendar_upsert` 明示新建或更新、日历、目标事件、起止与时区、参与人及邀请影响；`feishu_doc_write` 明示目标文档、位置、变更前后内容及可见影响。更新绑定所见资源版本；依赖上游条件写防止读后变化，不能约束的覆盖不开放，冲突不能退化成新建。
- 采用独立版本域，固定字段顺序、类型、数组顺序及 UTF-8 长度前缀，对包括来源、目标、期限和完整影响的冻结材料计算摘要。预览和实际请求只从同一快照构造，不截断、重译或重新询问模型。落库前检查转义后完整确认请求能通过 HTTP 上限，过大先要求缩小。冻结列由数据库拒绝原地改写。

本人 Web 会话按类型与 ID 读取完整详情，GET 无副作用。写入口校验会话、Origin、CSRF 和 owner，跨 owner 403/404。编辑、确认、拒绝与执行许可共用锁序：先 `lockOwner`（与后台暂停串行），再锁来源和目标授权（去重，按资源类型和 ID 固定排序），最后锁批准。预读冻结引用只用于找锁，持锁后比对实际引用、状态与代次；扫描领取不得先锁批准再回锁授权。

- 决议状态从 `pending` 单向转为 `approved`、`rejected`、`expired` 或 `superseded`。等锁后以 DB `clock_timestamp()` 判期；到期的 `pending` 沿用 `approvals/reminder/confirm.ts` 的处理，写 `expired` 并返回过期标记，事务提交后才抛 410，避免回滚过期事实。已过期仍返回 410，不追加决议。已决议重放不改判过期。
- 仅有效 `pending` 可编辑：同事务将原项置 `superseded` 并新建独立 `pending`，旧所见不能确认新 ID。已替换、已拒绝、已批准（含效果已 `dispatching` 或已收尾）编辑均为 409。确认与编辑竞争只允许一方生效。
- 确认逐字核对 `seen_content` 与冻结版本的完整预览并重算 hash。缺项 400，版本未知或不符 `409 PRESENTATION_MISMATCH`。账户后台暂停时拒绝新确认（409，仍为 `pending`），不阻止拒绝。`external_action_decisions` 只追加，绑定 owner、幂等键、目标、动作与请求摘要，单批准只允许一个最终决议。同键同请求回原决议，异参或相反决议 409。确认只提交 `approved` 及决议，拒绝不进入执行；均不在事务内调用上游。

## 通道摘要与详情深链

外部行动批准用 `approval_kind = 'external_action'` 和 `approval_id` 引用，Web 详情为 `/external-action-approvals/{id}`，与文档批准 `/document-approvals/{id}` 分开。消息文本、打开链接或取得送达回执都不能消费批准。

`approvals` 向 #401 提供按本人和类型化引用读取的公共摘要投影。需要在线核验时先在事务外完成，例如 `email-connectors/standing.ts` 的 `verifyStandingSource` 会发起超时 15 秒的 IMAP 检查；核验结果绑定本次来源证据、目标及授权代次。核验前的本地资格检查先提交释放锁，任何路径都不得持 PG 锁跨网络 I/O。

通道在发送许可短事务内仅通过公共投影锁定并复验本地 PG 事实：本人、批准仍为 `pending`、锁后未过期、来源披露资格及目标写授权有效、`grant_revision`（SMTP 为 `write_grant_revision`）与本次核验证据一致。任一不满足或无法核实即将通知置 `skipped`，零外部发送，不发替代提示，不披露收件人、文档名或旧摘要。核验通过才允许使用本次投影，通知许可不授权执行外部动作。

## 非事务效果与恢复

1. 可信执行者只选择 `approved` 且效果未开始的项。暂停期间不领取、不预刷新。先在事务外完成所需的在线只读核验和飞书写 token 预刷新，再按上述统一锁序在独立短事务内复验本人有效、未暂停、来源仍合格、写用途/代次未变、未过期及动作未被撤销。暂停或撤权先提交则阻断，恢复不延长期限，重连不能接管。批准决议不随效果状态变化。
2. CAS 将效果从未开始置 `dispatching`，绑定唯一执行身份，提交即消耗许可，未获回执按 `unknown` 处理。只有明确收到 COMMIT 成功的当前执行栈才能在事务外调用一次。飞书写执行严禁走 `learning/grant-store.ts` 的 `grantStore.use()`：该路径遇 `reconnect` 会刷新后再次调用 `operation`。许可后仅用已核定凭据单次写，禁止自动刷新、SDK、代理或 Worker 重试。许可提交后暂停或撤权不承诺撤回，保留迟到效果证据，不授新动作。
3. 独立结果事务按原许可、连接、目标和动作核验上游回执 ID，匹配才记 `executed`。明确未受理记 `failed`；中断、回答丢失、无可核对 ID、部分成功或遗留 `dispatching` 均按 `unknown`，不退回可领取状态。SMTP 自建 Message-ID、HTTP 2xx 或目标内容相同不能单独证明受理。许可提交回答不明的调用者不得发起网络写；重读持久事实，若未提交则仍可由正常首次领取处理。
4. 核对只查原动作。匹配的迟到回执可收尾；不能查询或查不到均保留未知。无在途执行且本人在上游核实未生效后，可追加核对结论解除该操作的重提限制，不改旧决议或复用许可；重新行动须新提案和新确认。未知未解不得由下一次常事或新调用自动换键再发。不承诺跨系统 exactly-once。

## 发布与演进

首块先交付审批内核和故障合同，第二块按独立用途开放连接器与常事。追加迁移，旧只读连接无写资格，旧常事缺策略即关闭。回退先停止提案与新许可，核对已占用项，保留冻结记录、决议与回执，不让旧 worker 重新领取。

Phase 2 待 OAuth 应用、最小 scope、撤权与沙箱回执可验证后，在 `email-connectors/provider.ts` 只读边界和 `office-connectors` 按用途接入 Gmail、Google Calendar、Microsoft Graph Mail/Calendar，写侧仍走同一批准内核。常事若需超出静态材料，另证步数、字节和 token 总预算以及逐步撤权、引用校验，不引入后台写工具。

## ADDED Requirements

### Requirement: 统一通道绑定代次与业务偏好分离授权

系统 SHALL 由 `channels` 模块统一持有外部通道的绑定代次与加密凭据；每次激活绑定生成不可复用的 `binding_id`，同一账户在同一通道下至多保留一条活跃绑定，同一外部接收身份在同一通道下至多归属一个活跃账户。通道绑定与业务外推偏好（如提醒外推、每日新闻、常事、主动事项）SHALL 分离校验，换绑产生新代次，原未获许可的待发投递不得自动转投新绑定。见 `docs/design/channels-and-im.md` §2.1、§3。

#### Scenario: 换绑产生新代次且旧待发不转投（A1/D8/D9）

- **WHEN** 本人解绑原微信绑定后重新扫码激活新绑定，而原绑定下存在尚未取得发送许可的待发投递
- **THEN** 新绑定获得全新的 `binding_id`，旧绑定代次被标记撤销；原待发投递在许可前因绑定代次失效被拦截并置为 `skipped`，既不向旧绑定也不向新绑定发送

#### Scenario: 仅绑定通道不自动开启业务外推（A2/D8）

- **WHEN** 本人完成微信配对激活，但未显式开启提醒外推偏好
- **THEN** 到点提醒继续仅走本地站内通知，不自动产生外部通道投递；显式开启偏好后仅对后续满足资格的新触发生效

#### Scenario: 跨账户绑定与访问隔离（D1/D8）

- **WHEN** 另一账户尝试读取、测试、修改偏好或使用他人活跃通道绑定，或试图将同一外部微信接收身份同时绑定到第二个活跃账户
- **THEN** 跨账户读写被拒绝且不披露凭据或投递记录；同一外部接收身份的重复活跃绑定被数据库唯一约束阻止

### Requirement: 撤销与取消优先栅栏阻断未获许可的外推

系统 SHALL 在出站一次许可提交前的同一短事务中复验账户有效状态、目标绑定代次未撤销与来源业务资格；解绑、账户停用、适用后台场景的后台暂停（不替代一次性或重复提醒的显式取消）、提醒取消（`cancel_pending`/`cancelled`）以及审批通知对应的来源权限撤销先于发送许可提交时，必须阻断外推并置 `skipped`。见 `docs/design/channels-and-im.md` §2.2、§4、§5.3。

#### Scenario: 解绑或账户停用先于外推许可提交（A3/D8/D9）

- **WHEN** 本人解绑通道或账户停用事务先于通道 Worker 的发送许可提交
- **THEN** 许可事务持绑定 `FOR SHARE` 与账户资格校验后原子将待发投递置为 `skipped`，外部网络调用次数为 0

#### Scenario: 后台暂停拦截后台外推但不替代提醒显式取消（A3/D9）

- **WHEN** 账户开启后台暂停期间存在待发的常事/新闻/主动事项外推与一条未显式取消的到点提醒
- **THEN** 后台类外推被拦截并置 `skipped`；到点提醒仍按显式取消与提醒外推偏好裁决，不以账号后台暂停冒充提醒取消

#### Scenario: 审批通知许可前底层来源撤权或批准失效（A2/D8/D9）

- **WHEN** 一条待发 `approval_notice`（含 #400 外部行动批准）在取得出站许可前，其对应连接授权 `grant_revision` 变更、工作区撤权或批准已非 `pending`
- **THEN** 许可事务通过 `approvals` 公共投影复核失败后将其置为 `skipped`，零外部发送且不向微信披露已撤权来源的任何摘要信息

### Requirement: 按业务事实拆分的确定性幂等键、出站标识与能力分级核对

每条 `channel_deliveries` 记录 SHALL 绑定按业务事实拆分的全局唯一 `idempotency_key`（其中审批通知用 `approval_notice:<approval_kind>:<approval_id>:<channel_kind>`、IM Run 终态回发用 `im_run_reply:<run_id>:<channel_kind>`、IM 轻量命令与即时提示回复用 `im_cmd_reply:<inbound_message_id>:<channel_kind>`，提醒与后台业务各持独立业务键），并以持久 `delivery_id` 派生确定性出站 `client_id`（禁止发送时随机生成）。各通道适配器 SHALL 显式声明能力矩阵（含是否支持上游回执查询）；支持查询的通道在 `unknown` 恢复时先按确定性标识核对，不支持查询的通道显式保持 `unknown`，禁止通过重新发送试探上游结果。见 `docs/design/channels-and-im.md` §2.3。

#### Scenario: 同 Run 多条批准通知、终态回复与后台无 IM 来源批准互不覆盖（D3/D8）

- **WHEN** 同一 Run 先后产出两条独立待确认批准并在确认后产出终态回复，且后台常事另产出一条无 IM 来源的 #400 外部行动批准
- **THEN** 每条批准通知与终态回复按各自业务事实幂等键独立入队并分别送达，彼此不冲突吞并；同一键的重复入队幂等收敛为唯一记录与唯一确定性 `client_id`

#### Scenario: 不支持回执查询的通道保持 unknown 不重发（A3/D8/D10）

- **WHEN** 腾讯 iLink 发送在提交许可后发生超时或断连，其适配器声明 `supportsReceiptLookup = false`
- **THEN** 恢复核对流程显式判定无法反查回执，投递保持 `unknown` 状态且不再发起第二次 `/ilink/bot/sendmessage` 调用

### Requirement: 一次发送许可、发前截止复查、未知不自动重发与诚实口径

`channels` 外推引擎 SHALL 先在短事务中通过 CAS 将投递由 `pending` 转为 `sending` 并提交持久一次许可，释放事务锁后再发起外部网络发送；禁止持数据库锁跨越外部 HTTP 调用。对带截止时间的投递，在提交许可后、实际发起 HTTP 发送前 SHALL 再次复查截止时间，已超窗时必须直接收尾为不可重试终态且零出站请求。明确拒收记 `failed`，网络超时、5xx、响应缺失或提交许可后进程崩溃超过巡检阈值一律转 `unknown` 且绝不自动重发。所有对外状态与文案 SHALL 严守 D10 诚实口径，仅陈述“通道已受理 / 失败 / 结果未知 / 已跳过”，不声称手机实收或用户已读。见 `docs/design/channels-and-im.md` §2.4。

#### Scenario: 提交一次许可后强杀 Worker 重启零重发（A3/D8/D9）

- **WHEN** Worker 将一条投递由 `pending` CAS 提交为 `sending` 后被强杀，随后服务重启并经过 5 分钟巡检窗口
- **THEN** 重启后的 Worker 不会重新领取或重发该投递，巡检将其收敛为 `unknown`，累计实际外部发送调用次数不超过 1

#### Scenario: 许可后实际发前越过截止时间零出站且不回退重试（A3/D9）

- **WHEN** 一条带截止窗口的投递在窗口内完成 `pending → sending` 许可提交，但在实际调用 HTTP 发送前因调度停顿已超过截止时间
- **THEN** 发送前复查中止出站（外部 HTTP 调用为 0），将该行直接收敛为终态 `skipped`（`past_fire_window_after_permit`），绝不回退为 `pending` 供后续重试

#### Scenario: 明确拒收、受理与未知分别呈现（D10/A1）

- **WHEN** 通道返回明确成功回执、明确协议拒收或响应超时缺失
- **THEN** 投递投影分别记录 `accepted`、`failed` 与 `unknown`；前端与行迹按真实状态呈现，不把 `accepted` 表述为设备实收或用户已读

### Requirement: 微信 iLink 本人私聊可恢复入站状态机、撤销栅栏与去重

系统 SHALL 在 `worker` 中以 PG 租约与两阶段可恢复状态机常驻消费活跃微信绑定的 `/ilink/bot/getupdates`：阶段 1 在同一事务中推进游标、校验仅本人私聊（`group_id` 为空且发件人匹配活跃绑定 `platform_user_id`）、按原代次加密刷新 `context_token` 并按 `(channel_kind, binding_id, external_message_id)` 去重落库受保护的待处理记录；阶段 2 由处理租约接纳消息或执行轻量命令，在接纳或命令提交事务内强制复验原 `binding_id` 未撤销并**同事务原子写回 `admitted_run_id` 与清空入站密文**（消除 Run 提交与入站记录关联的双事务缺口），未接纳记录受短于 24 小时会话幂等窗的截止窗约束，已接纳记录跨 24 小时仍可稳定完成终态回发且永不重调接纳。群聊、陌生人或已撤销代次消息 SHALL 被忽略并写入脱敏安全审计，不泄露凭据或消息原文。见 `docs/design/channels-and-im.md` §5.1。

#### Scenario: 游标落库后接纳前强杀可恢复且同事务关联跨 24h 闭环（A3/D3/D8）

- **WHEN** Worker 在游标与 `received` 入站记录提交后、调用 `startConversationRun` 前被强杀，或在 `startConversationRun` 同事务回写 `admitted_run_id` 提交后跨过 24 小时才执行终态回发巡检
- **THEN** 前者在重启后恢复处理该 `received` 记录而不丢消息（若接纳事务中途回滚则仍保持待处理可重试）；后者因 `admitted_run_id` 与 Run 同事务落定，跨 24 小时后绝不误判为 `expired`、不丢失终态回发，也绝不触发第二次 Run 创建

#### Scenario: 解绑先于待处理入站消息接纳或命令执行提交（A2/D8/D9）

- **WHEN** 本人私聊消息已落库为待处理，但本人在命令执行或 `startConversationRun` 事务提交前完成解绑或换绑
- **THEN** 事务内 `binding_id` 活跃栅栏拦截该旧消息并记为 `rejected`，不创建 Run、不执行 `/new` `/bot` `/stop`；若 Run 已在解绑前成功提交接纳，则原 Run 保留但其外发回执在出站栅栏置为 `skipped`

#### Scenario: 伪造发件人、群聊或旧代次入站被静默拒收并审计（D8/A2）

- **WHEN** 入站轮询收到群聊消息、发件人不匹配活跃绑定 `platform_user_id` 的消息，或对应绑定在落库前已撤销
- **THEN** 系统忽略该消息且不回复任何内容，不创建对话或 Run，不刷新 `context_token`，并记录不含消息原文与凭据的脱敏安全审计

#### Scenario: 上游会话失效与合法消息刷新 context_token（A3/D8）

- **WHEN** 合法本人私聊消息带来新的 `context_token`，或上游 `/ilink/bot/getupdates` 返回 `-14` 会话失效
- **THEN** 前者保持原 `binding_id` 代次不变并加密刷新凭据；后者标记该绑定需重新配对并停止无效轮询，日志与审计不暴露 `bot_token` 或 `context_token`

### Requirement: 新增通道与上线须附真实接收端证据

任何基于统一 `channels` 合同上线或新增的外部通道（含首期微信提醒外推与双向对话、后续飞书双向或新推送通道）SHALL 在归档与放行前提供真实接收端验证证据，串联实际绑定代次、时间窗、`delivery_id`/`client_id`、上游回执与隔离核验结果，不以纯 mock 单元测试替代真实接收端验收。见 `docs/prd/04-acceptance-open-questions.md` 与 `docs/design/channels-and-im.md` §7。

#### Scenario: 首期微信真实闭环验收证据齐全才可归档（A1/A2/A3/D9）

- **WHEN** 申请验收并归档 `add-unified-channels-and-im-gateway`
- **THEN** PR Verification 附有真实微信账号完成配对、私聊创建提醒与问答、关页实收外推提醒、解绑阻断、取消零触发及断网 `unknown` 重启零重发的真实取证记录；缺任一项不得宣称对外推送闭环已收口

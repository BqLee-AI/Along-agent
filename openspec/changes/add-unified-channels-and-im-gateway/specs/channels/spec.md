## ADDED Requirements

### Requirement: 统一通道绑定代次、显式双向入站授权与业务偏好分离

系统 SHALL 由 `channels` 模块统一持有外部通道的绑定代次与加密凭据（通用密钥装载归属 `platform/crypto`，不依赖 `model-providers`）；每次激活绑定生成不可复用的 `binding_id`，同一账户在同一通道下至多保留一条活跃绑定，同一外部接收身份在同一通道下至多归属一个活跃账户，全部通道子表通过复合租户外键 `(owner_id, channel_kind, binding_id)` 强制租户与通道种类一致。通道绑定、业务外推偏好与「双向入站启用」授权 SHALL 彼此分离：存量单向微信绑定迁移后仅保留单向外推，绝不静默升级为双向执行入口；双向入站必须由本人在当前 `binding_id` 代次下显式开启并绑定本人非历史默认 Bot；换绑产生新代次，既不自动转投旧待发投递，也不继承旧代次的双向入站授权。见 `docs/design/channels-and-im.md` §2.1、§3。

#### Scenario: 存量单向绑定迁移后不静默开启双向入站且换绑不继承（A2/D8/D9）

- **WHEN** 已有安装将存量活跃 `news_wechat_bindings` 迁移到 `channel_bindings`，或本人已开启双向入站后执行解绑并重新扫码激活新 `binding_id`
- **THEN** 迁移后的存量绑定与换绑后的新绑定均默认仅支持单向外推、不开启常驻入站拉取或执行；未显式开启入站授权前发来的微信消息不触发对话或命令，旧代次下未获许可的待发投递置为 `skipped` 绝不转投新绑定

#### Scenario: 仅绑定通道不自动开启业务外推（A2/D8）

- **WHEN** 本人完成微信配对激活，但未显式开启提醒外推偏好
- **THEN** 到点提醒继续仅走本地站内通知，不自动产生外部通道投递；显式开启偏好后仅对后续满足资格的新触发生效

#### Scenario: 跨账户绑定、复合租户外键与访问隔离（D1/D3/D8）

- **WHEN** 另一账户尝试读取、测试、开启入站或使用他人活跃通道绑定，或异常写入跨 owner / 错 `channel_kind` 的通道子表引用，或将同一外部接收身份绑定到第二个活跃账户
- **THEN** 跨账户访问被拒绝且不披露凭据或投递记录；数据库复合租户外键与活跃部分唯一索引直接拒绝非法引用或重复活跃绑定

### Requirement: 撤销与取消优先栅栏阻断未获许可的外推

系统 SHALL 在出站一次许可提交前的同一短事务中复验账户有效状态、目标绑定代次未撤销与来源业务资格；解绑、账户停用、适用后台场景的后台暂停（不替代一次性或重复提醒的显式取消）、提醒取消（`cancel_pending`/`cancelled`）以及审批通知对应的批准失效或底层来源权限撤权先于发送许可提交时，必须无条件阻断外推并置 `skipped`（零外部发送，不发送替代提示）。见 `docs/design/channels-and-im.md` §2.2、§4、§5.3。

#### Scenario: 解绑或账户停用先于外推许可提交（A3/D8/D9）

- **WHEN** 本人解绑通道或账户停用事务先于通道 Worker 的发送许可提交
- **THEN** 许可事务持绑定 `FOR SHARE` 与账户资格校验后原子将待发投递置为 `skipped`，外部网络调用次数为 0

#### Scenario: 后台暂停拦截后台外推但不替代提醒显式取消（A3/D9）

- **WHEN** 账户开启后台暂停期间存在待发的常事/新闻/主动事项外推与一条未显式取消的到点提醒
- **THEN** 后台类外推被拦截并置 `skipped`；到点提醒仍按显式取消与提醒外推偏好裁决，不以账号后台暂停冒充提醒取消

#### Scenario: 审批通知许可前底层来源撤权或批准失效一律跳过零发送（A2/D8/D9）

- **WHEN** 一条待发 `approval_notice`（含 #400 外部行动批准）在取得出站许可前，其对应连接授权 `grant_revision` 变更、工作区撤权或批准已非 `pending`
- **THEN** 许可事务通过 `approvals` 公共投影复核失败后无条件将其置为 `skipped`，外部发送次数为 0，既不披露已撤权来源摘要也不发送替代提示

### Requirement: 按业务事实拆分的确定性幂等键、出站标识与能力边界

每条 `channel_deliveries` 记录 SHALL 绑定按业务事实拆分的全局唯一 `idempotency_key`（其中审批通知用 `approval_notice:<approval_kind>:<approval_id>:<channel_kind>`、IM Run 终态回发用 `im_run_reply:<run_id>:<channel_kind>`、IM 轻量命令与即时提示回复用 `im_cmd_reply:<inbound_message_id>:<channel_kind>`，提醒与后台业务各持独立业务键），并以持久 `delivery_id` 派生确定性出站 `client_id`（禁止发送时随机生成）。不支持按 `client_id` 反查回执的通道（如腾讯 iLink）SHALL 在 `unknown` 后直接保持 `unknown`，不建设空转反查调度，亦禁止通过重新发送试探上游结果。见 `docs/design/channels-and-im.md` §2.3。

#### Scenario: 同 Run 多条批准通知、终态回复与后台无 IM 来源批准互不覆盖（D3/D8）

- **WHEN** 同一 Run 先后产出两条独立待确认批准并在确认后产出终态回复，且后台常事另产出一条无 IM 来源的 #400 外部行动批准
- **THEN** 每条批准通知与终态回复按各自业务事实幂等键独立入队并分别送达，彼此不冲突吞并；同一键的重复入队幂等收敛为唯一记录与唯一确定性 `client_id`

#### Scenario: 不支持回执查询的通道直接保持 unknown 不重发（A3/D8/D10）

- **WHEN** 腾讯 iLink 发送在提交许可后发生超时或断连
- **THEN** 投递直接保持 `unknown` 状态，不触发无意义轮询查重，亦绝不再发起第二次 `/ilink/bot/sendmessage` 调用

### Requirement: 一次发送许可、发前截止复查、未知不自动重发与诚实口径

`channels` 外推引擎 SHALL 先在短事务中通过 CAS 将投递由 `pending` 转为 `sending` 并提交持久一次许可，释放事务锁后再发起外部网络发送；禁止持数据库锁跨越外部 HTTP 调用。对带截止时间的投递，在提交许可后、实际发起 HTTP 发送前 SHALL 再次复查截止时间，已超窗时必须直接收尾为不可重试终态且零出站请求。明确拒收记 `failed`，网络超时、5xx、响应缺失或提交许可后进程崩溃超过巡检阈值一律转 `unknown` 且绝不自动重发。外部回复正文由 `agent`/数据所有者提供的受控外部投递投影生成，不由 `channels` 维护工具名黑名单；所有对外状态与文案 SHALL 严守 D10 诚实口径，仅陈述“通道已受理 / 失败 / 结果未知 / 已跳过”，不声称手机实收或用户已读。见 `docs/design/channels-and-im.md` §2.4、§3.4。

#### Scenario: 提交一次许可后强杀 Worker 重启零重发（A3/D8/D9）

- **WHEN** Worker 将一条投递由 `pending` CAS 提交为 `sending` 后被强杀，随后服务重启并经过 5 分钟巡检窗口
- **THEN** 重启后的 Worker 不会重新领取或重发该投递，巡检将其收敛为 `unknown`，累计实际外部发送调用次数不超过 1

#### Scenario: 许可后实际发前越过截止时间零出站且不回退重试（A3/D9）

- **WHEN** 一条带截止窗口的投递在窗口内完成 `pending → sending` 许可提交，但在实际调用 HTTP 发送前因调度停顿已超过截止时间
- **THEN** 发送前复查中止出站（外部 HTTP 调用为 0），将该行直接收敛为终态 `skipped`（`past_fire_window_after_permit`），绝不回退为 `pending` 供后续重试

#### Scenario: 明确拒收、受理与未知分别呈现（D10/A1）

- **WHEN** 通道返回明确成功回执、明确协议拒收或响应超时缺失
- **THEN** 投递投影分别记录 `accepted`、`failed` 与 `unknown`；前端与行迹按真实状态呈现，不把 `accepted` 表述为设备实收或用户已读

### Requirement: 微信 iLink 本人私聊可恢复入站状态机、原子限流、撤销栅栏与跨通道锁序

系统 SHALL 仅对已显式开启「双向入站启用」授权的活跃微信绑定在 `worker` 中以 PG 租约与可恢复状态机常驻消费 `/ilink/bot/getupdates`：阶段 1 在同一事务中推进游标、校验绑定代次、入站启用状态与本人私聊身份（`group_id` 为空且 `from_user_id === active_binding.platform_user_id`）、按原代次加密刷新 `context_token` 并按 `(channel_kind, binding_id, external_message_id)` 去重落库受保护待处理记录；阶段 2a 在单一短事务内锁入站行、确认未扣额、复用 `conversations:messages` 完整生效策略（含 `API_RATE_LIMIT_ENABLED` 与 `API_RATE_LIMIT_MULTIPLIER`）原子更新固定窗口并标记 `rate_limit_charged_at`；阶段 2b 通过 `startConversationRun`（覆盖正常创建、幂等重放、唯一冲突恢复三分支）与 `cancelConversationRun`（`/stop`）的既有事务内类型化 IM 回调原子复验绑定代次、入站启用状态与 Bot 范围，并同事务写回 `admitted_run_id` / `handled` 与清空入站密文。全系统 SHALL 严守「业务聚合锁 → 投递/入站行锁 → 通道绑定/入站授权叶子锁」的跨通道锁序，禁止持通道绑定排他写锁反向进入需要模型 owner / Run / Bot / 任务锁的业务操作。群聊、陌生人、未启用入站或已撤销代次消息 SHALL 被忽略并写入脱敏安全审计，不泄露凭据或消息原文。见 `docs/design/channels-and-im.md` §5.1–§5.2。

#### Scenario: 游标落库后接纳前强杀可恢复且三分支同事务回写跨 24h 闭环（A3/D3/D8）

- **WHEN** Worker 在游标与 `received` 入站记录提交后、接纳前被强杀，或在 `startConversationRun` 触发正常创建、幂等重放或唯一冲突恢复任一分支提交后跨过 24 小时执行终态回发巡检
- **THEN** 前者重启后恢复处理该 `received` 记录而不丢消息；后者在三条分支下均同事务落定 `admitted_run_id` 与清空密文，跨 24 小时绝不误判为 `expired`、不丢失终态回发，也绝不触发第二次 Run 创建

#### Scenario: 单事务原子限流扣额且崩溃恢复不重复扣额（D8/A3）

- **WHEN** 一条新入站文本进入阶段 2a 单事务原子扣额后进程崩溃重启，或同一 `external_message_id` 重复到达，或环境设置 `API_RATE_LIMIT_ENABLED` / `API_RATE_LIMIT_MULTIPLIER`
- **THEN** 限流窗口更新与 `rate_limit_charged_at` 同事务提交或回滚，崩溃恢复与重复到达零重复扣额，且限流行为与 HTTP `conversations:messages` 生效策略完全一致

#### Scenario: 解绑或关闭入站先于待处理消息接纳或 /stop 提交且无锁环（A2/D8/D9）

- **WHEN** 本人私聊消息已落库，但本人在 `startConversationRun` 或 `/stop` 取消事务提交前完成解绑、换绑或关闭双向入站授权，且并发发生配对/解绑写操作
- **THEN** 事务内回调校验拦截旧消息并置 `rejected`，不创建 Run、不执行 `/new` `/bot` `/stop`；若 Run 接纳已先提交，原 Run 留存但外发在出站栅栏置 `skipped`；全局锁序无环、零死锁

#### Scenario: 伪造发件人、群聊、未启用入站或上游失效处理（A2/A3/D8）

- **WHEN** 收到群聊消息、发件人不匹配活跃 `platform_user_id`、未显式开启入站授权的消息，或上游 `/ilink/bot/getupdates` 返回 `-14` 会话失效
- **THEN** 非法或未授权消息静默丢弃并写入脱敏安全审计（不回复发件人、不建 Run、不刷新 `context_token`）；`-14` 标记绑定需重新配对并停止无效轮询，日志与审计不暴露凭据

### Requirement: 存量四套微信投递单写者切流与新增通道真实接收端证据

存量新闻简报、Bot Run 结果、常事与主动服务四套微信投递 SHALL 按逐业务单写者协议切换至统一 `channels` 引擎：存量 `pending` 停旧扫描器后移交统一引擎消费，`sending` 仅由原路径收尾或收敛 `unknown` 不重新入队，既有终态行保留原事实绝不重发；全部切流完成后停用旧扫描器并退出 `news_wechat_bindings` 兼容双写。任何基于统一 `channels` 合同上线或新增的外部通道 SHALL 在归档与放行前提供真实接收端验证证据，串联实际绑定代次、时间窗、`delivery_id`/`client_id`、上游回执与隔离核验结果，不以纯 mock 单元测试替代真实接收端验收。见 `docs/prd/04-acceptance-open-questions.md` 与 `docs/design/channels-and-im.md` §3.3、§7。

#### Scenario: 存量四套微信投递单写者切流覆盖五态零双发（A3/D3/D8）

- **WHEN** 旧安装携带 `pending`、`sending`、`accepted`、`failed`、`unknown` 存量投递记录升级切流至统一 `channels` 引擎
- **THEN** `pending` 仅由统一 Worker 独占消费一次，`sending` 不被新引擎重入队且按原路径收尾或转 `unknown`，既有终态行保留只读事实且零重发

#### Scenario: 首期微信真实闭环验收证据齐全才可归档（A1/A2/A3/D9）

- **WHEN** 申请验收并归档 `add-unified-channels-and-im-gateway`
- **THEN** PR Verification 附有真实微信账号完成配对、显式开启双向入站、私聊创建提醒与问答、关页实收外推提醒、解绑阻断、换绑不继承入站、取消零触发及断网 `unknown` 重启零重发的真实取证记录；缺任一项不得宣称对外推送闭环已收口

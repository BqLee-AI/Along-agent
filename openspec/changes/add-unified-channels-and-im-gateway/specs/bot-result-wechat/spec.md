## MODIFIED Requirements

### Requirement: 任务结果与投递状态独立且不会重发

Along SHALL 将 Bot 单次任务结果的微信外发收口至统一 `channels` 引擎，在外发前核对账户有效、未受后台暂停拦截及冻结的不可复用绑定代次，持久取得一次许可并使用基于持久投递记录的确定性 `client_id` 发送；当 Run 由同一微信绑定经 IM 私聊接纳且消息同时包含当次发微信委托时，系统 SHALL 消除 `freezeRunWechat` 与 IM 自动回发产生两条投递记录的双发，归并为同一 Run 与绑定仅生成 1 条 `channel_deliveries` 逻辑投递（其受控外发严格遵循通道单次受理语义：仅对明确可证明未受理的 429 在有限次数/有效期内退避重试，一旦进入 `accepted` 或 `unknown` 即绝对停发），同时保留 `wechat-v1` 状态投影兼容；独立记录投递，超时或进程重启转 `unknown` 且绝不自动重发，不以接口受理声称手机实收或用户已读。见 `docs/design/channels-and-im.md` §2–§3。

#### Scenario: 解绑后换绑（D8/D9）

- **WHEN** 许可前解绑并重新配对
- **THEN** 原任务保留，原投递因绑定代次失效被置为 `skipped`，不向旧绑定或新绑定投递

#### Scenario: 重复完成或恢复（A3/D3/D8）

- **WHEN** 同一任务的完成重复到达、用户重连或进程在许可提交后重启
- **THEN** 确定性业务幂等键与一次许可阻止重复发送，不确定时保留结果未知且不自动重发

#### Scenario: 微信私聊同时说“查完发我微信”归并为单条逻辑投递（D3/D8）

- **WHEN** 本人在微信私聊发送“帮我查一下 X，查完发我微信”，Run 在同一微信绑定下执行至终态
- **THEN** `freezeRunWechat` 与 IM 终态回发归并为唯一 1 条 `channel_deliveries` 逻辑投递（不产生双记录双发），外发严格遵循单次受理语义（仅明确未受理 429 有限退避，`accepted`/`unknown` 绝对停发），且 `wechat-v1` 客户端仍可读取该 Run 的真实投递状态

#### Scenario: 发送未明确受理与客户端格式兼容（D8/D10）

- **WHEN** 提供方明确拒绝或响应不明，且客户端以默认格式或 `wechat-v1` 读取 Run 或 Run 列表
- **THEN** 任务结论仍可查看，投递据实区分 `failed` 与 `unknown` 且不显示已受理；`wechat-v1` 兼容返回本次投递状态，默认格式保留原有响应字段

## MODIFIED Requirements

### Requirement: 本人可绑定微信接收简报

Along SHALL 通过 `channels` 模块统一提供本人微信绑定、测试发送、连接状态和解绑，并对既有 `/api/v1/channels/wechat` 入口与存量 `news_wechat_bindings` 保持前向兼容。新闻订阅 SHALL 独立校验订阅开关与已确认的本人绑定代次，并在每期发送取得一次许可前复验该代次。见 `docs/design/25-daily-news-briefing.md` §2 与 `docs/design/channels-and-im.md` §2–§3。

#### Scenario: 扫码后激活微信投递并兼容存量代次且不静默开启双向入站（A1/D8）

- **WHEN** 本人扫码确认并向刚连接的微信助手发送一次「绑定」，或已有安装升级携带历史活跃 `news_wechat_bindings`
- **THEN** Along 在 `channels` 中建立或无损映射不可复用的 `binding_id` 并加密保存凭据，后续简报使用该代次按单写者切流规则发送，既有订阅无需重新配对，且存量单向绑定绝不自动开启双向入站执行

#### Scenario: 关闭网页后仍收到每日简报（A1/A3）

- **WHEN** 已启用的新闻订阅到达账户当地 08:00，Along 网页处于关闭状态，微信端没有新消息
- **THEN** Along 服务端自动生成并经统一 `channels` 引擎投递当期简报，本人微信收到可直接阅读的简报

#### Scenario: 绑定跨用户隔离（D1/D8）

- **WHEN** 另一个 Along 账户尝试读取、测试或使用该微信绑定
- **THEN** 请求被拒绝，且微信端没有因此产生消息

#### Scenario: 解绑停止未获许可的发送（D8/D9）

- **WHEN** 用户在发送获得许可之前完成解绑
- **THEN** 原绑定不再收到这次发送，重新绑定产生新代次且不会自动接收原绑定的待发简报

### Requirement: 每期简报可追溯且可独立阅读

Along SHALL 从配置的新闻来源采集、筛选和去重，并在发送前保存该期简报。微信外发 SHALL 通过统一 `channels` 引擎绑定每期唯一幂等键与确定性 `client_id` 执行一次许可投递；微信消息 SHALL 包含可直接阅读的要点和原文链接，订阅页 SHALL 保留当期内容及独立投递状态，不以接口受理声称手机实收或用户已读。见 `docs/design/25-daily-news-briefing.md` §4–§5 与 `docs/design/channels-and-im.md` §2。

#### Scenario: 同一新闻出现多家报道（A1）

- **WHEN** 来自主题或地区的候选报道指向同一事件
- **THEN** 该事件以一条要点展示，并附实际来源链接

#### Scenario: 无结果与采集故障（D10）

- **WHEN** 来源正常读取但无符合条件的新闻，或来源读取失败导致覆盖不全
- **THEN** 用户能从简报或当天状态区分两种情况，内容仅依据取得的来源

#### Scenario: 微信未明确受理与未知不自动重发（A3/D8/D10）

- **WHEN** 已保存简报，微信请求被明确拒绝或提交许可后响应不明、超时
- **THEN** 本人仍可按日期打开保存的内容，投递状态据实区分 `failed` 与 `unknown`，结果未知时绝不自动重发

#### Scenario: 从一期简报开始讨论（D8）

- **WHEN** 用户打开历史简报并主动选择已有本人 Bot 开始讨论
- **THEN** 在该 Bot 下开启独立对话并引用该期快照，由用户显式发送首条消息

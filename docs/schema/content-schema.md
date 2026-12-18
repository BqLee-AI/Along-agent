# 内容、连接器与投递 Schema

今日简报是只读投影；外部每日新闻、办公资料授权和邮箱连接有各自持久化事实。DDL 从[数据地图](README.md)追到具体迁移，不能由展示内容反推授权。

## 今日简报：无 `briefs` / `cards` 表

`features/brief` 通过 approvals、tasks 的公共 owner-scoped 读取组合当天的待批准和任务卡片；不调用模型、不写展示快照、不建 `unique(owner,brief_date)` 等存档。查询时间范围与展示分离，时间文案只读冻结字段；卡片状态不是批准或任务执行资格，遗漏提醒不补发，只有经真实新请求的重约入口。见 [简报 API](../api/brief/brief_routes.md)。

## 每日新闻与微信（0043、0052）

每日新闻是独立的真实订阅与期次，不是上述今日简报的持久化。

| 关系                        | 持久事实与约束                                                                                                         |
| --------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `news_wechat_bindings`      | owner 与微信接收方、加密凭据和撤销时间；部分唯一索引要求每 owner、每平台接收方分别至多一个活跃绑定                     |
| `news_wechat_pairings`      | 每 owner 一个限时配对，独立 ID、加密配对凭据及轮询 lease                                                               |
| `news_subscriptions`        | owner PK、主题、区域、启用时间与同 owner 绑定 FK；启用必须有绑定                                                       |
| `news_editions`             | `(owner_id,local_date)` 唯一期次，冻结时区、截点、主题、区域和绑定，claim/lease 控制生成，coverage 与内容同时为空/非空 |
| `news_deliveries`           | `edition_id` PK；`sending/accepted/failed/unknown/skipped` 独立于内容生成覆盖度                                        |
| `bot_run_wechat_deliveries` | Run PK，复合 FK 保证 Run/owner 与微信绑定一致；冻结当轮授权、助理名称、绑定和发送许可时间                              |

微信受理只证明渠道接口接受；已撤销绑定不能被旧 Run 重新使用。投递未知时不盲重投，不以新一轮领取替代旧回执。新闻内容与投递记录保留为本人历史；Bot 结果投递只根据当轮授权及真实可披露结果生成，不自动授予外部渠道权限。见 [每日新闻设计](../design/25-daily-news-briefing.md)。

## 办公连接器（0039–0041、0050–0051、0061、0065–0067）

连接器拥有授权、凭据、当前代次和必要来源证据，而不是第二份可写外部资料库。不同用途的连接不能相互借权。

| 关系                                      | 用途与限制                                                                                                                                                           |
| ----------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `feishu_docx_connections`（0039）         | owner PK，绑定会话的本人资料连接、一次授权身份、有效 phase 和凭据；同外部主体部分唯一                                                                                |
| `feishu_bot_connections`（0040）          | owner PK，配对时绑定 session，确认后保存唯一 app ID 与 Bot 名称，按本人绑定确定可用 Bot                                                                              |
| `tencent_docs_connections`（0050/0051）   | owner PK，加密 token、连接 revision、已绑定空间 ID/名称；有效连接必须绑定空间，0051 清空未绑定旧 token 并轮换代次，避免迟到响应复活                                  |
| `office_learning_grants`（0061/0067）     | `(owner_id,purpose)` PK，documents/calendar 两个独立用途；记录实际 app/open ID、scope、加密 access/refresh 凭据、期限、revision/source_stamp、authorization_revision |
| `office_learning_oauth`（0061）           | 每 owner/purpose 一个一次回调，session FK、grant revision、唯一 state hash、verifier、到期与已消费标记                                                               |
| `office_learning_device_attempts`（0065） | owner/purpose 绑定的授权尝试，attempt ID 唯一、session FK、授权代次、有效期与轮询间隔                                                                                |
| `office_learning_roots`（0061）           | 用户选择的 wiki/drive/calendar 根，owner/kind/remote_id 唯一，按用途匹配授权；同步状态、lease、scan/cursor 及 due time                                               |
| `office_learning_evidence`（0061）        | `(root_id,remote_id)` PK，来源 ID、路径、grant/permission revision、实际观察版本与时间；`read` 状态须有真实 version 和段落，失败/无权限不冒充可读内容                |

本人关闭会话、断开连接或开始新授权时，原请求不得借迟到响应恢复旧连接。当前授权范围、所选根、来源版本及权限代次共同约束本地证据；缓存不能替代飞书实时读取资格。凭据加密且按绑定用途使用。私密观察封套和首次披露账是 conversations 的执行边界（0041、0066），见[运行 schema](conversation-and-runs-schema.md)；账号学习与来源抑制归 memory，不将连接或历史缓存本身当作授权继续。

## 个人邮箱（0070）

`email_connections`：`(owner_id,id)` PK、id 独立唯一，owner FK，provider_kind 当前仅 `imap`；保存明确地址、IMAP host/port、强制 `imaps/starttls`、目标绑定的加密 credential、读窗口（1–30 天，默认 7）、单次最多消息数（1–20，默认 20）、配置 revision、独立 grant revision、验证时间与脱敏错误分类。`connected` 必有非空密文；`revoked` 必有撤销时间且无密文。

`email_connection_folders`：每个确认的只读文件夹独立保存 ID、owner/connection 复合 FK、原名称和展示名、grant revision、`active/revoked` 与建立/撤销时间；部分唯一索引防同连接同名活动文件夹重复。移除后重加或断开后重新连接生成新权限代次，旧委托和旧草稿不得随同名资源复活。

该邮箱连接不是 identity 联系邮箱或恢复凭据；只许可明确目录内的受限读取，不提供发送或写信权限，不建邮件正文的永久镜像。读取、模型传送与草稿披露均受当前连接及文件夹授权约束。邮箱和办公凭据不得进入外部通知、公开 history 或展示字段。

## 公开搜索预算（0049）

`search_budget_settings` 是安装级单例配置，默认每人每天 10 次、全站预计免费额度每天 50 次、额外日预算 0 分；预算日按北京时间处理。`search_budget_reservations` 以 invocation ID 主键去重，保存 owner、预算日与 `baidu_reserved` 预留标记，不因跨日或请求重试释放旧身份。该记录是百度搜索派发预算账，不是外部实际账单或账号模型 token 额度；后者由 model-providers 持有。

公开网页研究的每 Run 目标限额另见 `web_research_dispatches`；Microsoft Learn 搜索只复用调用账，不新增连接或独立内容表。在线搜索结果由工具接受证据解释，不以网页内容作为授权指令。

## 代码与测试入口

- [`features/brief`](../../apps/api/src/features/brief/)、[`features/news-briefings`](../../apps/api/src/features/news-briefings/)、[`features/run-result-wechat`](../../apps/api/src/features/run-result-wechat/)；[简报](../../apps/api/test/integration/brief.test.ts)、[新闻](../../apps/api/test/integration/news-briefings.test.ts)、[Bot 微信结果](../../apps/api/test/integration/bot-result-wechat.test.ts)。
- [`features/office-connectors`](../../apps/api/src/features/office-connectors/)、[`features/email-connectors`](../../apps/api/src/features/email-connectors/)、[`features/search-budget`](../../apps/api/src/features/search-budget/)；[腾讯文档](../../apps/api/test/integration/tencent-docs.test.ts)、[飞书学习](../../apps/api/test/integration/office-learning.test.ts)、[设备授权](../../apps/api/test/integration/office-learning-device.test.ts)、[邮箱](../../apps/api/test/integration/email-connector.test.ts)、[搜索预算](../../apps/api/test/integration/search-budget.test.ts)覆盖各自授权、读取与去重边界。

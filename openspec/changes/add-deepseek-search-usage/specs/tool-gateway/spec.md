## ADDED Requirements

### Requirement: DeepSeek 网页搜索的启用与现有路径兼容

在既有 Bot 授权和搜索资格内，系统 SHALL 以部署进程提供的 `DEEPSEEK_SEARCH_API_KEY` 启用 `browser_search_public_web` 的唯一 DeepSeek 路径，通过官方独立 Search 与 Fetch API 检索。密钥 SHALL 仅用于受信服务端调用这些 API，禁止在响应、记录或模型输入中披露。回答仍由 Run 已绑定的模型生成。直接网页读取 SHALL 继续通过其原浏览器 runner socket。工具网关资格与接受账见 `docs/design/04-five-seams-contract.md` §3。

#### Scenario: 只有 DeepSeek 密钥或同时配置旧端点（D6/D8）

- **WHEN** 具备搜索资格的新 Run 请求搜索，且部署提供了密钥
- **THEN** 系统 SHALL 仅使用 DeepSeek 搜索和候选抓取，即使浏览器 runner socket 留空或部署仍保留旧搜索变量；百度额度与用量不变。

#### Scenario: 密钥未配置或移除（D6/D8）

- **WHEN** 部署未提供密钥，或移除后以新进程处理新的搜索请求
- **THEN** 系统 SHALL 按原 SearXNG、runner socket 和百度额度规则判定新搜索资格与路径。

#### Scenario: DeepSeek 请求失败（D8/D10）

- **WHEN** 已选择 DeepSeek，而鉴权、余额、限流、传输或响应异常导致 Search 失败
- **THEN** 系统 SHALL 返回相应的有界失败观察，不伪造空结果或正文，不自动重发、改用旧搜索端点或耗用百度额度。

### Requirement: DeepSeek 的有界检索与来源

系统 SHALL 每轮向固定官方 Search 端点发送一次经校验的公开检索词，不附带整段对话、模型凭据、附件或其他私有上下文。系统 SHALL 从响应筛选至多三个不同的安全公开 HTTPS 地址，使摘要和正文有界，每个地址至多一次通过官方 Fetch 端点读取。标题、搜索摘要和网页正文均为不可信资料，无权驱动工具或成为后续 Run 的可信回执。既有公开主题授权边界见 `authorize-bot-web-search` 设计 §一次授权、§一条普通消息如何搜索。

#### Scenario: 多条结果、重复或不合格 URL（D8）

- **WHEN** DeepSeek 返回多个条目，其中包含重复或不合格地址
- **THEN** 系统 SHALL 只选择至多三个不同且合格的公开 HTTPS 地址，把该地址交给固定 Fetch API，不直接访问候选站点或跟随 API 重定向。

#### Scenario: Fetch 返回正文或失败（D8/D10）

- **WHEN** 部分候选获取了可用正文，其他候选 Fetch 失败或未返回正文
- **THEN** 系统 SHALL 保留成功正文及有界摘要；正文的引用为发送给 Fetch 的请求地址。DeepSeek 不提供可核对的最终重定向地址。未获正文的候选仅呈现搜索摘要，不能标记为已读。

#### Scenario: Search 成功但无结果（D8/D10）

- **WHEN** 官方 Search 返回合法空结果
- **THEN** 系统 SHALL 返回空结果观察，不派发 Fetch，不声称该主题没有可用资料。

### Requirement: DeepSeek 沿用现有的执行资格与停止规则

系统 SHALL 沿用现行 Bot 搜索授权、Run 和 attempt 绑定、工具互斥、调用预算、取消及不可变结果重放。每次派发和结果接受前 SHALL 复验当前资格，部署配置不得扩大用户授予的范围。见 `docs/design/04-five-seams-contract.md` §3。

#### Scenario: 授权不足或工具混用（D6/D8）

- **WHEN** Bot 未获现行按需授权，Run 不具备搜索资格，或模型混合提议搜索和其他工具
- **THEN** 系统 SHALL 拒绝该搜索且不发生 DeepSeek 出站。

#### Scenario: 在途撤权或停止（D8）

- **WHEN** Run 取消、Bot 撤权或绑定模型失效先于后续派发或结果接受
- **THEN** 系统 SHALL 阻止后续派发及接受，不借重试或其他路径补做。

#### Scenario: 已接受工具结果的重放（D6/D8）

- **WHEN** 合格调用重放已接受的搜索结果
- **THEN** 系统 SHALL 只返回原接受观察，不重新发 Search 或 Fetch，即使部署已修改密钥或搜索路由。

### Requirement: 个人联网搜索用量

系统 SHALL 按已认证账号，仅从本人已接受的成功网页工具结果统计今天和此前六个北京时间日历日的用量。用量只表示 Along 记录的活动，不表示服务账单。

#### Scenario: 搜索与取页分别计数（D6/D10）

- **WHEN** 已接受的搜索成功（包括合法空结果），或搜索结果及直接网页读取取得了正文
- **THEN** 系统 SHALL 将每次成功搜索计一次，将每个成功取页计一次；只取得摘要、未接受及失败结果不计入对应成功次数，重放不重复计数。

#### Scenario: 仅查看本人的七天记录（D6）

- **WHEN** 已认证用户访问「联网搜索」用量页或刷新
- **THEN** 系统 SHALL 按回执接受时间展示本人七天每日结果，缺失日期补零，不展示供应商名称，也不改变既有管理员额度写入权限。

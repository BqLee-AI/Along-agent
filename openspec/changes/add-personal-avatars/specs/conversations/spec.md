## ADDED Requirements

### Requirement: 个人 Bot 头像与有界列表

系统 SHALL 允许本人保存和移除 Bot 的可选 JPEG 头像，且 SHALL 按有界页面返回本人的完整 Bot 配置。

#### Scenario: 保存或移除 Bot 头像

- **WHEN** 本人通过既有创建或修订接口保存最多 65,536 字符的 Base64 JPEG data URL
- **THEN** 系统 SHALL 随完整配置保存并回传该头像；在完整配置中省略头像 SHALL 恢复默认图标
- **AND** 既有配置、修订检查与技能授权不因此改变；不合法的头像不得写入。

#### Scenario: 完整 Bot 请求超过传输上限

- **WHEN** 创建或更新的完整 JSON 请求超过 131,072 个 UTF-8 字节
- **THEN** 系统 SHALL 返回 `413 PAYLOAD_TOO_LARGE`，且不得创建 Bot 或改变现有修订。

#### Scenario: 逐页读取本人 Bot

- **WHEN** 本人读取 Bot 列表，或用上一页返回的游标请求续页
- **THEN** 系统 SHALL 按 Bot ID 升序返回最多七项完整配置与修订，仅在还有后续时给出续页游标
- **AND** 无效、重复或未知的查询参数 SHALL 返回 `400`，且游标不扩大所有权范围。

## ADDED Requirements

### Requirement: 个人 Bot 头像与有界列表

系统 SHALL 允许本人保存和移除 Bot 的可选 JPEG 头像，并向显式请求头像格式的客户端分页返回完整配置。

#### Scenario: 保存或移除 Bot 头像

- **WHEN** 本人以 `format=avatars-v1` 创建或更新 Bot，保存最多 65,536 字符的 Base64 JPEG data URL
- **THEN** 系统 SHALL 随完整配置保存并回传该头像；在完整配置中省略头像 SHALL 恢复默认图标
- **AND** 既有配置、修订检查与技能授权不因此改变；不合法的头像不得写入。
- **AND** 新格式列表和单项回执 SHALL 显式返回 `format: "avatars-v1"`，客户端只在已协商且头像值与请求相符时确认头像已更新。

#### Scenario: 完整 Bot 请求超过传输上限

- **WHEN** 创建或更新的完整 JSON 请求超过 131,072 个 UTF-8 字节
- **THEN** 系统 SHALL 返回 `413 PAYLOAD_TOO_LARGE`，且不得创建 Bot 或改变现有修订。

#### Scenario: 逐页读取本人 Bot

- **WHEN** 本人以 `format=avatars-v1` 读取 Bot 列表，或用上一页返回的游标请求续页
- **THEN** 系统 SHALL 按 Bot ID 升序返回有界数量的完整配置与修订，且仅在还有后续时给出续页游标
- **AND** 无效、重复或未知的查询参数 SHALL 返回 `400`，且游标不扩大所有权范围。

#### Scenario: 旧客户端读取或更新 Bot

- **WHEN** 未协商头像格式的客户端读取本人 Bot 列表或修改已有 Bot
- **THEN** 系统 SHALL 保留旧格式的完整列表和配置回执，并在更新文字或授权时保留旧客户端不可见的头像。

#### Scenario: 带头像的数据降级后再升级

- **WHEN** 运维人员按停写步骤降级，旧版本编辑了已有 Bot 的设置，随后恢复支持头像的版本
- **THEN** 系统 SHALL 恢复该 Bot 的头像，并保留降级期间已保存的其他配置及其修订保护。

## ADDED Requirements

### Requirement: 本人账户头像

系统 SHALL 允许已登录账户读取与编辑本人的可选 JPEG 头像；头像不是身份凭证或授权的一部分。

#### Scenario: 修改账户资料

- **WHEN** 本人提交最多 65,536 字符的 Base64 JPEG data URL，或提交 `null` 清除头像
- **THEN** 系统 SHALL 同次提交所提供的资料字段并返回最新资料，在 `/api/v1/me` 返回本人当前头像
- **AND** 省略头像 SHALL 保留现值，无效头像不得写入或导致其他资料被部分更新。

#### Scenario: 升级已有安装

- **WHEN** 已有安装升级到支持头像的数据库版本
- **THEN** 账户和 Bot SHALL 保持原有事实，不回填自定义头像，也不修改已保存会话或技能配置。

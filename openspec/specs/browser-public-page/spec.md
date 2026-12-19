# browser-public-page Specification

## Purpose

TBD - created by archiving change add-browser-public-page. Update Purpose after archive.

## Requirements

### Requirement: 读取用户指定的公开网页

系统 SHALL 仅为启用浏览器 runner 且具备公开网页读取权限的本人 Bot 提供该工具。模型请求的链接 SHALL 来自当前用户消息明确给出的 HTTPS 链接。工具 SHALL 只返回实际读到的页面标题、正文、最终来源及是否截断。正文是非可信资料，不授予后续操作权限。

#### Scenario: 授权 Bot 读取公开网页

- **WHEN** 用户提交包含完整公开 HTTPS 链接的消息，已授权 Bot 调用工具
- **THEN** 独立 Chromium 读取该目标，模型获得可核对的最终来源和正文

#### Scenario: 预置技能不授予工具权限

- **WHEN** 用户添加并选用「网页资料整理」，但 Bot 未获网页读取权限
- **THEN** 不向模型提供该工具，也不向 runner 派发

#### Scenario: 模型改写链接

- **WHEN** 模型传入用户未给出的链接，包括向用户链接附加参数
- **THEN** 系统拒绝且不发起网页请求

### Requirement: 浏览器和公网取页隔离

Chromium SHALL 不接入部署网络。取页进程 SHALL 对 URL、解析后的 IP 和每次重定向执行同样的公开 HTTPS 检查，并将 TCP 连接固定到通过检查的地址。两者 SHALL 不接收登录态或任意浏览器操作。

#### Scenario: 静态页面试图接触内部服务

- **WHEN** 输入 URL、重定向目标或网页资源指向本机或非公网服务
- **THEN** 不建立到该服务的连接，浏览器不运行网页脚本

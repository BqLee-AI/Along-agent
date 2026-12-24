## ADDED Requirements

### Requirement: 通用浏览器工具双后端路由并共用安全大脑

`browser_use` 工具网关 SHALL 根据当前 Run 冻结的绑定类型透明路由至「云端隔离 runner」或「本机单标签页租约（`local_browser_lease_id`）」执行后端，且两条轨道共用同一 `browser_use` 独占动作 schema、40 轮步数预算、历史观察投影、内存态多模态脱敏视觉通道（PG 与 `snapshot v4` 零 base64 落库）及可信 Runtime 审批恢复直发机制。本机标签页模式同样强制收敛 `allowlist = ['browser_use']`，严禁将本机网页观察与工作区写入、办公连接器、提醒写入或跨 Run 记忆写入混在同一 Run 内；普通对话 `DELEGATION_TOOL_IDS` 与固定系统提示词字节数保持零增长。

#### Scenario: 本机单页模式复用 Phase 1 视觉感知与动作能力且零 base64 落库

- **WHEN** 绑定 `local_browser_lease_id` 的浏览器 Run 在支持 `image_input` 的模型下执行 `observe`（含截图）与 `batch` 动作
- **THEN** 网关经 `local_browser_commands` 派发至扩展执行，入库前剥离截图原始字节仅将脱敏 SoM 截图送入当轮内存态 `#424` 多模态通道，PostgreSQL 与 `snapshot v4` 保持零 base64

#### Scenario: 本机单页模式隔离其他业务工具并保持云端模式兼容

- **WHEN** Run 绑定了本机 `local_browser_lease_id`；或普通聊天未绑定本机租约而触发云端隔离浏览器
- **THEN** 本机模式 Run 的冻结工具白名单仅包含 `['browser_use']`（即使 Bot 同时拥有工作区、提醒或 MCP 权限），且既有云端隔离浏览器路径与普通对话上下文预算不受任何影响

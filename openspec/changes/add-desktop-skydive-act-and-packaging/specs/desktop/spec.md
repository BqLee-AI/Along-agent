## ADDED Requirements

### Requirement: Skydive 语音直控模式（skydive_act）、流式高危拦截与中途改向

系统 SHALL 允许已认证的正式 Web 会话为本人在线且空闲的已配对桌面设备启动 `skydive_act` 实时语音直控会话（支持可选 `app_scope` 应用范围），与 `turn_based` 和 `skydive_guide` 共享单设备独占活跃租约及单次/每日累计实时预算硬熔断（`429 DESKTOP_BUDGET_EXCEEDED`）。在 `skydive_act` 模式下，实时协议适配器 SHALL 同时暴露 `draw_overlay` 与 `desktop_action` 工具，并在派发定位动作前下发短时预告标注；命中高危操作或超出 `app_scope` 时，服务端 SHALL 在物理派发前暂停并生成绑定 `owner_id`、`session_id`、`control_generation` 与 `presentation_hash` 的一次性冻结确认请求，经用户通过 Web 或悬浮条显式批准后最多执行一次。用户说话打断（`skydive_barge_in`）SHALL 立即清空待播语音并取消未派发的待确认动作以支持中途改向；物理鼠标 0ms 夺权或急停热键 SHALL 立即递增 `control_generation`、100ms 内清空屏幕标注并拒绝旧代次指令（`DESKTOP_CONTROL_TAKEN_OVER`）；已派发但回执丢失的动作 SHALL 记为 `TOOL_EFFECT_UNKNOWN` 并中止自动重试。`skydive_guide` 模式继续维持服务端与伴侣端双重硬禁键鼠注入。

#### Scenario: 实时语音直控执行低危动作并拦截高危动作等待一次确认

- **WHEN** `skydive_act` 会话活跃期间实时模型请求执行授权应用内的普通点击与高危发送/删除点击
- **THEN** 低危动作先下发 Overlay 预告再经既有 Win32 执行面执行并写入脱敏 `action` 审计；高危动作在确认前零物理注入、写入 `approval_wait` 审计并推送确认卡片，经本人批准后最多执行一次，重复确认不重复执行

#### Scenario: 口头打断改向、物理夺权与未知效果零重试

- **WHEN** `skydive_act` 运行期间用户说话打断（`skydive_barge_in`）、物理移动鼠标超过阈值，或已派发动作后伴侣端断连丢回执
- **THEN** 口头打断立即取消待确认或未派发动作并清空待播音频；物理夺权 0ms 挂起执行器、递增 `control_generation` 并拒绝旧代次动作；回执丢失记 `TOOL_EFFECT_UNKNOWN` 且绝不自动重发点击

### Requirement: Windows 伴侣端 .exe 打包、托盘配对闭环与开机自启

`apps/desktop` SHALL 提供可复现的 Windows 打包配置与构建脚本，以普通用户权限（`asInvoker`，禁止提权）将 Electron 主进程、预编译 `win32-helper.exe` 与托盘资源打包为 Windows 安装版与便携版 `.exe` 产物，不引入 `node-gyp` 原生编译链。伴侣端托盘 SHALL 提供应用内配对/解绑配置窗口（校验并持久化服务端地址与 `along_dsk_` 配对令牌，解绑时清除本地凭据并终止活跃会话与标注）、实时会话状态展示与可选 Windows 开机自启开关；Web 端吊销设备后，已安装的 `.exe` 伴侣端 SHALL 立即断连并拒绝以旧令牌重连。

#### Scenario: 伴侣端托盘完成配对、切换开机自启与解绑清理

- **WHEN** 用户在 Windows 伴侣端托盘打开配对窗口填写服务端地址与有效 `along_dsk_` 令牌，随后切换开机自启开关或点击解绑/断开
- **THEN** 有效令牌经格式校验后写入 `userData/pairing.json` 并立即建立出站控制面连接，非法令牌被拒绝不落盘；切换开机自启更新系统登录项；解绑或 Web 端吊销立即清空 Overlay、关闭悬浮条、断开连接并清除旧配置

#### Scenario: Windows 打包配置校验无提权且包含原生执行助手

- **WHEN** 执行桌面端构建与 Windows 打包配置校验
- **THEN** 输出配置严格声明普通用户权限（`asInvoker`）、同时覆盖 NSIS 安装包与便携版 `.exe` 目标、声明携带 `win32-helper.exe` 与托盘资源，且不依赖 `node-gyp`

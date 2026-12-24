# desktop Specification

## Purpose

TBD - created by archiving change add-desktop-computer-use. Update Purpose after archive.

## Requirements

### Requirement: 本机桌面设备配对、按需唤醒与吊销隔离

系统 SHALL 仅允许已认证的正式 Web 会话为本人账户创建、列出与吊销桌面设备配对令牌，令牌摘要以不可逆哈希持久化并与浏览器扩展令牌物理隔离。已配对伴侣端 SHALL 通过出站加密 WebSocket 接入服务端，并在无有效桌面会话租约时保持静默（不采集屏幕画面）。设备被吊销或账户停用时，服务端 SHALL 立即切断活跃连接并拒绝后续任何凭据认证与动作派发。

#### Scenario: 签名 Web 会话签发并按需建立独占会话租约

- **WHEN** 本人通过正式 Web 会话创建桌面设备令牌，伴侣端持令牌建立出站连接，且已授权 Bot 发起桌面 Run
- **THEN** 服务端为该设备颁发独占控制租约后才允许采集屏幕并执行动作，同一设备并发第二个控制请求被拒绝

#### Scenario: 扩展令牌与跨账户越权访问被拒绝

- **WHEN** 请求使用浏览器扩展令牌或他人的桌面设备令牌访问桌面控制面或会话接口
- **THEN** 系统返回 403 或 401 拒绝访问，不泄露设备状态且不向任何设备下发指令

#### Scenario: 吊销设备立即失效并终止在途控制

- **WHEN** 本人在 Web 端吊销正在执行任务的桌面设备
- **THEN** 服务端立即关闭对应 WebSocket 连接、撤销后续派发资格，旧令牌重连被永久拒绝

### Requirement: Windows 执行面归一化坐标、物理夺权与安全红线

Windows 本机执行面 SHALL 采用绑定 `capture_id` 与显示器几何参数（含 DPI 缩放）的 `0–1000` 归一化坐标，并在显示拓扑或快照失效时返回 `stale` 强制重新观察。执行面 SHALL 通过低级鼠标钩子区分注入事件与真人物理鼠标移动；真人移动超过阈值或触发全局急停热键时，执行面 SHALL 在本地立即挂起动作执行、清空待发队列、递增 `control_generation` 并上报夺权事件。执行面 SHALL 以普通用户权限运行，遇管理员提权窗口返回 `DESKTOP_ELEVATED_WINDOW_BLOCKED`，遇本机不可绕过黑名单应用（密码管理器、系统凭据与 UAC 界面、Along 密钥/配对页）返回 `DESKTOP_APP_BLOCKED` 且拒绝上传截图。

#### Scenario: AI 注入移动不误触发夺权，物理移动立即夺权

- **WHEN** 会话处于控制状态，AI 连续执行模拟鼠标移动后，用户物理移动鼠标超过阈值或按下全局急停热键
- **THEN** AI 注入移动不触发夺权；用户物理动作在本地立即挂起后续动作、递增 `control_generation`，仍携带旧代次的指令返回 `DESKTOP_CONTROL_TAKEN_OVER` 且需交回后重新观察

#### Scenario: 管理员提权窗口返回类型化阻断

- **WHEN** 目标操作落入以管理员权限运行或受 UIPI 保护的窗口
- **THEN** 执行面不提权绕过，返回 `DESKTOP_ELEVATED_WINDOW_BLOCKED` 并提示用户手动处理

#### Scenario: 本机黑名单敏感应用拒绝注入与传图

- **WHEN** 前台窗口命中密码管理器、Windows 凭据弹窗或 Along 密钥配对管理页
- **THEN** 执行面拒绝所有键鼠注入且不向服务端或模型上传该窗口截图，返回 `DESKTOP_APP_BLOCKED`

### Requirement: 回合制 desktop_use 独占授权、视觉滑窗与高危冻结审批

`desktop_use` SHALL 默认关闭且由本人为指定 Bot 显式开启；桌面 Run 执行期间工具白名单 SHALL 独占 `desktop_use`，不向模型同时开放工作区写入、办公连接器或凭据读取工具。系统 SHALL 校验 Run 冻结模型支持图片输入（`image_input=true`），并在模型上下文中仅保留最近 2 张完整截图，更早步骤自动退化为脱敏文字摘要；原始截图字节 SHALL 不持久化至 PostgreSQL。切换到未授权应用或命中高危动作前，系统 SHALL 暂停派发并生成绑定 `owner_id`、`run_id` 与 `control_generation` 的冻结审批，批准后最多执行一次；动作已派发但回执丢失或断连时 SHALL 标记 `TOOL_EFFECT_UNKNOWN` 并停止，不得自动重发点击。

#### Scenario: 未声明支持视觉的模型在派发前被明确拒绝

- **WHEN** 已授权 `desktop_use` 的 Bot 绑定了 `image_input` 为 `false` 或 `null` 的纯文本模型发起桌面任务
- **THEN** 系统返回明确类型化不可用错误，不静默降级为无图盲点，也不消耗设备采集

#### Scenario: 多步任务仅保留最近 2 张全图且数据库零原图落盘

- **WHEN** 桌面 Run 连续执行超过 4 次观察与动作循环
- **THEN** 送往上游模型的请求仅携带最近 2 次完整截图、更早观察已退化为结构化摘要，且数据库及检查点快照不含原始截图 base64

#### Scenario: 高危动作经冻结审批最多执行一次且未知效果零重发

- **WHEN** 模型尝试执行删除、发送或跨未授权应用等高危动作，或在已派发点击后设备断连
- **THEN** 高危动作在批准前零实际派发，批准消费后在同 Run 最多派发一次；派发后失联标 `TOOL_EFFECT_UNKNOWN` 并中止后续动作，不自动重试

### Requirement: 与浏览器体系隔离及只追加审计账

桌面控制领域 SHALL 拥有独立的设备、会话与审计表，不与浏览器扩展或 `browser-use` 共享令牌或状态。`desktop_action_events` SHALL 在数据库层禁止 `UPDATE` 与 `DELETE`（只追加），且仅记录脱敏动作摘要、应用名、控制代次切换与结果，不记录密码输入明文、API 密钥或原始屏幕图像。

#### Scenario: 审计账只追加且拒绝原地篡改

- **WHEN** 任意语句尝试对 `desktop_action_events` 执行 `UPDATE` 或 `DELETE`
- **THEN** 数据库约束直接拒绝该操作，已记录的动作、审批等待与人工夺权序列保持不可变

#### Scenario: 桌面任务不影响既有普通对话与浏览器任务基线

- **WHEN** 未启用桌面能力的账户或 Bot 运行普通对话、提醒或浏览器任务
- **THEN** 既有工具白名单、固定上下文开销与浏览器隔离边界保持完全不变

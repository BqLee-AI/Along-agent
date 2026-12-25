# desktop Specification

## Purpose

定义本机 Windows 桌面伴侣端的设备配对、按需唤醒、回合制操控（`desktop_use`）、全局透明穿透 Overlay 标注引擎、账户级实时协议配置与 Skydive 实时语音看屏指导（`skydive_guide`）的安全契约与运行边界。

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

### Requirement: 全局透明穿透 Overlay 标注引擎与回合制预告

伴侣端 SHALL 按显示器管理全屏透明、无边框、不抢前台焦点且鼠标点击完全穿透的 Overlay 画布，复用绑定 `display_id` 与显示器 DPI 几何信息的 `0–1000` 归一化坐标。Overlay 引擎 SHALL 支持 `highlight_box`、`pulse_ring`、`arrow`、`callout` 与 `clear` 五种声明式标注原语并执行 TTL 自动过期；当发生人工物理夺权、全局急停热键、前台窗口切换或会话结束时，伴侣端 SHALL 在 100ms 内清空所有屏幕标注且不留残留框。回合制 `desktop_use` 在派发定位类操作前 SHALL 自动下发短时预告标注，并在只追加审计账 `desktop_action_events` 中记录脱敏 `overlay` 摘要。

#### Scenario: 多屏混合 DPI 渲染五种原语且全程穿透不抢焦点

- **WHEN** 服务端或实时适配器向已建立有效租约的伴侣端下发绑定目标 `display_id` 的 `highlight_box`、`pulse_ring`、`arrow` 或 `callout` 指令
- **THEN** 伴侣端按目标显示器的逻辑边界与缩放比例映射并渲染标注，窗口保持不可激活与鼠标点击穿透，且到达 TTL 后自动清除

#### Scenario: 人工夺权、急停热键或会话结束立即清屏

- **WHEN** 屏幕存在活跃标注期间发生物理鼠标夺权、急停热键或 `session_end`
- **THEN** 伴侣端在本地立即取消全部计时器并清空所有显示器的标注原语，不残留高亮框，也不再接受旧会话的标注指令

#### Scenario: 回合制定位动作派发前自动预告并写入脱敏审计

- **WHEN** 回合制 `desktop_use` 执行 `click`、`double_click`、`right_click`、`move`、`drag` 或 `scroll` 动作
- **THEN** 服务端在动作派发前向设备下发短时预告标注指令，并向 `desktop_action_events` 追加脱敏 `overlay` 审计记录，且不阻塞主执行链路

### Requirement: 账户级实时协议配置与 SSRF 安全握手探测

系统 SHALL 在账户级 `model-providers` 版本记录中支持配置实时协议类型（`none`、`openai_realtime_ws`、`gemini_live_ws`）、可选独立实时 WebSocket 地址与实时模型标识，复用同一份加密凭据而不向桌面端或前端暴露明文 API Key。系统 SHALL 提供实时握手探测接口，并复用与 `outboundFetch` 同级的出站地址与 DNS 固定校验策略（拒绝 URL userinfo、未白名单明文 `ws://` 与非公开内网地址），验证通过返回延迟与协议状态，配置缺失或不兼容时返回类型化 `REALTIME_PROVIDER_UNSUPPORTED` 或对应安全错误。

#### Scenario: 账户配置实时协议并经安全探测验证连通

- **WHEN** 本人通过签名 Web 会话为自有模型接入配置 `openai_realtime_ws` 或 `gemini_live_ws` 及实时模型并触发 `test-realtime`
- **THEN** 服务端先执行 DNS 固定地址校验再发起真实 RFC 6455 出站握手，成功返回探测延迟与协议状态，全程不向前端返回明文密钥

#### Scenario: 非法或内网 SSRF 实时端点被探测与会话启动拒绝

- **WHEN** 配置的实时 WebSocket 地址包含 userinfo、未放行的明文 `ws://` 或解析到内网/环回/保留地址
- **THEN** 探测与会话启动在建连前直接拒绝，不发起真实网络请求且不泄露内网响应

### Requirement: Skydive 实时指导模式（skydive_guide）认证中继与双端禁注入

系统 SHALL 允许已认证的正式 Web 会话为本人在线且空闲的已配对桌面设备启动与结束 `skydive_guide` 实时指导会话，与回合制会话共享 `desktop_sessions` 单设备独占活跃租约约束。服务端 SHALL 作为认证 WebSocket 中继连接上游 `openai_realtime_ws` 或 `gemini_live_ws` 实时端点，透传语音音频、节流画面帧、转写文本与打断信号，仅向实时模型暴露 `draw_overlay` 标注工具；上游连接因中转站超时意外断开时，服务端 SHALL 携带短期对话摘要自动续接并继续保持活跃租约。在 `skydive_guide` 模式下，服务端与桌面端 SHALL 双重硬禁用所有键鼠注入原语，任何注入指令必须被直接拒绝。

#### Scenario: 实时指导对话驱动屏幕 Overlay 标注且严格禁止键鼠注入

- **WHEN** `skydive_guide` 会话活跃期间用户开麦提问且模型请求调用 `draw_overlay` 或误尝试触发键鼠动作
- **THEN** `draw_overlay` 被转换为合法 `overlay_command` 下发桌面端并记入 `overlay` 审计；任何键鼠动作派发在服务端与桌面端均被硬拒绝，零物理键鼠注入发生

#### Scenario: 上游实时网关超时断连携带摘要自动续接

- **WHEN** 活跃 `skydive_guide` 会话的上游实时 WebSocket 因中转站超时或短暂网络波动关闭
- **THEN** 服务端在保持桌面租约不断开的前提下，携带近期对话摘要重建上游实时会话并通知桌面端恢复流式交互

### Requirement: 实时帧差节流、本地 VAD/AEC 与硬预算熔断

伴侣端在 `skydive_guide` 会话期间 SHALL 提供不抢焦点的悬浮语音控制条（展示模式、已用时长与上限、麦克风与看屏开关及一键急停），启用本地回声消除与人声活动检测（静默期停推音频，说话打断立即发送 `skydive_barge_in` 并清空待播音频队列），并对屏幕采集执行缩略图帧差节流（静止画面保活上限 ≤ 0.2 FPS，活动画面上限 ≤ 1 FPS，最长边 ≤ 1280px）；前台窗口命中不可绕过安全黑名单或提权窗口时 SHALL 立即停推视频帧并上报阻断。服务端 SHALL 对每个实时会话强制执行单次最大时长（默认 600s）与账户每日累计实时时长上限；达到任一上限时 SHALL 返回 `DESKTOP_BUDGET_EXCEEDED`（429）或在会话中途主动终止会话、停止采集并写入 `session_end` 审计事件。

#### Scenario: 静止画面自动降帧且敏感窗口立即停帧

- **WHEN** `skydive_guide` 会话运行中桌面画面连续保持静止超过 5 秒，或前台切换至密码管理器/凭据弹窗
- **THEN** 静止期间帧差节流丢弃重复帧使发送频率不超过 0.2 FPS；命中黑名单或提权窗口时零画面帧发出并上报 `DESKTOP_APP_BLOCKED` / `DESKTOP_ELEVATED_WINDOW_BLOCKED`

#### Scenario: 触发单次时长或每日累计实时预算上限立即熔断

- **WHEN** 启动 `skydive_guide` 时账户当日累计实时时长已达上限，或运行中活跃时长达到 `max_duration_sec` 或当日剩余配额
- **THEN** 启动请求返回 `429 DESKTOP_BUDGET_EXCEEDED`，运行中会话立即由服务端下发 `session_end` 终止中继与采集并记录 `session_end` 审计

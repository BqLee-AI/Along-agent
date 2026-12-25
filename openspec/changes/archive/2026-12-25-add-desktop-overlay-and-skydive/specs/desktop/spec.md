## ADDED Requirements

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

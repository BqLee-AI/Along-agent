## ADDED Requirements

### Requirement: 已退场的本机桌面伴侣不可执行

系统 SHALL 不提供本机桌面伴侣的配对、连接、桌面操控、屏幕标注或 Skydive 实时会话入口，不将历史桌面工具请求或设备凭据转换为其他执行资格，也不分发 Windows 桌面伴侣安装包。既有浏览器操作仍按自身授权与隔离合同运行。

#### Scenario: 旧桌面伴侣无法配对或开启会话

- **WHEN** 用户寻找 Windows 伴侣端安装、配对或 Skydive 会话入口，或旧伴侣端尝试使用既有设备凭据连接
- **THEN** 产品不提供对应安装或配对入口，服务端不建立桌面连接、不创建桌面会话，也不采集屏幕或音频

#### Scenario: 旧桌面动作不转为浏览器动作

- **WHEN** 请求指向已退场的 `desktop_use` 或 Skydive 桌面动作
- **THEN** 请求不获得桌面执行资格、不派发键鼠或标注指令，也不自动改走浏览器操作

## REMOVED Requirements

### Requirement: 本机桌面设备配对、按需唤醒与吊销隔离

**Reason**: 本机伴侣设备配对与控制面已退场。
**Migration**: 旧配对凭据不获得连接或执行资格。

### Requirement: Windows 执行面归一化坐标、物理夺权与安全红线

**Reason**: 不再提供本机 Windows 执行面。
**Migration**: 不保留坐标映射、注入或急停入口。

### Requirement: 回合制 desktop_use 独占授权、视觉滑窗与高危冻结审批

**Reason**: 回合制桌面工具已退场。
**Migration**: 不再为旧工具请求签发执行资格或批准。

### Requirement: 与浏览器体系隔离及只追加审计账

**Reason**: 不再创建桌面会话或动作账。
**Migration**: 不将旧桌面身份或动作转交浏览器能力；不改历史迁移。

### Requirement: 全局透明穿透 Overlay 标注引擎与回合制预告

**Reason**: 桌面端与标注引擎已退场。
**Migration**: 不再派发全屏标注或动作预告。

### Requirement: 账户级实时协议配置与 SSRF 安全握手探测

**Reason**: 此能力独立于桌面伴侣。
**Migration**: 保留现有模型接入设置和探测，将合同移至 `model-providers`。

### Requirement: Skydive 实时指导模式（skydive_guide）认证中继与双端禁注入

**Reason**: 不再提供实时桌面媒体中继或指导会话。
**Migration**: 模型探测不提供实时指导会话。

### Requirement: 实时帧差节流、本地 VAD/AEC 与硬预算熔断

**Reason**: 不再采集桌面画面、发送麦克风数据或运行实时桌面预算。
**Migration**: 模型探测不采集或传送媒体。

### Requirement: Skydive 语音直控模式（skydive_act）、流式高危拦截与中途改向

**Reason**: 实时语音桌面直控已退场。
**Migration**: 旧动作或确认不能启动其他执行路径。

### Requirement: Windows 伴侣端 .exe 打包、托盘配对闭环与开机自启

**Reason**: Windows 桌面客户端与打包分发已退场。
**Migration**: 不再提供安装包、托盘配对或开机自启入口。

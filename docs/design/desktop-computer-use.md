# 本机桌面双轨控制与实时协同（Computer Use 与 Skydive）

本文定义 Along 的本机桌面操控能力设计，覆盖 **Windows 优先的 Electron 托盘伴侣端**、**回合制 Computer Use**、**全屏透明穿透 Overlay 标注**以及**实时流式语音直控（Skydive）**。核心结论是：两条能力在执行驱动、坐标系、安全黑名单与物理夺权上共用同一底座，必须**底座串行建设、上层按阶段并行演进**；长期模型凭据始终留在服务端，兼容官方端点与支持实时 WebSocket 的中转站/聚合平台。

> 本文定义桌面控制体系的现役架构与安全边界；Phase 1（共享底座与回合制 `desktop_use`）、Phase 2A（全局透明穿透 Overlay）、Phase 2B（`skydive_guide` 实时指导与账户级实时协议探测）及 Phase 3（`skydive_act` 语音直控合流与 Windows `.exe` 打包分发）均已落地并归档于 `openspec/specs/desktop/spec.md`。

## 1. 现状与设计驱动力

### 1.1 现状事实（Observed）

- **形态与隔离边界**：Along 服务端为 Bun + Elysia 模块化单体（见[技术栈与仓库结构](01-tech-stack-and-repo-structure.md)与[模块所有权](02-modular-monolith-and-split-triggers.md)），当前仅包含 `apps/api`、`apps/web`、`apps/browser-runner`，尚无原生桌面客户端与实时音视频媒体通道。
- **浏览器与网页边界**：[通用浏览器操作](26-general-browser-use.md)聚焦网页内任务；浏览器安全沙箱禁止网页直接观测、操控操作系统级桌面应用或绘制全屏穿透标注。
- **可复用的现役基线**：
  - [安全审计账本](../../apps/api/src/platform/audit/security-audit.ts)与 [SignalHub](../../apps/api/src/db/signal-hub.ts) 提供了签名 Web 会话签发独立凭据、SHA-256 摘要落库、可吊销跨副本断连与安全审计的成熟模式。
  - [浏览器工具入口](../../apps/api/src/agent/tools/browser-use.ts)提供了独占工具白名单（`allowlist.length === 1`）、人工接管切换控制代次（`human_control_active` → 强制重新观察 `stale`）及 `TOOL_EFFECT_UNKNOWN` 不自动重试的执行纪律。
  - [模型上下文适配](../../apps/api/src/features/model-providers/inference/sdk-context.ts)已支持将工具观察中的截图作为多模态图片 part 注入 OpenAI 兼容视觉模型（需配置 `image_input: true`），但尚无历史截图滑窗压缩与实时 WebSocket 协议传输。

### 1.2 核心驱动力与硬约束

1. **突破浏览器沙箱但守住本机安全红线**：必须运行于用户 Windows 本机以操控微信、飞书、Office、本地工具等任意非浏览器软件，同时不能退化为后台常驻录屏程序或绕过 [目标内委托与授权](20-goal-scoped-delegation.md) 的授权边界。
2. **双轨体验互补与成本可控**：
   - 回合制 Computer Use 按任务步数计费，适合后台多步委派，须直接复用用户已在 [模型配置](22-model-provider-settings.md) 中接入的任意视觉模型；
   - 实时流式 Skydive 按活跃时长持续消耗音视频与视觉 token，适合前台边聊边改与画圈指引，必须内建静默降帧、人声检测与硬预算熔断。
3. **跨网络与中转站可达性**：Along 可能自托管于本机，也可能部署在云端；用户可能持有官方账号 Key，也可能使用支持实时 WebSocket 的中转站或聚合平台。设计不能假设服务端能主动连入用户内网 PC，也不能把实时传输锁死在仅官方支持的 WebRTC 上。
4. **与浏览器体系解耦**：网页内结构化任务与非浏览器桌面操作分属不同信任域，不得共享扩展令牌、表结构或工具白名单，避免权限越界与并行演进冲突。

## 2. 总体架构与责任所有权

```text
                    ┌──────────────────────────────────────────┐
                    │                apps/web                  │
                    │  设备配对/吊销 · Bot桌面开关 · 审批与审计 │
                    └────────────────────┬─────────────────────┘
                                         │ HTTP + SSE v2
                                         ▼
┌────────────────────────────────────────────────────────────────────────────┐
│                            apps/api (可信控制面)                            │
│  ┌─────────────────────┐  ┌──────────────────────┐  ┌───────────────────┐  │
│  │  features/desktop/  │  │  agent/tools/        │  │ features/         │  │
│  │  ·设备配对与令牌    │  │  desktop-use.ts      │  │ model-providers/  │  │
│  │  ·独占控制租约      │◄─┤  (回合制工具入口)    │  │ ·兼容视觉(回合制) │  │
│  │  ·高危批准与审计账  │  └──────────────────────┘  │ ·实时WS协议扩展   │  │
│  │  ·实时WS中继+预算门 │◄───────────────────────────┤  (OpenAI / Gemini)│  │
│  └──────────┬──────────┘                            └─────────┬─────────┘  │
└─────────────┼─────────────────────────────────────────────────┼────────────┘
              │ 出站加密 WebSocket (along_dsk_ 令牌)             │ 长期Key仅留服务端
              │ 1) 控制面通道: 截屏/动作/Overlay/夺权事件         │ 出站 WSS 上游
              │ 2) Skydive媒体通道: 音频PCM+节流帧+实时指令       ▼
              ▼                                         [官方 / 实时中转站]
┌────────────────────────────────────────────────────────────────────────────┐
│                     apps/desktop (Windows Electron 伴侣端)                  │
│  ┌──────────────────┐  ┌────────────────────────┐  ┌────────────────────┐  │
│  │ 主进程(Node/TS)  │  │ Win32 原生薄执行层     │  │ 两个轻渲染窗口     │  │
│  │ ·托盘与配对存储  │─►│ ·SendInput 键鼠注入    │  │ 1.全屏穿透Overlay  │  │
│  │ ·本地硬黑名单    │  │ ·WH_MOUSE_LL 物理夺权  │  │   (按显示器创建)   │  │
│  │ ·控制代次仲裁    │  │  (LLMHF_INJECTED区分)  │  │ 2.迷你悬浮语音/急停 │  │
│  │ ·AEC/VAD/帧差节流│  │ ·前台进程与UIPI探测    │  │   状态条           │  │
│  └──────────────────┘  └────────────────────────┘  └────────────────────┘  │
└────────────────────────────────────────────────────────────────────────────┘
```

### 责任唯一所有者

| 职责                                                                   | 唯一所有者                                | 归属依据                                                                                |
| ---------------------------------------------------------------------- | ----------------------------------------- | --------------------------------------------------------------------------------------- |
| 设备配对、吊销、在线租约、控制代次持久化、预算熔断与审计账             | `apps/api/src/features/desktop/`          | 服务端为身份、归属与执行资格唯一事实源，不信任客户端自报权限                            |
| 长期 API Key 加密保管、出站校验、视觉与实时模型配置                    | `apps/api/src/features/model-providers/`  | 沿用[模型配置](22-model-provider-settings.md)，凭据不离开服务端，不向桌面端分发长期密钥 |
| 回合制工具契约、独占白名单校验、Run 绑定与冻结审批                     | `apps/api/src/agent/tools/desktop-use.ts` | 统一由 ToolGateway 裁决调用资格，防止模型在桌面任务中静默调用业务写工具                 |
| 屏幕采集、DPI 换算、键鼠注入、全屏透明 Overlay、本地硬黑名单与物理夺权 | `apps/desktop`                            | 仅本机原生进程具备毫秒级物理拦截与窗口穿透能力，避免网络往返导致刹停延迟                |
| 设备管理、权限开关、冻结审批卡片与操作历史展示                         | `apps/web`                                | 消费共享契约与投影，不维护第二份状态机                                                  |

## 3. 核心运行机制与合同

### 3.1 配对、通信方向与按需唤醒

- **独立令牌与配对**：用户在正式 Web 会话中创建桌面设备配对令牌，格式为 `along_dsk_<43位 base64url>`（32 字节随机值）。明文仅签发时展示一次，数据库保存 SHA-256 摘要、前缀、归属与撤销时间。桌面令牌与扩展令牌（`along_ext_`）物理隔离：不能管理账户、凭据、Bot 权限或工作区。
- **出站长连控制面**：`apps/desktop` 配对后主动向 `apps/api` 建立出站加密 WebSocket（`wss://<api>/api/v1/desktop/agent-ws`）。本机自托管与云端部署使用同一路径；Web 侧吊销设备或账号停用时，服务端通过信号广播立即切断连接并撤销所有活跃租约。
- **平时静默，按需采集**：伴侣端在托盘待命期间不录屏、不开麦、不推送任何画面与音频。仅当服务端下发有效 `desktop_session` 租约（对应明确发起的回合制 Run 或用户主动点击的 Skydive 会话）时才启动采集，并点亮屏幕悬浮状态条；会话结束、取消或超期立即销毁采集句柄。

### 3.2 Windows 原生执行面、DPI 归一化与物理夺权

- **选型依据**：选择 **Electron（Windows 优先）** 承接 `apps/desktop`，复用仓库 TypeScript / React 技术栈，内置固定版本 Chromium 以稳定提供 Web Audio 回声消除（AEC）、`desktopCapturer` 与透明置顶穿透窗口。Windows 底层能力收口为一个通过系统自带 `.NET Framework` 编译的极薄 C# 原生助手二进制（约 20KB 级，通过 stdin/stdout NDJSON 与 Electron 主进程通信），避开 `node-gyp` / C++ Build Tools / ABI 版本编译摩擦，同时提供独立 Win32 消息泵支撑低级钩子与全局热键。开发期可通过 `ELECTRON_MIRROR` 配置镜像加速二进制拉取。
- **多屏混合 DPI 归一化坐标**：
  - 禁止模型和服务端使用原始物理像素坐标。每次抓屏均生成绑定快照 `capture_id`，记录目标 `display_id`、逻辑边界、系统 `scaleFactor` 与缩放后图像尺寸（最长边 ≤ 1280px）。
  - 模型动作与 Overlay 标注统一采用 **0–1000 归一化坐标**（`{ display_id, x_norm, y_norm }` 及可选 `{ w_norm, h_norm }`），由 `apps/desktop` 按对应 `capture_id` 的冻结几何参数实时换算为 Win32 绝对坐标与对应显示器 Overlay 窗口坐标。
  - 若显示器拓扑、缩放比或前台窗口状态在两步之间发生实质变化，旧 `capture_id` 失效并返回 `stale`，强制重新观察，禁止按旧坐标盲点。
- **物理鼠标夺权与急停**：
  - 通过 Windows 低级鼠标钩子 `WH_MOUSE_LL` 读取 `LLMHF_INJECTED` 标志位，区分 AI `SendInput` 注入移动（标志位为 1）与真人物理移动（标志位为 0）。
  - 任一物理鼠标位移超过阈值（起步实验值 `24px`，通过 Phase 0 实测校准）或触发全局急停热键（默认 `Ctrl+Alt+Backspace`，避开系统占用的 `Ctrl+Shift+Esc`，可配置），桌面端**在本地 0 毫秒立即挂起执行器**、清空待发动作队列、递增本地 `control_generation` 并上报 `human_takeover` 事件；后续仍携带旧代次的指令一律被本地拒绝，直至用户显式交回并重新观察。
- **UIPI 与本机硬黑名单（纵深防御）**：
  - `apps/desktop` 严格以**普通用户权限**运行，不提权绕过 Windows UIPI。当目标窗口属于管理员提权进程或 UAC 弹窗时，探测返回类型化错误 `DESKTOP_ELEVATED_WINDOW_BLOCKED`，由用户手动操作。
  - 桌面端内置不可由提示词或模型覆盖的本机进程/窗口黑名单：常见密码管理器（如 `1Password`、`Bitwarden`、`KeePass`）、Windows 凭据与提权界面（`CredentialUIBroker.exe`、`consent.exe`）以及 Along 自身密钥/配对管理页。命中时拒绝输入注入并拒绝上传该窗口截图。

### 3.3 全局透明穿透 Overlay 引擎

- 为每个活跃显示器独立创建无边框、透明、置顶、不入任务栏、不可获焦的 Electron `BrowserWindow`（`transparent: true, frame: false, alwaysOnTop: true, skipTaskbar: true, focusable: false`），默认启用 `setIgnoreMouseEvents(true, { forward: true })`，确保全程不抢前台焦点、不拦截任何鼠标点击。
- 回合制与 Skydive 共用同一组受限标注原语（不接受任意 HTML/脚本注入）：
  - `highlight_box`（矩形高亮框）
  - `circle`（画圈强调）
  - `arrow`（指向箭头）
  - `callout`（带步号/短文案的气泡提示，最长 120 字符）
  - `clear`（清除指定或全部标注）
- 所有标注自带自动过期 TTL（起步实验值 `6000ms`），会话结束、人工夺权或急停时即时清空。

### 3.4 轨 A：回合制 Computer Use（`desktop_use` 工具）

- **授权与工具隔离**：默认关闭，由本人为指定 Bot 显式开启 `desktop_use` 授权；进入桌面 Run 时，工具白名单独占 `desktop_use`（与 [browser-use.ts](../../apps/api/src/agent/tools/browser-use.ts) 一致），不混开工作区写入、办公连接器或凭据读取工具。
- **动作契约**：Phase 1 收敛为 `observe`（抓屏 + 前台进程名/窗口标题 + 显示器列表）、`click` / `double_click` / `right_click` / `move` / `drag` / `scroll`、`type_text`、`press_key`、`wait`、`release`；`overlay_hint` 在 Phase 2A 全局透明 Overlay 引擎落地后增补。
- **模型复用与截图滑窗降本**：直接复用 Bot 绑定的现有 OpenAI 兼容视觉模型（须 `image_input: true`，否则接纳或执行前返回明确不可用错误，不静默降级）。Phase 1 统一复用受 `outboundFetch` 安全校验保护的 HTTP SSE 传输路径；可选的 OpenAI Responses API WebSocket 模式（`WSS /v1/responses`）留后至具备出站 WS 安全连接与 attempt 级连接生命周期后实施。同时扩展 [sdk-context.ts](../../apps/api/src/features/model-providers/inference/sdk-context.ts) 提取 `desktop_use` 截图并执行**滑窗裁剪**：仅保留最近 **2 张**完整截图作为图片 part，更早轮次自动退化为结构化文字摘要（前台应用、动作类型、坐标摘要、结果状态），防止长任务视觉输入 token 呈平方增长。
- **高危冻结审批与未知语义**：切换到本次会话未授权应用、命中高危动作模式（删除、发送、支付/提交、终端高危快捷键）或敏感输入场景时，暂停派发并生成冻结审批（绑定 `owner_id`、`run_id`、`control_generation`、目标应用、归一化坐标及动作摘要，屏幕同步亮出 Overlay 目标框）；批准后在原 Run 消费一次性许可继续执行。动作已下发但在结果确认前断连或超时的，标记 `TOOL_EFFECT_UNKNOWN` 并停止，严禁自动重发点击。

### 3.5 轨 B：实时流式 Skydive（双协议 WS 中继）

- **个人模型接入扩展**：在 `model-providers` 的模型高级参数中新增可选实时能力配置（不改变现有 HTTP 对话字段兼容性）：
  - `realtime_protocol`: `'openai_realtime_ws' | 'gemini_live_ws' | null`
  - `realtime_base_url`: 可空 HTTPS/WSS 地址（留空时由 `base_url` 或对应协议官方默认地址推导，受同一套出站安全校验约束）
  - 提供 `POST /api/v1/model-providers/{provider_id}/actions/test-realtime` 探测接口，验证 WebSocket 握手、鉴权与首帧事件，便于用户核验中转站是否真正支持实时协议。
  - 协议覆盖策略：`openai_realtime_ws` 同时兼容 **OpenAI 官方、支持 Realtime 转发的 New API 等中转站、以及 OpenRouter 的 Gemini Live 统一事件流**；`gemini_live_ws` 兼容 **Google AI Studio 官方（含免费开发测试档）与透传代理**。
- **服务端认证 WebSocket 中继**：`apps/desktop` 建立实时会话时连向 `apps/api` 的 `/api/v1/desktop/realtime-ws?session_id=...`，由服务端使用加密存储的用户 API Key 出站建连上游并做双向协议归一化（统一向上层桌面端输出三类事件：`audio_out`、`overlay_cmd`、`desktop_action`）。
  - 收益：长期 API Key 零暴露给桌面端；屏蔽不同中转站协议差异与 WebRTC 穿透障碍；服务端可直接执行预算熔断、动作审计与高危拦截；当第三方中转站触发长连接网关超时（如 60s）时，由服务端携带短期对话摘要无缝重连上游。
- **两档安全模式**：
  - **指导模式（`skydive_guide`）**：全双工语音对话 + 实时看屏 + Overlay 画圈指引，**服务端与桌面端双重硬禁用键鼠注入**。
  - **语音直控模式（`skydive_act`）**：在指导模式基础上开放调用与轨 A 相同的桌面执行原语，继续受本地黑名单、UIPI 拦截、物理鼠标 0ms 夺权与流式高危动作停顿确认约束。
- **成本与带宽防失控闸门（默认强制生效）**：
  1. **本地回声消除（AEC）+ 人声检测（VAD）**：Chromium 本地消除扬声器回声，防止 AI 播报反灌麦克风触发误打断；静默期停推音频包。
  2. **帧差节流**：桌面端每 1 秒计算缩略图差分，静止画面丢弃不发送（保活上限 `0.2 FPS`），活动操作期上限 `1 FPS`（最长边 ≤ 1280px，JPEG 质量 `70`，起步实验值可调）。
  3. **硬预算熔断**：每个实时会话受单次最大时长（起步默认 `600s`）与账户每日累计分钟上限双重限制；悬浮条实时显示耗时、麦克风/看屏开关与一键急停。

## 4. 数据模型、持久化边界与错误语义

由 `apps/api/src/features/desktop/` 独自拥有 3 张窄表，遵循账户隔离、`FORCE RLS` 及只追加审计原则，**不持久化原始桌面截图字节、视频帧或音频流**：

| 表名                    | 核心字段与索引                                                                                                                                                                                                            | 一致性与生命周期                                                                              |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| `desktop_devices`       | `id, owner_id, name, token_hash (UNIQUE), token_prefix, platform, app_version, capabilities_json, last_seen_at, revoked_at, created_at`                                                                                   | 仅签名 Web 会话增删与吊销；吊销立即触发断连通知并阻断后续认证                                 |
| `desktop_sessions`      | `id, owner_id, device_id, run_id (NULLABLE), mode ('turn_based' \| 'skydive_guide' \| 'skydive_act'), model_binding_json, app_scope_json, control_generation, max_duration_sec, active_sec, status, started_at, ended_at` | 同一 `device_id` 同时仅允许一条活跃控制会话（部分唯一索引约束）；接纳时冻结模型绑定与预算上限 |
| `desktop_action_events` | `id, session_id, owner_id, seq, kind ('action' \| 'overlay' \| 'approval_wait' \| 'human_takeover' \| 'blocked' \| 'session_end'), foreground_app, summary_json, outcome, created_at`                                     | 只追加审计账（DB 禁 UPDATE/DELETE），仅记录脱敏摘要与结果，不含原图或凭据输入                 |

_迁移协调_：新增数据库迁移时须遵守仓库不可修改旧迁移红线，与并发分支协调迁移编号，并同步更新本地校验基线与角色权限脚本。

### 错误分类与失败语义

| 错误码                            | HTTP / WS 语义     | 触发条件与恢复行为                                                                             |
| --------------------------------- | ------------------ | ---------------------------------------------------------------------------------------------- |
| `DESKTOP_DEVICE_OFFLINE`          | `503`              | 目标已配对设备未在线或连接断开；明确提示用户启动托盘伴侣端，不伪造执行                         |
| `DESKTOP_CONTROL_TAKEN_OVER`      | `409`              | 物理鼠标移动或热键触发人工夺权导致 `control_generation` 递增；拒绝旧指令，需用户交回后重新观察 |
| `DESKTOP_ELEVATED_WINDOW_BLOCKED` | `422`              | 前台目标为管理员提权窗口或 UAC 界面；提示用户手动完成该步                                      |
| `DESKTOP_APP_BLOCKED`             | `403`              | 命中本机不可绕过安全黑名单或超出本次会话应用范围；拒绝注入与传图                               |
| `DESKTOP_BUDGET_EXCEEDED`         | `429`              | 触发单次会话时长、每日实时分钟或步数预算上限；服务端主动收敛会话并关闭采集                     |
| `REALTIME_PROVIDER_UNSUPPORTED`   | `502`              | 所选模型接入未配置实时协议或上游握手不兼容；回退建议用户核对配置或改用回合制                   |
| `TOOL_EFFECT_UNKNOWN`             | 工具终态 `unknown` | 动作已派发但回执丢失/断连；停止后续动作，不自动重试点击                                        |

## 5. 关键取舍与替代方案

| 决策点       | 选择方案                                 | 放弃方案及原因                                | 重新评估条件                                                                                              |
| ------------ | ---------------------------------------- | --------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| 桌面端框架   | Electron + C# Win32 原生薄助手（NDJSON） | Tauri v2（Rust + WebView2） / `node-gyp` 插件 | 若后续常驻内存占用（目标 < 100MB）或安装包体积（< 30MB）成为明确痛点，或团队引入 Rust 长期维护者          |
| 实时传输架构 | 服务端认证 WS 中继（双协议适配器）       | 桌面端持 Key 直连 / 首期强制 WebRTC           | 实测 WS 中继引入不可接受的单向延迟（> 150ms）且目标用户明确以官方 WebRTC 端点为主时，增补 WebRTC 直连通道 |
| 实时凭据归属 | 纳入账户级 `model-providers` 扩展        | 部署级全局共享 Key（类网页搜索配置）          | 无重开理由：实时音视频计费密度高，违反个人凭据隔离原则                                                    |
| 目标定位方式 | 视觉截图 + 归一化坐标先行                | 首期即开发完整 Windows UI Automation 控件树   | 纯视觉在密集表单/表格类桌面软件命中率显著不足（如实测失败率 > 15%）时，在 `observe` 增量补充浅层 UIA 节点 |

## 6. 分阶段实施路线与验收标准

实施前按阶段分别提交独立 OpenSpec-only PR（`docs/<N>-spec-<slug>`）并通过严格校验，再进入代码实现：

1. **Phase 0：Windows 底层技术 Spike（已完成）**
   - 验证内容：选定 Win32 薄执行层并实测 `SendInput` + `WH_MOUSE_LL`（`LLMHF_INJECTED`）；验证多屏混合 DPI（如 150% + 100%）穿透 Overlay 对齐；实测 `openai_realtime_ws` / `gemini_live_ws` 真实握手与音频回环。
   - 验收门槛：物理动鼠标在 `50ms` 内中断连续模拟点击；混合 DPI 双屏画框误差 `≤ 2px`；真实实时端点首帧与打断事件跑通。
2. **Phase 1：共享底座 + 回合制 Computer Use（已完成）**
   - 交付内容：`apps/desktop` 托盘配对与执行器、`features/desktop`（3 张表与出站 WS 控制面）、`desktop_use` 独占工具、`sdk-context.ts` 截图滑窗、Web 设备配对与审计页。
   - 验收门槛：聊天自然语言完成本机 Windows 桌面软件多步操作；物理动鼠标或急停热键立即停手且强制重观察；管理员窗口与黑名单应用返回类型化错误；高危动作经冻结审批最多执行一次，断连不明标 `TOOL_EFFECT_UNKNOWN` 零重放；历史截图滑窗生效且数据库零原图落盘。
3. **Phase 2A：全局透明 Overlay 引擎（已完成）**
   - 交付内容：按显示器管理的透明穿透画布与 5 种标注原语，回合制执行前自动高亮预告。
   - 验收门槛：全屏标注全程不抢前台焦点、不拦截点击；混合 DPI 与窗口切换无残留框，急停或结束 100ms 内清屏。
4. **Phase 2B：Skydive 指导模式 `skydive_guide`（已完成）**
   - 交付内容：`model-providers` 实时协议配置与 `test-realtime` 探测、`apps/api` 实时 WS 中继与预算门、`apps/desktop` 悬浮语音条、AEC/VAD 与帧差节流（严格禁键鼠注入）。
   - 验收门槛：开麦询问任意桌面软件用法，模型实时语音回答并驱动 Overlay 画圈指引；说话中可随时打断播报；静止画面 10 秒内降帧至 `≤ 0.2 FPS`；中转站断线自动续接；达到时长上限自动停采熔断。
5. **Phase 3：Skydive 语音直控合流 `skydive_act` + Windows `.exe` 打包（已完成）**
   - 交付内容：实时通道接入 Phase 1 执行器、流式高危一次性冻结确认、说话打断改向与物理夺权恢复；`electron-builder.yml` Windows NSIS/Portable `.exe` 普通权限（`asInvoker`）打包配置、托盘配对/解绑弹窗与开机自启开关。
   - 验收门槛：语音边说边操作本机软件并支持中途口头改向与物理鼠标夺权；在干净 Windows 环境构建安装/便携 `.exe` 可完成配对、回合制操控、Skydive 指导与直控、以及 Web 端即时吊销全链路。

### 明确留后项（Deferred）

- **回合制 `WSS /v1/responses` 长连接传输**：需先具备与 `outboundFetch` 同等级的出站 WS 固定地址校验及 attempt 级连接生命周期复用后再开启，Phase 1 统一走既有 HTTP SSE 安全传输。
- **macOS 底层驱动适配**（`ScreenCaptureKit` / `CGEvent` / `AXUIElement` / 系统签名与公证）：待 Windows Phase 3 全链路稳定后，沿同一驱动接口补齐。
- **WebRTC 上游直连**：待实测 WS 中继延迟成为瓶颈时作为可选传输增补。
- **Windows UI Automation 深度控件树**：待纯视觉定位在复杂专业软件上出现明确准确率证据缺口时增补。
- **Web 端跨设备远程实时看屏**：待出现明确异地远程协助需求并完成独立传输加密与带宽预算评审后再行立项。

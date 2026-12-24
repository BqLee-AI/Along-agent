Issue: #438

# 新增本机桌面回合制控制能力（Phase 1：Windows 共享底座与 Computer Use）

## Why

Along 现役工具仅覆盖云端受控工作区、连接器与浏览器内任务，无法协助用户操作微信/飞书客户端、Office、本地工具与跨应用 Windows 桌面工作流。本提案定义 Phase 1 可验收行为契约：建立 Windows Electron 托盘伴侣端与服务端控制面共享底座，并交付可直接复用现有个人视觉模型的回合制 `desktop_use` 能力。

## What Changes

- **独立设备配对与按需唤醒**：签名 Web 会话签发独立桌面设备令牌（与扩展令牌物理分离），支持即时吊销并踢断出站 WebSocket；伴侣端休眠待命时零录屏、零开麦，仅在有效会话租约内采集。
- **Windows 执行面与本机硬护栏**：Electron 配合极薄 C# Win32 原生助手实现归一化坐标（`0–1000` 绑定 `capture_id` 与显示器 DPI）、`LLMHF_INJECTED` 区分真人物理动鼠标并 0 RTT 本地夺权、全局急停热键、普通用户权限 UIPI 探测及不可绕过敏感应用黑名单。
- **回合制 `desktop_use` 独占工具**：Bot 显式授权后可用，桌面 Run 下工具白名单独占，要求绑定 `image_input=true` 视觉模型（可选支持 `WSS /v1/responses` 高速传输）；上下文保留最近 2 张全图并退化旧图摘要，PG 零原图落库；高危动作或越出应用范围走冻结审批，派发后回执丢失标 `TOOL_EFFECT_UNKNOWN` 不自动重发。
- **只追加审计与浏览器零冲突**：新增独立领域 `features/desktop/` 与只追加审计账，不触碰浏览器扩展配对与 `browser-use` 表或路由。

## Spec 与设计参考

- 主设计：`docs/design/desktop-computer-use.md` §1–§6
- 关联基线：`docs/design/20-goal-scoped-delegation.md` §1–§3、`docs/design/22-model-provider-settings.md` §2–§4、`docs/design/26-general-browser-use.md` §3–§4、`docs/design/02-modular-monolith-and-split-triggers.md` §1–§2
- 行为 delta：[desktop](specs/desktop/spec.md)

## 非目标与 Deferred

- **留待后续阶段独立提案**：Phase 2A 全局透明穿透 Overlay 标注引擎、Phase 2B/3 实时流式 Skydive（`openai_realtime_ws` / `gemini_live_ws` 语音与连续帧中继）及 Windows `.exe` 正式分发打包。
- **明确 Deferred（不预建字段或抽象）**：macOS 底层驱动（`ScreenCaptureKit`/`CGEvent`）、WebRTC 上游直连、Windows UI Automation 深度控件树、Web 端跨设备远程监控看屏、部署级全局共享模型凭据。
- **安全边界不妥协**：不以管理员权限运行绕过 Windows UIPI/UAC，不放行密码管理器与系统凭据窗口自动化，不修改既有已合并数据库迁移，不改变既有浏览器或普通对话的默认权限与 token 开销。

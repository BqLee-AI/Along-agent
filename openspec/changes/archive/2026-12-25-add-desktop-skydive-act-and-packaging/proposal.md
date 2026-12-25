Issue: #438

# Skydive 语音直控合流（skydive_act）与 Windows .exe 打包交付（Phase 3）

## Why

Phase 1 与 Phase 2 已分别落地 Windows 伴侣端执行底座、回合制 `desktop_use`、全局透明穿透 Overlay 引擎以及只看不控的 `skydive_guide` 实时语音指导模式。要形成用户可直接在干净 Windows 环境安装使用的完整桌面控制闭环，仍需补齐最后两项合流交付：

1. **实时语音直控合流（`skydive_act`）**：让实时语音看屏通道在受控安全围栏内调用 Phase 1 Win32 执行原语，实现“边说边改、随时打断改向、高危停顿确认、物理动鼠标 0ms 夺权”。
2. **Windows `.exe` 打包与托盘配对闭环**：补齐 `electron-builder` 安装版/便携版 `.exe` 构建配置、托盘内配对与解绑窗口、以及可选开机自启开关，使非开发用户双击即可完成配对、回合制与 Skydive 全链路。

本提案在不新增数据库迁移（复用 `desktop_sessions.mode = 'skydive_act'` 与既有 `desktop_action_events` 只追加审计表）的前提下，完成 Phase 3 合流交付并收口 Issue #438。

## What Changes

- **`skydive_act` 语音直控中继与双协议工具合流**：
  - 扩展 `POST /api/v1/desktop/skydive/sessions` 支持 `mode: 'skydive_act'` 及可选 `app_scope` 应用白名单；与 `turn_based` / `skydive_guide` 共享单设备独占活跃租约、零明文密钥 `model_binding_json` 落盘与单次/每日实时时长硬熔断（`429 DESKTOP_BUDGET_EXCEEDED`）。
  - `openai_realtime_ws` 与 `gemini_live_ws` 适配器按会话模式动态暴露工具集：`skydive_guide` 仍仅暴露 `draw_overlay` 并保持双端硬禁注入；`skydive_act` 开放 `draw_overlay` 与 `desktop_action`（复用 Phase 1 归一化坐标动作原语）。
  - 派发定位动作前自动下发短时 Overlay 预告；复用 `evaluateDesktopActionRisk` 对高危动作（删除/发送/提交/终端高危组合键）或跨未授权应用执行流式拦截，生成绑定 `owner_id`、`session_id`、`control_generation` 与 `presentation_hash` 的冻结待确认项，暂停派发并通过悬浮条与 Web 控制台供用户一次确认或拒绝（最多执行一次）。
  - 支持说话中途打断（`skydive_barge_in`）清空待播音频并取消尚未派发的排队/待确认动作以实现口头改向；物理鼠标 0ms 夺权或急停热键递增 `control_generation` 并拒绝旧代次指令（`DESKTOP_CONTROL_TAKEN_OVER`），需用户显式交回并重新观察后恢复；已派发但回执丢失/断连的动作记录 `TOOL_EFFECT_UNKNOWN` 并立即停止，绝不自动重试点击。
- **Web 控制台模式切换与流式确认**：
  - `/connectors?app=desktop` 实时控制台支持选择「实时指导（只看不控）」或「实时直控（语音操控）」及可选应用范围，展示明确安全提示，并在会话审计区支持对 `skydive_act` 待确认高危动作一键批准或拒绝。
- **Windows `.exe` 打包、托盘配对弹窗与开机自启**：
  - 在 `apps/desktop/` 新增 `electron-builder` 打包配置（NSIS 安装包 + Portable 便携 `.exe`，`requestedExecutionLevel: asInvoker` 普通用户权限，随包携带 `dist/win32-helper.exe` 与托盘图标，零 `node-gyp` 原生依赖）及配套构建校验脚本。
  - 在 `apps/desktop/src/electron/` 实现应用内配对/解绑配置窗口（`pairing-window.ts`）、开机自启开关（`app.setLoginItemSettings`）以及悬浮条高危确认交互（`skydive-bar.ts`），完善托盘状态与断连清理闭环。
  - 同步更新 `docs/design/desktop-computer-use.md` 现状与阶段状态，完成全部验证后归档本变更并关闭 Issue #438。

## Spec 与设计参考

- 主设计：`docs/design/desktop-computer-use.md` §3.2、§3.5、§4、§6
- 现役桌面规格：`openspec/specs/desktop/spec.md`
- 行为 delta：[desktop](specs/desktop/spec.md)

## 非目标与 Deferred

- **明确 Deferred**：macOS 底层驱动适配、WebRTC 上游直连、Windows UI Automation 深度控件树、Web 端异地远程看屏、代码签名证书采购与自动更新服务器托管。
- **安全边界不妥协**：`skydive_guide` 维持双端硬禁注入；`skydive_act` 严禁普通用户提权（`asInvoker`）、严禁绕过本机黑名单与 UIPI、严禁在 `TOOL_EFFECT_UNKNOWN` 后自动重发点击、严禁向桌面端下发长期模型 API Key 或向数据库落盘原图/音视频流。

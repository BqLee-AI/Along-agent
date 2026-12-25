Issue: #438

# 桌面全局透明 Overlay 引擎与 Skydive 实时指导模式（Phase 2A + Phase 2B）

## Why

Phase 1 已建立 Windows Electron 伴侣端、独立设备配对、出站 WS 控制面与回合制 `desktop_use`。在日常协助用户操作本机软件时，仍缺两项关键体验与能力：

1. **视觉反馈与低打扰指引（Phase 2A）**：用户需要直观看到 AI 即将点击或指向的位置，且全屏标注绝不能抢占前台窗口焦点或拦截鼠标点击。
2. **低延迟实时语音边看边讲指导（Phase 2B）**：用户希望直接开麦询问本机任意软件怎么操作，模型实时看屏并用语音与屏幕上画圈/箭头指导，同时在指导模式下严格禁止键鼠注入、零暴露长期 API Key、并具备本地回声消除、帧差节流与硬预算熔断。

本提案在 Phase 1 底座上增量交付 Phase 2A（全局透明穿透 Overlay 引擎）与 Phase 2B（`skydive_guide` 实时指导模式）。

## What Changes

- **Phase 2A 全局透明穿透 Overlay 引擎**：
  - 伴侣端按显示器管理全屏透明、无边框、永不抢焦点且鼠标点击完全穿透的叠加画布，复用 `0–1000` 归一化坐标与多屏混合 DPI 几何映射。
  - 支持 5 种声明式标注原语（`highlight_box`、`pulse_ring`、`arrow`、`callout`、`clear`），带 TTL 自动消退；窗口切换、人工夺权、急停热键或会话结束时在 100ms 内清空全屏标注。
  - 回合制 `desktop_use` 在派发定位类操作前自动下发短时预告高亮，并将脱敏 `overlay` 摘要记入 `desktop_action_events` 只追加审计账。
- **Phase 2B `model-providers` 实时协议扩展与安全探测**：
  - 通过 Drizzle PG schema（`model_provider_versions` 新增 `realtime_protocol`、`realtime_ws_url`、`realtime_model` 及前向迁移）扩展个人模型接入，复用既有 AES-GCM 密文凭据，不向桌面端暴露长期 API Key。
  - 新增 `POST /api/v1/model-providers/:id/actions/test-realtime` 实时握手探测接口，复用与 `outboundFetch` 同级的 DNS 固定地址与 SSRF 防护策略验证 `openai_realtime_ws` 与 `gemini_live_ws` 端点。
- **Phase 2B 服务端认证 WS 中继与 `skydive_guide` 安全护栏**：
  - 扩展出站 WS 协议与签名 Web 会话启停接口（`POST /api/v1/desktop/skydive/sessions`、`POST /api/v1/desktop/sessions/:sessionId/actions/end`），与 `turn_based` 共享单设备独占活跃租约。
  - 内置 `openai_realtime_ws` 与 `gemini_live_ws` 双协议实时适配器，支持模型调用 `draw_overlay` 实时画框指引以及上游网关超时断线后携带短期对话摘要自动续接。
  - **`skydive_guide` 模式下服务端与桌面端双重硬禁用键鼠注入**；严格执行单次最大时长（默认 600s）与账户每日累计实时分钟硬熔断，超限返回 `DESKTOP_BUDGET_EXCEEDED`（429）并主动收口停采。
- **Phase 2B 伴侣端悬浮语音条、VAD/AEC 与帧差节流 + Web 配置控制台**：
  - 伴侣端提供不抢焦点的悬浮语音条（模式、实时计时/上限、麦克风与看屏独立开关、一键急停），启用本地 AEC/NS/AGC 与 RMS VAD 静默停发及打断清队（`skydive_barge_in`），并采用缩略图帧差节流（静止 ≤ 0.2 FPS，活动 ≤ 1 FPS，最长边 ≤ 1280px）；前台命中黑名单窗口或 UAC 时立即停帧并上报阻断。
  - Web 端模型接入设置页补齐实时协议配置与实时握手测试；桌面伴侣管理页（`/connectors?app=desktop`）支持启停 `skydive_guide` 实时指导会话与查看脱敏审计。

## Spec 与设计参考

- 主设计：`docs/design/desktop-computer-use.md` §3.1、§3.3、§4、§6
- 已归档 Phase 1 规格：`openspec/specs/desktop/spec.md`
- 行为 delta：[desktop](specs/desktop/spec.md)

## 非目标与 Deferred

- **留待 Phase 3 独立提案**：`skydive_act` 语音直控合流（实时通道接入执行器与流式高危确认）及 Windows `electron-builder` 安装版/便携版 `.exe` 分发打包。
- **明确 Deferred**：macOS 底层驱动适配、WebRTC 上游直连、Windows UI Automation 深度控件树、Web 端异地远程看屏、部署级全局共享实时 API Key。
- **安全边界不妥协**：`skydive_guide` 绝对禁止任何键鼠注入；长期 API Key 零下发桌面端；原始截图与音视频流零持久化至 PostgreSQL；不修改已合并旧迁移文件。

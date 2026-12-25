## 1. Phase 3A — Skydive 语音直控模式（skydive_act）协议、流式拦截与 Web 控制台

- [x] 1.1 在 `packages/contracts/src/desktop.ts` 扩展 `skydive_act` 启动参数（`mode: 'skydive_guide' | 'skydive_act'`、可选 `app_scope`）及流式高危确认与控制权交回消息契约（`skydive_confirm_request`、`skydive_confirm_decision`、`skydive_resume_control`）。
- [x] 1.2 在 `apps/api/src/features/desktop/`（`realtime-adapters.ts`、`skydive-relay.ts`、`hub.ts`、`sessions.ts`、`controller.ts`）实现 `skydive_act` 工具暴露（`draw_overlay` + `desktop_action`）、定位预告 Overlay、复用 `evaluateDesktopActionRisk` 的流式一次性冻结确认、说话打断（`skydive_barge_in`）取消待执行/待确认动作、物理夺权旧代次拒绝与 `TOOL_EFFECT_UNKNOWN` 零自动重试；保持 `skydive_guide` 双端硬禁注入不变。
- [x] 1.3 在 `apps/desktop/src/`（`agent-client.ts`、`electron/skydive-bar.ts`）支持 `skydive_act` 模式下的受控动作派发、悬浮条高危确认与交回控制权交互，并保持本地黑名单、UIPI 与物理鼠标 0ms 夺权不可绕过。
- [x] 1.4 在 `apps/web/src/features/account/`（`desktop-devices.ts`、`desktop-pairing-panel.tsx`）扩展 Skydive 控制台支持切换 `skydive_guide` / `skydive_act` 与可选应用白名单，支持流式高危确认批准/拒绝；补齐服务端、伴侣端与 Web 单测。

## 2. Phase 3B — Windows .exe 打包、托盘配对弹窗、PG16 验证与收口归档

- [ ] 2.1 在 `apps/desktop/src/electron/` 实现托盘内配对/解绑配置窗口（`pairing-window.ts`）、开机自启开关（`app.setLoginItemSettings`）及完整托盘菜单闭环，补齐单元测试。
- [ ] 2.2 在 `apps/desktop/` 新增 `electron-builder` 配置文件（NSIS 安装包 + Portable `.exe`、`asInvoker` 普通权限、`win32-helper.exe` 与托盘图标打包声明）与构建/打包脚本及配置自检测试。
- [ ] 2.3 在 `apps/api/test/integration/desktop-control-plane.test.ts` 补齐 `skydive_act` PG16 集成验证（会话启动、流式高危冻结审批一次性消费与夺权代次失效），同步更新 `docs/design/desktop-computer-use.md` 现状与阶段进度，并将 `openspec/changes/add-desktop-skydive-act-and-packaging/` 归档合并至 `openspec/specs/desktop/spec.md`，收口关闭 Issue #438。

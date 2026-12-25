## 1. Phase 2A — 全局透明穿透 Overlay 引擎与回合制预告

- [x] 1.1 在 `packages/contracts/src/desktop.ts` 扩展 5 种 Overlay 标注原语契约（`highlight_box` / `pulse_ring` / `arrow` / `callout` / `clear`）、`overlay_command` 下行消息与 `overlay_ack` 上行回执。
- [x] 1.2 在 `apps/desktop/src/` 实现多屏混合 DPI Overlay 引擎（`overlay.ts`）、透明穿透不可激活 Electron 窗口与 SVG 渲染器（`electron/overlay-window.ts`），确保 TTL 自动消退及夺权/急停/切窗/会话结束 100ms 内全清屏，并接入 `agent-client.ts`。
- [x] 1.3 在 `apps/api/src/features/desktop/hub.ts` 与 `apps/api/src/agent/tools/desktop-use.ts` 接入定位类动作执行前自动预告高亮及脱敏 `overlay` 审计记录，补齐契约与伴侣端/服务端单测。

## 2. Phase 2B — 账户级实时协议配置、Drizzle 迁移与安全探测

- [x] 2.1 在 `apps/api/src/platform/db/schema/platform.ts` 为 `model_provider_versions` 增加 `realtime_protocol`、`realtime_ws_url`、`realtime_model` 字段并生成前向迁移 `0002_model_provider_realtime_protocol.sql` 与 `_journal.json` 校验。
- [x] 2.2 在 `apps/api/src/platform/net/outbound-ws.ts` 实现复用 `outbound-fetch` 同级 DNS 固定地址与 SSRF 防护策略的 RFC 6455 出站 WS 建连客户端，并在 `apps/api/src/features/model-providers/` 实现配置读写、`POST /api/v1/model-providers/:id/actions/test-realtime` 探测与 `public.ts` 受控投影。
- [x] 2.3 在 `packages/contracts/src/model-providers.ts` 扩展实时配置与探测契约，并补齐单测与 PG16 集成覆盖。

## 3. Phase 2B — Skydive 指导模式（skydive_guide）服务端中继与伴侣端采集控制

- [x] 3.1 在 `packages/contracts/src/desktop.ts` 扩展实时流消息契约（音频上下行、视频帧、转写、打断、状态）与 Skydive 会话启停契约。
- [x] 3.2 在 `apps/api/src/features/desktop/` 实现 `openai_realtime_ws` / `gemini_live_ws` 双协议适配器（含 `draw_overlay` 实时标注与上游断连摘要续接）、`skydive-relay.ts` 中继与硬预算熔断（单次时长 + 账户每日累计时长 `DESKTOP_BUDGET_EXCEEDED`）、`skydive_guide` 服务端硬禁键鼠注入及 HTTP 启停路由。
- [x] 3.3 在 `apps/desktop/src/` 实现缩略图帧差节流器（`frame-diff.ts`，静止 ≤ 0.2 FPS / 活动 ≤ 1 FPS）、RMS VAD 门控与打断检测（`vad.ts`）、不抢焦点悬浮语音控制条（`electron/skydive-bar.ts`），并在 `agent-client.ts` 落实 `skydive_guide` 本地硬禁注入与敏感窗口停帧拦截，补齐聚焦单测。

## 4. Phase 2B — Web 配置控制台、PG16 集成验证与归档收口

- [ ] 4.1 在 `apps/web/` 模型接入设置页补齐实时协议配置与「测试实时连接」交互；在桌面伴侣管理页（`/connectors?app=desktop`）新增 `skydive_guide` 实时指导启停控制台与 `overlay` / `session_end` 审计展示。
- [ ] 4.2 在既有领域测试文件（`apps/api/test/integration/desktop-control-plane.test.ts` 与 Web 单测）补齐 `skydive_guide` 独占租约、每日预算聚合与 `overlay` 只追加审计的 PG16 集成验证。
- [ ] 4.3 完成全部门禁验证并将 `openspec/changes/add-desktop-overlay-and-skydive/` 归档合并至 `openspec/specs/desktop/spec.md`。

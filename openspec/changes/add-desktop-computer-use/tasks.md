## 1. 数据模型与设备配对控制面（`features/desktop`）

- [ ] 1.1 协调迁移编号后新增迁移（创建 `desktop_devices`、`desktop_sessions`、`desktop_action_events`，配置 `FORCE RLS`、部分唯一活跃租约索引与审计表只追加触发器/权限，同步本地校验基线与角色脚本）。
- [ ] 1.2 实现签名 Web 会话签发/列出/吊销 `along_dsk_` 桌面设备令牌，校验与扩展令牌物理隔离及撤销断连通知。
- [ ] 1.3 实现出站加密 WebSocket 控制面（`/api/v1/desktop/agent-ws`）、单设备独占控制租约、控制代次核验与心跳失联收尾。

## 2. Windows Electron 伴侣端与 Win32 薄执行层（`apps/desktop`）

- [ ] 2.1 初始化 `apps/desktop` Electron 托盘伴侣端（配对配置、托盘状态、按需唤醒采集、开发期 `ELECTRON_MIRROR` 说明）。
- [ ] 2.2 落地系统 `.NET` 编译的极薄 C# Win32 原生助手（`PerMonitorAwareV2`、`SendInput` 虚拟桌面归一化坐标、`WH_MOUSE_LL` + `LLMHF_INJECTED` 物理夺权、全局急停热键、UIPI 提权探测与敏感进程硬黑名单）。
- [ ] 2.3 实现本机屏幕抓取（绑定 `capture_id` 与几何参数、最长边 ≤ 1280px）及黑名单窗口拒传保护。

## 3. 回合制 `desktop_use` 工具、视觉滑窗与冻结审批

- [ ] 3.1 在 `apps/api/src/agent/tools/` 注册静态独占工具 `desktop_use` 及 Zod 契约（含 Bot 显式授权、独占白名单校验、`image_input=true` 校验与可选 `WSS /v1/responses` 高速传输适配）。
- [ ] 3.2 扩展 `sdk-context.ts` 支持 `desktop_use` 截图提取与最近 2 张截图滑窗退化，确保 PG 与检查点零原图落库。
- [ ] 3.3 接通高危动作/越界应用冻结审批（绑定 `owner_id`/`run_id`/`control_generation`、一次性消费）及断连 `TOOL_EFFECT_UNKNOWN` 停止语义。

## 4. Web 管理界面、验收门禁与归档

- [ ] 4.1 在 `apps/web` 增加桌面设备配对/吊销面板、Bot `desktop_use` 显式授权开关、冻结审批卡片与脱敏审计回放。
- [ ] 4.2 补齐 D/A 变红与集成验证：D1 模块边界（`depcruise`）、D4 只追加审计变红测试、D8 契约与双用户越权隔离测试、物理夺权/UIPI/黑名单/高危一次派发/`TOOL_EFFECT_UNKNOWN` 集成测试，以及 Windows 本机真实桌面软件（含高缩放/双屏）端到端验收；核验 `bun run verify` 与普通对话固定 token 开销零回归。
- [ ] 4.3 全部验收证据齐备后，在收口 PR 执行 `bunx --bun --no-install openspec archive add-desktop-computer-use` 并关闭 `#438` 对应阶段里程碑。

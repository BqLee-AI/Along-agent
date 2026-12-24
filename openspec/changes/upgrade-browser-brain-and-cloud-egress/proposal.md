Issue: #426

# 升级浏览器共用大脑、云端出口止血与自然触发及权限引导（Phase 1）

## Why

当前 Along-agent 的 `browser_use` 已具备隔离沙箱 Chromium、独立受控出口、原请求冻结审批与一次性派发内核，但在真实互联网任务中仍受限于三类结构性摩擦：

1. **云端网络与资源限制过于一刀切**：`apps/browser-runner` 拒绝 `gzip`/`br` 压缩响应、单响应固定 1 MiB 上限、外部静态资源需人工手填完整 URL 逐条放行、无关遥测请求可能占用唯一审批槽位，导致主流多域现代网站频繁加载残缺或中断。
2. **页面感知、交互原语与执行预算偏薄**：当前仅依赖简陋 DOM `TreeWalker`（最多 55/65 元素、6000 字符、无 Shadow DOM 与非语义控件识别），只要页面含任意 `<input>`/`<iframe>` 即整页禁截图；缺少 `hover`、`wait_for`、容器/横向滚动、组合键与结构化抽取，每次动作清空全部 `ref` 且受限于默认 24 轮预算与未压缩历史观察；外部效果审批需看原始哈希并分两步手动触发后再由模型执行 `release`。
3. **日常触发与权限门槛过高**：开启 `browser_use` 必须先手动切到独立「浏览器任务」模式并在专属输入框粘贴完整 `https://` 地址；新建 Bot 默认 `tool_ids` 为空，用户要求未开权限的 Bot 办事时缺少清晰说明与直达设置引导。

本变更作为 Issue #426 的 Phase 1（目标 **0 数据库迁移**），在完整保留 SSRF/内网阻断、renderer 沙箱、凭据不入模、一次性不可重放审批与普通对话上下文余量红线的前提下，建立双轨（云端沙箱 + 后续本机 Chrome/Edge 扩展接管）共用的浏览器大脑契约，完成云端加载止血、人话一键审批、自然触发及 Bot 默认权限与缺权限引导。

Spec：`docs/design/26-general-browser-use.md` §1–§5；协同边界见 `docs/design/20-goal-scoped-delegation.md` §1–§4、§6–§8，`docs/design/18-r2a-harness-context.md` §2、§4–§8，`docs/design/06-approvals-confirmation-gate.md` §1–§4，`docs/design/28-multimodal-attachments-and-code-sandbox.md` §2–§3。

## What Changes

- **`tool-gateway`（共用大脑协议与云端出口止血）**：
  - 升级浏览器感知为 Accessibility Tree + DOM + 布局命中融合（支持开放 Shadow DOM、非语义可点击控件推断、区域/增量观察与清晰截断提示）。
  - 在执行端对密码框、OTP、输入值及未授权 iframe 做确定性涂黑遮盖并叠 Set-of-Mark 编号（无法可靠遮盖或截图竞态变化时丢弃画面并退回整页禁图）。
  - 在 `browser_use` 独占动作 schema 内补齐 `hover`、`wait_for`、容器/横向滚动、`forward`/`reload`、有限组合键、原生 dialog 观察与显式处理、结构化 `extract`，引入同文档节点身份复核与 ≤4 步有界连贯动作；绝不向普通对话 `DELEGATION_TOOL_IDS` 注入新增浏览器动作。
  - 云端 `egress` / `runner` 支持受控 `gzip`/`br` 解压、分类资源上限（文档/脚本/JSON 4 MiB、图片/字体 8 MiB）与真实网络字节/内存峰值管控、并发背压、被拦静态资源依赖清单与一键批量精确放行、以及无关遥测静默抑制。
  - 放宽入口摩擦：在 Bot 获准且部署就绪时，普通聊天消息含明确公开 HTTPS 链接或明确交互浏览请求可自动按需进入受控浏览器链路，保留独立入口兼容且不扩大未授权工具权限。
- **`conversations`（自然触发、一键审批与 Bot 默认权限/缺权限引导）**：
  - 支持从普通聊天自然拉起浏览器任务与被拦静态资源一键批量授权；外部效果审批展示基于冻结内容的可读业务摘要，本人一次点击「批准并继续」即记录决议并显式请求恢复同一 Run（收敛在 `conversations/browser-use.ts` 独立链路，不改公共 `features/approvals/` 骨架）。
  - 新建 Bot 默认预选日常常用权限（提醒、偏好、记忆、公开搜索与网页读取，以及浏览器服务就绪时的 `browser_use`），不修改既有旧 Bot 配置；当用户请求明确涉及未开启权限时，清晰回复缺少哪项权限并提供直达 Bot 设置的引导入口。
- **`agent-runtime`（多模态视觉复用、历史投影与固定可信释放）**：
  - 浏览器脱敏截图直接复用 `#424` 多模态视觉通道（遵循冻结 `image_input` 能力、1 MiB 逻辑帧/`snapshot v4` 上限与 4 MiB 多模态 HTTP body 例外且 `init?.body === body`，历史轮次退化为占位文本，PG 与 `snapshot v4` 零 base64 落库）。
  - 新增浏览器专用历史观察投影（淘汰过期元素列表与旧截图，严格兼容 `snapshot v4` 整批函数组投影语义）与独立浏览器步数预算。
  - 浏览器外部效果经本人「批准并继续」恢复后，可信 Runtime 直接执行绑定原批准的固定 `release`，不再依赖模型多跑一轮决定是否释放。

## 非目标 / Deferred

- **不削弱硬安全红线**：不放宽 SSRF/内网阻断、renderer 沙箱、凭据不入模/不入日志、一次性不可重放派发、跨账户隔离与真实回执验收。
- **不做云端重资产低回报工程**：本阶段不重写云端透明网络代理、不硬抗反爬 WAF、不做云端 WebRTC/Screencast 远程视频流桌面、不做云端跨 Run 长期持久化登录态。
- **不在本阶段实现本机 Chrome/Edge 单标签页接管与跨 Run 助理闭环**：留待 Issue #426 Phase 2（扩展单页租约）与 Phase 3（复用 `#397` 污点与 `#399 Phase 2` 产物存储的跨工具交接），本阶段只预留共用大脑协议边界。
- **不放宽 `extension_token` 全局门禁**，不改动 `features/approvals/` 公共骨架，不修改已合并迁移 `0001–0091`，Phase 1 目标保持 0 数据库迁移。
- **不向普通对话 `DELEGATION_TOOL_IDS` 或固定系统提示词新增浏览器动作定义**，确保普通聊天审批恢复自动压缩余量零回归。

## Impact

- `apps/browser-runner/`：支持受控压缩解码、分类资源限额、静态资源依赖收集与批量精确授权、遥测抑制、AX+DOM 融合观察、确定性遮盖截图与扩展动作原语。
- `packages/contracts/src/browser-use.ts`、`apps/api/src/agent/tools/browser-use.ts`、`apps/api/src/features/conversations/browser-use.ts`：更新浏览器动作/观察/依赖/审批契约与一键「批准并继续」恢复链路。
- `apps/api/src/agent/run/admission/allowlist.ts`、`apps/api/src/agent/run/admit-message.ts`：支持免手动切模式自然按需进入浏览器链路与缺权限引导上下文（仅按需触发，零污染普通对话固定预算）。
- `apps/api/src/agent/runtime/{runtime-context,runtime-loop,snapshot}.ts`、`apps/api/src/features/model-providers/inference/sdk-context.ts`：复用 `#424` 多模态视觉通道传输浏览器脱敏截图、支持浏览器历史投影/独立预算与可信固定 `release`。
- `apps/web/src/features/conversations/view/{personal-bot-settings,browser-task-panel,task-views}.tsx`：新建 Bot 默认常用权限预选、缺权限引导跳转、一键批量资源放行与「批准并继续」卡片。

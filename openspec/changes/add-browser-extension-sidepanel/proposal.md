Issue: #296

# 浏览器扩展侧栏按需携带网页上下文协作

## Why

用户浏览网页、文档或邮件并希望与 Along 个人 Bot 协作时，目前仍需反复复制粘贴回 Along Web。需要提供 Chrome / Edge Manifest V3 原生「浏览器扩展侧栏」，让用户在当前网页旁直接对话、沉淀记忆、建提醒并衔接到「常事」草稿，同时严守按需读取、零静默采集、最小受限令牌与一键吊销的安全边界。

Spec：`docs/design/02-modular-monolith-and-split-triggers.md` §1–§2、`docs/design/10-api-and-stream-design.md` §1、§1.1、§4、`docs/design/16-r1-account-access.md` §3–§5、`docs/design/17-r1-conversation-history.md` §1–§6、`docs/design/20-goal-scoped-delegation.md` §1–§4、§8–§9、`docs/design/23-r3-short-term-memory-and-compact.md` §6。

## What Changes

- 新增独立扩展工作区（`apps/extension/`），交付 Chrome / Edge Manifest V3 原生 `Side Panel` 浏览器扩展侧栏，仅声明最小权限，严守零静默采集；仅在用户主动点击「带上当前页」或「带上选中内容」后读取当前活动标签页标题、规范化 URL 与可见正文/选区，发送前提供预览与一键移除，对特权及不可读页面明确拒绝，并按字符与字节上限截断并标注。
- 在 `identity` 增加面向浏览器扩展的显式命名配对令牌（已登录 Along Web 签发、明文仅展示一次、服务端仅存密码学哈希与最小元数据），支持配置本地开发或自定义远程 Along 实例地址，采用受控跨源校验而非通配符 CORS 或跨站读取会话 Cookie；令牌限定为侧栏最小协作作用域，拒绝管理员、账户凭据、审批 `confirm`、直接启停常事及连接器/模型凭据操作，并接入账号禁用与全局凭据失效边界。
- 在「行迹与边界」（`/activity`）与账户/设备入口通过只读投影展示已配对浏览器扩展的名称、状态与最近使用时间，并支持本人一键吊销；吊销后旧令牌访问任何端点立即返回 `401` 且带 `Cache-Control: no-store`，侧栏收到未授权后立即清理本地待发与缓存视图并提示重新配对。
- 在侧栏打通选择个人 Bot 发起流式对话（SSE，持久归入真实 Bot 会话可在 Along Web 续聊）、一键显式保存要点至本人个人记忆、经正常对话链路创建提醒（沿用 `time-core` 与安全内核）及一键打开 Along Web 预填可编辑「常事」草稿；附带网页与选区在服务端和模型层明确隔离为不可信外部参考资料。

## 非目标 / Deferred

不做后台浏览历史采集、跨站追踪或未经点击的自动网页上报；不在用户已登录标签页中自动代点按钮、填表或执行网页操作（受控浏览仍归既有浏览器能力）；不在扩展侧栏静默创建或直接启用「常事」、不绕过审批确认门；第一版不做 Firefox / Safari 适配及应用商店上架流程。不新增平行写账本，不改写 `task_events`；不触碰目标市场、LLM 供应商选定、统一推送平台与计费等 Deferred 项。

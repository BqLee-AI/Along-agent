Issue: #280

## Why

网页搜索、单页正文提取和固定 CSV 点击各自解决特定需求，不能让用户委托 Along 根据真实动态页面连续做决定、操作和交付结果。

## What Changes

- 用户从原聊天明确开启浏览器任务；获独立授权的 Bot 在隔离 Chromium 中按页面观察自主导航、切换标签、操作动态控件、填写表单和下载，不依赖站点脚本或固定任务流程。
- 用户可接手同一浏览器登录、完成站点要求的验证或自行操作，再交回 Along；模型不会接管个人浏览器或获得登录凭据。
- 按目标和实际数据核准新增外部影响；控制站点范围、网络、操作生命周期和不确定结果。交付文件与已接受结果在原聊天可读，不重新执行。

## Impact

执行与授权依据 `docs/design/09-agent-runtime-and-checkpoint.md` §5、`docs/design/20-goal-scoped-delegation.md` 的本人目标内委托及 `docs/design/06-approvals-confirmation-gate.md` 的冻结批准约束；[通用浏览器操作设计](../../../../docs/design/26-general-browser-use.md) §2–§5 规定浏览器专属边界。增量见 `tool-gateway`、`conversations`。既有 DeepSeek 搜索、公开正文读取、CSV 报告路径不变。

## 非目标 / Deferred

不接管用户日常浏览器、不继承登录态、不绕过站点验证、不开放通用脚本/CDP/宿主命令或任意本机上传。分发渠道、原生 Windows 承载、站点专用连接器、新模型、市场、推送及计费不在本变更范围。

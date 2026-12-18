# @along/web

Next.js App Router、React 19、LumenUI、Tailwind CSS v4 构成 Along 的 Web 工作台；桌面以对话与侧板为主，窄屏保留工作区导航。业务事实与执行授权均由 API 维护。

## 使用

- 首次安装按 Web 提示建管理员账号，随后可登录、受邀注册或按账户合同恢复。详见 [本机指南](../../docs/guides/local-lifecycle.md)；账号、工作区和模型就绪是独立状态。
- 在「设置 → 模型服务」保存个人接入与默认模型；在左侧创建或编辑 Bot，按需要授予工具与资料权限。「设置 → 技能」可保存预置技能或导入文本 `SKILL.md` 再分配给 Bot；技能不增加工具权限。
- 在 `/conversations` 发送消息、选择登记的工作区、查看历史及 Run 结果。确认提醒可在对话或 `/approvals` 中完成；文档校样从原 Run 打开 `/document-approvals/{id}`，批准后返回原 Run 显式继续。
- 概览、提醒、记忆、助理、每日简报以及主动事项、常事、行迹与边界提供对应的工作区视图；`/tasks` 是提醒任务入口。
- 「设置 → 连接应用」管理飞书、腾讯文档、邮箱及[浏览器侧栏扩展](../extension/README.md)；微信连接在聊天工具设置中。公开网页和通用浏览器任务须分别授权并启用 [浏览器服务](../browser-runner/README.md)。

## 本地开发

正式本机安装使用根目录 `local:init`、`local:start`、`local:stop`、`local:upgrade` 等入口。以下只用于独立开发环境，先依 [API 说明](../api/README.md) 配置开发库、环境和认证，再在仓库根目录运行：

```bash
bun install --frozen-lockfile
bun run build:api
bun run --filter @along/api dev
# 另一个终端
bun run --filter @along/web dev
```

访问 `http://127.0.0.1:3100`（须与 `APP_ORIGIN` 一致）。Web 服务端的 `API_BASE` 默认 `http://127.0.0.1:3000`，浏览器通过同源 `/api/v1/*` 代理 HTTP 和 SSE，服务端读取转发当前会话 Cookie。不要给 Web 开发命令附加 `--bun`，Next/PostCSS 需要 Node.js 子进程。

## 工程与安全边界

- [`src/app/`](src/app/) 保留路由与服务端组装；[`src/shell/`](src/shell/) 管理工作区 URL、表面及持续挂载的对话；[`src/features/`](src/features/) 按领域划分 model、viewmodel、view；[`src/shared/`](src/shared/) 负责传输、会话和基础 UI。view 不直接 fetch。
- 对话生命周期由同一所有者协调；刷新、历史、重连与重登只读取原事实，不自动重复业务 POST。取消不撤销已接受的效果，批准不等同文件已保存。
- 提醒只展示服务端冻结的时间文案，不在客户端推导触发时间；Run 和批准效果均以明确的服务端回执为准。

## 组件库与主题

视觉规范见 [DESIGN.md](DESIGN.md)。Web 从 npm 安装固定版本 `@lorelum/lumen-ui@1.1.0`，由根 [bun.lock](../../bun.lock) 锁定完整性。上游 [v1.1.0](https://github.com/lorelum/lumen-ui/tree/v1.1.0) 采用 MIT 许可，归属与许可原文见[第三方声明](../../THIRD_PARTY_NOTICES.md)。

升级时核对组件和 Pro 子路径、[主题入口](src/shared/ui/app-theme.tsx)与[样式入口](src/app/globals.css)中的 Tailwind 扫描路径，再检查浅色和深色模式下的键盘焦点、链接及对话框。

## 验证

在仓库根目录执行 `bun run build:api` 后运行 `bun run --filter @along/web typecheck` 和 `bun run --filter @along/web test:unit`。本地预览浏览器回归需 Chrome 与 Node.js，运行 `bun run --filter @along/web test:browser`（预览默认为 `http://127.0.0.1:3100`，可通过 `WEB_PREVIEW_URL` 指定）；完整端到端测试使用独立服务环境，入口为 `bun run test:e2e`。

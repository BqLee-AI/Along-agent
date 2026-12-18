# @along/extension

Chrome / Edge Manifest V3 侧栏助手。在当前网页旁与本人的 Along Bot 对话，通过共享 contracts 和 SSE 协议连接既有实例，不是独立模型服务，也不依赖隔离浏览器 runner。

## 构建与安装

在仓库根目录使用 Bun 1.4.2：

```bash
bun install --frozen-lockfile
bun run build:packages
bun run --filter @along/extension build
```

在 Chrome 打开 `chrome://extensions`（Edge 为 `edge://extensions`），开启开发人员模式，选择「加载已解压的扩展」，指定 `apps/extension/dist`。点击工具栏中的 Along 图标打开侧栏。重新构建后，在扩展管理页重新加载。

## 配对与使用

1. 启动 Along 并正式登录。在 Web 的「设置 → 连接应用 → 浏览器侧栏」（`/connectors?app=extension`）点击「连接浏览器侧栏」，复制本次生成的配对码。
2. 在侧栏输入配对码并点击「立即连接」。默认 Web 地址为 `http://127.0.0.1:3100`；使用其他安装地址时，展开连接目标设置，填写实际 Web 地址。独立 API 地址可选，默认使用 Web 同源代理。
3. 选择或新建本人 Bot，发送普通消息。需要网页资料时主动点击「当前页」或读取选中内容，核对预览后发送；可在发送前移除网页附件。
4. 可将选定材料或已保存的助手回复存入本人记忆；「转常事」进入 Web 草稿流程，须在 Web 核对并明确启用。

## 权限与隔离

- `activeTab`、`scripting` 和按需申请的 HTTP(S) 主机权限用于用户主动读取；不会后台采集浏览记录。上传前应检查私密正文，网页或选区送出后会进入本次消息处理。
- 远程 Web/API 地址须用 HTTPS；HTTP 仅限回环地址。令牌保存在浏览器扩展本地存储，请勿分享或贴入日志。「断开配对」清除本地令牌；离开设备或令牌泄露时，应在 Web 管理页吊销服务端令牌。
- 扩展令牌仅允许本人有限的 Bot、对话、记忆和常事预填操作；管理凭据、确认批准、启用常事等不在令牌路由白名单内。API 可显式限定扩展来源，见 [扩展访问策略](../api/src/http/extension-policy.ts)。

## 开发

[`src/`](src/) 中 `sidepanel.ts` 负责展示交互，`state.ts` 管理会话与命令，`page-context.ts` 负责按需网页快照，`api-client.ts` 负责协议通信。[构建脚本](scripts/build.ts) 将代码和 [`public/`](public/) 中的清单与静态资源打包到 `dist/`。

在根目录执行 `bun run --filter @along/extension typecheck` 和 `bun run --filter @along/extension test`；浏览器联调时使用独立测试账户和网页。Web 入口见 [Web 应用](../web/README.md)，正式服务启停见 [本机指南](../../docs/guides/local-lifecycle.md)。

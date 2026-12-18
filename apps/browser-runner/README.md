# Browser runner

可选的隔离浏览器服务，使用 Node.js 与 Playwright/Chromium。提供公开 HTTPS 网页正文读取、固定公开 CSV 下载（由 API 生成任务报告），以及用户明确发起的通用浏览器任务。

## 部署与隔离

在原 Compose 部署环境中保留现有认证、数据库和模型配置，使用 Linux Docker Engine；先依 [浏览器部署指南](../../docs/guides/browser-runner.md) 确保 Chromium 用户命名空间沙箱可用、取页出口只能访问公网。

在仓库根目录启用 browser profile（POSIX shell）：

```sh
COMPOSE_DISABLE_ENV_FILE=1 BROWSER_RUNNER_SOCKET=/run/along-browser/runner.sock \
  docker compose -f infra/compose/compose.yaml --profile browser up -d --build
```

Windows 正式本机安装则须按 [本机指南](../../docs/guides/local-lifecycle.md#接入浏览器服务) 接入独立 Compose 服务及原安装的 socket 卷。

- [`runner.mjs`](runner.mjs) 所在容器无网络，通过 Unix socket 接收 API 请求；Chromium 沙箱启用，不能以 `--no-sandbox` 代替。静态读取与任务上下文相互独立，不复用个人浏览器或登录。
- [`egress.mjs`](egress.mjs) 所在容器仅接入独立出口网络，通过另一 socket 受控取页，不接入数据库网络。部署方须在防火墙阻断内网（含内部使用公网编号的地址），可用 `BROWSER_EGRESS_BLOCK_CIDRS` 增补拒绝网段。
- 两个容器均不发布端口，以非 root 用户、只读根文件系统运行，限制权限及资源；具体配置见 [Compose](../../infra/compose/compose.yaml) 与 [Dockerfile](Dockerfile)。

## 用户操作

- 在 Bot 设置单独授权「读取公开网页」，然后在聊天发送完整公开 HTTPS 链接。公开任务表下载需另行授权，并提供页面地址、唯一可见的下载链接名和截至日。
- 通用浏览器任务另行授权；从原聊天的「＋ → 开启浏览器任务」填写初始公开 HTTPS 地址与目标。跨站或第三方资源需要额外授权；登录／验证应核实隔离画面后手动接管，不在聊天发送凭据。提交等外部影响须另行审阅批准。
- 在原聊天追踪、停止或交回 Along；关闭页面不等于取消服务端任务。批准不代表提交成功，结果未知时先核对站点而非重复提交。

## 开发与验证

运行依赖锁定在 [`runtime-manifest/`](runtime-manifest/)；[`render.mjs`](render.mjs) 处理静态读取，[`interactive.mjs`](interactive.mjs) 处理隔离交互会话，[`public-page.mjs`](public-page.mjs) 和 [`interactive-egress.mjs`](interactive-egress.mjs) 负责网络边界。

在独立 Linux 测试部署中，按 [browser-runner CI](../../.github/workflows/browser-runner.yml) 启动隔离容器。CI 将出口单测（`test/egress.test.mjs`）、单独容器内 Chromium 测试（`test/render.test.mjs`、`test/interactive.test.mjs`）和实际双 socket 公网取页分别验证。

搜索服务、百度额度和浏览器授权的详细使用方式统一见 [浏览器部署与使用指南](../../docs/guides/browser-runner.md)，不要用宿主浏览器直连替代沙箱。

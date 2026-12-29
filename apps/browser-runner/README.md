# Browser runner

可选的隔离浏览器服务，使用 Node.js 与 Playwright/Chromium。提供公开 HTTPS 网页正文读取、固定公开 CSV 下载，以及用户明确发起的隔离交互式浏览任务。

## 目录结构

```text
apps/browser-runner/
├── Dockerfile                  # 构建 egress 与 runner 两个隔离镜像
├── seccomp-chromium.json       # Chromium seccomp 策略
├── runtime-manifest/           # 锁定的 playwright-core 依赖
├── src/
│   ├── shared/                 # 两个容器共享的传输与鉴权原语
│   │   ├── auth.mjs            # HMAC 请求签名与校验
│   │   └── http.mjs            # Unix socket HTTP 服务端/客户端与大小上限
│   ├── egress/                 # 唯一可访问公网的出口容器
│   │   ├── index.mjs           # egress.sock 入口
│   │   ├── public-page.mjs     # SSRF 防护 DNS 与静态页/CSV 拉取
│   │   └── interactive.mjs     # 交互会话出口授权、请求头与副作用校验
│   └── runner/                 # 无外网的 Chromium 沙箱容器
│       ├── index.mjs           # runner.sock 入口
│       ├── render.mjs          # 静态网页渲染、CSV 下载与 Chromium 启动器
│       └── interactive/        # 交互会话（按职责拆分）
│           ├── index.mjs       # 会话池与 /proc 资源看门狗
│           ├── protocol.mjs    # wire op / action 校验与常量工具
│           ├── dom.mjs         # 页面侧只读 DOM 扫描与结构化提取（零 .value 读取）
│           ├── route.mjs       # context.route 代理、并发队列、effect 冻结与附件下载捕获
│           ├── actions.mjs     # 动作执行、批量步骤、等待、人工输入与遮罩截图
│           └── session.mjs     # 会话生命周期、标签页、授权与释放编排
└── test/                       # 出口、鉴权、渲染与交互测试
```

## 部署与隔离

在原 Compose 部署环境中保留现有认证、数据库和模型配置，使用 Linux Docker Engine；先依 [浏览器部署指南](../../docs/guides/browser-runner.md) 确保 Chromium 用户命名空间沙箱可用、取页出口只能访问公网。

在仓库根目录启用 browser profile（POSIX shell）：

```sh
COMPOSE_DISABLE_ENV_FILE=1 BROWSER_RUNNER_SOCKET=/run/along-browser/runner.sock \
  docker compose -f infra/compose/compose.yaml --profile browser up -d --build
```

Windows 正式本机安装则须按 [本机指南](../../docs/guides/local-lifecycle.md#接入浏览器服务) 接入独立 Compose 服务及原安装的 socket 卷。

- [`src/runner/index.mjs`](src/runner/index.mjs) 所在容器无网络，通过 Unix socket 接收 API 请求；Chromium 沙箱启用，不能以 `--no-sandbox` 代替。静态读取与任务上下文相互独立，不复用个人浏览器或登录。
- [`src/egress/index.mjs`](src/egress/index.mjs) 所在容器仅接入独立出口网络，通过另一 socket 受控取页，不接入数据库网络。部署方须在防火墙阻断内网（含内部使用公网编号的地址），可用 `BROWSER_EGRESS_BLOCK_CIDRS` 增补拒绝网段。
- 两个容器均不发布端口，以非 root 用户、只读根文件系统运行，限制权限及资源；具体配置见 [Compose](../../infra/compose/compose.yaml) 与 [Dockerfile](Dockerfile)。

## 验证

在独立 Linux 测试部署中，按 [browser-runner CI](../../.github/workflows/browser-runner.yml) 启动隔离容器。CI 将出口单测（`test/egress.test.mjs`）、单独容器内 Chromium 测试（`test/render.test.mjs`、`test/interactive.test.mjs`）和实际双 socket 公网取页分别验证。

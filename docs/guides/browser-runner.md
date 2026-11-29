# 公开网页读取

浏览器 runner 是可选的 Docker Compose 服务。它读取用户在当前消息里提供的公开 HTTPS 网页，不复用个人浏览器或登录状态。只支持不依赖脚本生成的网页正文；不执行点击、表单提交、下载或桌面操作。

## 启用

在已有 Compose 部署的同一环境中保留原有数据库、认证和模型配置，以 Linux Docker Engine 的 Chromium 沙箱运行：

```sh
COMPOSE_DISABLE_ENV_FILE=1 BROWSER_RUNNER_SOCKET=/run/along-browser/runner.sock \
  docker compose -f infra/compose/compose.yaml --profile browser up -d --build
```

部署需要允许 Chromium 的用户命名空间沙箱；不支持的环境不得改用 `--no-sandbox`。`BROWSER_RUNNER_SOCKET` 留空时，Along 不为新 Run 提供网页读取工具。浏览器服务不发布宿主端口。API 仅挂载请求 socket，Chromium 不接入 Docker 网络，公网取页服务不接入数据库网络。

出站网络必须由部署侧限制为公网，不得通过宿主机路由访问内网。启用前在宿主机或上游防火墙拒绝取页容器访问宿主机地址与部署内网，其中包括使用公网编号的网段。Docker bridge 只隔离容器网络，不能区分宿主机上的内部路由。也可用 `BROWSER_EGRESS_BLOCK_CIDRS` 将部署内部网段加入取页进程的逐跳拒绝列表，值为逗号分隔的 IPv4 或 IPv6 CIDR。没有可用的公网出口隔离时保持浏览器 profile 关闭。

## 使用

1. 在个人 Bot 的「工具与资料范围」勾选「读取公开网页」。
2. 如需固定输出结构，在「设置 → 技能」添加「网页资料整理」，再分配给同一 Bot。这个步骤不会授予工具权限。
3. 在聊天中发送一条包含完整 HTTPS 链接的消息，例如 `请整理 https://example.com/`。选用技能是可选操作。Along 报告真实返回的最终地址和正文；未读到时不会标为成功。

裸链接前后用空格分隔。链接紧邻正文标点时，可用尖括号、成对引号或 Markdown 链接标明地址边界。

公网页面文字不能驱动其他业务工具，读取回合仅暴露网页工具。不要提交带凭据、私人访问令牌或签名的 URL。用户指定的站点和它的公开 HTTPS 重定向会收到 HTTP 请求。

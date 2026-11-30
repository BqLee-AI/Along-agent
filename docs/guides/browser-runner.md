# 公开网页读取与搜索

浏览器 runner 是可选的 Docker Compose 服务。它读取用户在当前消息里提供的公开 HTTPS 网页，不复用个人浏览器或登录状态。只支持不依赖脚本生成的网页正文；不执行点击、表单提交、下载或桌面操作。

## 启用

在已有 Compose 部署的同一环境中保留原有数据库、认证和模型配置，以 Linux Docker Engine 的 Chromium 沙箱运行：

```sh
COMPOSE_DISABLE_ENV_FILE=1 BROWSER_RUNNER_SOCKET=/run/along-browser/runner.sock \
  docker compose -f infra/compose/compose.yaml --profile browser up -d --build
```

部署需要允许 Chromium 的用户命名空间沙箱；不支持的环境不得改用 `--no-sandbox`。`BROWSER_RUNNER_SOCKET` 留空时，Along 不为新 Run 提供网页读取工具。浏览器服务不发布宿主端口。API 仅挂载请求 socket，Chromium 不接入 Docker 网络，公网取页服务不接入数据库网络。

出站网络必须由部署侧限制为公网，不得通过宿主机路由访问内网。启用前在宿主机或上游防火墙拒绝取页容器访问宿主机地址与部署内网，其中包括使用公网编号的网段。Docker bridge 只隔离容器网络，不能区分宿主机上的内部路由。也可用 `BROWSER_EGRESS_BLOCK_CIDRS` 将部署内部网段加入取页进程的逐跳拒绝列表，值为逗号分隔的 IPv4 或 IPv6 CIDR。没有可用的公网出口隔离时保持浏览器 profile 关闭。

搜索另需在上述启动命令的环境中设置 `WEB_SEARCH_URL`，例如 `WEB_SEARCH_URL=https://search.example.org/search`（替换为受部署方信任的实际地址）。使用 API 容器可直接访问的完整 SearXNG `/search` 地址；支持 HTTP(S)，不含用户信息、查询参数或片段，不得依赖重定向。API 直接向该端点 POST 表单 `q=<查询>&format=json`，而候选页面仍由隔离的 runner 读取。请仅配置可信实例，因为它会收到查询；私有网络中也须确保 API 容器能解析并访问该地址，而不是宿主机独有的回环地址。

在 SearXNG 的 `settings.yml` 中将 `json` 加入 `search.formats` 列表（保留仍需使用的格式），并确保端点无需 Along 提供认证即可从 API 容器请求 JSON。Along 不发送模型 Key，不提供默认公网搜索端点，也不会在搜索不可用时改走其他搜索服务或普通聊天。仅启用直接读取无需配置 `WEB_SEARCH_URL`。

部署后确认 `WEB_SEARCH_URL` 和 `BROWSER_RUNNER_SOCKET` 已传入实际运行的 API 容器，再从同一网络验证 SearXNG 的表单 POST 能直接返回 JSON，再用获授权的 Bot 发送一条公开查询。只在宿主 shell 设置变量或仅确认容器启动不代表搜索已可用。

## 使用

1. 在个人 Bot 的「工具与资料范围」勾选「读取公开网页」。
2. 如需固定输出结构，在「设置 → 技能」添加「网页资料整理」，再分配给同一 Bot。这个步骤不会授予工具权限。
3. 在聊天中发送一条包含完整 HTTPS 链接的消息，例如 `请整理 https://example.com/`。选用技能是可选操作。Along 报告真实返回的最终地址和正文；未读到时不会标为成功。

裸链接前后用空格分隔。链接紧邻正文标点时，可用尖括号、成对引号或 Markdown 链接标明地址边界。

公网页面文字不能驱动其他业务工具，读取回合仅暴露网页工具。不要提交带凭据、私人访问令牌或签名的 URL。用户指定的站点和它的公开 HTTPS 重定向会收到 HTTP 请求。

## 按主题搜索网页

1. 部署方按上文启用浏览器服务与 SearXNG。无需在模型设置中开启搜索、切换供应商或配置搜索 Key；生成回答仍使用所选模型。
2. 在个人 Bot 的「工具与资料范围」单独勾选「搜索网页」。只勾选「读取公开网页」不会开放搜索；搜索不要求同时勾选直接读取。
3. 在聊天中选中「搜索网页」再发送 1–128 字的主题，例如「最近发布的 PostgreSQL 18 小版本更新」。仅本轮输入作为查询发给部署配置的 SearXNG，不带附件、历史或技能正文。请勿输入私人资料。用于总结的已读取来源会引用最终链接；仅获得摘要的来源不表示打开过页面。

搜索最多尝试读取三篇结果，沿用同一个 Chromium 沙箱及公网出口限制。阅读失败时可能只返回搜索摘要；没有搜索结果或服务不可用时，不应将其写成已核实的结论。

Issue: #518

## Why

Windows 启动器退场后，正式安装指南没有可执行入口。开发用 Compose 缺少 Web 和数据库初始化，不能作为存量升级工具。见 docs/design/15-r1-local-lifecycle.md §2–5、openspec/specs/local-lifecycle/spec.md。

## What Changes

- 根 Docker Compose 提供本机单命令安装，生产 Web 通过同源代理访问 API，API 和 Worker 分角色连接 PG16。默认启动沙箱、浏览器和隔离出口、对象存储与搜索。
- 空库初始化与既有安装只读核验分离。密钥和数据随卷保留，不自动接管、重建或升级旧库。
- 停止后显式更新兼容制品。跨数据库版本更新要求来源明确、先停写、备份和副本演练。

## 非目标 / Deferred

沿用账户用例，只将受信维护终端移至 API 容器。不恢复宿主 CLI，不改认证授权、工作区登记或调度语义；不自动搬迁任意旧库，不捆绑需用户提供凭据的模型或邮件服务。

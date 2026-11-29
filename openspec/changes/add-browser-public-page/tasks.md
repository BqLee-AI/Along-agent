## 1. 执行边界

- [x] 1.1 将 Chromium renderer 与公网取页拆开，确认 renderer 无网络且沙箱启用。Linux Compose 容器通过 Chromium 自检。
- [x] 1.2 Linux Compose 通过 Unix socket 读到真实 HTTPS 正文。测试覆盖禁止私网访问、重定向逐跳校验和页面脚本不执行。

## 2. 产品接入与验证

- [x] 2.1 接通个人 Bot 工具权限、Run 冻结、来源观察和失败续答。
- [x] 2.2 验证已授权读取、无权限不派发、模型改写 URL 被拒绝。原生 Harness、HTTP 模型夹具、PostgreSQL 和受控 runner socket 集成测试通过。
- [x] 2.3 提供「网页资料整理」模板和 Compose 启用指南。技能和工具权限分开管理。

# 仓颉宿主

`host-runtime` 构建目标保留仓颉宿主，用于比较迁移前后的公开接口和持久行为。生产 `release` 由 Bun 接收 HTTP/SSE、编排 Run 和驱动 Worker，两种镜像均运行仓颉 Harness。仓颉宿主通过私有 Unix socket 调用 TS 能力进程。

`ROLE=api` 提供会话、Run、账户与模型设置、审批、提醒、简报、工作区、记忆及办公入口。仓颉启动原生 Harness，维护事件订阅游标，处理断连、终态补读和原生压缩。请求绑定 Run 的连接中断触发取消，服务端持有的 Run 可在订阅断开后继续执行。SIGTERM 和 SIGINT 触发 HTTP 服务和能力进程退出。

`ROLE=worker` 按顺序推进撤销、排程、认领、投递、回执和过窗处理，并在独立循环推进身份邮件、新闻简报和 Bot 任务结果的微信投递。各循环分别等待正在处理的阶段结束。`ROLE=all` 同时运行 HTTP 服务与 Worker。重启后按 PostgreSQL 中的任务、发送许可、投递回执和邮件状态继续推进。

需要直接监听 TLS 时，设置 `ALONG_HOST_TLS_CERT` 和 `ALONG_HOST_TLS_KEY`，分别指向 PEM 证书链与 RSA 私钥。

```bash
docker build --target release -f infra/docker/Dockerfile -t along-ts-release .
docker build --target host-runtime -f infra/docker/Dockerfile -t along-cangjie-comparator .
bash scripts/ci/host-smoke.sh along-ts-release along-cangjie-comparator
```

切换演练使用保存的仓颉生产镜像和 TS 候选，沿相同公开接口验证 PostgreSQL、TLS、SSE、Run 和 Worker。常规 CI 单独验证生产 `release`。就绪超时和恢复通过暂停并恢复隔离 PostgreSQL 验证。

聊天验收使用真实会话、公开 HTTP/SSE、原生 Harness、模型流式接口和 PostgreSQL。它覆盖审批重放、重复确认、投递前取消、委托执行断线和重放，以及在排程后重启 Worker。Run 验收还覆盖按游标补读、请求绑定断线后的取消、取消后拒绝迟到的模型结果、批准恢复、暂停继续，以及活动和空闲 Run 的手动压缩。

Worker 冒烟在同一个独立 PostgreSQL 数据库中运行两个仓颉进程，验证正常提醒只投递一次，过窗和已取消的提醒不投递。遗留的 `submitting` 邮件归档为 `unknown`，清除载荷且保留原尝试次数。邮件提交及异常响应由 `identity-mail.test.ts` 使用独立数据库和本地 HTTP 邮件服务验证。

Issue: #309

# 优化 SSE 实时流、后台唤醒轮询与原生 HTTP 热路径

## Why

当前后端在对话热路径与空载后台存在明显的数据库写放大与空轮询开销：模型每吐出一个 `message.delta` 分片就开启独立 PG 事务写 `run_checkpoints`；SSE 订阅每 500ms 轮询数据库并对每条事件执行独立披露查询与行锁事务；无流量状态下进程仍常驻 6 个以上高频 `setInterval`（500ms/1s/2s）和 4 个独立 `pg.Pool`；同时 Bun 进程外层仍套着 `node:http` 转换壳，Web 端常规 API 与 SSE 经 Next Route Handler 二次流拷贝。本变更在不改变任何用户可见业务能力与核心安全不变量的前提下，将热路径收敛为“内存实时总线 + PG `LISTEN/NOTIFY` 控制通道 + 事件唤醒调度 + Elysia 原生 `Bun.serve`”。

Spec：`docs/design/09-agent-runtime-and-checkpoint.md` §4、§8；`docs/design/10-api-and-stream-design.md` §1、§1.1、§4；`docs/design/08-scheduler-and-delivery.md` §1；`docs/plans/architecture-simplification-and-performance-plan.md` §3（阶段一）。

## What Changes

- **实时流式增量与里程碑落盘（P1-A）**：引入进程内 `RunEventHub` 实时推送 `message.delta` 并维护进行中 Run 的内存文本累积缓存，仅在结构性里程碑（`thread.started`、工具调用与审批挂起、完整聚合回答、终态事件）原子落盘 `run_checkpoints`；客户端带 `after_seq` 断线重连进行中 Run 时，先补齐已落盘事件再衔接内存聚合增量进入实时流。
- **Run 级私有披露与撤权即时断流（P1-A）**：涉及 `account_memory` 或 `feishu_docx` 的 Run 在首次可见输出前完成一次 Run 级披露资格校验与登记，不再逐分片读写待披露表；SSE 建连时完成完整主体与会话鉴权，账户停用、会话撤销或扩展 Token 吊销提交后经内存信号与 PG `LISTEN/NOTIFY` 立即踢断活跃流，替代逐事件行锁事务。
- **事件唤醒后台调度与单连接池收敛（P1-B）**：用 `WakeablePoller`（写入唤醒 + `pg_notify` + 按 `MIN(due_at)` 动态休眠，兜底 30~60s）替代 `followups`（500ms）与 `bot-openings`（1s）高频固定轮询；用进程内 `AbortController` + PG `LISTEN/NOTIFY` 替代 `RunDriver` 每秒一次的 `lockRun + isActiveOwner` 事务探活并将孤儿扫描降频至 30s；将 4 个独立 `pg.Pool` 合并为 1 个主连接池（`/readyz` 以单语句超时隔离）与 1 条轻量 `LISTEN` 控制连接。
- **Elysia 原生 `Bun.serve` 与流式直通（P1-C）**：保留 Elysia 与前端 `@elysia/eden` 契约不变，移除外层 `node:http` 与 `http/transport/` 手工转换层，使 Elysia 直接运行在 Bun 原生 `Bun.serve` 上（保留 TLS、128 KiB 请求体限制与超限提前关闭语义）；Web 端仅保留需注入 `ALONG_LOCAL_MODEL_PROXY_TOKEN` 的本地配置写代理，常规 API 与 SSE 去二次流中转。

## 非目标 / Deferred

不引入 Redis 或外部消息队列；不在本 change 中移除 R2-B 意图路由、合并同进程仓颉协议壳、清理 `legacy` 分支、拆解前端 2019 行 Hook、移除 `motion` 动画库或修改站内提醒 6 阶段调度（分属后续阶段独立 issue）；不修改 `infra/migrations/` 下已合并的历史 SQL 迁移文件；不触碰 Deferred 项（鉴权方案变更、目标市场、LLM 供应商选定、外部统一推送平台、计费）。本 change 不新增或扩大运行时权限。

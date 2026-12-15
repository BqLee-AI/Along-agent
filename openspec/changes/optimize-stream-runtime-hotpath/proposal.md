Issue: #309

# 优化 SSE 实时流、后台唤醒轮询与原生 HTTP 热路径

## Why

当前后端在对话热路径与空载后台存在明显的数据库写放大、事务放大与空轮询开销：模型每吐出一个 `message.delta` 分片就在 `nextModelStep()` 与 `emitDelta()` 内触发多次独立 PG 事务并逐片写 `run_checkpoints`；SSE 订阅每 500ms 轮询数据库并对每条事件执行独立披露查询与行锁事务；无流量状态下后台常驻 6 个以上高频 `setInterval`（500ms/1s/2s）和 4 个未统一预算的 `pg.Pool`；同时 Web 端常规 API 与 SSE 经 Next Route Handler 二次流拷贝。本变更在不削弱撤权串行化、未交付私有内容遮蔽、单一持久游标恢复、接收无死锁及 HTTP `100-continue`/双端 loopback 门禁等核心安全不变量的前提下，通过有界批次聚合、跨进程可达唤醒、事务内 `pg_notify`、全事件源调度与 Web 代理直接透传显著降低热路径数据库开销与端到端延迟。

Spec：`docs/design/09-agent-runtime-and-checkpoint.md` §1–§2、§4、§8；`docs/design/10-api-and-stream-design.md` §1、§1.1、§4；`docs/design/08-scheduler-and-delivery.md` §1、§7–§8；`docs/plans/architecture-simplification-and-performance-plan.md` §3（阶段一）。

## What Changes

- **有界批次聚合落盘 + 跨进程可达唤醒 + 批内串行授权（P1-A）**：
  - 保持单一数据库持久游标 `run_checkpoints.event_seq` 不变，区分「原始模型分片接收」与「有界输出批次持久化接受」：相邻 `message.delta` 按有界时间窗或字节阈值（起步值 ~100ms 或 2 KiB，非空批次到达时间上限独立刷新而不依赖下一分片或 usage，且单帧 ≤ 4000 UTF-16 code units、不拆代理对）聚合后落盘；模型流读取循环的数据库资格检查收敛到批次/工具/暂停/终态边界。
  - 引入进程内 `RunEventHub` 仅传递可合并的轻量唤醒信号（不缓冲未授权私有内容或无界文本队列，订阅结束/撤权/异常退出时注销句柄）：所有新增可见持久事件及改变订阅结束条件的状态事务（完成、失败、取消、批准挂起、安全点暂停、孤儿收尾）均在**事务内**发出跨进程可达的轻量 `pg_notify` 唤醒；订阅者先注册句柄再追平数据库，消除 500ms 轮询与跨实例/挂起永久等待。
  - 保留交付与撤权的数据库串行化以及 `feishu_pending_disclosures` 对未交付私有输出（含 `goal_result`、历史与慢订阅）的遮蔽边界，将逐字符事务优化为按已持久输出段或单个有界传输块在一次 `highWaterMark: 0` 就绪需求内同步交接（只对实际交接成功的内容解除遮蔽，绝不持锁等待未来读取需求）；账户停用、会话撤销与扩展 Token 吊销在**业务事务内**调用 `pg_notify` 加速断流，并覆盖自然到期与控制断线兜底。
- **全事件源唤醒调度、提交后本地中断与受控连接隔离（P1-B）**：
  - 用 `WakeablePoller` 替换 `followups`（500ms）与 `bot-openings`（1s）高频固定空轮询，明确区分三类唤醒路径：数据库状态变化在对应事务内发 `pg_notify`；本进程 `RunDriver` 执行槽位在实际释放后直接唤醒本地调度器；时间到期、租约到期与单批上限积压续批由本地计时或调度循环推进（兜底周期 10–15s）。
  - 取消与账户停用在业务事务内写入持久事实并调用 `pg_notify`，**仅在事务成功提交后**触发本地 `AbortController`（回滚不得中断执行）；保留 PG session 独占与 attempt 资格校验；孤儿扫描调整为 5s 以维持既有 6–8s 恢复窗口；普通退出仅撤会话访问，不误杀 `server-owned` Run。
  - 控制单进程总连接预算并按真实死锁与超时边界隔离连接池（保留 `ownership` 独立并发上限与通知独立接收专用连接以防接收锁环，`/readyz` 覆盖取连+建连+查询 1500ms 总截止时间，加至多 1 条控制 `LISTEN` 连接）。
- **HTTP 监听器安全边界核验与 Web 代理直通（P1-C）**：
  - 经 Bun 1.4 实测，`Bun.serve` 底层 parser 会在进入 `fetch` 前自动回复 `100 Continue` 且不暴露单连接 `localAddress`；因此 API 显式保留现行 `node:http`/`node:https` 监听器与 `http/transport/`（214 行），不妥协 `Expect: 100-continue` 鉴权门禁、双端 loopback 校验与长静默 SSE 稳定性。
  - 简化 Web 同源代理（`apps/web/src/app/api/[...path]/route.ts`）：移除手工 `ReadableStream` 二次拷贝与冗余 `AbortController` 包装，直接透传 `upstream.body` 与 `req.signal`，严格保留真实 `Origin`、多 `Set-Cookie`、`no-store`、OAuth 回调 `no-referrer`/受限跳转、SSE 断连取消传播及精确路由 `ALONG_LOCAL_MODEL_PROXY_TOKEN` 注入边界。

## 非目标 / Deferred

不引入 Redis 或外部消息队列；不在本 change 中移除 R2-B 意图路由、合并同进程仓颉协议壳、清理 `legacy` 分支或旧前端入口、拆解前端 2019 行 Hook、移除 `motion` 动画库或修改站内提醒回执/状态机合同（分属后续阶段独立 issue 与 spec）；不修改 `infra/migrations/` 下已合并的历史 SQL 迁移文件；不触碰 Deferred 项（鉴权方案变更、目标市场、LLM 供应商选定、外部统一推送平台、计费）。本 change 不新增或扩大运行时权限。

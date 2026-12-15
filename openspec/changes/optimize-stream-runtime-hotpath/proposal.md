Issue: #309

# 优化 SSE 实时流、后台唤醒轮询与原生 HTTP 热路径

## Why

当前后端在对话热路径与空载后台存在明显的数据库写放大、事务放大与空轮询开销：模型每吐出一个 `message.delta` 分片就在 `nextModelStep()` 与 `emitDelta()` 内触发多次独立 PG 事务并逐片写 `run_checkpoints`；SSE 订阅每 500ms 轮询数据库并对每条事件执行独立披露查询与行锁事务；无流量状态下后台常驻 6 个以上高频 `setInterval`（500ms/1s/2s）和 4 个未统一预算的 `pg.Pool`；同时 Bun 进程外层仍套着 `node:http` 手工转换壳，Web 端常规 API 与 SSE 经 Next Route Handler 二次流拷贝。本变更在不削弱撤权串行化、未交付私有内容遮蔽、单一持久游标恢复及接收无死锁等核心安全不变量的前提下，通过有界批次聚合、内存即时唤醒、事务内 `pg_notify`、事件唤醒调度与 Elysia 原生 `Bun.serve` 显著降低热路径数据库开销与端到端延迟。

Spec：`docs/design/09-agent-runtime-and-checkpoint.md` §4、§8；`docs/design/10-api-and-stream-design.md` §1、§1.1、§4；`docs/design/08-scheduler-and-delivery.md` §1、§7–§8；`docs/plans/architecture-simplification-and-performance-plan.md` §3（阶段一）。

## What Changes

- **有界批次聚合落盘 + 内存唤醒推送 + 批内串行授权（P1-A）**：
  - 保持单一数据库持久游标 `run_checkpoints.event_seq` 不变，不引入第二套内存游标空间。将模型连续产生的 `message.delta` 按有界时间窗或字节阈值（如 ~100ms 或 2 KiB，且严格遵守每帧 ≤ 4000 UTF-16 code units、不拆代理对）聚合为有界输出段后一次性落盘，并把模型流读取循环的数据库资格检查收敛到批次/工具/暂停/终态边界。
  - 引入进程内 `RunEventHub` 仅传递唤醒信号（不缓冲未授权私有内容或无界文本队列）：订阅者先注册唤醒监听、再按 `after_seq` 追平数据库，随后由批次提交唤醒或事务内 `pg_notify` 立即触发，消除 500ms 轮询等待。
  - 保留交付与撤权的数据库串行化以及 `feishu_pending_disclosures` 对未交付私有输出（含 `goal_result`、历史与慢订阅）的遮蔽边界，将逐字符事务与披露登记优化为**按已持久化输出段/有界交付批次**执行一次授权与披露复核（不持锁等待未来网络需求）；在取消、账户停用、会话撤销与扩展 Token 吊销**事务内**调用 `pg_notify` 实现即时加速中断，并明确会话自然到期与控制连接断线期间的兜底处理。
- **事件唤醒后台调度与受控连接隔离（P1-B）**：
  - 用 `WakeablePoller` 替换 `followups`（500ms）与 `bot-openings`（1s）固定高频空轮询，唤醒源覆盖新待办入队、最近到期时刻、同会话前序 Run 终结、执行槽位释放、单批上限积压、待核对结果与租约到期，兜底周期 10–15s。
  - Run 取消与账户停用中断优先由进程内 `AbortController` 与事务内 `pg_notify` 立即触发，保留 PG session 独占与 attempt 资格校验；孤儿扫描调整为 5s 以维持既有 6–8s 故障恢复窗口；明确普通退出仅撤销会话访问，不误杀 `server-owned` Run。
  - 控制单进程总连接预算并按真实隔离边界收敛连接池（保留 `ownership` 独立并发上限与通知独立接收专用连接以防接收锁环，`/readyz` 覆盖取连+建连+查询 1500ms 总截止时间，加至多 1 条控制 `LISTEN` 连接）。
- **Elysia 原生 `Bun.serve` 与安全等价直通（P1-C）**：
  - 保留 Elysia 与 `@elysia/eden` 契约，移除外层 `node:http` 与 `http/transport/` 转换壳，由 Elysia 直接挂载原生 `Bun.serve`：显式关闭 SSE 10s 默认空闲超时，保持应用层认证/CSRF 优先于 128 KiB 原始 JSON 累计上限（含统一 JSON envelope/`request_id`、TLS 与 `100-continue` 等价验证）以及 `modelConnection()` 双端 loopback 校验。
  - 明确 Web 端去双跳的受支持转发拓扑，严格保留真实 `Origin`、多 `Set-Cookie`、`no-store`、OAuth 回调 `no-referrer`/受限跳转、SSE 断连取消传播及精确路由 `ALONG_LOCAL_MODEL_PROXY_TOKEN` 注入边界。

## 非目标 / Deferred

不引入 Redis 或外部消息队列；不在本 change 中移除 R2-B 意图路由、合并同进程仓颉协议壳、清理 `legacy` 分支或旧前端入口、拆解前端 2019 行 Hook、移除 `motion` 动画库或修改站内提醒回执/状态机合同（分属后续阶段独立 issue 与 spec）；不修改 `infra/migrations/` 下已合并的历史 SQL 迁移文件；不触碰 Deferred 项（鉴权方案变更、目标市场、LLM 供应商选定、外部统一推送平台、计费）。本 change 不新增或扩大运行时权限。

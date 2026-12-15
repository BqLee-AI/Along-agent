## 1. P1-A：有界批次聚合、内存唤醒订阅与批内串行授权

- [ ] 1.1 实现进程内 `RunEventHub`（仅持有轻量唤醒句柄，无未授权私有内容缓存、无慢消费者无界队列）与轻量 PG `LISTEN/NOTIFY` 控制通道（支持断线自动重连、断线期间 2–5s 有界兜底核对与重连全量核对）。
- [ ] 1.2 改造模型流读取循环（`nextModelStep` / `beforeOperation` / `emitDelta`）：将相邻 `message.delta` 按有界时间窗与字节上限（如 ~100ms 或 2 KiB，单帧 ≤ 4000 UTF-16 code units 且不拆代理对）聚合落盘 `run_checkpoints`，保持单一持久 `event_seq`；将模型流读取的数据库资格校验收敛到批次/工具/暂停/终态边界，批次内由内存 `AbortSignal` 即时中断。
- [ ] 1.3 改造 `produceRunEvents` 与私有披露交付：遵循「先注册唤醒句柄 → 再按 `after_seq` 追平 DB → 等待提交唤醒」消除 500ms 轮询；允许将待交付事件组成有界交付批次在单次授权事务内完成 `lockViewerAccess`（含 `expires_at > clock_timestamp()`）、当前私有来源复核与同步交给 `highWaterMark: 0` sink（绝不持锁等待未来网络需求）；保留 `feishu_pending_disclosures` 按已持久输出段/终态的未交付遮蔽语义（`goal_result`、历史、慢订阅与前缀不授权后缀）；在账户停用、会话撤销、扩展 Token 吊销与 Run 取消的**业务事务内**调用 `pg_notify`。

## 2. P1-B：全事件源唤醒调度、事务内取消中断与受控连接隔离

- [ ] 2.1 实现 `WakeablePoller` 并替换 `followups`（500ms）与 `bot-openings`（1s）高频空轮询：唤醒源覆盖新待办入队、最近 `due_at` / 有效期、同会话前序 Run 终结解除占用、执行容量槽位释放、单批上限（16）积压、待核对结果与 Bot 开场租约到期（均通过内存信号 + 事务内 `pg_notify`），兜底周期 10–15s。
- [ ] 2.2 改造 `RunDriver`：将每秒一次的 `lockRun + isActiveOwner` 事务探活替换为进程内 `AbortController` + 事务内 `pg_notify`（保留 PG session 独占、attempt 资格校验及控制断线兜底核对），孤儿扫描周期调整为 5s 以保持既有 6–8s 恢复窗口；明确普通退出不误杀 `server-owned` Run。
- [ ] 2.3 收敛数据库连接池预算并保持死锁/超时隔离：控制单进程总连接上限，保留 `ownership` 独立并发上限与通知独立接收专用 1 条连接（严守 `v0-safety-contract` 无接收锁环），`/readyz` 覆盖取连+建连+查询 1500ms 总截止时间，加至多 1 条控制 `LISTEN` 连接。

## 3. P1-C：Elysia 原生 Bun.serve 与等价代理直通

- [ ] 3.1 将 `apps/api/src/http/server.ts` 切换为 Elysia 原生 `Bun.serve` / `app.listen()`（支持 TLS、真实双端 peer 识别、SSE 请求级禁用 10s 默认空闲超时 `server.timeout(req, 0)`，并保持应用层认证/CSRF 优先于 128 KiB 原始 JSON 累计校验与统一 JSON envelope/`request_id`、`100-continue` 等价），移除 `apps/api/src/http/transport/` 手工 Node 转换壳，保留全部业务控制器与 `@elysia/eden` 类型契约。
- [ ] 3.2 明确并落实 Web 端受支持转发拓扑：在不降级 `account-proxy.test.ts`、真实 `Origin`、多 `Set-Cookie`、`no-store`、OAuth 回调 `no-referrer`/受限跳转、SSE 断连取消传播及精确路由 `ALONG_LOCAL_MODEL_PROXY_TOKEN` 注入边界的前提下，消除常规 SSE 的 Node `ReadableStream` 二次拷贝。

## 4. 专项验收、基准计量、变红测试与归档

- [ ] 4.1 **流式聚合、恢复与性能基准（P1-A 专项 + D6/D8）**：在固定无工具/无暂停 200-delta 基准 Run 上，分别记录改前/改后 `run_checkpoints` 写入数、总 DB 事务数、SQL 往返次数、分片到达至客户端解析延迟（P50/P95/P99）及慢订阅内存占用；覆盖终态提交与订阅注册并发不丢事件、跨 attempt 与断线重连单一 `after_seq` 无重复拼接、以及 4000 UTF-16 代理对边界（扩展 `conversations-sse.test.ts`、`run-ownership.test.ts`）。
- [ ] 4.2 **私有披露与撤权串行化（P1-A 专项）**：在真实 PG16 与双进程场景下，覆盖主动延迟 `NOTIFY` 与控制连接断开时撤权先提交零新字节泄露、会话自然到期拦截、慢订阅与多订阅会话撤销私有来源时未交付终态持续遮蔽 `goal_result` 与历史（纳入并扩展 `account-memory-disclosure.test.ts`、`feishu-private-history.test.ts`）。
- [ ] 4.3 **唤醒调度、控制通道与连接容量隔离（P1-B 专项 + D1/D7/D9/A3）**：同配置对比空载 60 秒后台 DB QPS 下降 ≥ 90%（附连接峰值与池等待时间）；验证同会话前序 Run 结束、槽位释放、超单批上限 16 积压与租约到期及时唤醒；验证取消事务内 `pg_notify` 立即中断模型请求与 5s 孤儿扫描在 6–8s 内收尾、退出登录不误杀 `server-owned`；验证小连接预算 + 多活跃 Run + 并发取消 + 通知独立接收 + `/readyz` 竞争无接收死锁且 `/readyz` 在 1500ms 内类型化返回（`elapsed-cancel-followup.test.ts`、`pause-http.test.ts`、`tasks-cancel.test.ts`、`run-ownership.test.ts`）。
- [ ] 4.4 **原生 HTTP、长静默 SSE 与 Web 代理边界（P1-C 专项 + D7/D8）**：通过实际生产 `Bun.serve` 明文与 TLS 监听器运行 `apps/api/test/http-body.test.ts` 与 `apps/api/test/http-server.test.ts`（含 `100-continue`、401 优先于 413、声明/分块 128 KiB 与中途断开）；验证 > 15s 静默期 SSE 不断流；验证 `apps/web/test/account-proxy.test.ts`、OAuth 回调、本地模型/连接器双端 loopback 凭据写入与真实浏览器登录/退出/SSE 断连取消。
- [ ] 4.5 `bun run verify`、`bun run test:contracts`（D8）、相关真实 PG16 集成测试（含 D9）与真实 Web+API+PG 路径验收全部留证后，执行 `openspec archive optimize-stream-runtime-hotpath`，收口 PR 写 `Closes #309`。

## 1. P1-A：有界批次聚合、跨进程唤醒订阅与批内串行授权

- [x] 1.1 实现进程内 `RunEventHub`（仅持有可合并、不因未进入等待而丢失的轻量唤醒句柄；无未授权私有内容缓存、无慢消费者无界队列；订阅关闭/撤权/异常退出时立即注销）与轻量 PG `LISTEN/NOTIFY` 控制通道（支持断线自动重连、断线期间 2–5s 有界兜底核对与重连全量核对）。
- [x] 1.2 改造模型流读取循环（`nextModelStep` / `beforeOperation` / `emitDelta`）：区分原始模型分片接收与有界输出批次持久化接受，将相邻 `message.delta` 按有界时间窗与字节上限（起步值 ~100ms 或 2 KiB，非空批次到达时间上限独立刷新不依赖下一分片或 usage，单帧 ≤ 4000 UTF-16 code units 且不拆代理对）聚合落盘 `run_checkpoints`，保持单一持久 `event_seq`；模型流读取的数据库资格校验收敛到批次/工具/暂停/终态边界，批次内由进程内 `AbortSignal` 提供即时中断。
- [x] 1.3 改造 `produceRunEvents`、状态变更通知与私有披露交付：所有新增可见持久事件及改变订阅结束条件的状态事务（完成、失败、取消、批准挂起、安全点暂停、孤儿收尾）均在**事务内**发出跨进程可达的 `pg_notify` 唤醒（并在提交后同步唤醒本进程 Hub）；订阅遵循「先注册唤醒句柄 → 再追平 DB 与核对 Run 状态 → 等待唤醒」消除 500ms 轮询；单次 `highWaterMark: 0` 就绪需求内按一次授权事务同步交接单个已聚合输出段或合并后的有界传输块，完成 `lockViewerAccess`（含 `expires_at > clock_timestamp()`）、当前私有来源复核，仅对本次实际同步交接成功的内容解除 `feishu_pending_disclosures` 遮蔽（绝不持锁等下一次读取）；保留未交付终态遮蔽 `goal_result`/历史与前缀不授权后缀语义；在账户停用、会话撤销、扩展 Token 吊销与 Run 取消的**业务事务内**发 `pg_notify`。

## 2. P1-B：分源事件唤醒调度、提交后中断与受控连接隔离

- [x] 2.1 实现 `WakeablePoller` 并替换 `followups`（500ms）与 `bot-openings`（1s）高频空轮询，明确三类唤醒路径：DB 状态变化（新待办、前序 Run 终结、待核对结果）在事务内发 `pg_notify` 并于提交后唤醒本地；本进程 `RunDriver` 执行槽位在实际 `finally`/获取失败释放后直接唤醒本地调度器；时间到期（`due_at`/有效期）、租约到期与单批上限（16）积压续批由本地计时或调度循环推进（兜底周期 10–15s）。
- [x] 2.2 改造 `RunDriver` 与取消入口：严格遵守「取消/停用事务内写持久事实并调用 `pg_notify` → 仅在事务成功提交后触发本地 `AbortController` → 远端监听者复核状态后中断 → 事务回滚绝不触发中断」；保留 PG session 独占、attempt 资格校验及控制断线 2–5s 兜底核对；孤儿扫描周期调整为 5s 以维持既有 6–8s 恢复窗口；明确普通退出不误杀 `server-owned` Run。
- [x] 2.3 收敛数据库连接池预算并保持死锁/超时隔离：控制单进程总连接上限，保留 `ownership` 独立并发上限与通知独立接收专用 1 条连接（严守 `v0-safety-contract` 无接收锁环），`/readyz` 覆盖取连+建连+查询 1500ms 总截止时间，加至多 1 条控制 `LISTEN` 连接。

## 3. P1-C：HTTP 监听器安全边界核验与 Web 代理直通

- [x] 3.1 核验 Bun 1.4 原生 `Bun.serve` 运行时能力边界（实测其在 `fetch` 前自动回复 `100 Continue` 且不暴露单连接 `localAddress`），决策保留 API 现行 `node:http`/`node:https` 生产监听器以守住 `Expect: 100-continue` 鉴权门禁、双端 loopback `modelConnection()`、128 KiB 401>413 与长静默 SSE 不断流合同，保留全部 Elysia 业务控制器与 `@elysia/eden` 类型契约。
- [x] 3.2 精简 Web 端同源代理（`apps/web/src/app/api/[...path]/route.ts`）：在不降级 `account-proxy.test.ts`、`feishu-proxy.test.ts` 与 `conversation-run.test.ts` 保护的全部安全边界（真实 `Origin`、多 `Set-Cookie`、`no-store`、OAuth 回调 `no-referrer`/受限跳转、精确路由 `ALONG_LOCAL_MODEL_PROXY_TOKEN` 注入与各类 SSE 断连取消传播）的前提下，移除手工 `ReadableStream` 二次拷贝与冗余 `AbortController` 包装，直接透传 `upstream.body` 与 `req.signal`。

## 4. 专项验收、基准计量、变红测试与归档

- [ ] 4.1 **流式聚合、恢复与性能基准（P1-A 专项 + D6/D8）**：在固定分片字节数与到达节奏的无工具/无暂停 200-delta 基准 Run 上，分别对比改前/改后 `run_checkpoints` 写入数、总 DB 事务数、SQL 往返次数、分片到达至客户端解析延迟（P50/P95/P99，消除旧 500ms 阶梯）及慢订阅内存占用；覆盖单短片段到达时间上限独立刷新（不依赖下一分片或 usage）、双进程远端提交终态且后续零事件、最后审批事件已读后独立事务批准挂起/安全点暂停、终态提交与订阅注册并发不丢事件、跨 attempt 与断线重连单一 `after_seq` 无重复拼接、订阅关闭句柄注销以及 4000 UTF-16 代理对边界（纳入并扩展 `harness-native.test.ts`、`conversations-sse.test.ts`、`run-ownership.test.ts`）。
- [ ] 4.2 **私有披露与撤权串行化（P1-A 专项）**：在真实 PG16 与双进程场景下，覆盖主动延迟 `NOTIFY` 与控制连接断开时撤权先提交零新字节泄露、单次读取需求同步交接失败保留遮蔽、会话自然到期拦截、慢订阅与多订阅会话撤销私有来源时未交付终态持续遮蔽 `goal_result` 与历史（纳入并扩展 `account-memory-disclosure.test.ts`、`feishu-private-history.test.ts`）。
- [ ] 4.3 **唤醒调度、控制通道与连接容量隔离（P1-B 专项 + D1/D7/D9/A3）**：同配置对比空载 60 秒后台 DB QPS 下降 ≥ 90%（附连接峰值与池等待时间）；验证 Run 终结提交与本进程槽位实际释放、超单批上限 16 积压与租约到期及时唤醒；验证取消事务成功提交后立即中断模型、取消事务提交前失败回滚绝不误中断、5s 孤儿扫描在 6–8s 内收尾、退出登录不误杀 `server-owned`；验证小连接预算 + 多活跃 Run + 并发取消 + 通知独立接收 + `/readyz` 竞争无接收死锁且 `/readyz` 在 1500ms 内类型化返回（`elapsed-cancel-followup.test.ts`、`pause-http.test.ts`、`tasks-cancel.test.ts`、`run-ownership.test.ts`）。
- [ ] 4.4 **HTTP 监听器、长静默 SSE 与 Web 代理边界（P1-C 专项 + D7/D8）**：验证生产明文与 TLS 监听器继续通过 `apps/api/test/http-body.test.ts`、`apps/api/test/http-server.test.ts`（含明文/TLS `100-continue` 门禁、401 优先于 413、声明/分块 128 KiB 与中途断开）与 `apps/api/test/model-provider-local-proxy.test.ts`；验证 > 15s 静默期 SSE 不断流；验证 `apps/web/test/account-proxy.test.ts`（含模型/腾讯文档/邮箱连接器精确路由令牌注入与上游流直通）、`apps/web/test/feishu-proxy.test.ts`、`apps/web/test/conversation-run.test.ts`（含响应头到达前后与读取器取消关闭上游连接）以及真实浏览器登录/退出/SSE 断连取消。
- [ ] 4.5 `bun run verify`、`bun run test:contracts`（D8）、相关真实 PG16 集成测试（含 D9）与真实 Web+API+PG 路径验收全部留证后，执行 `openspec archive optimize-stream-runtime-hotpath`，收口 PR 写 `Closes #309`。

## 1. P1-A：实时流式总线、里程碑落盘与撤权即时断流

- [ ] 1.1 实现进程内 `RunEventHub` 与轻量 PG `LISTEN/NOTIFY` 控制通道（含断线自动重连与重连核对），支持按 `runId` 实时推送 `message.delta` 并维护进行中 Run 的内存文本累积缓存。
- [ ] 1.2 改造 `emitDelta` 与终态提交路径：移除 `message.delta` 的逐分片 `run_checkpoints` 事务写入，保留 `thread.started`、工具调用与审批挂起、完整聚合回答及终态事件的原子落盘；支持带 `after_seq` 断线重连进行中 Run 时从持久里程碑无缝衔接内存聚合增量。
- [ ] 1.3 改造 `produceRunEvents` 与私有披露检查：消除 500ms 数据库轮询与逐事件行锁事务（`writeAuthorizedEvent` 改为建连鉴权 + Run 首次可见私有输出前一次性 Run 级校验登记）；在账户停用、会话撤销、扩展 Token 吊销提交后发送内存与 PG `NOTIFY` 撤权信号，立即踢断活跃 SSE。

## 2. P1-B：事件唤醒后台调度、即时取消中断与单连接池收敛

- [ ] 2.1 实现 `WakeablePoller` 并替换 `followups`（500ms）与 `bot-openings`（1s）高频固定轮询：在写入新待办/开场时触发内存唤醒 + PG `NOTIFY`，无待办时按 `MIN(due_at)` 动态休眠（30–60s 兜底）。
- [ ] 2.2 改造 `RunDriver`：将每秒一次的 `lockRun + isActiveOwner` 事务探活替换为进程内 `AbortController` + PG `NOTIFY` 取消/停用信号，并将孤儿 Run 扫描降频至 30s。
- [ ] 2.3 将主 `pool`、`readinessPool`、`receivePool`、`ownershipPool` 收敛为单一主连接池 + 1 条控制 `LISTEN` 连接，`/readyz` 通过单语句 `statement_timeout` 保持 1500ms 隔离。

## 3. P1-C：Elysia 原生 Bun.serve 与 Web 代理精简

- [ ] 3.1 将 `apps/api/src/http/server.ts` 切换为 Elysia 原生 `Bun.serve` / `app.listen()`（支持 TLS、可信 peer 与 128 KiB 请求体限制），移除 `apps/api/src/http/transport/` 下的 Node `IncomingMessage/ServerResponse` 手工转换壳，保持全部业务控制器与 `@elysia/eden` 类型契约不变。
- [ ] 3.2 精简 `apps/web/src/app/api/[...path]/route.ts` 与 Next 转发配置：常规 API 与 SSE 去除 Node `ReadableStream` 二次拷贝，仅保留需服务端注入 `ALONG_LOCAL_MODEL_PROXY_TOKEN` 的本地配置写代理边界。

## 4. 变红测试、真实路径验收与归档

- [ ] 4.1 D6/D8/D9（P1-A 变红与转绿）：在真实 PostgreSQL 16 上覆盖 200-delta 流式回答检查点写入次数 ≤ 10 且历史只读一致、带 `after_seq` 断线重连衔接未落盘增量、账户停用/会话撤销/跨进程 `NOTIFY` 即时断流、以及 `account_memory` 与 `feishu_docx` 撤权零泄露（复用并扩展 `conversations-sse.test.ts`、`feishu-private-history.test.ts`、`run-ownership.test.ts`）。
- [ ] 4.2 D1/D7/D8/D9/A3（P1-B 变红与转绿）：观测空载 60 秒后台 DB QPS 较基线下降 ≥ 90%，验证新 `followup`/`bot-opening` 写入即时唤醒、取消提交立即中断真实模型请求（`elapsed-cancel-followup.test.ts`、`pause-http.test.ts`、`tasks-cancel.test.ts`）以及单连接池下 `/readyz` 超时与 D7 行为。
- [ ] 4.3 D7/D8（P1-C 变红与转绿）：在真实明文与 TLS socket 上验证原生 `Bun.serve` 的 128 KiB 边界、超限 `413 PAYLOAD_TOO_LARGE` 提前关连与认证优先（`http-body.test.ts`），验证常规 SSE 去双跳转发后的断连取消与本地代理令牌隔离。
- [ ] 4.4 `bun run verify`、`bun run test:contracts`（D8）、相关真实 PG16 集成测试（含 D9）与真实 Web+API+PG 路径验收全部留证后，执行 `openspec archive optimize-stream-runtime-hotpath`，收口 PR 写 `Closes #309`。

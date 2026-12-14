# 架构瘦身与热路径性能优化方案

> 状态：Proposed（待逐阶段放行实施）  
> 范围：后端 SSE/流式执行、后台轮询与连接池、HTTP 传输层、R2-B 路由移除、workspace 精简、同进程 Agent Runtime 合并、`legacy` 兼容层清理、前端对话状态拆解与本地提醒调度简化  
> 不包含：任何业务功能裁减、已合并的 `infra/migrations/` 文件重写、UI 视觉重做或移除 `motion` 动画库  
> 阶段标签：分四阶段独立交付，每阶段可单独验证与回滚；本文档为规划草案，不代表已获实施授权

## 1. 结论与设计驱动力

**核心判断**：当前仓库（1877 个跟踪文件 / 32.5 万行，其中生产代码 11.4 万行）的性能瓶颈与维护负担，并不是业务功能本身导致的，而是三类历史演进叠加形成的非必要复杂度：

1. **[Observed] 把 PostgreSQL 当成了流式消息总线与高频轮询锁**：每个模型输出分片 `message.delta` 都开独立事务写库；SSE 订阅每 500ms 轮询数据库，且每推送一条事件都执行披露查询与行锁事务；空载时单进程常驻 6 个以上高频 `setInterval`（500ms/1s/2s）和 4 个独立 `pg.Pool`。
2. **[Observed] 仓颉退役后的同进程“跨进程协议”僵尸壳与未启用子系统**：Harness 已迁回 Bun 同进程，但 `agent/execution/attempt/*`、`agent/harness/*` 与 `packages/contracts/src/harness.ts`（1444 行）仍在模拟跨进程帧协议与多版本快照编解码；默认关闭的 R2-B 路由带着整套 Python `apps/embedding` 服务和 2000+ 行 TS 钩子；42 个后端文件仍在维护已无现存业务价值的 `legacy` 兼容分支。
3. **[Observed] 工程链路与前端状态过度耦合**：2 个百行级内部包拆成独立 workspace，开发与单测被迫前置全量 `tsc` 编译 API；前端对话核心逻辑堆在 2019 行的单个 React Hook（`use-conversation-task.ts`）中；本地站内提醒沿用 6 阶段分布式回执状态机。

**本方案目标（Required）**：

- 不删除任何现行用户可见业务能力；
- 保留全部核心安全不变量：确认门单事务防重、取消优先于触发（D9）、`task_events` 只追加（D5）、`UNIQUE(task_id, fire_at)`（D3）、`recreated_from` 唯一（D4）、`time-core` 零依赖纯计算（D1）、展示层禁算时间（D2）与外部副作用批准边界；
- 彻底清理 `legacy` 历史兼容层与旧会话特判，同步精简不再对应现行架构的 `openspec/specs/` 内部实现约束；
- 保留 `motion` 动画库（仅将其体积优化和 `settings-panel.tsx` 私有 API 解耦列为可选后置项）；
- 以**单实例（`ROLE=all`）内存热路径 + 轻量 PG `LISTEN/NOTIFY` 控制通道**作为统一运行模型，兼顾单机零延迟与多进程（`api` + `worker` 或多实例）跨进程信号传递。

---

## 2. 现状问题与因果链（Observed）

| 瓶颈/冗余点                                  | 真实代码位置                                                                                                                                                                                                                                                           | 造成的具体代价                                                                                                                                 |
| -------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| 逐分片落库 + 500ms 轮询 SSE + 逐事件行锁事务 | `apps/api/src/agent/execution/attempt/session.ts`（`emitDelta`）、`apps/api/src/features/conversations/run/checkpoints.ts`、`apps/api/src/features/conversations/run-event-response.ts`、`apps/api/src/features/conversations/run/stream-authorization.ts`             | 一次 200 分片回复触发 800~1000 次 SQL/事务往返；流式吐字呈 500ms 阶梯卡顿；每条事件锁 `users`/`sessions` 行并读写 `feishu_pending_disclosures` |
| 后台空载高频轮询 + 4 个独立连接池            | `apps/api/src/worker/followups.ts`（500ms）、`apps/api/src/bootstrap/application.ts`（`bot-openings` 1s、`readinessPool`）、`apps/api/src/agent/execution/driver/driver.ts`（2s 扫表 + 1s 事务探活 + `ownershipPool`）、`apps/api/src/worker/loop.ts`（`receivePool`） | 无流量状态下持续空打数据库；每个活跃 Run 独占长连接并每秒开事务查 `lockRun + isActiveOwner`                                                    |
| HTTP 传输双层转换与流中转                    | `apps/api/src/http/server.ts`、`apps/api/src/http/transport/handler.ts`、`apps/web/src/app/api/[...path]/route.ts`                                                                                                                                                     | Bun 进程经 `node:http` 手工转 Web `Request/Response` 再交给 Elysia；Web 端全部接口与 SSE 再经 Next Route Handler 二次 `fetch` 和流拷贝         |
| 同进程伪 RPC 协议壳                          | `apps/api/src/agent/execution/attempt/*`（4914 行）、`apps/api/src/agent/harness/*`（1698 行）、`packages/contracts/src/harness.ts`（1444 行）                                                                                                                         | 同进程直接调用绕道 `HarnessRequestSchema`、`captureRuntimeReply` 与 `v6/v7/v8` 三套快照版本，改动任意工具或模型参数需跨多层同步                |
| 默认关闭的 R2-B 路由                         | `apps/embedding/`、`apps/api/src/agent/routing/`（1263 行）、`scripts/routing/`（702 行）                                                                                                                                                                              | 默认 `off` 却保留完整 Python 服务、构建目标与 Run 主链路里的政策绑定钩子                                                                       |
| 42 文件的 `legacy` 历史分支                  | `apps/api/src/agent/run/admit-message.ts`（1195 行）、`apps/api/src/agent/tools/invocations/invocations.ts`（1158 行）、`apps/api/src/db/legacy-history.ts` 等                                                                                                         | 大量已无用户的旧授权 profile、v1 SSE 与旧表回退逻辑让准入与工具调度膨胀到千行以上                                                              |
| 过细拆包与全量前置编译                       | 根 `package.json`、`packages/scheduler-core`（162 行）、`packages/notifier-core`（120 行）                                                                                                                                                                             | `dev`、`typecheck`、`test:integration` 前置全量 `tsc` 编译全部 404 个 API 文件                                                                 |
| 前端单 Hook 巨石与本地 6 阶段提醒调度        | `apps/web/src/features/conversations/viewmodel/use-conversation-task.ts`（2019 行）、`apps/api/src/features/tasks/scheduler/*`                                                                                                                                         | 流式 delta 触发整块对话状态重算；同库站内通知走 6 个串行 phase 与本地拼接的 `sched:` 假回执                                                    |

---

## 3. 四阶段技术方案（Proposed）

每阶段均以“先降载提速、再减重删壳、最后收敛细节”排序，前一步的产出不依赖后一步即可独立上线。

### 阶段一：热路径性能止血（不改对外接口语义）

#### 1.1 流式总线与分层持久化（`RunEventHub` + PG `LISTEN/NOTIFY`）

- **新运行链**：
  - `RunEventHub`（归属 `apps/api/src/agent/runtime/event-hub.ts`）维护进程内 `runId -> { subscribers, bufferedText, seq }` 与 `ownerId/sessionId -> Set<AbortController>`。
  - 模型每吐出一段文本：`emitDelta` **不再开 DB 事务、不写 `run_checkpoints`**，直接递增内存中 `delta` 推送给当前 Run 的所有内存订阅者，同时追加到 `bufferedText`。
  - 只有**结构性里程碑**写入 `run_checkpoints`：`thread.started`、工具调用与审批挂起、完整回答落盘（聚合后的单条消息内容）、`thread.completed` / `thread.failed` / `thread.cancelled`。
  - **断线重连语义**：客户端带 `afterSeq` 订阅仍在运行中的 Run 时，先读取 DB 中 `event_seq > afterSeq` 的持久事件，再由 `RunEventHub` 补发当前未落盘的 `bufferedText` 聚合增量并无缝切入实时流；若进程重启或跨实例重连，则从最近落盘检查点恢复。
- **私有披露与撤权安全边界（不降级）**：
  - 针对涉及 `account_memory` 或 `feishu_docx` 的 Run，披露资格校验提前到 **Run 首次产生用户可见输出前校验一次**，结果与 `run_id` 绑定登记一次，不再按每个字符反复读写 `feishu_pending_disclosures`。
  - SSE 仅在建连时校验一次完整会话与主体资格；所有账户停用、会话撤销、扩展 Token 吊销入口（`identity` 写路径）在事务提交后发出一条撤权信号：进程内直接触发对应 `AbortController` 立即断流，同时发一条极轻的 `pg_notify('along_control', ...)` 通知其他可能存在的进程。
- **为什么不选 Redis Pub/Sub**：Postgres 已是唯一事实源，单条控制信号载荷 < 128 字节，复用现有 PG 长连接做 `LISTEN/NOTIFY`（单连接专用监听，断线自动重连并触发一次全量核对）不到 60 行代码，避免引入新运维组件。

#### 1.2 后台轮询改为事件唤醒 + 合并连接池

- **统一 `WakeablePoller`**：替换 `followups`（500ms）、`bot-openings`（1s）的固定高频 `setInterval`。
  - 数据写入方（创建 followup、创建新 Bot 首会话、提交新提醒）在事务提交后调用内存 `wake(topic)` 并发 `pg_notify('along_wake', topic)`；
  - 调度循环执行完本批任务后，查询下一条未到期任务的 `MIN(due_at)`，计算 `sleepMs = clamp(dueAt - now, 200, 30_000)` 休眠，无待办时每 30~60s 保底唤醒一次。
- **Run 取消与中断**：取消 Run 事务提交后直接调用 `RunDriver` 内存中的 `AbortController.abort()` 并发 `pg_notify('along_control', 'cancel:' + runId)`，彻底删除 [driver.ts](../../apps/api/src/agent/execution/driver/driver.ts#L150-L171) 里每秒一次的 `lockRun + isActiveOwner` 事务探活；孤儿扫描间隔从 2s 调整为 30s。
- **合并 4 个连接池**：统一为 1 个主 `Pool`（默认 `max: 15`，可由环境变量覆盖）+ 1 条轻量级控制 `LISTEN` 连接。`/readyz` 直接从主池借用连接并在单次查询内设置 `SET LOCAL statement_timeout = '1500ms'`，删除常驻 `readinessPool`、`receivePool` 和 `ownershipPool`（若保留 PG advisory lock，直接从主池借出并在 `finally` 归还）。

#### 1.3 HTTP 入口切换原生 `Bun.serve` 与去代理双跳

- **API 入口**：保留 Elysia 与前端 `@elysia/eden` 类型推导不变，将 [server.ts](../../apps/api/src/http/server.ts) 切换为 Elysia 直接挂载原生 `Bun.serve` / `app.listen()`（直接传 `tls`、`maxRequestBodySize: 128 * 1024` 与原生 `fetch`），删除 `apps/api/src/http/transport/` 5 个 Node 兼容转换文件；后续顺手将根 `app.ts` 的手写路径白名单与重复 `.resolve` 收归 Elysia 原生 `macro`/`guard`。
  - _前提验证_：先跑通 [http-body.test.ts](../../apps/api/test/integration/http-body.test.ts) 与未读上传截断测试，确认 `Bun.serve` 超限请求响应码、连接关闭和 `x-request-id` 与原合同一致；若 `100-continue` 存在不可接受差异再单独记录例外。
- **Web 代理精简**：仅对需要注入 `ALONG_LOCAL_MODEL_PROXY_TOKEN` 的本地模型/连接器写路由保留服务端转发逻辑，其余普通 API 与 SSE 通过 Next `rewrites`（或部署层反代）直连 API，避免 SSE 经过 Node `ReadableStream` 逐块二次搬运。

---

### 阶段二：切除死重子系统与开发构建瓶颈

#### 2.1 移除 R2-B 意图路由全家桶

- 删除目录与文件：`apps/embedding/`、`apps/api/src/agent/routing/`、`scripts/routing/`、`packages/contracts/src/routing.ts`，以及关联测试（如 `routing-authority.test.ts`、`routing-authority-answer.test.ts`、`pause-routing.test.ts`）。
- 清理 `apps/api/src/bootstrap/application.ts`、`admit-message.ts`、`session.ts`、`runtime-loop.ts`、`docs/design/19-r2b-readonly-intent-routing.md` 引用及 `package.json` 的 `routing:calibrate` / `routing:evaluate` 脚本。
- **不动历史 SQL 迁移**：保留 `infra/migrations/` 既有文件，不删表、不改旧迁移。

#### 2.2 按规则所有权收编微小包，去掉开发态全量 `tsc`

- **保留的包**：
  - `packages/time-core`（D1 零依赖红线，独立保留）；
  - `packages/contracts`（API/Web/Extension 共享 DTO 与错误码）；
  - `packages/stream-protocol`（SSE 事件协议，API/Web 共享）；
  - `packages/office-materials`（API/Web 共享 CSV 解析/规范化）。
- **内联回规则所有者**：
  - `packages/scheduler-core`（162 行，仅 API 消费）→ 迁入 `apps/api/src/features/tasks/scheduler/policy.ts`；
  - `packages/notifier-core`（120 行，仅 API 消费）→ 迁入 `apps/api/src/features/notifications/policy.ts`；
  - 同步更新 `.dependency-cruiser.cjs`、`scripts/ci/select-scope.mjs` 与根 `package.json`。
- **消除开发态前置 `build:api`**：内部 workspace 包在 `package.json` 中配置开发/源码导出（或 `bun` 条件导出直接指向 `./src/index.ts`），`@along/api/client-type` 直接指向 `./src/client-type.ts`；仅在发布镜像构建与 `build` 阶段运行 `tsc`，让 `bun run dev` 和 `bun run test:unit` 摆脱全量编译等待。

---

### 阶段三：拆除仓颉同进程僵尸壳与清理 `legacy` 分支

#### 3.1 合并 `agent/execution/attempt/*` 与 `agent/harness/*`

- **责任合并**：取消“宿主 session ↔ 进程内 harness 客户端”的双边仿真，统一收敛为 `apps/api/src/agent/runtime/`：
  - `loop.ts`：单进程主循环（预算检查 → 模型流调用 → 工具分发 → 审批/暂停落盘 → `finish_goal` 终结）；
  - `context.ts`：加载会话历史、工具列表、冻结模型配置与暂停快照恢复；
  - `snapshot.ts`：单一现行版本的暂停/恢复快照编解码与校验（不再维护 `v6/v7/v8` 三版本分支）；
  - `driver.ts`：Run 并发槽位、执行所有权、取消与优雅关闭。
- **契约大幅瘦身**：[packages/contracts/src/harness.ts](../../packages/contracts/src/harness.ts)（1444 行）移除所有仅用于跨进程通信的 `HarnessRequestSchema` / `HarnessModelStep` / `HarnessStart` 帧定义，只保留落盘快照 schema、预算结构与外部共享的 `GoalResult` / `ExecutionLifecycle`（目标缩减至 ≤350 行）。
- **保留的可观察行为（D8 红线）**：批准挂起不提前创建副作用、确认后唯一后继继续、拒绝与非法工具参数拦截、取消中断真实模型 HTTP 请求、重放幂等、工作区非事务工具 `unknown` 效果阻断。

#### 3.2 彻底清理 `legacy` 历史兼容层与拆解千行巨石

- 按用户拍板，不再保留旧版 `legacy` profile、旧会话回退与 `v1` SSE 兼容：
  - 移除 `apps/api/src/db/legacy-history.ts` 与分散在 42 个 API 文件中的 `legacy` 授权分支、`v1` 流协议兼容及只为旧版保留的测试（如 `legacy-history-readonly.test.ts`）；
  - 同步拆解两大千行文件：
    - `apps/api/src/agent/run/admit-message.ts`（1195 行）→ 拆分为 `admission-guard.ts`（幂等/权限/参数校验）、`context-freeze.ts`（模型/工作区/记忆快照冻结）与 `admit-message.ts`（主事务入库与启动）；
    - `apps/api/src/agent/tools/invocations/invocations.ts`（1158 行）→ 拆分为 `reservation.ts`（预约与幂等）、`execution.ts`（同步/非事务执行协调）与 `evidence.ts`（结果回执查询）。
  - 同步更新 `openspec/specs/agent-runtime/spec.md`、`openspec/specs/conversations/spec.md`、`openspec/specs/tool-gateway/spec.md`、`openspec/specs/v0-safety-contract/spec.md`，删除已退役的 `legacy` 与帧级条款。

---

### 阶段四：前端对话状态拆解、本地提醒调度简化与仓库减负

#### 4.1 拆解 2019 行的 `use-conversation-task.ts` 与渲染隔离

- 将 [use-conversation-task.ts](../../apps/web/src/features/conversations/viewmodel/use-conversation-task.ts) 按更新频率与状态归属拆为 4 个聚焦 Hook：
  1. `useConversationStream`：SSE 连接、断线重连与基于 `requestAnimationFrame` 的 delta 合并（避免高频分片逐帧触发 React 重渲染）；
  2. `useConversationActions`：发送消息、暂停/继续、停止、compact；
  3. `useInlineApprovals`：提醒确认、文档批准、浏览器接手与结果回执；
  4. `useConversationAttachments`：文件附件、技能选择与 Bot 开场白。
- 拆分 1145 行的 [task-views.tsx](../../apps/web/src/features/conversations/view/task-views.tsx)，对历史消息卡片使用 `React.memo` 隔离，使流式生成只重绘末尾气泡。
- **关于 `motion`（Deferred/可选）**：保留 `motion` 与现有引导弹窗退场动效；后续单独视需要加 `LazyMotion` 减包体积，或移除 `settings-panel.tsx` 对 Next.js 私有 `LayoutRouterContext` 的依赖。

#### 4.2 压扁本地站内提醒的 6 阶段调度

- **保留的全部安全红线**：
  - 确认门单事务创建/取消、防重与 `presentation_hash` 校验；
  - `UNIQUE(task_id, fire_at)`（D3）、`recreated_from` 唯一（D4）、`task_events` 只追加（D5）；
  - 取消赢过一切，取消提交后 firing 窗口触发数为 0（D9）。
- **精简后的状态流**：
  - **本地站内通知通道（同 PG 事务）**：去掉 `schedule` 假回执（`sched:<id>`）与 `ack` 复查阶段。任务确认后直接处于 `scheduled`；到期时 Worker 通过 `SELECT ... FROM tasks WHERE state='scheduled' AND fire_at <= now() FOR UPDATE SKIP LOCKED` 认领：
    - 若已超过 15 分钟窗口 → 标记 `missed` 并追加 `task_events`；
    - 若在窗口内 → 在**同一事务**内写站内通知、追加 `task_events`、标记 `delivered`；
    - 若已被取消（`cancelled`）→ 行锁读取直接跳过，零触发。
  - **外部不可靠通道（如微信/邮件）**：仅针对真实外部发送保留独立异步 `outbox` 与重试退避，不让本地站内通知承受多阶段写放大。
- 同步更新 `openspec/specs/scheduler-delivery/spec.md` 与 `apps/api/test/integration/scheduler-*.test.ts`，保持 D9 故障注入与崩溃恢复覆盖不降级。

#### 4.3 运维基线脚本与仓库资产减负

- 将 `scripts/local/baselines/` 下 56 个逐版本 JSON 检查文件收敛为统一的当前 schema 断言脚本；
- 将 `apps/web/vendor/lorelum-lumen-ui-*.tgz` 移出 Git（改由包源或构建期拉取，保留版本锁定与校验和）；
- 随第三、四阶段删除对应的历史协议护壳测试，缩短 CI 运行时间。

---

## 4. 实施批次与任务清单

每个批次对应 1 个独立分支与 PR，完成验收后合并再进入下一批：

| 批次     | 对应阶段 | 核心改动范围                                                                                                | 必须通过的验收指标与测试                                                                                                                                                   |
| -------- | -------- | ----------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **P1-A** | 阶段一   | `RunEventHub` 内存流式推送 + PG `LISTEN/NOTIFY` 控制通道 + 里程碑落盘 + 首次私有披露校验                    | 200-delta 回复 DB 写次数 ≤ 10；SSE 单片延迟 < 20ms；停用账户/撤销会话立即断流；`conversations-sse.test.ts`、`feishu-private-history.test.ts`、`run-ownership.test.ts` 通过 |
| **P1-B** | 阶段一   | `WakeablePoller` 替换 500ms/1s 空轮询 + 内存取消信号替换 1s 事务探活 + 合并 4 个 PG Pool                    | 空载 60s 后台 DB QPS 下降 ≥ 90%；`elapsed-cancel-followup.test.ts`、`pause-http.test.ts`、`tasks-cancel.test.ts` 通过                                                      |
| **P1-C** | 阶段一   | API 切原生 `Bun.serve` + 删除 `http/transport/*` + Web 常规 API/SSE 去双跳中转                              | `http-body.test.ts`、SSE 断连取消、TLS 与 `/healthz`/`/readyz`（D7）全部通过                                                                                               |
| **P2-A** | 阶段二   | 删除 R2-B（`apps/embedding`、`agent/routing`、`scripts/routing` 及调用钩子）                                | `bun run verify` 全绿；无残留 routing 引用                                                                                                                                 |
| **P2-B** | 阶段二   | 内联 `scheduler-core`/`notifier-core` + 源码直引取消 `dev`/`test:unit` 前置 `build:api`                     | `depcruise`（D1）通过；`bun run dev` 与 `bun run test:unit` 无需预构建 `dist/`                                                                                             |
| **P3-A** | 阶段三   | 合并 `agent/execution/attempt/*` 与 `agent/harness/*` 为 `agent/runtime/*`，精简 `contracts/src/harness.ts` | D8 正式消费者合同全绿；`pause-http.test.ts`、`r3-compact-http.test.ts`、`compact-runtime.test.ts` 通过；生产代码净减 ≥ 3000 行                                             |
| **P3-B** | 阶段三   | 彻底删除 `legacy` 分支与 `v1` SSE，拆分 `admit-message.ts` 和 `invocations.ts`，同步精简 OpenSpec           | `openspec validate --strict` 通过；`bun run verify` + `test:contracts` 全绿；全仓零 `legacy` 授权分支残留                                                                  |
| **P4-A** | 阶段四   | 拆分 `use-conversation-task.ts` 与 `task-views.tsx`，加 `rAF` delta 合并与消息项 `memo`                     | Web 单测、浏览器交互测试全绿；流式输出期间历史消息零重复渲染                                                                                                               |
| **P4-B** | 阶段四   | 本地站内提醒压扁为单事务原子投递（外部通道保留异步 outbox），同步精简 `scheduler-delivery` spec             | D3/D4/D5/D9 全绿；`test:scheduler`（`scheduler-fault`、`scheduler-recovery`、`tasks-cancel`）通过                                                                          |
| **P4-C** | 阶段四   | 收敛 `scripts/local/baselines/`、移出 vendored `.tgz`、清理废弃测试与文档索引                               | 全仓 `bun run verify` 通过；CI 耗时与仓库体积可测下降                                                                                                                      |

---

## 5. 关键取舍与延后项（Deferred）

- **不引入 Redis**：在当前与可预见的团队规模下，PostgreSQL + 进程内内存总线 + `LISTEN/NOTIFY` 足以覆盖单实例低延迟与多进程控制同步；**重开触发门槛**：当需要跨多台无粘性 API 节点共享高频 `message.delta` 或 PG 连接数成为瓶颈时，再单独评估外部消息中间件。
- **不强拆 `motion`**：`AnimatePresence` 在多步引导弹窗的退场体验有实际价值，保留依赖；**可选小改**：后续按需接入 `LazyMotion` 与移除 `settings-panel.tsx` 私有 Next.js API 引用。
- **不重写历史迁移文件**：遵守仓库红线，所有已合并的 `infra/migrations/*.sql` 保持只读，不在本计划中做历史迁移压缩；如未来发布大版本全新安装，再单独评估基线 schema 导出。

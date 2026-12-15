# 架构瘦身与热路径性能优化方案

> 状态：Proposed（待逐阶段放行实施）  
> 范围：后端 SSE/流式执行、后台唤醒调度与连接隔离、HTTP 传输层、R2-B 路由移除、workspace 精简、同进程 Agent Runtime 合并、`legacy` 兼容层清理、前端对话状态拆解与本地提醒调度演进评估  
> 不包含：任何业务功能裁减、已合并的 `infra/migrations/` 文件重写、UI 视觉重做或移除 `motion` 动画库  
> 阶段标签：分四阶段独立交付，每阶段可单独验证与回滚；本文档为规划草案，不代表已获实施授权

## 1. 结论与设计驱动力

**核心判断**：当前仓库（1877 个跟踪文件 / 32.5 万行，其中生产代码 11.4 万行）的性能瓶颈与维护负担，并不是业务功能本身导致的，而是三类历史演进叠加形成的非必要复杂度：

1. **[Observed] 把 PostgreSQL 当成了逐字写流通道与高频轮询锁**：模型每吐出一个 `message.delta` 分片，不仅 `emitDelta()` 开事务写 `run_checkpoints`，`nextModelStep()` 也在每次读分片前后调用 `guarded()` 开事务；SSE 订阅每 500ms 轮询数据库并对每条事件单独查披露表与开行锁事务；空载时单进程常驻 6 个以上高频 `setInterval`（500ms/1s/2s）和 4 个未统一总预算的 `pg.Pool`。
2. **[Observed] 仓颉退役后的同进程“跨进程协议”僵尸壳与未启用子系统**：Harness 已迁回 Bun 同进程，但 `agent/execution/attempt/*`、`agent/harness/*` 与 `packages/contracts/src/harness.ts`（1444 行）仍在模拟跨进程帧协议与多版本快照编解码；默认关闭的 R2-B 路由带着整套 Python `apps/embedding` 服务和 2000+ 行 TS 钩子；42 个后端文件仍在维护旧版 `legacy` 分支。
3. **[Observed] 工程链路与前端状态过度耦合**：2 个百行级仅 API 使用的内部包拆成独立 workspace，开发与单测被迫前置全量 `tsc` 编译 API；前端对话核心逻辑堆在 2019 行的单个 React Hook（`use-conversation-task.ts`）中。

**本方案目标（Required）**：

- 不删除任何现行用户可见业务能力；
- 保留全部核心安全不变量：确认门单事务防重、取消优先于触发（D9）、`task_events` 只追加（D5）、`UNIQUE(task_id, fire_at)`（D3）、`recreated_from` 唯一（D4）、`time-core` 零依赖纯计算（D1）、展示层禁算时间（D2）、交付与撤权串行化、未交付私有内容遮蔽及本地通知接收无死锁；
- 保留 `motion` 动画库（仅将其 `LazyMotion` 瘦身和 `settings-panel.tsx` 私有 Next.js API 解耦列为可选后置项）；
- 以**单实例（`ROLE=all`）有界批次内存唤醒 + 事务内 PG `LISTEN/NOTIFY` 控制通道**作为统一运行模型，兼顾单机低延迟与多进程（`api` + `worker` 或多实例）跨进程信号传递，且不引入 Redis。

---

## 2. 现状问题与因果链（Observed）

| 瓶颈/冗余点                                  | 真实代码位置                                                                                                                                                                                                                                                                                                                   | 造成的具体代价                                                                                                                                     |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| 逐分片事务 + 500ms 轮询 SSE + 逐事件行锁事务 | `apps/api/src/agent/execution/attempt/model.ts`（`nextModelStep`）、`apps/api/src/agent/execution/attempt/session.ts`（`emitDelta`）、`apps/api/src/features/conversations/run/checkpoints.ts`、`apps/api/src/features/conversations/run-event-response.ts`、`apps/api/src/features/conversations/run/stream-authorization.ts` | 一次 200 分片回复触发数百至近千次 SQL/事务往返；流式吐字呈 500ms 阶梯卡顿；每条事件锁 `users`/`sessions` 行并逐字读写 `feishu_pending_disclosures` |
| 后台空载高频轮询 + 4 个未统一预算的连接池    | `apps/api/src/worker/followups.ts`（500ms）、`apps/api/src/bootstrap/application.ts`（`bot-openings` 1s、`readinessPool`）、`apps/api/src/agent/execution/driver/driver.ts`（2s 扫表 + 1s 事务探活 + `ownershipPool`）、`apps/api/src/worker/loop.ts`（`receivePool`）                                                         | 无流量状态下持续空打数据库；每个活跃 Run 独占长连接并每秒开事务查 `lockRun + isActiveOwner`                                                        |
| HTTP 传输双层转换与流中转                    | `apps/api/src/http/server.ts`、`apps/api/src/http/transport/handler.ts`、`apps/web/src/app/api/[...path]/route.ts`                                                                                                                                                                                                             | Bun 进程经 `node:http` 手工转 Web `Request/Response` 再交给 Elysia；Web 端全部接口与 SSE 再经 Next Route Handler 二次 `fetch` 和流拷贝             |
| 同进程伪 RPC 协议壳                          | `apps/api/src/agent/execution/attempt/*`（4914 行）、`apps/api/src/agent/harness/*`（1698 行）、`packages/contracts/src/harness.ts`（1444 行）                                                                                                                                                                                 | 同进程直接调用绕道 `HarnessRequestSchema`、`captureRuntimeReply` 与 `v6/v7/v8` 三套快照版本，改动任意工具或模型参数需跨多层同步                    |
| 默认关闭的 R2-B 路由                         | `apps/embedding/`、`apps/api/src/agent/routing/`（1263 行）、`scripts/routing/`（702 行）                                                                                                                                                                                                                                      | 默认 `off` 却保留完整 Python 服务、构建目标与 Run 主链路里的政策绑定钩子                                                                           |
| 42 文件的旧授权与历史兼容分支                | `apps/api/src/agent/run/admit-message.ts`（1195 行）、`apps/api/src/agent/tools/invocations/invocations.ts`（1158 行）、`apps/web/src/features/conversations/model/task.ts` 等                                                                                                                                                 | 旧授权 profile、v1 SSE 与前端旧快捷入口并存，令准入与工具调度膨胀到千行以上                                                                        |
| 过细拆包与全量前置编译                       | 根 `package.json`、`packages/scheduler-core`（162 行）、`packages/notifier-core`（120 行）                                                                                                                                                                                                                                     | `dev`、`typecheck`、`test:integration` 前置全量 `tsc` 编译全部 404 个 API 文件                                                                     |
| 前端单 Hook 巨石                             | `apps/web/src/features/conversations/viewmodel/use-conversation-task.ts`（2019 行）、`apps/web/src/features/conversations/view/task-views.tsx`（1145 行）                                                                                                                                                                      | 16 个 `useState`、9 个 `useEffect` 与高频流式 delta 混在一个 Hook，导致整块对话视图大面积重渲染                                                    |

---

## 3. 四阶段技术方案（Proposed）

每阶段均按“先降载提速、再删死重、再拆协议壳、最后收敛前端与后续独立合同”推进，前一步产出不依赖后一步即可独立合并与回滚。

### 阶段一：热路径性能止血（Issue #309，对应 OpenSpec `optimize-stream-runtime-hotpath`）

#### 1.1 有界批次聚合落盘 + 单游标内存唤醒 + 批内串行授权

- **为什么放弃“未落盘内存自造游标”**：前端与协议包均以数据库 `run_checkpoints.event_seq` 作为唯一去重与 `after_seq` 重连游标。若内存 `message.delta` 独立自增序号，重连会越过真实持久事件或按追加语义重复拼接；而“有界批次聚合落盘 + 内存唤醒推送”既将 200 次写入/事务压缩到 ~5–15 次，又 100% 保持单一持久游标与现行协议兼容。
- **新运行链**：
  - **写侧批次聚合**：改造 `nextModelStep()`、`beforeOperation()` 与 `emitDelta()`，将相邻模型文本分片按有界时间窗或字节阈值（起步参数：~100ms 或 2 KiB；单帧硬上限 ≤ 4000 UTF-16 code units 且不拆开代理对）聚合为一个输出段，一次性落盘 `run_checkpoints`；模型流读取循环的数据库资格校验收敛到批次提交、工具预约/调用、暂停点与终态边界，批次累积期间由进程内 `AbortSignal` 提供即时取消中断。
  - **轻量唤醒总线（`RunEventHub`）**：仅维护按 `runId` 分组的唤醒句柄，**不缓存未授权私有内容，不为慢消费者累积无界分片队列**。批次事务提交后通知 `RunEventHub` 唤醒在线订阅者。
  - **无竞态订阅与慢消费者隔离**：SSE 订阅严格遵循「先向 `RunEventHub` 注册唤醒句柄 → 再按 `after_seq` 追平 PostgreSQL 持久事件 → 追平且 Run 仍 `running` 时等待唤醒（控制连接断线时退回 2–5s 有界兜底核对）」；慢订阅者沿用 `highWaterMark: 0` 拉取背压，断开后仅通过只读 `after_seq` 恢复，不阻塞 Run 执行。
- **撤权串行化与私有披露遮蔽（不降级）**：
  - 保留 `writeAuthorizedEvent` 与撤权事务的数据库串行化，以及 `feishu_pending_disclosures` 对未交付私有输出（`account_memory` / `feishu_docx`）的可见性遮蔽（包括未交付终态继续遮蔽 `goal_result`、历史消息、Run 详情及慢订阅，且已交付前缀绝不自动授权后续未交付后缀）。
  - 允许将多个已落盘事件组成有界交付批次，在单次授权事务内完成 `lockViewerAccess`（含 `expires_at > clock_timestamp()` 自然到期检查）、当前私有来源复核与向已就绪 sink 的同步交接（绝不持锁等待未来网络需求）。
  - 在账户停用、会话撤销与扩展 Token 吊销的**业务事务内**调用 `pg_notify('along_control', ...)`，作为立即唤醒并断流的加速器，不替代交付时的串行资格检查。

#### 1.2 全事件源唤醒调度、事务内取消中断与受控连接隔离

- **全事件源 `WakeablePoller`**：替换 `followups`（500ms）与 `bot-openings`（1s）高频固定轮询。唤醒触发与下次休眠时间同时覆盖：新待办入队、最近 `due_at` / 有效截止时刻、同会话前序 Run 终结解除占用、执行容量槽位释放、单批处理上限（16）未清完积压、待核对结果到达与 Bot 开场租约到期；写入与状态释放在事务内发 `pg_notify('along_wake', topic)`，保底周期 10–15s。
- **Run 取消与孤儿恢复**：取消 Run 与账户停用在业务事务内调用 `pg_notify('along_control', ...)`，同进程立即触发 `AbortController.abort()` 中断在途模型请求；保留 PG session 独占与最新 attempt 资格校验（控制信号不替代执行权证明）；孤儿扫描调整为 **5 秒**以维持既有 6–8 秒故障恢复验收窗口；普通退出登录仅撤销会话访问，绝不误杀 `server-owned` Run。
- **受控总连接预算与死锁隔离（不机械强合并为 1 个 Pool）**：
  - 控制单进程总数据库连接预算，但按真实并发死锁与超时边界保留最小必需隔离：
    1. 长独占 PG session 的 `ownership` 保留独立有界并发上限；
    2. 通知独立接收端保留专用 1 条独立连接预算，严格遵守 `v0-safety-contract` 禁止在外层持有 task 锁时因主池饱和产生接收锁环；
    3. `/readyz` 使用覆盖取连接、建连与查询的 1500ms 总截止时间（而非仅靠需要事务作用域的 `SET LOCAL statement_timeout`）；
    4. 控制与唤醒共用至多 1 条轻量 `LISTEN` 连接（断线自动重连并触发一次全量核对）。

#### 1.3 Elysia 原生 `Bun.serve` 与安全等价直通

- **API 入口**：保留 Elysia 与前端 `@elysia/eden` 类型推导不变，将 [server.ts](../../apps/api/src/http/server.ts) 切换为 Elysia 直接挂载原生 `Bun.serve` / `app.listen()`，移除 `apps/api/src/http/transport/` 的 Node 手工转换壳，并落实三项硬约束：
  1. 对 SSE 响应显式禁用 Bun 默认 10 秒 `idleTimeout`（如请求级 `server.timeout(req, 0)`），防止模型长思考或工具等待 > 10 秒被强断；
  2. 保持身份与 CSRF 门禁先于 128 KiB 原始 JSON 累计上限，超限返回统一 JSON envelope 的 `413 PAYLOAD_TOO_LARGE` 与一致 `request_id` 并及时关闭连接（不以会跳过 401/envelope 的裸服务器截断替代应用层有界读取）；
  3. 保留 `modelConnection()` 对真实远端 + 本地双端 loopback 地址、TLS 状态与服务端代理令牌的联合校验。
  - _前提验证_：直接经实际生产 `Bun.serve` 明文与 TLS 监听器运行 [http-body.test.ts](../../apps/api/test/http-body.test.ts) 与 [http-server.test.ts](../../apps/api/test/http-server.test.ts)，将 `Expect: 100-continue`、401 优先于 413、声明长度/无长度分块、持续上传与中途断开全部列为必验项（不可豁免）。
- **Web 转发边界**：明确受支持的生产转发拓扑，逐条保留 `apps/web/test/account-proxy.test.ts` 保护的全部边界（真实 `Origin` 与防伪造代理头、多 `Set-Cookie` 透传、`no-store`、OAuth 回调 `no-referrer` 与受限 `303` 跳转、SSE 断连取消传播、以及本地模型/腾讯文档/邮箱连接器精确路由的 `ALONG_LOCAL_MODEL_PROXY_TOKEN` 注入），仅在不降级上述任一边界的前提下消除常规 SSE 的 Node `ReadableStream` 二次拷贝。

---

### 阶段二：切除死重子系统与开发构建瓶颈（后续独立 Issue）

#### 2.1 移除 R2-B 意图路由全家桶

- 删除 `apps/embedding/`、`apps/api/src/agent/routing/`、`scripts/routing/`、`packages/contracts/src/routing.ts` 及其关联测试与 `package.json` 脚本；清理 `bootstrap/application.ts`、`admit-message.ts`、`session.ts`、`runtime-loop.ts` 中的路由钩子。
- **不动历史 SQL 迁移**：保留 `infra/migrations/` 既有文件，不删表、不改旧迁移。

#### 2.2 按规则所有权收编微小包，去掉开发态全量 `tsc`

- **保留的包**：`packages/time-core`（D1 零依赖红线）、`packages/contracts`、`packages/stream-protocol`、`packages/office-materials`（被 API 与 Web 共同消费）。
- **内联回规则所有者**：`packages/scheduler-core`（162 行，仅 API 用）→ `apps/api/src/features/tasks/scheduler/policy.ts`；`packages/notifier-core`（120 行，仅 API 用）→ `apps/api/src/features/notifications/policy.ts`；同步更新 `.dependency-cruiser.cjs` 与 CI scope 映射。
- **消除开发态前置 `build:api`**：内部 workspace 包配置开发/源码导出，`@along/api/client-type` 直接指向源码类型入口，仅生产镜像与 `build` 阶段执行全量 `tsc`。

---

### 阶段三：拆除仓颉同进程僵尸壳与分步退场旧授权路径（后续独立 Issue）

#### 3.1 合并 `agent/execution/attempt/*` 与 `agent/harness/*`

- 取消同进程“宿主 session ↔ harness 客户端”的双边帧仿真，收敛为 `apps/api/src/agent/runtime/`（`loop.ts`、`context.ts`、`snapshot.ts`、`driver.ts`），删除同进程内帧协议 Zod 校验与 `v6/v7/v8` 兼容层，将 [packages/contracts/src/harness.ts](../../packages/contracts/src/harness.ts) 精简至仅存落盘快照与外部共享 DTO。
- 保留 D8 正式消费者合同要求的全部可观察行为（批准挂起恢复、拒绝与非法参数拦截、取消中断、重放幂等、`unknown` 效果阻断）。

#### 3.2 分步清理旧授权路径与拆解千行巨石

旧授权与历史机制承载不同真实职责（例如前端 `apps/web/src/features/conversations/model/task.ts` 的提醒快捷入口与资料入口目前仍发 `business` 和不带 `delegation/1` 的 `harness` 请求；`db/legacy-history.ts` 承担迁移后历史会话只读保护），因此按四步独立推进并配对应 OpenSpec 变更：

1. **迁移旧前端入口**：先将提醒快捷入口与资料入口切到现行统一目标委托契约并验证覆盖；
2. **处置存量等待点**：清点或终结旧版等待点，明确不再恢复旧审批流；
3. **区分旧协议读兼容与历史只读保护**：评估是否仍需历史只读保护（`legacy-history.ts`），避免与旧授权 profile 混为一删；
4. **删除旧后端分支并拆巨石**：移除旧授权 profile 与 `v1` SSE 分支，同步拆解 `admit-message.ts`（1195 行）与 `invocations.ts`（1158 行），并同步修订 `openspec/specs/`。

---

### 阶段四：前端对话状态拆解、仓库减负与提醒调度独立提案（后续独立 Issue）

#### 4.1 拆解 2019 行的 `use-conversation-task.ts` 与渲染隔离

- 将 [use-conversation-task.ts](../../apps/web/src/features/conversations/viewmodel/use-conversation-task.ts) 按更新频率与状态归属拆为 `useConversationStream`（含 `requestAnimationFrame` delta 合并）、`useConversationActions`、`useInlineApprovals`、`useConversationAttachments` 四个独立 Hook；拆分 1145 行的 [task-views.tsx](../../apps/web/src/features/conversations/view/task-views.tsx)，历史消息项 `React.memo` 隔离。
- **保留 `motion`**（`LazyMotion` 瘦身与移除 `settings-panel.tsx` 对 Next.js 私有 `LayoutRouterContext` 的依赖列为可选小改）。

#### 4.2 提醒调度简化（待独立安全合同提案裁决）

- **[Deferred / 需独立安全合同评审]**：现行 `v0-safety-contract` 与 `docs/design/08` 明确要求“无 `schedule_receipt` 不得标记 `scheduled`、通知由 `notifications` 独立事务提交且禁止跨模块写事务”，且 `infra/migrations/0004_commitments_tasks.sql` 的 `tasks_state_check` 终态为 `fired`（而非 `delivered`）。
- 因此本地站内提醒若要简化为更少阶段，必须在阶段四另起独立安全合同提案，逐项重新裁决状态枚举（保持 `fired`）、回执语义、取消竞争（D9）、模块事务所有权与崩溃恢复边界；**在新安全合同获准之前，严格保持现行安全内核与独立接收边界**。

#### 4.3 运维基线脚本与仓库资产减负

- 将 `scripts/local/baselines/` 下 56 个逐版本 JSON 收敛为统一当前 schema 断言；将 `apps/web/vendor/lorelum-lumen-ui-*.tgz` 移出 Git；随第三阶段删除废弃协议护壳测试。

---

## 4. 实施批次与基准计量口径

### 阶段一性能基准计量口径（P1-A / P1-B 共用）

| 指标                   | 可复现计量口径                                                                                                                          |
| ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| 200-delta 写入与事务量 | 固定模型输入与 200 分片、无工具、无暂停的基准 Run，分别统计 `run_checkpoints` 写入数、总 DB 事务数、SQL 往返总数（改前/改后同条件对比） |
| SSE 交付延迟           | 从受控模型分片到达服务端至 SSE 客户端解析完成，记录 P50 / P95 / P99（消除旧 500ms 轮询阶梯）                                            |
| 空载后台 QPS           | 相同角色（`ROLE=all`）、数据库状态、后台功能开关与连接配置下连续观测 60 秒，对比改前/改后 SQL 查询总量（目标下降 ≥ 90%）                |
| 连接与内存占用         | 同时记录峰值连接数、连接池等待时间与慢订阅者内存增长（确认无无界队列积累）                                                              |

### 批次清单（每批独立分支与 PR）

| 批次     | 对应阶段       | 核心改动范围                                                                                                   | 专项与门禁验收边界                                                                                                                                                                                                                                       |
| -------- | -------------- | -------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **P1-A** | 阶段一（#309） | 有界批次聚合落盘（`nextModelStep` + `emitDelta`）+ 轻量 `RunEventHub` 唤醒 + 批内串行授权 + 事务内 `pg_notify` | 流式聚合/基准指标（checkpoint 写、总事务、SQL 往返、P50/P95/P99、慢订阅内存）；双进程延迟 `NOTIFY` 与控制断线撤权零泄露；`conversations-sse.test.ts`、`account-memory-disclosure.test.ts`、`feishu-private-history.test.ts`、`run-ownership.test.ts`     |
| **P1-B** | 阶段一（#309） | 全事件源 `WakeablePoller`（兜底 10–15s）+ 事务内取消通知与 5s 孤儿扫描 + 受控连接预算与死锁隔离                | 同配置空载 60s DB QPS 下降 ≥ 90%；前序 Run 终结/槽位释放/超 16 积压/租约到期唤醒；退出不误杀 `server-owned`；小连接预算并发竞争无接收锁环且 `/readyz` ≤ 1500ms（D7/D9）；`elapsed-cancel-followup.test.ts`、`pause-http.test.ts`、`tasks-cancel.test.ts` |
| **P1-C** | 阶段一（#309） | API 切 Elysia 原生 `Bun.serve`（含 SSE `timeout(req, 0)`、401>413、双端 loopback）+ Web 转发边界等价去双跳     | 经真实生产明文/TLS 监听器通过 `apps/api/test/http-body.test.ts`（含 `100-continue`）与 `apps/api/test/http-server.test.ts`；>15s 静默 SSE 不断流；`apps/web/test/account-proxy.test.ts`、OAuth 回调与本地凭据写入通过                                    |
| **P2-A** | 阶段二         | 删除 R2-B（`apps/embedding`、`agent/routing`、`scripts/routing` 及钩子）                                       | `bun run verify` 全绿；无残留 routing 引用                                                                                                                                                                                                               |
| **P2-B** | 阶段二         | 内联 `scheduler-core`/`notifier-core` + 源码直引取消 `dev`/`test:unit` 前置 `build:api`                        | `depcruise`（D1）通过；`bun run dev` 与 `bun run test:unit` 无需预构建 `dist/`                                                                                                                                                                           |
| **P3-A** | 阶段三         | 合并 `agent/execution/attempt/*` 与 `agent/harness/*` 为 `agent/runtime/*`，精简 `contracts/src/harness.ts`    | D8 正式消费者合同全绿；`pause-http.test.ts`、`r3-compact-http.test.ts`、`compact-runtime.test.ts` 通过                                                                                                                                                   |
| **P3-B** | 阶段三         | 先迁前端旧入口再清 `legacy` 与 `v1` SSE，拆分 `admit-message.ts` 与 `invocations.ts`，同步 OpenSpec            | `openspec validate --strict` 与全量验证通过；旧入口全量切换且历史只读边界明确                                                                                                                                                                            |
| **P4-A** | 阶段四         | 拆分 `use-conversation-task.ts` 与 `task-views.tsx`，加 `rAF` delta 合并与消息项 `memo`                        | Web 单测与浏览器交互测试全绿；流式输出历史消息零重复渲染                                                                                                                                                                                                 |
| **P4-B** | 阶段四         | （待独立安全合同获批）本地提醒调度演进提案与实现                                                               | 先独立安全合同评审，守住 D3/D4/D5/D9 与 `fired` 状态及独立接收/回执裁决                                                                                                                                                                                  |
| **P4-C** | 阶段四         | 收敛 `scripts/local/baselines/`、移出 vendored `.tgz`、清理废弃测试与文档索引                                  | 全仓 `bun run verify` 通过；CI 耗时与仓库体积可测下降                                                                                                                                                                                                    |

---

## 5. 关键取舍与延后项（Deferred）

- **不引入 Redis**：当前与可预见规模下，PostgreSQL 唯一持久游标 + 进程内轻量唤醒 + 事务内 `LISTEN/NOTIFY` 已满足低延迟与多进程控制同步；**重开触发门槛**：当需要跨多台无粘性 API 节点共享高频增量推送或 PG 连接数成为瓶颈时，再单独评估外部消息中间件。
- **不强拆 `motion`**：保留现有引导弹窗 `AnimatePresence` 退场体验；`LazyMotion` 瘦身与移除 `settings-panel.tsx` 私有 Next.js API 依赖按需单列。
- **不重写历史迁移文件**：遵守仓库红线，已合并的 `infra/migrations/*.sql` 保持只读。

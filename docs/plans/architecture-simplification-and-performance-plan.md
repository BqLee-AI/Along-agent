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
| Web 代理流二次拷贝                           | `apps/web/src/app/api/[...path]/route.ts`                                                                                                                                                                                                                                                                                      | Web 端常规接口与 SSE 经 Next Route Handler 手工创建 `ReadableStream` 与额外 `AbortController` 逐块二次拷贝                                         |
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

- **为什么放弃“未落盘内存自造游标”**：前端与协议包均以数据库 `run_checkpoints.event_seq` 作为唯一去重与 `after_seq` 重连游标。若内存 `message.delta` 独立自增序号，重连会越过真实持久事件或按追加语义重复拼接；而“有界批次聚合落盘 + 跨进程可达唤醒”在固定 200 分片基准下预计可将写入与事务压缩至约 5–15 次（待基准实测验证的估计值），同时 100% 保持单一持久游标与现行协议兼容。
- **新运行链**：
  - **写侧批次聚合**：改造 `nextModelStep()`、`beforeOperation()` 与 `emitDelta()`，区分原始模型分片接收与有界输出批次持久化接受，将相邻模型文本分片按有界时间窗或字节阈值（起步参数：~100ms 或 2 KiB；非空批次到达时间上限独立刷新而不依赖下一分片或最终 usage；单帧硬上限 ≤ 4000 UTF-16 code units 且不拆开代理对）聚合为一个输出段后一次性落盘 `run_checkpoints`；模型流读取循环的数据库资格校验收敛到批次提交、工具预约/调用、暂停点与终态边界，批次累积期间由进程内 `AbortSignal` 提供即时取消中断。
  - **跨进程可达轻量唤醒（`RunEventHub` + 事务内 `pg_notify`）**：所有新增可见持久事件及改变订阅结束条件的状态事务（正常完成、失败、取消、批准挂起、安全点暂停、孤儿收尾）均在**事务内**发出跨进程可达的轻量 `pg_notify` 唤醒，并在事务成功提交后同步唤醒本进程 `RunEventHub`。`RunEventHub` 仅维护按 `runId` 分组的可合并、不因未进入等待而丢失的唤醒句柄，**不缓存未授权私有内容，不为慢消费者累积无界分片队列**，并在订阅关闭、撤权或异常退出时立即注销句柄。
  - **无竞态订阅与慢消费者隔离**：SSE 订阅严格遵循「先向 `RunEventHub` 注册唤醒句柄 → 再按 `after_seq` 追平 PostgreSQL 持久事件并核对 Run 状态 → 追平且 Run 仍 `running` 时等待唤醒（控制连接断线时退回 2–5s 有界兜底核对）」；慢订阅者沿用 `highWaterMark: 0` 拉取背压，断开后仅通过只读 `after_seq` 恢复，不阻塞 Run 执行。
- **撤权串行化、单次需求交接与私有披露遮蔽（不降级）**：
  - 保留 `writeAuthorizedEvent` 与撤权事务的数据库串行化，以及 `feishu_pending_disclosures` 对未交付私有输出（`account_memory` / `feishu_docx`）的可见性遮蔽（包括未交付终态继续遮蔽 `goal_result`、历史消息、Run 详情及慢订阅，且已交付前缀绝不自动授权后续未交付后缀）。
  - 在 `highWaterMark: 0` 单次已就绪读取需求内，允许按单次授权事务同步交接单个已聚合输出段，或将多个合法 SSE 帧合并为单个有界传输块同步写出；事务内完成 `lockViewerAccess`（含 `expires_at > clock_timestamp()` 自然到期检查）、当前私有来源复核与同步交接，**仅对本次实际同步交接成功的内容解除遮蔽**（绝不在单次需求内多次写失败或持锁等待未来网络需求）。
  - 在账户停用、会话撤销与扩展 Token 吊销的**业务事务内**调用 `pg_notify('along_control', ...)`，作为立即唤醒并断流的加速器，不替代交付时的串行资格检查。

#### 1.2 分源事件唤醒调度、提交后中断与受控连接隔离

- **分源 `WakeablePoller`**：替换 `followups`（500ms）与 `bot-openings`（1s）高频固定轮询，明确区分三类唤醒路径：① 数据库状态变化（新待办入队、同会话前序 Run 终结、待核对结果写入）在对应业务事务内发 `pg_notify('along_wake', topic)` 并于提交后唤醒本地；② 本进程 `RunDriver` 执行容量槽位在实际释放（`finally` 释放连接或获取所有权失败）后直接唤醒本地调度器，不依赖数据库写入；③ 时间到期（最近 `due_at` / 有效截止时刻）、Bot 开场租约到期与单批上限（16）积压续批由本地计时或调度循环直接推进（兜底周期 10–15s）。
- **Run 取消与孤儿恢复**：取消 Run 与账户停用严格遵循提交后中断顺序：① 在业务事务内写持久事实并调用 `pg_notify('along_control', ...)`；② **仅在事务成功提交后**触发本地 `AbortController.abort()`（事务回滚不得触发任何本地或远端中断）；③ 远端监听者收到提交后通知并复核状态后再中断。保留 PG session 独占与最新 attempt 资格校验（控制信号不替代执行权证明）；孤儿扫描调整为 **5 秒**以维持既有 6–8 秒故障恢复验收窗口；普通退出登录仅撤销会话访问，绝不误杀 `server-owned` Run。
- **受控总连接预算与死锁隔离（不机械强合并为 1 个 Pool）**：
  - 控制单进程总数据库连接预算，但按真实并发死锁与超时边界保留最小必需隔离：
    1. 长独占 PG session 的 `ownership` 保留独立有界并发上限；
    2. 通知独立接收端保留专用 1 条独立连接预算，严格遵守 `v0-safety-contract` 禁止在外层持有 task 锁时因主池饱和产生接收锁环；
    3. `/readyz` 使用覆盖取连接、建连与查询的 1500ms 总截止时间（而非仅靠需要事务作用域的 `SET LOCAL statement_timeout`）；
    4. 控制与唤醒共用至多 1 条轻量 `LISTEN` 连接（断线自动重连并触发一次全量核对）。

#### 1.3 HTTP 监听器安全边界核验与 Web 代理等价直通

- **API 入口核验结论（保留现行监听器）**：经 Bun 1.4 真实最小实验验证，原生 `Bun.serve`（uWebSockets）会在进入 JS `fetch()` 前无条件回复 `HTTP/1.1 100 Continue`（无 `checkContinue` 钩子），且 `server.requestIP(req)` 不暴露单连接 `localAddress`；而现行 `node:http`/`node:https` 监听器与 `apps/api/src/http/transport/`（共 214 行）在 Bun 下实测无 10 秒 SSE 空闲断连，且完整守住 `Expect: 100-continue` 鉴权门禁、双端 loopback `modelConnection()` 与 128 KiB `401/CSRF > 413` 提前关连合同。因此阶段一显式保留 API 现行监听器，不以削弱安全验收为代价强切 `Bun.serve`。
- **Web 转发直通**：逐条保留 `apps/web/test/account-proxy.test.ts`、`feishu-proxy.test.ts` 与 `conversation-run.test.ts` 保护的全部边界（真实 `Origin` 与防伪造代理头、多 `Set-Cookie` 透传、`no-store`、OAuth 回调 `no-referrer` 与受限 `303` 跳转、SSE 断连取消传播、以及本地模型/腾讯文档/邮箱连接器精确路由的 `ALONG_LOCAL_MODEL_PROXY_TOKEN` 注入），移除 `apps/web/src/app/api/[...path]/route.ts` 的手工 `ReadableStream` 二次拷贝与冗余 `AbortController` 包装，直接透传 `upstream.body` 与 `req.signal`。

---

### 阶段二：切除死重子系统与开发构建瓶颈（Issue #314，对应 OpenSpec `retire-r2b-and-inline-packages`）

#### 2.1 移除 R2-B 意图路由全家桶

- 撤销 `openspec/changes/define-readonly-intent-routing/`（作为 #88 整体退场替代，不将未完成的 shadow/接管/许可清算标为已通过），删除 `apps/embedding/`、`apps/api/src/agent/routing/`、`apps/api/src/agent/harness/runtime-routing.ts`、`scripts/routing/`、`packages/contracts/src/routing.ts` 及其专属测试、`ci/gates.json` 专属 R2-B 条目与 `package.json` 脚本；清理 `bootstrap/application.ts`、`http/contracts.ts`、`http/app.ts`、`admit-message.ts`、`attempt/{context,load,routing,session,state,tools,snapshot,pause}.ts`、`result/finish.ts`、`runtime-compact.ts`、`runtime-loop.ts`、`infra/compose/compose.yaml` 与 `scripts/local/compose.mjs` 中的路由钩子。
- **保留与兼容边界**：不动 `infra/migrations/` 既有文件（只读查询与恢复安全忽略历史 `harness_routing_*` 行）；抽出通用 `canonicalJson` 保留非路由暂停/快照一致性校验，迁移共享 `platform/encoder.ts` 负例、模型前伪造答案负例与 `local-routing-database.test.ts` 中的非 R2-B 升级测试；`scripts/local/config.mjs` 读取旧 `config.json` 时接受并丢弃原合法 `routing` 字段（写回时移除）；完整保留 R3 短期记忆字面召回与外部 `MEMORY_ENCODER_URL` 语义召回，且仅影响原本选择 Harness 执行的新 Run，不改变 `business` 路径。

#### 2.2 按规则所有权收编微小包，消除开发与单测前置 `build:api`

- **保留的包**：`packages/time-core`（D1 零依赖红线）、`packages/contracts`、`packages/stream-protocol`、`packages/office-materials`（被 API 与 Web 共同消费）。
- **内联回规则所有者**：`packages/scheduler-core`（126 行，仅 API 用）→ `apps/api/src/features/tasks/scheduler/policy.ts`（经既定公开叶入口 `tasks/notification-source.ts` 暴露 `sendKeyFor`、经 `tasks/public.ts` 暴露调度常量）；`packages/notifier-core`（84 行，仅 API 用）→ `apps/api/src/features/notifications/policy.ts`；同步更新 `infra/docker/Dockerfile`、`bun.lock`、`.dependency-cruiser.cjs`、`ci/gates.json`（D1 evidence）、`scripts/fixtures/boundaries/`、`openspec/specs/gates/spec.md` 与 CI scope 映射，等价保持内联纯度门禁（`tasks-scheduler-policy-purity`、`notifications-policy-purity`）。
- **消除开发/单测前置 `build:api`**：为 4 个保留共享包增加 `"bun": "./src/index.ts"` 条件导出（位于 `"default"` 之前，同时保留 `"types": "./dist/index.d.ts"` 与 `"default": "./dist/index.js"` 供 `tsc`/Node/Next 构建使用）；改造 `mcp-workspace.ts` 在源码态（`src/`）使用 `mcp-server.ts`、编译态（`dist/`）使用 `mcp-server.js`；将 `dev` 前置步骤从 `build:api` 收敛为 `build:packages`，移除 `test:scheduler` 的 `build:api` 前置与 `scripts/test-unit.mjs` 的无条件 `build:packages` 前置（同步修订 `openspec/specs/gates/spec.md`「verify 主链覆盖」与 `docs/design/13` §3）；Web 的 `@along/api/client-type` 仍由 `apps/api/dist/client-type.d.ts` 提供，因此 `typecheck`、`build`、`test:integration`、Web CI 与 `Dockerfile` 继续保留真实 `build:api` 前置。

---

### 阶段三：拆除仓颉同进程僵尸壳与分步退场旧授权路径

#### 3.1 合并 `agent/execution/attempt/*` 与 `agent/harness/*`（Issue #319，对应 OpenSpec `consolidate-inprocess-agent-runtime`）

- 将 `apps/api/src/agent/harness/*` 与 `apps/api/src/agent/execution/attempt/*` 收敛为 `apps/api/src/agent/runtime/`（保留 `apps/api/src/agent/execution/{contracts.ts,driver/*,result/*,load-approval-decision.ts}` 及既有 D1 边界入口），删除已无生产消费者的 `session.handleRequest`、`dispatchRequest`、`model.ts` `options.rawFrames` 旁路以及 [packages/contracts/src/harness.ts](../../packages/contracts/src/harness.ts) 中的跨进程传输帧外壳（`HarnessRequestSchema`/`HarnessReplySchema`/`HarnessCancelSchema`），保留 `HARNESS_MAX_FRAME_BYTES`、`v6/v7/v8` 常量、持久快照与外部共享 DTO，并以精简类型化输入（`HarnessModelInput`、`HarnessProtocolVersion`）替代全部生产与测试中的 `Extract<HarnessRequest, ...>`；同步移除 `compact-transform`、`learn-query` 与 `probe` 的旧 `protocol`/`request_ref` 字段，统一逻辑模型输入与实际 HTTP body 的 1 MiB 独立计量边界。
- **兼容性边界**：P3-A **保留**既有持久快照、冻结 profile 与 `v6/v7/v8` 历史协议的读取和恢复能力；在职责边界保留并补齐运行时校验与负例（`writeSnapshot`/`pausePoint` 快照 schema 与版本匹配、`pauseProbe` 仅允许省略或显式 `true` 的 `auto_compact` 且非法值无副作用拒绝、模型输入正输出额度与 256/257 消息上限、`RuntimeState.preview()` 的 `v8` 预览语义），确保在 P3-B 处置存量等待点之前，所有合法等待中的 Run 均可正常继续与回滚。
- 保留 D8 正式消费者合同要求的全部可观察行为（批准挂起恢复、拒绝与非法参数拦截、取消中断、重放幂等、`unknown` 效果阻断），并将流式取消测试统一至生产有界批次路径。

#### 3.2 迁移 Web 旧入口并拆解千行巨石（Issue #323，已归档至 `2026-12-15-migrate-web-delegation-and-split-monoliths`）

旧授权与历史机制承载不同真实职责（例如前端 `apps/web/src/features/conversations/model/task.ts` 的提醒快捷入口与资料入口此前仍发 `business` 和不带 `delegation/1` 的 `harness` 请求；`db/legacy-history.ts` 承担迁移后历史会话只读保护；后端 `business` / `v6/v7` / `v1` SSE 仍承载既有 D8/v0 兼容合同），因此本批（#323）已完成高确定性落地，后端旧协议彻底退场留待后续独立决策：

1. **迁移全部旧前端入口**：将提醒快捷入口与资料入口统一切换至 `{ execution: 'harness', authorization_revision: 'delegation/1' }`：提醒入口按委托能力 `create_reminder` 判定权限（不沿用 legacy `propose_task`），扩展普通 `time`/`timezone` 澄清的显式 `clarification_of_run_id` 接续并保留 DST 重提完整载荷；资料入口改用 `workspace_ids: [workspaceId]`、前置拦截本地文件附件、保留显式选择已读取真实登记并展示 `output_directories`；同步修正提醒/资料/等待点 D10 文案，对跨版本 `sessionStorage` 遗留待重试记录只保留只读历史核对（禁止自动重发或同键改权），并删除死代码 `selectedWorkspace`；同时收紧后端 `target_selection` 接续资格判定，按当前实际权限、有效工作区交集与取消目标证据（含 `cancellation_scope_candidates` 及已接受的 `cancel_reminder / TARGET_SCOPE_UNCLEAR` 澄清）防止混合权限撤权绕过；
2. **保留历史只读保护与后端兼容**：遵循既有 `openspec/specs/conversations/spec.md` 与 D8 合同，保持 `db/legacy-history.ts` 只读保护语义、历史批准详情页及后端 `business`/`v6/v7`/`v1` SSE 兼容；
3. **拆解两份千行巨石**：将 `admit-message.ts`（1,162 行）按职责拆出 `admission/{request-hash,allowlist,continuation}.ts`，将 `invocations.ts`（1,159 行）按生命周期拆分为 `{binding,reserve,accept,execute}.ts` + 薄重导出入口 `invocations.ts`，保持零行为变化与 `depcruise` 0 violations；
4. **[已归档 · #327] 后端旧执行路径与多版本协议彻底下线（`2026-12-16-retire-legacy-execution-and-protocols`）**：经明确决策完成原延后清退项，分两批（**L1-A** 下线 `business`、非委托 `harness`、`propose_task`/`request_cancel_task`、单数 `workspace_id` 与遗留 Web 提醒内联兼容；**L1-B** 升级 `event-followup` 至 `compact-memory/1` 并下线 `harness/v6`/`v7`、`snapshot 1/2/3`、`pause/1`/`pause-memory/1`、旧 63+1 窗口与 `SSE v1`）收敛至单一现役栈（`harness` + `delegation/1` + `compact-memory/1` + `harness/v8` + `snapshot v4` + `SSE v2`），同时保留 `infra/migrations/` 只读红线、安全内核 5 条（含 `/api/v1/approvals/*` 单事务按钮确认/修改/拒绝）与 `db/legacy-history.ts` 只读保护。两批累计实现生产源码（`src/`）净减少 **−1,534** 行（含发布 Schema 净减少 **−1,675** 行），全仓含新增专项集成与 Web 回归测试净减少 **−895** 行。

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

| 指标                   | 可复现计量口径                                                                                                                                                                                                                                                              |
| ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 200-delta 写入与事务量 | 固定模型输入、固定单分片大小（如 24 字节 UTF-8）与固定到达节奏（如每 10ms 1 片，共 200 片）、无工具、无暂停的基准 Run，分别统计 `run_checkpoints` 写入数、总 DB 事务数、SQL 往返总数（改前/改后同条件对比，要求写入数与总事务数较逐分片基线显著下降，且实测值写入 PR 证据） |
| SSE 交付延迟           | 在上述固定节奏基准 Run 中，记录从受控模型分片到达服务端至 SSE 客户端解析完成的 P50 / P95 / P99（消除旧 500ms 轮询阶梯），并单独验证单个短片段在时间窗内独立刷新                                                                                                             |
| 空载后台 QPS           | 相同角色（`ROLE=all`）、数据库状态、后台功能开关与连接配置下连续观测 60 秒，对比改前/改后 SQL 查询总量（目标下降 ≥ 90%）                                                                                                                                                    |
| 连接与内存占用         | 同时记录峰值连接数、连接池等待时间与慢订阅者内存增长（确认无无界队列积累且关闭后句柄注销）                                                                                                                                                                                  |

### 批次清单（每批独立分支与 PR）

| 批次     | 对应阶段                   | 核心改动范围                                                                                                                                                                                                                                                                                                                                                            | 专项与门禁验收边界                                                                                                                                                                                                                                                                                                                                                                                                  |
| -------- | -------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **P1-A** | 阶段一（#309）             | 有界批次聚合落盘（`nextModelStep` + `emitDelta`）+ 跨进程可达唤醒（`RunEventHub` + 事务内 `pg_notify`）+ 单次需求批内串行授权                                                                                                                                                                                                                                           | 流式聚合/基准指标（checkpoint 写、总事务、SQL 往返、P50/P95/P99、慢订阅内存）；单短片段独立刷新、双进程远端终态、独立事务挂起/暂停、双进程延迟 `NOTIFY` 与控制断线撤权零泄露；`harness-native.test.ts`、`conversations-sse.test.ts`、`account-memory-disclosure.test.ts`、`feishu-private-history.test.ts`、`run-ownership.test.ts`                                                                                 |
| **P1-B** | 阶段一（#309）             | 分源 `WakeablePoller`（DB 事务 `pg_notify` + 本地槽位释放 + 本地计时，兜底 10–15s）+ 提交后本地中断与 5s 孤儿扫描 + 受控连接预算与死锁隔离                                                                                                                                                                                                                              | 同配置空载 60s DB QPS 下降 ≥ 90%；Run 终结提交与本进程槽位释放、超 16 积压与租约到期唤醒；取消回滚不误中断、退出不误杀 `server-owned`；小连接预算并发竞争无接收锁环且 `/readyz` ≤ 1500ms（D7/D9）；`elapsed-cancel-followup.test.ts`、`pause-http.test.ts`、`tasks-cancel.test.ts`                                                                                                                                  |
| **P1-C** | 阶段一（#309）             | 保留 API `node:http` 安全边界（规避 Bun 1.4 `100-continue`/`localAddress` 限制）+ Web 代理直通 `upstream.body` 去二次流拷贝                                                                                                                                                                                                                                             | 生产明文/TLS 监听器继续通过 `http-body.test.ts`、`http-server.test.ts`、`model-provider-local-proxy.test.ts`；>15s 静默 SSE 不断流；Web 代理通过 `account-proxy.test.ts`、`feishu-proxy.test.ts`、`conversation-run.test.ts` 及真实浏览器登录/退出/SSE 断连取消验收                                                                                                                                                 |
| **P2-A** | 阶段二（#314）             | 删除 R2-B（`apps/embedding`、`agent/routing`、`runtime-routing.ts`、`scripts/routing`、`contracts/routing.ts` 及钩子），迁移共享编码器/伪造答案/非路由升级测试并兼容旧本地 `config.json`                                                                                                                                                                                | `bun run verify`、`platform-encoder.test.ts`、`local-upgrade-database.test.ts` 与 R3 记忆矩阵全绿；`business` 与历史 `harness_routing_*` 只读/恢复不回归；`infra/migrations/` 零修改                                                                                                                                                                                                                                |
| **P2-B** | 阶段二（#314）             | 内联 `scheduler-core`/`notifier-core`（保留 D1 纯度门禁并同步 `ci/gates.json` 与 `Dockerfile`）+ 4 个共享包增 `"bun"` 源码导出与开发态 MCP 源码入口，取消 `dev`/`test:unit`/`test:scheduler` 前置 `build:api`                                                                                                                                                           | `depcruise`、`scripts/test/boundaries.test.ts`（D1）与 `verify.test.ts` 全绿；干净目录 `bun run test:unit` 与源码态 MCP 读取无需 `dist/`；`typecheck`/`build`/`test:integration`/Web `@along/api/client-type` 继续保持真实构建                                                                                                                                                                                      |
| **P3-A** | 阶段三（#319）             | 合并 `agent/execution/attempt/*` 与 `agent/harness/*` 为 `agent/runtime/*`，删除进程间传输帧外壳、`session.handleRequest` 与 `rawFrames` 旁路并保留持久快照与历史协议读取                                                                                                                                                                                               | D8 正式消费者合同全绿；`pause-http.test.ts`、`r3-compact-http.test.ts`、`compact-runtime.test.ts`、7 份迁移后的会话集成测试与既有等待点恢复通过                                                                                                                                                                                                                                                                     |
| **P3-B** | 阶段三（#323，已归档）     | 统一 Web 全入口至 `delegation/1`（提醒按 `create_reminder` 判权、资料改用 `workspace_ids` 并前置拦截附件、删死代码 `selectedWorkspace`），拆解 `admit-message.ts` 和 `invocations.ts` 并收紧最小权限接续校验，保留 `db/legacy-history.ts` 与后端/D8 兼容                                                                                                                | `openspec validate --strict`、Web 单测、`depcruise` / D1 与全量 CI（含 D8 44/44 与 PG16 最小权限接续负例）通过；Web 零发出 `business`/非委托请求且历史只读保护不回归                                                                                                                                                                                                                                                |
| **L1-A** | 阶段三清退（#327，已归档） | 下线 `execution: 'business'`、非委托用户 `harness`、`propose_task`/`request_cancel_task`、单数 `workspace_id`/`workspaceGrant`、snapshot v1 引导与遗留 Web 提醒内联兼容；收口 `start-idle-compact` 控制 Run、统一普通消息入站冻结 R3 上下文并解耦 `auto_compact` 资格（`event-followup` 留至 L1-B），迁移 D8（含 `gates` 合同）与全部 3 份容器冒烟至统一 `delegation/1` | `bun run verify`、全量 CI、3 份容器冒烟与迁移后 D8 三项核心保证全绿；`business`/单数 `workspace_id` 返回 `400`；无 driver `request-bound` 不触发 `auto_compact`；扩展零隐式工作区、受限 `list_tasks`、`start-idle-compact`、安全内核 5 条与 `/api/v1/approvals/*` 保持不变；生产 `src/` 净 **−1,332** 行、全仓净 **−2,511** 行                                                                                      |
| **L1-B** | 阶段三清退（#327，已归档） | 升级 `event-followup.ts` 至持久化独立单消息 `r3_context_freezes` 的 `compact-memory/1`，下线 `harness/v6`/`v7`、`snapshot 1/2/3`、`pause/1`/`pause-memory/1`、旧 63+1 窗口与 `SSE v1`，统一至 `harness/v8` + `v4` + `SSE v2` 并按 `stream_protocol_version = 'v2'` 过滤历史查询、保留升级显式停止与退役等待点操作资格投影                                               | `bun run verify`、全量 CI 与 D8 全绿；旧协议恢复返回 `409`（跨 owner 保持 `404`）且 `stopReleaseWaiting` / 可写拒绝原子写入内部退役终态不伪造 `v2`；纯 `v2` 完整读回、纯 `v1` 与 `v1/v2` 混合分页无 500；`event-followup` 覆盖已摘要原消息/后续消息/暂停恢复/手动压缩拒绝；生产 `src/` 净 **−202** 行（含 Schema **−343** 行），两批累计生产 `src/` 净 **−1,534** 行（含 Schema **−1,675** 行）、全仓净 **−895** 行 |
| **P4-A** | 阶段四                     | 拆分 `use-conversation-task.ts` 与 `task-views.tsx`，加 `rAF` delta 合并与消息项 `memo`                                                                                                                                                                                                                                                                                 | Web 单测与浏览器交互测试全绿；流式输出历史消息零重复渲染                                                                                                                                                                                                                                                                                                                                                            |
| **P4-B** | 阶段四                     | （待独立安全合同获批）本地提醒调度演进提案与实现                                                                                                                                                                                                                                                                                                                        | 先独立安全合同评审，守住 D3/D4/D5/D9 与 `fired` 状态及独立接收/回执裁决                                                                                                                                                                                                                                                                                                                                             |
| **P4-C** | 阶段四                     | 收敛 `scripts/local/baselines/`、移出 vendored `.tgz`、清理废弃测试与文档索引                                                                                                                                                                                                                                                                                           | 全仓 `bun run verify` 通过；CI 耗时与仓库体积可测下降                                                                                                                                                                                                                                                                                                                                                               |

---

## 5. 关键取舍与延后项（Deferred）

- **不引入 Redis**：当前与可预见规模下，PostgreSQL 唯一持久游标 + 进程内轻量唤醒 + 事务内 `LISTEN/NOTIFY` 已满足低延迟与多进程控制同步；**重开触发门槛**：当需要跨多台无粘性 API 节点共享高频增量推送或 PG 连接数成为瓶颈时，再单独评估外部消息中间件。
- **不强拆 `motion`**：保留现有引导弹窗 `AnimatePresence` 退场体验；`LazyMotion` 瘦身与移除 `settings-panel.tsx` 私有 Next.js API 依赖按需单列。
- **不重写历史迁移文件**：遵守仓库红线，已合并的 `infra/migrations/*.sql` 保持只读。

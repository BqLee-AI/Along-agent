## ADDED Requirements

### Requirement: 批次边界执行资格与提交后事务中断

进行中 Run 的模型流读取循环 SHALL 区分原始模型分片接收与有界输出批次持久化接受，将高频数据库资格检查从每个原始分片收敛到有界输出批次提交边界、工具预约/调用边界、暂停点与终态提交边界，在批次累积期间由进程内 `AbortController` 提供实时取消中断；PG session 独占与最新 attempt 资格校验 SHALL 保持不变，控制信号不得替代持久化执行权证明。Run 取消与账户停用 SHALL 严格遵守提交后中断顺序：① 在业务事务内写入持久取消/停用事实并调用 PostgreSQL `pg_notify`；② **仅在事务成功提交后**触发本地 `AbortController`；③ 远端监听者收到提交后的通知后复核持久化状态再执行中断；④ 事务回滚不得触发本次操作对应的任何本地或远端中断。控制 `LISTEN` 连接断开期间维持 2–5 秒有界兜底核对并在重连后立即核对一次；孤儿 Run 扫描周期调整为 5 秒以保持既有 6–8 秒故障恢复窗口。普通退出登录仅撤销会话访问，SHALL 不得误杀已冻结为 `server-owned` 的执行。见 `docs/design/09-agent-runtime-and-checkpoint.md` §2、§4 与 `docs/design/20-goal-scoped-delegation.md` §8。

#### Scenario: 取消事务提交后中断模型、回滚不误杀且通知丢失仍收敛（控制通道与唤醒专项）

- **WHEN** 分别发生：① 取消事务在模型流式推理期间成功提交（同进程或跨进程）；② 取消事务在提交前发生数据库错误并回滚；③ 控制 `LISTEN` 连接断开导致取消通知不可达
- **THEN** 成功提交后立即经本地 `AbortController` 或提交后 `pg_notify` 中断模型请求；事务回滚时在途模型请求不被误中断且 Run 保持有效运行资格；通知丢失时有界兜底核对与批次/工具边界资格校验仍阻止迟到提交并收敛为唯一 `cancelled` 终态；退出登录不误杀 `server-owned` Run

#### Scenario: 宿主崩溃后在既有窗口内完成孤儿收尾（控制通道与唤醒专项）

- **WHEN** 持有 `server-owned` 独占连接的执行宿主异常崩溃或连接中断
- **THEN** 5 秒周期的孤儿扫描在既有 6–8 秒验收窗口内发现失权 Run，复验后仅终结为中断失败，不自动重放工具效果，不永久假报 `running`

### Requirement: 分源事件唤醒调度与受控连接隔离

后台 `followups` 与 `bot-openings` 调度 SHALL 采用分源事件唤醒与动态休眠机制（兜底间隔 10–15 秒），消除 500ms/1s 空载固定轮询，并明确区分三类唤醒路径：① 数据库状态变化（新待办入队、同会话前序 Run 终结、待核对结果写入）在对应业务事务内调用 `pg_notify` 并在提交后唤醒本进程；② 本进程 `RunDriver` 执行容量槽位在实际释放（含获取所有权失败与 `finally` 释放连接）后直接唤醒本地调度器，不依赖数据库写入；③ 时间到期（最近 `due_at` / 有效截止时间）、Bot 开场租约到期与单批上限（16）积压续批由本地计时或调度循环直接推进。单进程数据库连接管理 SHALL 控制总连接预算，同时保留按死锁与超时边界必需的容量隔离：长时间独占 PG session 的 `ownership` 维持独立有界上限；通知独立接收端保留专用可用连接，遵守 `v0-safety-contract` 禁止外层持 task 锁时因连接池饱和形成接收锁环；`/readyz` 实施覆盖获取连接、建连与查询的 1500ms 总截止时间并继续返回类型化结果（D1/D7）。见 `docs/design/08-scheduler-and-delivery.md` §1、§7–§8 与 `docs/design/09-agent-runtime-and-checkpoint.md` §1。

#### Scenario: 空载降频与三类事件源及时推进积压工作（控制通道与唤醒专项）

- **WHEN** 系统在相同配置下空载运行 60 秒后，先后发生：① 同会话前序 Run 终结事务提交，随后本进程 `RunDriver` 在 `finally` 中实际释放执行容量槽位；② 同时到期任务数超过单批上限 16；③ 某 Bot 开场租约到期
- **THEN** 空载期间后台数据库 QPS 较基线下降 ≥ 90%；Run 终结提交与本地槽位实际释放、超批积压续批及租约到期均及时触发唤醒推进，不出现“终结通知早于槽位释放导致错睡 10–15 秒”或遗漏积压过窗

#### Scenario: 高并发小预算下的连接隔离与就绪探针有界返回（连接容量隔离专项 / D7）

- **WHEN** 连接预算受限且多个 `server-owned` Run 正在运行，同时发生并发取消、Worker 持 task 锁触发本地通知独立接收以及外部请求 `/readyz`
- **THEN** 通知接收端不因主池饱和发生接收锁环，`/readyz` 在 1500ms 总截止时间内返回准确 `200` 或类型化 `503`（`TZDB_UNAVAILABLE` / `NOT_READY`），不出现无界排队

### Requirement: HTTP 监听器安全边界与 Web 代理等价直通

API 服务 SHALL 继续保持 Elysia 业务控制器、`@elysia/eden` 类型契约以及现行 `node:http` / `node:https` 生产监听器（因 Bun 1.4 的 `Bun.serve` 在底层 parser 阶段自动回复 `100 Continue` 且不暴露单连接 `localAddress`，无法等价守住 `checkContinue` 鉴权门禁与通配绑定下的双端 loopback 判定），确保：① 保持身份与 CSRF 门禁先于 128 KiB 原始 JSON 累计上限，超限返回统一 JSON envelope 的 `413 PAYLOAD_TOO_LARGE` 与一致 `request_id` 并及时关闭连接，同时保持明文、TLS、`Expect: 100-continue` 鉴权前不放行、声明长度、无长度分块、持续上传与中途断开合同；② 保留 `modelConnection()` 对真实远端与本地双端 loopback 地址、TLS 状态及服务端代理令牌的联合校验；③ 长静默 SSE 连接不因默认空闲超时断流。Web 端同源代理（`apps/web/src/app/api/[...path]/route.ts`）SHALL 消除手工 `ReadableStream` 二次流拷贝与冗余 `AbortController` 包装，直接透传上游响应体与请求中断信号，同时逐条保留真实 `Origin`、防浏览器伪造代理头、多 `Set-Cookie` 透传、`no-store`、OAuth 回调 `no-referrer` 与受限 `303` 跳转、SSE 断连取消传播（含响应头到达前后与读取器取消）以及精确路由的服务端令牌注入边界。见 `docs/design/10-api-and-stream-design.md` §1、§1.1。

#### Scenario: 生产监听器保持 128 KiB 优先级、TLS、100-continue 门禁与双端 loopback（HTTP 边界专项 / D7/D8）

- **WHEN** 客户端直接经生产明文与 TLS 监听器发送未认证大请求、CSRF 失败大请求、带 `Expect: 100-continue` 的未认证或已认证上传、恰好 128 KiB 与超 1 字节的声明/分块 JSON、持续上传中途断开以及非 loopback 伪造协议头的模型写入
- **THEN** 认证/CSRF 拒绝优先于 413 触发且对未认证请求不提前放行 `100-continue`，超限返回统一 JSON envelope 的 `413 PAYLOAD_TOO_LARGE` 且 `request_id` 一致并及时关连，128 KiB 合法请求正常解析并保留 keep-alive，非 loopback 模型写入仅在合法服务端代理令牌或 TLS 下放行

#### Scenario: 长静默 SSE 不断流且 Web 代理直通并守住身份、OAuth 与断连取消边界（代理边界专项 / D8）

- **WHEN** 模型思考或工具调用静默超过 15 秒无新字节产出后恢复吐字，且用户经 Web 同源代理完成登录多 Cookie 下发、OAuth 回调跳转、本地模型/连接器凭据写入，或在 SSE 流响应头到达前后及读取期间由浏览器/请求中断或读取器取消断开连接
- **THEN** SSE 在 15 秒静默后保持连通并完整收到后续输出；Web 代理直接透传上游 `Response.body` 不做手工 `ReadableStream` 二次拷贝；登录/退出多 `Set-Cookie`、`no-store`、OAuth `no-referrer` 与受限 `303` 跳转、精确路由代理令牌注入以及各类断连取消传播关闭上游连接全部等价通过

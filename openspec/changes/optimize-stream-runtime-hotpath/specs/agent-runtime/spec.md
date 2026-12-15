## ADDED Requirements

### Requirement: 批次边界执行资格与事务内控制中断

进行中 Run 的模型流读取循环 SHALL 将高频数据库资格检查从每个原始模型分片收敛到有界输出批次提交边界、工具预约/调用边界、暂停点与终态提交边界，在批次累积期间由进程内 `AbortController` 提供实时取消中断；PG session 独占与最新 attempt 资格校验 SHALL 保持不变，控制信号不得替代持久化执行权证明。Run 取消与账户停用事务 SHALL 在业务事务内调用 PostgreSQL `pg_notify`，由 PostgreSQL 保证仅在事务提交后投递给同实例或其他实例以立即中断在途模型请求；控制 `LISTEN` 连接断开期间维持有界兜底核对（2–5 秒）并在重连后立即核对一次；孤儿 Run 扫描周期调整为 5 秒以保持既有故障恢复窗口。普通退出登录仅撤销会话访问，SHALL 不得误杀已冻结为 `server-owned` 的执行。见 `docs/design/09-agent-runtime-and-checkpoint.md` §4 与 `docs/design/20-goal-scoped-delegation.md` §8。

#### Scenario: 取消事务内通知立即中断在途模型且通知丢失仍可收敛（控制通道与唤醒专项）

- **WHEN** 用户在模型流式输出或工具等待期间提交 Run 取消（同进程或跨进程），或模拟 `LISTEN` 连接断开导致控制通知不可达
- **THEN** 正常路径下事务提交后立即经 `AbortController` / `pg_notify` 中断模型 HTTP 请求并拒绝后续工具动作；通知丢失时有界兜底核对与批次/工具边界资格校验仍阻止迟到提交并收敛为唯一 `cancelled` 终态；退出登录不误杀 `server-owned` Run

#### Scenario: 宿主崩溃后在既有窗口内完成孤儿收尾（控制通道与唤醒专项）

- **WHEN** 持有 `server-owned` 独占连接的执行宿主异常崩溃或连接中断
- **THEN** 5 秒周期的孤儿扫描在既有 6–8 秒验收窗口内发现失权 Run，复验后仅终结为中断失败，不自动重放工具效果，不永久假报 `running`

### Requirement: 覆盖全推进事件的唤醒调度与受控连接隔离

后台 `followups` 与 `bot-openings` 调度 SHALL 采用事件唤醒与动态休眠机制（兜底间隔 10–15 秒），消除 500ms/1s 空载固定轮询；唤醒依据与事件源 SHALL 覆盖新待办入队、最近到期时刻、有效截止时间、同会话前序 Run 终结解除占用、执行容量槽位释放、单批处理达上限后的积压项、待核对结果到达以及 Bot 开场租约到期，且新任务与状态释放均在事务内发 `pg_notify`。单进程数据库连接管理 SHALL 控制总连接预算，同时保留按死锁与超时边界必需的容量隔离：长时间独占 PG session 的 `ownership` 维持独立有界上限；通知独立接收端保留专用可用连接，遵守 `v0-safety-contract` 禁止外层持 task 锁时因连接池饱和形成接收锁环；`/readyz` 实施覆盖获取连接、建连与查询的 1500ms 总截止时间并继续返回类型化结果（D1/D7）。见 `docs/design/08-scheduler-and-delivery.md` §1、§7–§8。

#### Scenario: 空载降频与已到期积压任务及时推进（控制通道与唤醒专项）

- **WHEN** 系统在相同配置下空载运行 60 秒后，先后发生：① 同会话前序 Run 占用了某条已到期 `followup`，随后前序 Run 终结；② 同时到期任务数超过单批上限 16；③ 某 Bot 开场租约到期
- **THEN** 空载期间后台数据库 QPS 较基线下降 ≥ 90%；前序 Run 终结、槽位释放、批次有剩余与租约到期均立即触发唤醒推进，不因缺少未来 `due_at` 而错睡导致过窗

#### Scenario: 高并发小预算下的连接隔离与就绪探针有界返回（连接容量隔离专项 / D7）

- **WHEN** 连接预算受限且多个 `server-owned` Run 正在运行，同时发生并发取消、Worker 持 task 锁触发本地通知独立接收以及外部请求 `/readyz`
- **THEN** 通知接收端不因主池饱和发生接收锁环，`/readyz` 在 1500ms 总截止时间内返回准确 `200` 或类型化 `503`（`TZDB_UNAVAILABLE` / `NOT_READY`），不出现无界排队

### Requirement: Elysia 原生 Bun HTTP 入口、长静默 SSE 与等价代理边界

API 服务在 Bun 运行时下 SHALL 直接将 Elysia 应用挂载于 Bun 原生 `Bun.serve` / `app.listen()`，移除外层 `node:http` 与 `http/transport/` 的手工 `IncomingMessage/ServerResponse` 转换壳，同时完整保留 Elysia 控制器与 `@elysia/eden` 类型推导。原生监听器 SHALL：① 对 SSE 连接禁用 Bun 默认 10 秒空闲超时（如请求级 `server.timeout(req, 0)`），保证模型长思考或工具等待期间不断流；② 保持身份与 CSRF 门禁先于 128 KiB 原始 JSON 累计上限，超限返回统一 JSON envelope 的 `413 PAYLOAD_TOO_LARGE` 与一致 `request_id` 并及时关闭连接，同时保持明文、TLS、`Expect: 100-continue`、声明长度、无长度分块、持续上传与中途断开等价；③ 保留 `modelConnection()` 对真实远端与本地 loopback 地址、TLS 状态及服务端代理令牌的联合校验。Web 端调整转发拓扑时 SHALL 逐条保留真实 `Origin`、防浏览器伪造代理头、多 `Set-Cookie` 透传、`no-store`、OAuth 回调 `no-referrer` 与受限 `303` 跳转、SSE 断连取消传播以及精确路由的服务端令牌注入边界。见 `docs/design/10-api-and-stream-design.md` §1、§1.1。

#### Scenario: 生产监听器下 128 KiB 优先级、TLS 与 100-continue 等价（原生 HTTP 专项 / D7/D8）

- **WHEN** 客户端直接经生产 `Bun.serve` 明文与 TLS 监听器发送未认证大请求、CSRF 失败大请求、带 `Expect: 100-continue` 的未认证或超限上传、恰好 128 KiB 与超 1 字节的声明/分块 JSON、以及持续上传中途断开
- **THEN** 认证/CSRF 拒绝优先于 413 触发且不提前放行 `100-continue`，超限返回统一 JSON envelope 的 `413 PAYLOAD_TOO_LARGE` 且 `request_id` 一致并及时关连，128 KiB 合法请求正常解析并保留 keep-alive

#### Scenario: 长静默 SSE 不断流且 Web 转发守住身份与 OAuth 边界（原生 HTTP 专项 / D8）

- **WHEN** 模型思考或工具调用静默超过 15 秒无新字节产出后恢复吐字，且用户经 Web 转发路径完成登录多 Cookie 下发、OAuth 回调跳转、本地模型/连接器凭据写入及浏览器主动断开 SSE
- **THEN** SSE 在 15 秒静默后保持连通并完整收到后续输出，不触发 Bun 默认 10 秒超时断连；登录/退出多 `Set-Cookie`、`no-store`、OAuth `no-referrer` 与受限跳转、本地双端 loopback/代理令牌隔离以及 SSE 断连取消传播全部等价通过

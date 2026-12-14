## ADDED Requirements

### Requirement: 事件唤醒后台调度与单连接池收敛

后台周期任务（`followups`、`bot-openings` 及同类定时扫表）SHALL 采用事件唤醒与按最近到期时刻动态休眠机制（新任务提交后经进程内信号与 PG `LISTEN/NOTIFY` 立即唤醒，无待办时以最长 30–60 秒保底周期休眠），消除 500ms/1s 级空载固定轮询。进行中 Run 的显式取消与账户停用中断 SHALL 通过进程内 `AbortController` 与 PG `LISTEN/NOTIFY` 立即触发，取代每秒一次的数据库事务探活；孤儿 Run 兜底扫描降频至 30 秒。单进程内的数据库连接池 SHALL 收敛为单一主连接池（`/readyz` 以单语句超时隔离，不再常驻独立探针或接收连接池）与至多一条轻量控制 `LISTEN` 连接。见 `docs/design/09-agent-runtime-and-checkpoint.md` §4 与 `docs/design/08-scheduler-and-delivery.md` §1。

#### Scenario: 空载后台显著降低数据库轮询且新任务即时唤醒（D8/A3）

- **WHEN** 系统处于无流量空载状态持续 60 秒，随后写入一条新的到期 `followup` 或新 Bot 开场任务
- **THEN** 空载期间后台数据库查询频率较固定高频轮询显著下降（≥ 90%），且新任务写入提交后立即被事件唤醒处理，无需等待保底周期

#### Scenario: 取消提交后即时中断模型请求且取消优先（D8/D9）

- **WHEN** 用户在模型流式推理或工具等待期间提交 Run 取消（同进程或跨进程）
- **THEN** 取消事务提交后立即通过内存 `AbortController` 或 PG `NOTIFY` 中断在途模型 HTTP 请求，不依赖每秒事务轮询；已提交取消的 Run 拒绝后续工具动作并保持唯一 `cancelled` 终态，取消后触发数仍为 0

#### Scenario: 单主连接池下的就绪探针隔离（D1/D7）

- **WHEN** 主连接池承载正常业务请求，同时外部调用 `/readyz` 或数据库出现连接超时
- **THEN** `/readyz` 使用独立语句超时（1500ms）返回准确的 `200` 或类型化 `503`（`TZDB_UNAVAILABLE` / `NOT_READY`），不再因常驻多个独立连接池造成连接数膨胀

### Requirement: Elysia 原生 Bun HTTP 入口与流式直通边界

API 服务在 Bun 运行时下 SHALL 直接将 Elysia 应用挂载于 Bun 原生 `Bun.serve` / `app.listen()`，移除外层 `node:http` 与 `http/transport/` 的手工 `IncomingMessage/ServerResponse` 转换壳，同时完整保留 Elysia 控制器、前端 `@elysia/eden` 类型推导、TLS、128 KiB 原始 JSON 请求体上限（超限返回 `413 PAYLOAD_TOO_LARGE` 并及时关闭连接）与可信连接识别合同。Web 端除必须由服务端注入 `ALONG_LOCAL_MODEL_PROXY_TOKEN` 的本地配置写路由外，常规 API 与 SSE 请求 SHALL 去除 Next Route Handler 的 Node `ReadableStream` 二次中转。见 `docs/design/10-api-and-stream-design.md` §1、§1.1。

#### Scenario: 128 KiB 请求体边界与提前拒收在原生 Bun.serve 下等价成立（D7/D8）

- **WHEN** 客户端经真实明文或 TLS 连接发送恰好 128 KiB 与超出 1 字节的 JSON 请求，或在未认证状态下持续上传大体积请求体
- **THEN** 128 KiB 请求正常解析，超限请求返回 `413 PAYLOAD_TOO_LARGE` 且顶层与响应头 `request_id` 一致并及时关闭未完成连接，认证/CSRF 门禁仍先于业务体解析

#### Scenario: 常规 SSE 经直通通道转发并保持断连取消与本地代理隔离（D8）

- **WHEN** 浏览器发起常规对话 SSE 与本地模型设置写请求
- **THEN** 常规对话 SSE 不经 Next Route Handler 二次流拷贝且客户端断连仍可准确传递取消信号；本地模型/连接器配置写请求仍仅由服务端注入本地代理令牌且绝不暴露给浏览器

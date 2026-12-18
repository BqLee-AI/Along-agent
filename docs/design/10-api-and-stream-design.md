# 10. API 与流设计

HTTP 与 SSE 由 Bun/TypeScript 宿主提供，业务行为以 OpenSpec 主规范为准；[API 领域索引](../api/README.md) 对应实际控制器，字段级合同归共享 schema 与控制器。本篇集中解释公共协议与传输不变量。

## 1. 通用约定

- 业务 Base Path 为 `/api/v1`，`/healthz`、`/readyz` 例外。普通 JSON 使用 `{code,data,msg,error,request_id}`；错误对象 `{code,message,request_id,details?}`。`code` 为 numeric，`error.code` 为符号名；探针、SSE、OAuth 跳转和授权附件下载不是普通 JSON envelope。
- 签名会话写入须有 session-bound `X-CSRF-Token`；账户等窄入口还校验 Origin。精确匿名入口、配对扩展 Bearer 令牌的白名单以及受控本机开发身份见 [API §3](../api/README.md#3-鉴权与-csrf)。资源归属由服务端确认，不靠客户端声明 owner。
- 各动作使用自己的幂等约定；消息可用头部 `Idempotency-Key` 或 body 键，任务取消、提醒批准、文档批准与批准恢复认 body 键。revise 认必填 `idempotency_key`，`(owner,revise,key)` 预约与结果持久保留，不按 24 小时清理。request_id 用于关联本次调用；消息入口兼容无显式键时使用该请求标识作键，客户端稳定重试仍须持有明确幂等键。
- 状态修改通过各资源窄动作或明确写路由；字段、权限、版本和错误语义以控制器为准，而非从动词猜测。HTTP 版本与 SSE 协议版本独立。

API 生产监听保留 `node:http` / `node:https` 和 [HTTP transport](../../apps/api/src/http/transport/) 桥接，以取得真实连接对端与本地地址、控制 `Expect: 100-continue` 准入、未完成上传与长静默 SSE。Elysia 在真实方法和 URL 上匹配路由，按准入结果读取 body 并输出 JSON 或 SSE；业务用例不依赖框架 Context。网络背压等待发生在授权事务之外；已建立流不能再改成 JSON。server-owned Run 的执行所有权独立于订阅。

[Web 同源代理](../../apps/web/src/app/api/[...path]/route.ts) 直接透传响应体和请求中断信号，保留真实 Origin、防止浏览器伪造代理头、多 Set-Cookie、no-store、OAuth 回调 no-referrer 和受限 303 跳转；只对明确路由注入服务端本地代理令牌。安全连接检查依托 TLS、可信双端 loopback 或受控代理，不相信客户端自报的连接属性。

### 1.1 JSON 请求体边界

- HTTP 入口先验 actor 及适用 CSRF，再收集业务 body，并由原业务用例完成 owner 与状态授权。未知路径不解析业务 JSON 或无界 drain 上传。
- 原始累计上限 **128 KiB（131072 字节）**，按 UTF-8 字节而非字符计数，包含语法、转义及全部字段；等于上限可解析。Content-Length 超限可提前拒绝，但无长度/chunked 仍逐块累计。越界块不存入收集数组，不进入 concat/JSON.parse，并释放已收集块。业务 schema 的独立长度约束仍有效。
- 超限返回 HTTP 413、顶层 `code:413`、`error.code:PAYLOAD_TOO_LARGE`；空/畸形 JSON 返回 400/`VALIDATION_ERROR`。请求标识一致；SSE 头只在准入后建立。认证、CSRF 拒绝优先于对业务 body 的大小判断。
- 提前拒绝和超限时，若上传未消费完，发送带明确长度的有限 JSON 错误响应、声明 `Connection: close` 并关闭连接，不等待 end 或主动无界读取。允许网络栈已缓冲数据以及触发超限的整个最后 chunk；不承诺绝对零读取。中断/流错误清理监听器，不解析部分 JSON 或调用业务；完整合法请求保持连接复用。
- 未完成上传的错误响应有 250ms 有限收尾窗口，不保证断网或长期不读取响应时收到完整内容。真实明文/TLS 连接、慢速与持续上传是该合同的验收边界，不能用应用内部请求替代 socket 行为证据。

## 2. HTTP 入口

[实际挂载表](../api/README.md#1-入口与领域索引) 按控制器组织，不维护固定端点数量。核心资源为本人会话、Run、提醒及文档批准、任务与事件账；Bot、技能、连接器、常事、记忆、行迹等有独立领域入口。恢复历史、分页、展开详情和刷新使用 GET，不隐式执行写操作。

## 3. 写操作与安全内核

- `POST /conversations/messages` 必须指定本人 Bot 下的 `conversation_id`，统一接纳 `harness` + `delegation/1`，可提交工作区子集 `workspace_ids`；拒绝已退役 business 与单数工作区字段。时区提示取 `confirmed_timezone_id ?? confirmed_timezone`，省略时在接纳事务读取当前本人偏好；时间锚由服务器冻结，不接受客户端 UTC 计算代替纯归一。详见 [消息 API](../api/conversations/conversations_routes.md) 与 [时间归一](05-time-core.md)。
- 独立提醒 confirm 请求 `{presentation_hash,seen_content,idempotency_key}`；路径指定 approval，缺字段 400、所见与冻结不符 409，不建任务。批准消费与创建 task/事件/outbox 或调用公共取消用例同事务。委托的直接提醒用同一安全内核，不虚构批准记录。
- `cancel_pending` 提交即撤回后续触发资格；只有真实撤销回执才能进入 `cancelled`。超 15 分钟标 missed 不补发，取消后触发数为零是一级指标。对外只陈述已记录事实，不承诺必达。
- 文档批准仅授权冻结预览，不直接写文件；原 Run 显式恢复后执行。已知写入效果与独立回读证据分开，未知不得重做。详见 [批准 API](../api/approvals/approvals_routes.md)。

## 4. SSE 设计

消息、显式继续/恢复和 Run 事件订阅使用 `text/event-stream`。每个 `data:` 帧包含 `{protocol_version,seq,type,payload,request_id}`；现役单一 `v2`，历史 v1 事件保留但从现役事件查询中过滤。七种事件由 [stream-protocol](../../packages/stream-protocol) 定义；`thread.started` 标识原 Run，`message.delta` 传真实模型增量，终结为 completed/failed/cancelled（三者互斥）。正常批准等待可结束当前流而不发完成。委托的 `goal_result` 区别于执行终态，工具失败或 Run done 不等于目标完成。

唯一持久游标是事件 `event_seq`（有间隙合法）。`X-Conversation-Id`、`X-Run-Id` 可定位首次接纳及重放对应资源；POST 同键同意图仅重放已存前缀，不重复启动；`GET /conversations/{id}?after_seq=` 补读，`GET /conversations/{cid}/runs/{rid}/events?after_seq=` 补读并跟随已存事件，订阅不是可靠投递或执行恢复协议。

活跃 Run 的 `message.delta` 有界聚合落盘 `run_checkpoints`，单帧最多 4000 UTF-16 code units 且不拆代理对。进程内事件信号与事务内 `pg_notify` 唤醒在线订阅者。订阅先注册句柄，再追平持久游标，最后等唤醒，避免初次查询与等待之间丢失通知；通知只传轻量信号，不提前复制私有内容。慢消费者使用拉取背压（highWaterMark:0），断开注销订阅句柄，后续通过持久游标恢复，不阻塞 Run。

待交付事件在单次授权事务内按有界批次复验当前主体、会话（含自然到期）、扩展令牌与私有来源，随后同步交接给流；不能在持授权事务时等待网络背压。停用账户、撤销会话或吊销令牌的事务用 `pg_notify` 加速断流，不替代实际交付时的串行资格检查；未交付私有后缀不能借先前交付前缀获得授权。已交付字节不可撤回。

server-owned 断连只停止订阅，已接纳执行仍在原预算与超时内继续；保留 request-bound 的实际冻结生命周期和断连取消语义。显式取消先持久撤销执行资格再中断运行，已接受效果不回滚。完整状态与读写边界见 [运行时](09-agent-runtime-and-checkpoint.md)、[对话 API](../api/conversations/conversations_routes.md)。

已建立流 HTTP 200 不变，失败事件 `payload.error={code,message,http_status,details?}`。既有时间错误的 typed 失败不改写为成功澄清；新委托以实际工具接受结果与结构化 GoalResult 表达缺口，不把解释文字当作回执。时间歧义两候选和 first/second 显式新键重提议见 [design/05 §9](05-time-core.md)。新归一所需规则不可用时拒绝该动作；已存冻结、重放及规则无关动作不受全局归一门阻断。流中错误不写 JSON 到 SSE、不重复终结。旧批准修改的 typed 时间错误仍在普通 JSON 层返回。

## 5. 实时传输范围

现行实时接口只通过 SSE 与 REST 读取恢复，不依赖 WebSocket。显式写动作独立走 HTTP。

## 6. 错误码

冻结业务目录来自 [contracts/errors.ts](../../packages/contracts/src/errors.ts)，普通 HTTP 失败由 [Common HTTP errors](../../apps/api/src/http/errors.ts) 生成。`40xxxx` 是目录 numeric，`error.code` 是符号名；SSE 用符号名和独立 `http_status`。普通结构、认证与传输错误沿用 HTTP numeric，如 `400/VALIDATION_ERROR`、`403/FORBIDDEN`（CSRF 在 details.reason）、`413/PAYLOAD_TOO_LARGE`，不占业务编号。

| 目录编号 / 符号名               | HTTP | 含义                                                  |
| ------------------------------- | ---- | ----------------------------------------------------- |
| 400001 / PRESENTATION_MISMATCH  | 409  | 所见与冻结不符                                        |
| 400002 / APPROVAL_EXPIRED       | 410  | 提醒批准过期或目标已过                                |
| 400003 / APPROVAL_SUPERSEDED    | 409  | 已被替代                                              |
| 400004 / NONEXISTENT_LOCAL_TIME | 422  | 本地不存在时刻                                        |
| 400005 / AMBIGUOUS_LOCAL_TIME   | 422  | 重复时刻未选 fold（带两候选）                         |
| 400006 / TZDB_UNAVAILABLE       | 503  | 所需实际规则不支持或不可用                            |
| 400007 / UNKNOWN_TIMEZONE       | 422  | 未知或不支持时区                                      |
| 400008 / BUDGET_EXCEEDED        | 429  | 运行预算超限                                          |
| 400009 / IDEMPOTENT_REPLAY      | 200  | 保留目录编号；现有成功重放通常返回 code 0 和原结果    |
| 400010 / STATE_CONFLICT         | 409  | 非法状态或冲突                                        |
| 400011 / NOT_READY              | 503  | 保留目录编号；通用 HTTP helper 当前也使用 numeric 503 |

领域符号码与实际 HTTP 分类见 [API §5](../api/README.md#5-错误码总表)。`/readyz` 与 `/healthz` 不使用 envelope。成功 `{"status":"ok"}`；缺实际规则、alias 或版本匹配时返回 503 `{"status":"not_ready","reason":"TZDB_UNAVAILABLE"}`，只有 DB 探测失败时 reason 为 `NOT_READY`，可带既有 details。不使用组合原因或降级，不以任意非空标签冒充规则可用（实际 `fixture-v1`）。单个用户请求越出健康规则覆盖范围不改变全局 readiness；旧冻结读取、确认、取消和执行不套新归一门。见 [API §6](../api/README.md#6-探针)、[design/05 §5.3](05-time-core.md)。

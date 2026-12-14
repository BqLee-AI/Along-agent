## ADDED Requirements

### Requirement: 实时流式增量推送与里程碑落盘

服务端 SHALL 经进程内实时事件总线向已授权 SSE 订阅者直接推送进行中 Run 的 `message.delta`，不再为每个增量分片开启数据库事务或写入 `run_checkpoints`；结构性里程碑（`thread.started`、工具调用与审批挂起、完整聚合回答以及唯一终态事件 `thread.completed`/`thread.failed`/`thread.cancelled`）SHALL 仍按原事务边界原子落盘，保证历史回看、只读恢复与只追加语义不变。客户端携带 `after_seq` 重连进行中 Run 时，服务端 SHALL 先补齐已落盘里程碑事件，再衔接内存中未落盘的聚合文本增量继续实时推送，且不重复拼入最终聚合消息。见 `docs/design/09-agent-runtime-and-checkpoint.md` §8 与 `docs/design/10-api-and-stream-design.md` §4。

#### Scenario: 多分片流式回答避免逐字写库且保持历史完整（D6/D8）

- **WHEN** 一个 Run 在线输出 200 个 `message.delta` 分片并正常完成，随后用户刷新页面以只读模式打开同一会话与 Run
- **THEN** 客户端在线实时收到全部增量（不经 500ms 轮询等待），该 Run 期间 `run_checkpoints` 的写入仅覆盖里程碑与最终聚合结果而非逐分片写入，且只读历史恢复得到的完整回复与在线输出逐字一致

#### Scenario: 进行中 Run 断线带 after_seq 重连衔接未落盘增量（D6/D8）

- **WHEN** 客户端在 Run 输出半程断开 SSE，随后携带最后收到的持久游标 `after_seq` 重新订阅该仍在运行中的 Run
- **THEN** 服务端先发送游标之后的已落盘里程碑事件，再衔接当前内存累积的未落盘增量并继续实时推送后续分片；Run 终结后最终持久化结果不出现重复文本或漏字

#### Scenario: 进程崩溃或重启后的恢复边界（D6/D8/D10）

- **WHEN** 持有内存增量的服务进程在 Run 终结前异常重启
- **THEN** 历史读取仅返回已落盘的真实里程碑与失败/取消终态，不伪造未提交的完成状态，也不改变已接受的工具调用事实

### Requirement: SSE 建连鉴权与撤权即时断流

服务端 SHALL 在建立 SSE 订阅时完成一次完整主体、会话与扩展 Token 资格校验，不再为每个推送事件开启独立的数据库行锁事务；涉及 `account_memory` 或 `feishu_docx` 的 Run SHALL 在首次产生用户可见私有输出前完成一次 Run 级披露资格校验并登记。账户停用、会话撤销或扩展 Token 吊销事务提交后，服务端 SHALL 立即通过进程内信号与 PostgreSQL `LISTEN/NOTIFY` 控制通道终止受影响的活跃 SSE 连接，阻断后续私有输出披露。见 `docs/design/09-agent-runtime-and-checkpoint.md` §8 与 `docs/design/10-api-and-stream-design.md` §4。

#### Scenario: 账户停用或会话撤销立即踢断活跃 SSE（D8/D9）

- **WHEN** 用户正在通过 SSE 接收进行中 Run 的实时流，此时管理员停用该账户或本人撤销当前会话/扩展 Token 并提交成功
- **THEN** 服务端通过进程内信号（或跨进程 PG `NOTIFY`）立即中断该活跃 SSE 连接，不再向客户端写出后续任何增量或终态私有内容；已写入底层网络缓冲的字节不虚称撤回

#### Scenario: 私有来源 Run 首次输出前校验披露资格且撤权不泄露（D8/D9）

- **WHEN** 携带 `account_memory` 或 `feishu_docx` 私有来源的 Run 准备产生可见输出时，对应连接权限已被撤销或来源不再有效
- **THEN** Run 级披露校验拦截该输出并停止继续向客户端泄露私有正文，且正常已授权 Run 不再为每个 `message.delta` 反复读写 `feishu_pending_disclosures`

#### Scenario: 跨进程撤权信号经 PG LISTEN/NOTIFY 生效（D8/D9）

- **WHEN** SSE 订阅位于实例 A，而账户停用或会话撤销在实例 B 提交
- **THEN** 实例 B 提交后发出的 PG `NOTIFY` 触发实例 A 立即断开对应用户的活跃 SSE 连接，不依赖高频数据库轮询

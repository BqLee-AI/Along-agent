# @along/stream-protocol

维护 Along-agent 任务账本的封闭事件词表，以及 API、Web 和浏览器扩展共享的 SSE 事件协议。当前线程流统一使用 `v2`，不再接收 `v1` 流事件。

## 代表性导出

- `EVENT_TYPES`、`EventType`：S0 冻结的七个账本事件，`created`、`scheduled`、`fired`、`missed`、`cancel_requested`、`cancelled`、`reconciliation_run`。
- `THREAD_EVENT_TYPES`、`ThreadEventType`：七个线程流事件，`thread.started`、`message.delta`、`card.proposed`、`approval_required`、`thread.completed`、`thread.failed`、`thread.cancelled`。
- `DELEGATION_THREAD_PROTOCOL_VERSION`：固定为 `v2`；`ThreadEventSchema` 与 `DelegationThreadEventSchema`：同一套严格 Zod 事件校验；`ThreadEvent`：对应联合类型。
- `AmbiguousTimeDetailsSchema`：重复本地时刻的有序候选结构，供时间澄清和批准界面使用。

## 使用方式

在工作区消费者中声明 `"@along/stream-protocol": "workspace:*"`，按包名导入，对 SSE 解出的 JSON 进行校验：

```ts
import { ThreadEventSchema } from '@along/stream-protocol';

function decodeEvent(rawEvent: string) {
  return ThreadEventSchema.parse(JSON.parse(rawEvent));
}
```

事件信封包含 `protocol_version`、正整数 `seq`、`type`、`payload` 和 `request_id`。对象拒绝未定义字段，序号用于流内排序与恢复（允许空隙，不推断缺失事件）。`thread.started` 携带 `delegation/1` 授权修订、执行生命周期及规则集版本；`request-bound` 与 `server-owned` 区分请求绑定与服务端持有执行。

`thread.completed`、`thread.failed`、`thread.cancelled` 的 payload 必须包含 `goal_result`（目标状态、逐项结果、收据引用、澄清及答复），可附带 `usage`。未知流版本会被拒绝；卡片 payload 自身的 `schema_version: 'v1'` 不代表 SSE v1。

## 职责边界

SSE 消费端只校验数据结构，不验证收据归属或领域效果，也不自行裁决聚合目标是否达成。生产者负责持久化、授权、效果核验和发布；客户端重连只读取运行事实，不自动重试执行。账本只追加等业务约束不由本包实现。

## 测试与定位

从仓库根目录执行（先安装工作区依赖）：

```bash
bun run --filter @along/stream-protocol test:unit
bun run --filter @along/stream-protocol test:contracts
bun run --filter @along/stream-protocol build
```

两项测试命令均运行 [包内测试](test/)，覆盖冻结词表、事件形状、时间错误、v2 委托及拒绝旧版本。Bun 直接消费源码，其他默认消费 `dist/`；[JSON Schema](thread-stream.schema.json) 随包分发。

字段细节见 [源码入口](src/index.ts) 与 [线程事件定义](src/thread-events.ts)。业务语义见 [任务账本](../../docs/design/07-task-events-ledger.md)、[API 与流设计](../../docs/design/10-api-and-stream-design.md)、[目标委托](../../docs/design/20-goal-scoped-delegation.md)。

# @along/contracts

Along-agent 的共享 TypeScript 数据契约。使用 Zod 定义 HTTP 请求与响应、会话数据、Agent 协议和能力输入输出的结构，由 API、Web 和浏览器扩展共同消费。

## 代表性导出

- `EnvelopeSchema`、`ErrorBodySchema`：HTTP 响应信封及错误结构；`ERROR_CODES`、`httpStatusForError`：业务错误码及状态码映射。
- `authSignInSchema`、`authAccountProfileSchema`：账户认证与个人资料契约。
- `ConversationListPageSchema`、`ConversationRunPageSchema`：会话历史分页；`RunViewSchema`：Run 状态视图。
- `HarnessToolSchema`、`HarnessModelInputSchema`、`HarnessToolResultSchema`：Agent 运行与工具交互；`RunModelSelectionSchema`：模型绑定。
- 浏览器扩展、审批、目标、工作区等其余领域的契约以统一的 [导出入口](src/index.ts) 为准。

## 使用方式

在仓库内消费者的 `package.json` 声明 `"@along/contracts": "workspace:*"`，通过包名导入，而不直接依赖内部文件路径。例如校验 HTTP 响应：

```ts
import { EnvelopeSchema } from '@along/contracts';

const result = EnvelopeSchema.safeParse({
  code: 0,
  msg: 'ok',
  data: {},
  error: null,
  request_id: 'example',
});
```

## 职责边界

这里负责数据形状与字段约束，不负责认证、授权、领域规则、数据库写入或执行效果核验。业务行为由 [API](../../apps/api/) 实现；任务账本与 SSE 事件协议归 [stream-protocol](../stream-protocol/) 管理。具体路由及通用 HTTP 约定见 [API 参考](../../docs/api/README.md)。

## 测试与定位

从仓库根目录执行以下命令（先按根目录开发指南安装依赖）：

```bash
bun run --filter @along/contracts test:unit
bun run --filter @along/contracts test:contracts
bun run --filter @along/contracts build
```

`test:unit` 运行 [包内测试](test/)，覆盖错误、认证、模型选择、委托、Harness 和扩展等契约；此包的 `test:contracts` 专测错误码与信封。Bun 通过条件导出读取源码，构建产物 `dist/` 提供 JavaScript 和类型声明。

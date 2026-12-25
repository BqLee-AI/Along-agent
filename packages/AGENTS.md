# packages/AGENTS.md

共享工作区包统一采用 **源码直出**（`exports` 的 `types` / `bun` / `default` 均指向 `./src/index.ts`），无 `dist/` 构建链。先遵守根 [AGENTS.md](../AGENTS.md)。

## 各包所有权与纯度边界

| 包                        | 职责与依赖限制                                                                                     |
| ------------------------- | -------------------------------------------------------------------------------------------------- |
| `@along/time-core`        | **D1 零依赖纯函数**：时间归一唯一权威，零外部依赖（禁 npm 包、禁 Node builtin、禁读时钟/env/网络） |
| `@along/contracts`        | 跨应用 API / DTO / 错误码契约；除自身源码外仅允许 `zod`                                            |
| `@along/stream-protocol`  | SSE 流事件协议与 `thread-stream.schema.json`；除自身源码外仅允许 `zod`                             |
| `@along/office-materials` | 办公材料解析与序列化共享工具（`csv-parse`、`csv-stringify`、`zod`）                                |

## 约束

- 共享包之间不得随意交叉导入或反向依赖 `apps/*`；违反纯度边界会触发 `.dependency-cruiser.cjs` D1 门禁失败。
- 源码与 `exports` 统一使用 `.ts` 直出，配合根 `tsconfig.base.json` 的 `moduleResolution: "bundler"`；禁止重新引入相对 `.js` 导入后缀或 `dist/` 构建产物。
- 修改共享契约必填字段或错误码时，先全仓检索同步 `apps/api`、`apps/web`、`apps/desktop` 及其测试夹具，再跑全仓 `typecheck` 与相关单测。

## 常用验证

- 类型检查：`bun run --bun --parallel --filter './packages/*' typecheck`
- 单测：`bun run --bun --parallel --filter './packages/*' test:unit`（`office-materials` 仅 typecheck）
- 边界：`bun run depcruise`

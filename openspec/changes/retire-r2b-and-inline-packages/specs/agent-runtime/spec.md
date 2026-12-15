## ADDED Requirements

### Requirement: 下线默认关闭的 R2-B 只读意图路由并保持既有执行路径、旧配置与 R3 记忆独立

原本选择 Harness 执行路径的新 Run SHALL 不再包含默认关闭的 R2-B 只读意图路由阶段（不挂载 `RoutingRuntime`、不构造 `routing_policy`、不派发 `route_probe`、不写入新的 `harness_routing_policy` / `harness_routing_decision` / `harness_routing_render` 检查点，也不依赖仓内 Python `apps/embedding/` 服务或 `HARNESS_ROUTING_*` 环境变量），直接沿既有 Harness 模型与工具网关路径执行。既有 `business` 执行路径、省略 `execution` 的默认行为、GET 只读历史查询、同键幂等重放、批准挂起恢复、安全点暂停继续、R3 compact 及模型调用前伪造答案拦截 SHALL 保持原语义不变。移除 R2-B 与 `apps/embedding/` SHALL 满足以下兼容边界：① `infra/migrations/` 下已合并迁移文件零修改；② 历史数据库中已存在的 `harness_routing_*` 检查点行在只读查询、重放与恢复中继续被安全忽略；③ 本地安装配置加载器（`scripts/local/config.mjs`）读取已持久化合法 `routing` 字段的旧 `config.json` 时接受并丢弃该退役字段（保持其他字段的 `.strict()` 校验与安装身份，后续保存移除该字段，且不再向运行容器输出 `HARNESS_ROUTING_*` 或挂载路由 bundle）；④ 完整保留 `apps/api/src/platform/encoder.ts` 与 `apps/api/src/features/memory/recall/semantic.ts` 所承担的 R3 短期记忆字面召回、编码器不可用降级与可选外部 `MEMORY_ENCODER_URL` 语义召回能力。见 `docs/design/01-tech-stack-and-repo-structure.md` §2–§3 与 `docs/plans/architecture-simplification-and-performance-plan.md` §3（阶段二）。

#### Scenario: 新 Harness Run 直通既有模型与工具路径且不改变 business 语义

- **WHEN** 在未配置任何 R2-B 路由或内建编码服务的环境中，分别发起选择 Harness 执行的新对话请求，以及沿既有 `business` 或省略 `execution` 路径的提醒对话请求
- **THEN** 新 Harness Run 直接沿既有模型与工具网关路径执行，零新 `harness_routing_*` 写入，且模型调用前伪造答案拦截继续生效；`business` 与省略 `execution` 路径保持原业务与独立提醒批准行为不变

#### Scenario: 历史 Run 只读查询、同键重放与批准恢复安全忽略旧路由检查点

- **WHEN** 对包含既有 `harness_routing_*` 检查点行的历史 Run 执行 GET 历史/事件只读查询、同键幂等重放或既有等待点批准恢复
- **THEN** 只读查询与同键重放原样返回历史结果而不触发新执行，批准恢复与暂停继续按既有快照和决议推进，不因历史 `harness_routing_*` 行报错

#### Scenario: 含旧 routing 字段的本地配置兼容升级与 R3 记忆召回独立工作

- **WHEN** 分别对带有原合法 `routing` 字段与不带 `routing` 字段的旧本地安装 `config.json` 执行读取、更新或升级；以及在无编码器、编码器不可用或配置有效外部 `MEMORY_ENCODER_URL`（具备 `vector` 扩展）的环境下执行 R3 短期记忆召回
- **THEN** 旧本地配置均正常通过校验（原 `routing` 字段在写回时移除，容器环境不含 `HARNESS_ROUTING_*` 与路由 bundle 挂载，其他非法字段仍被严格拒绝）；R3 短期记忆字面召回、编码器不可用降级、`platform/encoder.ts` 安全防护与外部语义召回均保持独立可用

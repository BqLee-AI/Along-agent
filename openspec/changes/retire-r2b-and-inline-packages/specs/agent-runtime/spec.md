## ADDED Requirements

### Requirement: 下线默认关闭的 R2-B 只读意图路由并保持 R3 记忆召回独立

Run 执行链路 SHALL 不再包含默认关闭的 R2-B 只读意图路由阶段（不挂载 `RoutingRuntime`、不构造 `routing_policy`、不派发 `route_probe`、不写入新的 `harness_routing_policy` / `harness_routing_decision` / `harness_routing_render` 检查点，也不依赖仓内 Python `apps/embedding/` 服务或 `HARNESS_ROUTING_*` 环境变量）。所有正常对话请求 SHALL 直接沿统一 Harness 模型与工具网关路径执行，原有批准、取消、权限隔离与只读历史行为保持不变。移除 R2-B 与 `apps/embedding/` SHALL 保持历史数据库迁移文件零修改、安全忽略历史数据库中已存在的 `harness_routing_*` 检查点行，并完整保留 `apps/api/src/platform/encoder.ts` 与 `apps/api/src/features/memory/recall/semantic.ts` 所承担的 R3 短期记忆字面召回与可选外部 `MEMORY_ENCODER_URL` 语义召回能力。见 `docs/design/01-tech-stack-and-repo-structure.md` §2–§3 与 `docs/plans/architecture-simplification-and-performance-plan.md` §3（阶段二）。

#### Scenario: 正常对话直通统一 Harness 且不依赖 R2-B 路由或内建编码服务

- **WHEN** 用户在未配置任何 R2-B 路由配置或 Python 编码服务的环境中发起普通查询或提醒对话，或读取包含历史 `harness_routing_*` 检查点行的既有 Run
- **THEN** Run 直接经统一 Harness 与工具网关完成处理，零新 `harness_routing_*` 写入，既有历史读取与恢复不受历史检查点行影响，且 R3 短期记忆的字面召回及外部 `MEMORY_ENCODER_URL` 语义召回路径继续正常工作

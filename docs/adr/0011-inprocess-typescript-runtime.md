# ADR 0011：生产宿主与 Harness 收敛到 Bun 进程内

- Status: Accepted
- Date: 2026-12-18
- Deciders: Along-agent 维护者（宿主与 Harness 迁移决策，见下方变更记录）
- Supersedes: 0009 (语言分工部分), 0010

## Context

跨语言宿主和独立模型循环要求安装、开发、测试和回退同时匹配两套制品。请求、暂停和取消跨越进程协议，但调用资格、审批、历史记录和最终回执仍由同一套领域逻辑与 PostgreSQL 裁决。只切换 HTTP 宿主仍需构建额外的 Harness，并维护两端对上下文和快照的解释。

## Decision

HTTP/SSE、Run 编排、Worker 和唯一的生产 Harness 使用 Bun/TypeScript。按启动角色装配服务；每次 attempt 在持有执行资格的进程中直接调用模型循环。可信会话校验权限、预算、调用与结果，领域用例负责持久化。无需独立的跨语言帧协议或备用执行循环。

继承 [0009](0009-cangjie-harness-ts-capabilities.md) 对 [0003](0003-pg-source-of-truth-outbox.md) 的局部修订：允许同步公共用例、显式 DTO 与只读投影。批准消费和任务创建或取消在受控单事务内完成；事务后需可靠执行的异步命令使用 outbox。进程内调用不授权跨模块访问私有表。

## Consequences

安装和 CI 使用同一执行核心。进程内错误与资源压力也会影响同进程的请求，因此保留角色分离、预算、停止与执行权校验。工作区 MCP 和隔离浏览器仍有独立边界。

升级要验证持久快照、原等待点、调用账与回执的可接续性；事件补读不能恢复执行权。外部效果未知时先核对，不能根据进程重启重放。若隔离、负载或独立发布需求达到[拆分判据](../design/02-modular-monolith-and-split-triggers.md)，再评估进程边界。

## References

- [宿主迁移](../../openspec/changes/archive/2026-12-07-migrate-production-host-to-typescript/proposal.md)、[Harness 迁移](../../openspec/changes/archive/2026-12-07-migrate-production-harness-to-typescript/proposal.md)
- [服务装配](../../apps/api/src/bootstrap/application.ts)、[可信会话](../../apps/api/src/agent/runtime/session.ts)、[运行与检查点](../design/09-agent-runtime-and-checkpoint.md)、[消费者门禁](../design/13-p0-bootstrap-and-ci-rules.md)

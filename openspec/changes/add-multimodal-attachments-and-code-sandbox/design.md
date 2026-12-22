# 设计摘要

完整合同、数据流、安全边界与取舍见 [docs/design/28-multimodal-attachments-and-code-sandbox.md](../../../docs/design/28-multimodal-attachments-and-code-sandbox.md)。本变更分两阶段独立交付用户价值，Phase 1 可独立上线验收，不阻塞于 Phase 2。

## 核心架构边界

1. **所有权归位、原生存储预约生命周期与迁移外键基线**：
   - 对象存储生命周期、配额、SHA-256 预约提交与异步 GC 继续归 `features/storage`：
     - Phase 1 新增 `claimAttachmentObjects` 在消息接纳事务内单次认领已提交未绑定 `attachment`，`attachment_ids` 按客户端提交原顺序参与 `requestHashOf`（同键换序返回 `409 STATE_CONFLICT`）；
     - Phase 2 扩展 `storageCategories` 新增 `sandbox_artifact`，并扩展 `features/storage` 原生事务外 pending 预约与显式释放公共入口（`stagePendingBytes` / `releasePendingObjects`）：事务外上传产物得到可归属 pending 对象引用（不把 S3 IO 塞进持锁接受事务）→ 接受短事务内经 `commitStoredBytes` 原子绑定并转正式用量 → 校验失败、取消/撤权或明确回滚时释放业务锁后显式释放 pending 预约 → COMMIT 响应不明时重读持久 `tool_invocations` 账裁决并由既有 `runStorageGcTick` 兜底回收，不自建第二套配额或 GC。
   - 消息附件元数据（`message_attachments`）与 Run 产物回执（`run_artifacts`）归 `conversations` / `agent/run`，均启用与 `0074`/`0078` 一致的强 owner RLS 隔离。核对迁移基线：`agent_runs` 已在 `0053` 具备 `agent_runs_inbox_scope_key UNIQUE (id, owner_id, conversation_id)`，Phase 2 直接复用该约束并对齐外键列序（不建重复唯一索引）；`messages`（`0002`）与 `tool_invocations`（`0014`，主键为 `invocation_id`）尚未建立复合唯一键，Phase 1/Phase 2 新前向迁移分别先补齐 `messages(owner_id, conversation_id, id)` 与 `tool_invocations(owner_id, conversation_id, run_id, invocation_id)` 唯一约束，再建立复合外键。下载入口强制走功能路由实时鉴权并带 `Content-Disposition: attachment`、`X-Content-Type-Options: nosniff`、`Cache-Control: private, no-store`，维持通用 `/storage/objects/:id/download-url` 对已绑定附件的阻断。
   - 办公文档纯解析规则归受控解析模块，与 #158 浏览器端 `packages/office-materials` 5 列任务 CSV 面板解耦共存，不改写工作区 `workspace_read` 严格 UTF-8 精准替换基线。
2. **1 MiB 合同修订、无 base64 装配与独立 `attachment_slice` 投影规范**：
   - `model_provider_models.image_input` 在 Run 接纳事务读取并冻结（`resolveSelection` 补齐能力投影）；消息含图片且 `image_input !== true` 时在接纳前返回 `422 UNSUPPORTED_MODALITY`，零模型出站、不静默降级。
   - Postgres `messages`、`run_checkpoints`、`r3_context_freezes` 与 `snapshot v4` 只存不可变附件引用与安全元数据；仅当轮请求由可信会话按引用核验 SHA-256 后从对象存储装配 `{ type: 'file', mediaType, data }` part，历史轮次退化为元数据占位。逻辑帧、快照与纯文本 provider HTTP body 严守 1 MiB，仅含已授权图片 part 的多模态 provider HTTP body 例外适用独立上限（起步值 4 MiB），发送前计量与实际发送字节一致。
   - `read_attachment_slice`（L0、`parallelSafe: true`）的 `attachment_slice` 投影作为独立 `ADDED` 规范叠加在 `#402` 批函数组投影主合同之上（不修改同一共享 Requirement，消除归档覆盖冲突），纳入 `projectOldest()`、`readContextSourceMetadata` 与 `snapshot v4` 授权恢复（不可经 `read_run_observation` 递归切片）。
3. **无外网沙箱隔离、并发槽先于一次许可与 `#402` 多来源集合对齐**：
   - `apps/code-runner` 固定 `network_mode: none` 且不配出口伴随容器（default-deny egress）；通过专用 Unix socket + HMAC-SHA256 防重放鉴权（启动后清除环境密钥）通信，单次作业独立临时目录、只读 `/work/in`、有界 `/work/out`、硬超时进程组 `SIGKILL` 与清理失败重启。
   - `sandbox_run` 在 Bot 设置默认关闭（`execution_kind = 'non_transactional'`、`parallelSafe: false`）、扩展来源硬拒绝、未部署沙箱服务时类型化不可用且绝不回落宿主机执行；仅接受本 Run 冻结附件或工作区可读文件引用。执行时**先取得按 owner 有界并发槽，再做最终授权复验并提交 `reserved → unknown` 一次许可**（避免消耗不可重派许可后长期排队制造虚假 `unknown`）；派发前短事务与接受短事务均严格遵守全局锁序 `attempt → Run → invocation`，任一 COMMIT 响应不明时必须重读持久 `tool_invocations` 账以真实状态为准（`reserved` 可重判、`unknown` 停机绝不盲重派、`completed` 读原结果）。
   - 附件消息禁止进入 `enqueueLearningMessage`；对齐 `#402` 非互斥多来源集合模型，本人上传二进制附件接纳冻结即默认向本 Run 来源集合加入 **`{E, P}`**（`external_untrusted` + `private_local`），覆盖图片、摘要、切片与沙箱派生物；Run 来源集合含 `revocable_private`（R）时禁止通过 `sandbox_run` 生成持久 `sandbox_artifact`；沙箱全部输出继承全部可信输入来源集合并叠加 `external_untrusted`（E）。

## 阶段状态

本变更处于 **Proposed**（Stage 1 OpenSpec-only），不包含任何业务代码、数据库迁移或容器实现改动；归档前既有主规范继续为现行基线。各阶段实现与四层验收证据安排见 [tasks.md](tasks.md)。

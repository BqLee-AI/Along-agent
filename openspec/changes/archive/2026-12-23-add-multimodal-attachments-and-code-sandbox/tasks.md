## 合同与实现任务

### Stage 1：OpenSpec 与设计对齐（本分支范围）

- [x] 完成 `openspec/changes/add-multimodal-attachments-and-code-sandbox/`（`proposal.md`、`design.md`、`tasks.md` 及 `conversations`、`agent-runtime`、`tool-gateway`、`office-materials` 增量规范）与 `docs/design/28-multimodal-attachments-and-code-sandbox.md`，同步 `docs/README.md` 与 `docs/design/24-native-office-delivery.md` 承接说明。
- [x] 通过 `openspec validate add-multimodal-attachments-and-code-sandbox --strict`、`bun scripts/check-docs-links.mjs` 与 `bun run format:check`。

### Phase 1（Milestone 1）：多模态聊天输入 + 原生办公文档受控解析

- [x] **存储认领与数据迁移**：新增前向迁移先在 `messages` 补齐 `UNIQUE (owner_id, conversation_id, id)` 再建立 `message_attachments` 表（含复合 FK、索引与强制 owner RLS）；在 `features/storage` 实现 `claimAttachmentObjects` 单事务原子认领与 `bound=true` 保护；扩展 `SendMessageBodySchema`（`attachment_ids` 与旧 `files` 互斥）与 `requestHashOf`（保留 `attachment_ids` 提交原顺序，同键换序返回 `409 STATE_CONFLICT`）；新增 owner-only 下载路由 `GET /api/v1/conversations/:id/messages/:messageId/attachments/:attachmentId` 并覆盖未配置存储返回 `503 NOT_READY`。
- [x] **图片规范化与视觉能力协商**：扩展 `resolveSelection` 冻结 `image_input`；在接纳层实现 PNG/JPEG/WebP 魔数/尺寸校验、有界压缩（≤ 512 KiB/图、≤ 4 图/消息）与 `image_input !== true` 直接返回 `422 UNSUPPORTED_MODALITY`；改造 `sdk-context.ts` / `sdk-step.ts` / `runtime-context.ts` 与 `packages/contracts/src/harness.ts` 支持当轮按引用装配 `{ type: 'file', mediaType, data }`、历史轮次自动退化为占位符、多模态 provider HTTP 独立字节上限（确保逻辑帧、快照与纯文本 HTTP 严守 1 MiB 且计量与实际发送字节一致）与保守 token 估算，确保 Postgres/snapshot 零图片 base64。
- [x] **办公文档受控解析、`read_attachment_slice` 与投影/来源集合闭环**：实现 PDF/XLSX/DOCX/任意列 CSV 受控解析（防 Zip Bomb/XXE/超时，扫描件 PDF 如实返回 `no_extractable_text`）与有界初始摘要；在工具网关注册 `read_attachment_slice`（L0、`parallelSafe: true`、单页 ≤ 16 KiB，严禁跨 Run/跨 owner 借用），并将 `attachment_slice` 纳入 `context-source.ts`、`projectOldest()` 与 `snapshot v4` 恢复（叠加于 `#402` 批函数组主合同之上）；确保含附件消息不入 `enqueueLearningMessage`，本人上传附件接纳冻结默认向本 Run 来源集合加入 **`{E, P}`**（`external_untrusted` + `private_local`，#397 / PR #402 前复用 `narrowPrivateSourceAllowlist`，合入后接入多来源集合策略矩阵）。
- [x] **Web 对话页多模态上传与展示**：在对话输入框支持图片与 PDF/XLSX/DOCX/CSV 选择、模型 `image_input` 前置提示与 storage 两阶段直传（未配置存储时隐藏二进制入口），消息气泡展示安全缩略图/文件卡片与下载入口；确保 #158 纯前端 5 列任务 CSV 面板零回归。
- [x] **Phase 1 分层验证（D1/D6/D7/D8/D10）**：补齐单测（解析器/Zip Bomb/XXE/魔数校验/计量/污点）、PG16 集成测试（原子认领、跨账号隔离、幂等冲突、零 base64 落库、Prompt Injection 阻断）、D8 契约双跑及真实多模态模型 + 真实 PDF/XLSX/DOCX/CSV 端到端取证；验证旧 `files` 信封、#158 面板与 `workspace_read` UTF-8 合同零回归且 `bun run verify` 全绿。

### Phase 2（Milestone 2）：无外网代码与文件处理沙箱 + 产物回执交付

- [x] **独立隔离服务 `apps/code-runner`**：实现无外网代码沙箱服务、Unix socket + HMAC-SHA256 防重放鉴权（强制 ≥32 字节密钥、零免密回落并清除环境密钥）、锁定版本 Python 3.11 + Node 24 只读镜像、双 UID（控制面 `CAP_SETUID/SETGID/CHOWN/KILL`、作业 `10003:10003` 清空附加组与 `CapEff=0`）、单次即毁临时目录（只读 `in/`、有界 `out/` ≤ 20 MiB / ≤ 10 文件、防 symlink/FIFO/硬链接逃逸）、进程组与 `/proc uid=10003` 全量硬超时 `SIGKILL`、清理失败重启，以及 Compose `sandbox` profile（`network_mode: none`、`read_only: true`、`cap_drop: [ALL]`、seccomp、`mem_limit`/`cpus`/`pids_limit`、`tmpfs noexec`、`group_add` 共享 socket 组）。
- [x] **受控 `sandbox_run` 工具与 `features/storage` 原生 Pending 产物原子回执**：新增前向迁移 `0089_sandbox_artifacts.sql`（清理历史 Bot 未知 `sandbox_run` 串兼容非 `BYPASSRLS` 升级、扩展 `stored_objects.category` 支持 `sandbox_artifact`、复用 `0053` 既有 `agent_runs(id, owner_id, conversation_id)` 唯一约束、补齐 `tool_invocations(owner_id, conversation_id, run_id, invocation_id)` 唯一约束、建 `run_artifacts` 与 `run_chart_inspections` 强 owner RLS）；扩展 `features/storage` 隔离 `clientStorageCategories` 与内部 `sandbox_artifact`、提供事务外 `stagePendingBytes` 与显式 `releasePendingObjects` 公共入口并补齐 `ORDER BY id FOR UPDATE` 批量锁序；实现 `sandbox_run` 工具（`executionKind = 'non_transactional'`、`policyClass = 'L3'`、`parallelSafe: false`、`R`/`private_readonly` 整工具拒绝、直接挂载来源传播、独立 `slotPool` advisory lock 先于一次许可、跨实例 `bot_changed` 在途撤权、原 `RunOwnership` 短事务 `require_live_authority` 接受分支与 4 态 COMMIT 不明裁决）。
- [x] **产物下载、视觉核验与外部披露闭环**：新增 `GET /api/v1/conversations/runs/:runId/artifacts` 与 `GET /api/v1/conversations/runs/:runId/artifacts/:artifactId` owner-only 路由；Web 助手消息支持安全图表预览与产物下载、Bot 设置默认关闭开关；实现持久单次消费的 `run_chart_inspections` 临时视觉核验（不污染 `cachedTurnImages`、无用户图仅新图亦适用 4 MiB 多模态上限、零 base64 落库）与 `wechat-summary.ts` 数据所有者侧披露排除。
- [x] **Phase 2 分层验证与 Docker 隔离 CI（A3/D6/D8/D9/D10）**：新增独立 Linux Docker CI `.github/workflows/code-runner.yml`（已完成 PR/CI 9/9 验证取证并勾选归档）。

### 收口与归档

- [x] 在 Phase 1 与 Phase 2 全部四类验证证据（单测 / PG16 集成 / D8 双跑 / 真实容器与模型端到端）齐备且 required CI 全绿后，由收口 PR 执行 `openspec archive add-multimodal-attachments-and-code-sandbox` 同步主规范并写 `Closes #399`。

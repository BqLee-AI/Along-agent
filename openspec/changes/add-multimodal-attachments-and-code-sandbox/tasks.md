## 合同与实现任务

### Stage 1：OpenSpec 与设计对齐（本分支范围）

- [x] 完成 `openspec/changes/add-multimodal-attachments-and-code-sandbox/`（`proposal.md`、`design.md`、`tasks.md` 及 `conversations`、`agent-runtime`、`tool-gateway`、`office-materials` 增量规范）与 `docs/design/27-multimodal-attachments-and-code-sandbox.md`，同步 `docs/README.md` 与 `docs/design/24-native-office-delivery.md` 承接说明。
- [x] 通过 `openspec validate add-multimodal-attachments-and-code-sandbox --strict`、`bun scripts/check-docs-links.mjs` 与 `bun run format:check`。

### Phase 1（Milestone 1）：多模态聊天输入 + 原生办公文档受控解析

- [ ] **存储认领与数据迁移**：新增前向迁移先在 `messages` 补齐 `UNIQUE (owner_id, conversation_id, id)` 再建立 `message_attachments` 表（含复合 FK、索引与强制 owner RLS）；在 `features/storage` 实现 `claimAttachmentObjects` 单事务原子认领与 `bound=true` 保护；扩展 `SendMessageBodySchema`（`attachment_ids` 与旧 `files` 互斥）与 `requestHashOf`（保留 `attachment_ids` 提交原顺序，同键换序返回 `409 STATE_CONFLICT`）；新增 owner-only 下载路由 `GET /api/v1/conversations/:id/messages/:messageId/attachments/:attachmentId` 并覆盖未配置存储返回 `503 NOT_READY`。
- [ ] **图片规范化与视觉能力协商**：扩展 `resolveSelection` 冻结 `image_input`；在接纳层实现 PNG/JPEG/WebP 魔数/尺寸校验、有界压缩（≤ 512 KiB/图、≤ 4 图/消息）与 `image_input !== true` 直接返回 `422 UNSUPPORTED_MODALITY`；改造 `sdk-context.ts` / `sdk-step.ts` / `runtime-context.ts` 与 `packages/contracts/src/harness.ts` 支持当轮按引用装配 `{ type: 'file', mediaType, data }`、历史轮次自动退化为占位符、多模态 provider HTTP 独立字节上限（确保逻辑帧、快照与纯文本 HTTP 严守 1 MiB 且计量与实际发送字节一致）与保守 token 估算，确保 Postgres/snapshot 零图片 base64。
- [ ] **办公文档受控解析、`read_attachment_slice` 与投影/污点闭环**：实现 PDF/XLSX/DOCX/任意列 CSV 受控解析（防 Zip Bomb/XXE/超时，扫描件 PDF 如实返回 `no_extractable_text`）与有界初始摘要；在工具网关注册 `read_attachment_slice`（L0、`parallelSafe: true`、单页 ≤ 16 KiB，严禁跨 Run/跨 owner 借用），并将 `attachment_slice` 纳入 `context-source.ts`、`projectOldest()` 与 `snapshot v4` 恢复（#397 合入后参与 `assistant + N*tool` 整组降级）；确保含附件消息不入 `enqueueLearningMessage`，本人上传附件接纳冻结默认叠加 **E + P**（`external_untrusted` + `private_local`）双污点（#397 前复用 `narrowPrivateSourceAllowlist`，合入后接入 E+P 策略矩阵）。
- [ ] **Web 对话页多模态上传与展示**：在对话输入框支持图片与 PDF/XLSX/DOCX/CSV 选择、模型 `image_input` 前置提示与 storage 两阶段直传（未配置存储时隐藏二进制入口），消息气泡展示安全缩略图/文件卡片与下载入口；确保 #158 纯前端 5 列任务 CSV 面板零回归。
- [ ] **Phase 1 分层验证（D1/D6/D7/D8/D10）**：补齐单测（解析器/Zip Bomb/XXE/魔数校验/计量/污点）、PG16 集成测试（原子认领、跨账号隔离、幂等冲突、零 base64 落库、Prompt Injection 阻断）、D8 契约双跑及真实多模态模型 + 真实 PDF/XLSX/DOCX/CSV 端到端取证；验证旧 `files` 信封、#158 面板与 `workspace_read` UTF-8 合同零回归且 `bun run verify` 全绿。

### Phase 2（Milestone 2）：无外网代码与文件处理沙箱 + 产物回执交付

- [ ] **独立隔离服务 `apps/code-runner`**：实现无外网代码沙箱服务、Unix socket + HMAC-SHA256 防重放鉴权（复用 `browser-runner/auth.mjs` 模式并清除环境密钥）、锁定版本 Python 3.12 + Node 24 只读镜像、单次即毁临时目录（只读 `/work/in`、有界 `/work/out` ≤ 20 MiB / ≤ 10 文件、防 symlink 逃逸）、进程组硬超时 `SIGKILL` 与清理失败重启，以及 Compose `sandbox` profile（`network_mode: none`、`read_only: true`、`cap_drop: [ALL]`、seccomp、`mem_limit`/`cpus`/`pids_limit`）。
- [ ] **受控 `sandbox_run` 工具与 `sandbox_artifact` 原子回执**：新增前向迁移扩展 `stored_objects.category` 支持 `sandbox_artifact`，复用 `0053` 既有 `agent_runs(id, owner_id, conversation_id)` 唯一约束并在 `tool_invocations` 补齐 `UNIQUE (owner_id, conversation_id, run_id, invocation_id)`，再建立 `run_artifacts` 表（强 owner RLS）；在 Bot 配置增加默认关闭的 `sandbox_run` 授权并在 `lockRunBotScope` / 扩展入口硬约束；实现 `sandbox_run` 工具（`execution_kind = 'non_transactional'`、`parallelSafe: false`、命中 `revocable_private` 时禁产持久 `sandbox_artifact`、输出继承输入污点并叠加 E、仅接收本 Run 冻结附件/工作区文件、按 owner 并发锁与单 Run 次数上限、派发前与接受阶段均按 `attempt → Run → invocation` 锁序执行 `reserved → unknown → completed` 一次许可与原子落盘 `storeBytes` + `run_artifacts`、COMMIT 响应不明重读持久账裁决、`onRollback` + GC 清理、取消强杀、`unknown` 不重跑）。
- [ ] **产物下载与视觉核验闭环**：新增 `GET /api/v1/conversations/runs/:runId/artifacts/:artifactId` owner-only 附件下载路由；Web 助手消息支持安全图表预览与产物下载；在绑定模型 `image_input === true` 时支持单张有界新生成图表临时视觉核验（不落 base64）。
- [ ] **Phase 2 分层验证与 Docker 隔离 CI（A3/D6/D8/D9/D10）**：新增独立 Linux Docker CI（对标 `.github/workflows/browser-runner.yml`），实测阻断公网/内网/回环/`169.254.169.254`/DNS、只读 `/work/in`、防 symlink 逃逸、fork/内存/超时强杀恢复、HMAC 401 与密钥不入子进程；补齐 PG16 集成、取消竞态、回滚 GC、`unknown` 不重跑、扩展/未授权/未部署拒落宿主机及真实 `pandas`/`matplotlib`/XLSX 端到端交付取证。

### 收口与归档

- [ ] 在 Phase 1 与 Phase 2 全部四类验证证据（单测 / PG16 集成 / D8 双跑 / 真实容器与模型端到端）齐备且 required CI 全绿后，由收口 PR 执行 `openspec archive add-multimodal-attachments-and-code-sandbox` 同步主规范并写 `Closes #399`。

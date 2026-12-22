Issue: #399

# 多模态聊天输入、原生办公文档解析与无外网代码文件处理沙箱

## Why

当前 Along-agent 的日常办公资料与视觉交互存在四处结构性缺口：聊天附件局限于 20,000 字符纯文本内联信封（`ChatFilesSchema`），受管工作区读取固定为 ≤ 240,000 字节严格 UTF-8 文本，原生资料面板（#158）仅处理浏览器内固定 5 列任务 CSV，且模型视觉输入仅特例服务于 `browser_use` 截图；同时缺少隔离代码与文件处理沙箱，无法对真实大表格或办公文档执行统计、制图与新文件生成。

本变更在完整保留 #158 纯前端任务表对比面板、既有纯文本 `files` 信封和受管工作区 UTF-8 基线零回归的前提下，复用 `features/storage`、`model_provider_models.image_input` 与 `apps/browser-runner` 隔离范式，分两阶段建立「多模态输入与原生办公文档受控解析」及「无外网代码文件处理沙箱与原子产物交付」行为契约。

Spec：`docs/design/28-multimodal-attachments-and-code-sandbox.md` §1–§8；协同边界见 `docs/design/14-r1-document-task-loop.md` §1–§4、§12，`docs/design/18-r2a-harness-context.md` §2、§4–§8，`docs/design/20-goal-scoped-delegation.md` §1–§4、§6–§8，`docs/design/22-model-provider-settings.md` §1–§4，`docs/design/24-native-office-delivery.md` §1–§4，`docs/design/26-general-browser-use.md` §4–§5。

## What Changes

- **Phase 1 — 附件绑定、图片视觉输入与办公文档受控解析**：
  - `conversations`：复用 `features/storage` 两阶段上传并在消息接纳事务内原子认领 `attachment_ids`（与旧 `files` 互斥、按提交原顺序纳入幂等哈希，换序返回 `409 STATE_CONFLICT`），提供 owner-only 附件下载；对象存储未配置时返回 `503 NOT_READY`。
  - `agent-runtime`：修订既有 1 MiB 容量主规范（逻辑帧、快照与纯文本 HTTP body 严守 1 MiB，仅含已授权图片 part 的多模态 provider HTTP body 例外放宽至独立上限，发送前计量与实际发送字节一致）；以独立 `ADDED` 规范将 `attachment_slice` 纳入 `projectOldest()` 与 `snapshot v4` 恢复校验（叠加于 `#402` 批函数组投影主合同之上，避免归档覆盖冲突）；接纳期按冻结 `image_input` 能力协商图片输入（不支持直接 `422 UNSUPPORTED_MODALITY`，零出站、不静默丢图），图片原始字节留在对象存储、绝不落 Postgres/snapshot base64，仅当轮按引用装配，历史轮次退化为元数据占位。
  - `office-materials`：在完整保留 #158 纯前端 5 列任务 CSV 面板的基础上，新增受控服务端解析支持 PDF、多 Sheet XLSX、DOCX 与任意列 CSV（防 Zip Bomb/XXE/超时，纯扫描件 PDF 如实标 `no_extractable_text`），初始上下文仅送有界低信任摘要。
  - `tool-gateway`：新增 L0 只读工具 `read_attachment_slice`（`parallelSafe: true`）按页/Sheet+行/偏移有界翻页回取（单页 ≤ 16 KiB）；含附件消息不入账号记忆学习队列，本人上传附件接纳冻结默认向本 Run 来源集合加入 **`{E, P}`**（`external_untrusted` + `private_local`），覆盖图片、摘要、切片与沙箱派生物。
- **Phase 2 — 无外网代码沙箱与原子产物交付**：
  - `tool-gateway` / `agent-runtime`：引入独立无外网 `apps/code-runner`（`network_mode: none` + Unix socket + HMAC 防重放 + 单次即毁 + 硬限额）与默认关闭的 `sandbox_run` 工具（`execution_kind = 'non_transactional'`、`parallelSafe: false`）；仅接受本 Run 冻结附件或工作区可读文件输入，禁止扩展来源与宿主机回落；Run 来源集合含 `revocable_private`（R）时禁止生成持久 `sandbox_artifact`，沙箱输出继承全部可信输入来源集合并叠加 E；先取得按 owner 有界并发槽，再按全局锁序 `attempt → Run → invocation` 复验授权并提交 `reserved → unknown` 一次许可，产物经 `features/storage` 原生事务外 pending 预约上传后，在接受短事务内绑定转正式用量或显式释放（COMMIT 不明重读持久账并由既有 GC 兜底）。
  - `conversations`：提供 owner-only `run_artifacts` 下载回执路由与 Web 产物卡片预览/下载；仅在模型具备 `image_input === true` 时支持单张有界新生成图表临时视觉核验。

## 非目标 / Deferred

- **不做**沙箱联网装包（`pip install`/`npm install`）或任何外网/内网/元数据出口（default-deny egress）。
- **不做**持久化交互容器、SSH 接入、跨 Run 有状态共享容器或宿主机直接 Shell 执行。
- **暂不引入** Firecracker / gVisor / Kata microVM（公开多租户不受信任代码规模化运营前另立 ADR 评估）。
- **不做**音频/视频多模态输入、PPTX 深度排版渲染及独立 OCR 引擎服务（纯扫描件 PDF 先如实标注）。
- **不做**沙箱产物自动覆写受管工作区文件或自动外发飞书/邮件/微信等外部渠道。
- **不改坏/不废弃** #158 浏览器端确定性 5 列任务 CSV 面板、旧纯文本 `files` 信封与 `workspace_read` UTF-8 精准替换合同。
- **不触碰**已合并的 `infra/migrations/`、`task_events` 只追加边界、S0 冻结别名及 `docs/prd/04-acceptance-open-questions.md` 待决项。

## Impact

- `conversations`：消息 `attachment_ids` 原子认领、幂等哈希扩展、owner-only 附件与沙箱产物下载及 Web 上传/卡片展示；保留既有消息、旧 `files`、历史只读与 #158 面板合同。
- `agent-runtime`：接纳期 `image_input` 能力协商、当轮按引用多模态装配与历史图片退化、多模态独立容量计量，以及沙箱执行取消/强杀/未知边界。
- `tool-gateway`：`read_attachment_slice` 有界分页回取、`sandbox_run` 默认关闭与账本/并发/配额/原子产物接受，以及与 #397 一致的低信任污点边界。
- `office-materials`：服务端 PDF/XLSX/DOCX/任意列 CSV 受控解析与诚实截断/扫描件分类，承接 #158 演进目标且零回归保留原浏览器端 5 列任务 CSV 面板。

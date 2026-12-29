# 28. 多模态聊天输入、原生办公文档解析与无外网代码沙箱

> 状态说明：本文对应 Issue #399 的 Stage 1 正式技术设计（`Proposed` 与 `Deferred` 项在实施与验收完成前不视为已交付）。文中 `Observed` 现状基于仓库主干源码核对。

## 1. 结论与范围

Along-agent 当前已具备完整的 owner 隔离对象存储（[storage/service.ts](../../apps/api/src/features/storage/service.ts)）、模型 `image_input` 元数据持久化（[run-binding.ts](../../apps/api/src/features/model-providers/run-binding.ts)）以及 `apps/browser-runner` 零网络容器 + Unix socket + HMAC 防重放隔离范式，但对话链路尚未将这些既有基础设施串成可用的办公资料与视觉工作流。

本方案的核心判断有四条：

1. **分两阶段独立交付价值，Phase 1 不阻塞于 Phase 2**：Phase 1 先打通「对象存储附件认领 → 视觉能力协商与按引用送模 → PDF/XLSX/DOCX/任意 CSV 受控解析与 `read_attachment_slice` 分页回取」；Phase 2 在复用 Phase 1 附件引用与对象存储绑定模型之上，交付独立无外网 `apps/code-runner` 代码沙箱与 `sandbox_artifact` 原子产物回执闭环。
2. **对象存储为唯一二进制载体，Postgres 与快照零图片 base64**：图片与二进制办公文档经既有两阶段预签名直传落入 S3 兼容桶；`messages`、`run_checkpoints`、`r3_context_freezes` 与 `snapshot v4` 仅存不可变附件引用与安全元数据。仅当轮请求由可信会话按引用装配多模态 part，历史轮次图片自动退化为占位，避免数据库与上下文帧膨胀。
3. **能力不足直接拒绝、零静默降级，多来源集合边界对齐 #397 / PR #402**：模型 `image_input !== true` 时在接纳期直接返回 `422 UNSUPPORTED_MODALITY`，零模型出站、不把图片 base64 喂给纯文本模型；含附件消息不入账号记忆学习队列；本人上传的二进制附件接纳冻结即默认向本 Run 来源集合加入 **`{E, P}`**（`external_untrusted` + `private_local`，覆盖图片、文档摘要、切片与沙箱派生物；落地前复用既有 `narrowPrivateSourceAllowlist`，#397 / PR #402 合入后统一接入多来源集合策略矩阵）；Run 来源集合命中 `revocable_private`（R）时禁止通过 `sandbox_run` 生成持久 `sandbox_artifact`，沙箱全部输出继承全部可信输入来源集合并叠加 `external_untrusted`（E）。
4. **代码沙箱严守 default-deny egress 与单次即毁，严守 #158 与工作区基线零回归**：`apps/code-runner` 固定 `network_mode: none`（不配任何公网或出口伴随容器），默认关闭、禁止扩展来源与宿主机回落，产物仅以 owner-only 下载回执交付而不自动覆写工作区或外发；完整保留 [24-native-office-delivery.md](24-native-office-delivery.md)（#158）纯前端 5 列任务 CSV 面板、旧纯文本 `files` 信封及 [14-r1-document-task-loop.md](14-r1-document-task-loop.md) 受管工作区严格 UTF-8 精准替换合同。

本阶段**不做**沙箱联网装包或开放网络出口、持久化交互容器/SSH、microVM（Firecracker/gVisor/Kata）、音视频多模态输入、PPTX 深度排版渲染、独立 OCR 服务及沙箱产物自动写回工作区或外发外部渠道；不修改已合并 `infra/migrations/`、`task_events` 只追加边界、S0 冻结别名及 [待决清单](../prd/04-acceptance-open-questions.md)。

---

## 2. 现状与问题（Observed）

通过核对当前主干运行链，存在四处互相耦合的瓶颈：

```text
当前入站与执行链（Observed）：
  POST /api/v1/conversations/messages (JSON body <= 128 KiB)
    └─ SendMessageBodySchema (apps/api/src/features/conversations/schemas.ts)
         ├─ files?: ChatFilesSchema (packages/contracts/src/chat-files.ts)
         │    └─ 仅 { name, text } 纯文本，encodeChatMessage 整条消息上限 20,000 字符
         └─ admit-message.ts -> resolveSelection()
              └─ 仅读取 context_window_tokens / max_output_tokens，未在接纳期检查 image_input
  模型序列化（apps/api/src/features/model-providers/inference/sdk-context.ts）
    ├─ role === 'user' -> 仅输出 [{ type: 'text', text: message.content }]
    ├─ 仅对 tool_id === 'browser_use' 的 snapshot.screenshot 硬编码追加 { type: 'file', mediaType: 'image/png', data }
    └─ measureSdkContext / sdk-step.ts -> wireBytes 与 httpBytes 共用 HARNESS_MAX_FRAME_BYTES (1 MiB)
  原生资料与工作区读取
    ├─ packages/office-materials/src/index.ts (#158) -> 浏览器内固定 5 列 UTF-8 CSV (<= 1 MiB, <= 5000 行)
    └─ apps/api/src/features/workspaces/read/files.ts & cloud/files.ts -> 严格 UTF-8 且 <= 240,000 字节
  已有但未串联的基础设施
    ├─ apps/api/src/features/storage/service.ts -> 已含 attachment 分类、图片/PDF/DOCX/XLSX/CSV MIME 白名单、SHA-256 预约提交、配额与 GC
    └─ apps/browser-runner/{auth.mjs,runner.mjs,Dockerfile} & infra/compose/compose.yaml -> 已落地 network_mode: none + Unix socket + HMAC 防重放加固范式
```

### 已确认的四大结构性缺口

| 缺口                       | 代码现状（Observed）                                                                                                                                                           | 直接后果                                                                     |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------- |
| **入站仅支持纯文本信封**   | `SendMessageBodySchema` 无对象存储附件字段，`ChatFilesSchema` 仅收纯文本且总长 ≤ 20,000 字符；受保护写入口 JSON body 上限 128 KiB（[docs/api/README.md](../api/README.md) §3） | 用户无法上传截图、照片或二进制 PDF/XLSX/DOCX 附件                            |
| **视觉能力协商断层**       | `model_provider_models.image_input` 仅在推理期 `resolveRunSelection` 读取；`sdk-context.ts` 对 `user` 消息仅发文本；`HARNESS_MAX_FRAME_BYTES = 1 MiB` 同时卡死 HTTP 载荷       | 纯文本模型无法在接纳期拒图，视觉模型无法收用户图片，且多图容易撞 1 MiB 门禁  |
| **办公文档不可读与无分页** | `packages/office-materials` 固定 5 列任务 CSV；受管工作区 `WORKSPACE_MAX_RESULT_BYTES = 240_000` 且要求严格 UTF-8                                                              | 上传多页 PDF、多 Sheet XLSX、DOCX 或任意列大 CSV 均无法在对话中受控阅读      |
| **缺少受控计算与出图沙箱** | 仅有 `apps/browser-runner` 面向网页渲染/交互；`stored_objects.category` 尚无 `sandbox_artifact`                                                                                | 助理无法对大表格执行 Python/Node 聚合计算、绘制图表或导出新的 Office/CSV/PDF |

---

## 3. 设计驱动力与不可突破的不变量（Required）

1. **安全内核 5 条与跨账号隔离不可削弱**：不触碰确认单事务、`time-core` 纯函数、`task_events` 只追加、取消赢过一切及冻结展示规则；附件、切片与沙箱产物全链路强制 owner + conversation + Run 隔离并由 PostgreSQL RLS 兜底。
2. **诚实能力协商与零静默降级**：未配置对象存储返回 `503 NOT_READY`；模型 `image_input !== true` 提交图片直接返回 `422 UNSUPPORTED_MODALITY`；纯扫描件 PDF 如实标注 `no_extractable_text`；未部署沙箱服务返回类型化不可用，绝不回落宿主机执行。
3. **二进制与状态分层存储**：大二进制与图片原字节驻留对象存储，Postgres 仅存元数据、引用与有界摘要；纯文本 1 MiB 门禁不被放宽，历史轮次图片不反复重传。
4. **防提示词注入与防数据外泄（对齐 #397 / PR #402 多来源集合模型）**：本人上传附件同时具备不可信注入面与本人私密资料属性，接纳冻结即默认向本 Run 来源集合加入 **`{E, P}`**（`external_untrusted` + `private_local`，非互斥集合，覆盖图片、摘要、切片及沙箱派生物）；含附件消息不入账号记忆学习队列；Run 来源集合含 `revocable_private`（R）时禁止通过 `sandbox_run` 产生持久 `sandbox_artifact`，沙箱输出继承全部可信输入来源集合并叠加 `E`，同时阻断静默写文件/取消提醒与带私有数据自由出站。
5. **并发槽先于一次许可、全局锁序、取消优先与存储生命周期闭环**：`sandbox_run` 采用 `execution_kind = 'non_transactional'`，必须**先取得按 owner 有界并发槽，再做最终授权复验并提交 `reserved → unknown` 一次许可**（避免消耗不可重派许可后长期排队制造虚假 `unknown`）；派发前短事务与接受短事务均严格遵守全局锁序 `attempt → Run → invocation`；沙箱在事务外执行，不持 DB 锁阻塞取消，取消先提交则强杀进程组且拒收迟到产物；产物经 `features/storage` 扩展的原生事务外 pending 预约接口上传至 S3，接受短事务内通过 `commitStoredBytes` 绑定并转正式用量，明确未提交时显式释放 pending 预约，COMMIT 响应不明时重读持久 `tool_invocations` 账并由既有 `runStorageGcTick` 兜底回收。
6. **既有能力零回归**：#158 资料页纯前端 5 列任务 CSV 统计/对比与 `POST /api/v1/model-providers/actions/summarize-notes`、旧纯文本 `files` 信封及 `workspace_read` UTF-8 精准替换基线保持完全兼容。

---

## 4. 建议方案（Proposed）

### 4.1 Phase 1：复用 `features/storage` 的附件上传与消息不可变绑定

#### 端到端数据流

```text
Web 客户端
  1. POST /api/v1/storage/uploads { category: 'attachment', filename, content_type, byte_size, sha256 }
  2. PUT <presigned upload_url> (校验 content-length / content-type / x-amz-checksum-sha256)
  3. POST /api/v1/storage/uploads/:objectId/commit (服务端 HEAD 校验后置 status='committed', bound=false)
  4. POST /api/v1/conversations/messages { conversation_id, raw_text, attachment_ids: [id1, ...] }
       └─ admit-message.ts 单事务：
            ├─ 校验 !storageEnabled() -> 503 NOT_READY
            ├─ 校验 attachment_ids 与 files 互斥、1..5 去重
            ├─ 将保留提交原顺序的 attachment_ids 纳入 requestHashOf 幂等计算（换序返回 409 STATE_CONFLICT）
            ├─ 若含图片附件，核验冻结绑定模型 image_input === true，否则 422 UNSUPPORTED_MODALITY
            ├─ storage.claimAttachmentObjects(client, ownerId, attachmentIds)
            │    └─ UPDATE stored_objects SET bound=true
            │       WHERE owner_id=$1 AND id=ANY($2::uuid[]) AND category='attachment'
            │         AND status='committed' AND NOT bound RETURNING ...
            │       (命中数 !== attachmentIds.length -> 拒绝并回滚，防复用/未提交/越权)
            ├─ 插入 messages 与 message_attachments（不可变绑定）
            └─ 跳过 enqueueLearningMessage；冻结 Run 上下文（仅存附件引用与解析元数据）
```

#### 入站与下载接口契约

- **`SendMessageBodySchema` 扩展**（[schemas.ts](../../apps/api/src/features/conversations/schemas.ts)）：
  - 新增可选字段 `attachment_ids: z.array(z.string().uuid()).min(1).max(5)`（禁止重复 UUID）。
  - 互斥与组合约束：`attachment_ids` 与旧纯文本 `files` 互斥；与 `browser_use`、`news_edition_id` 互斥（沿用既有 standalone 约束，避免多类外部不可信来源隐式混杂）；要求 `raw_text.trim().length > 0`（沿用当前必填非空指令文本语义，避免空文本消息破坏现有历史与标题投影）。
  - **幂等键与冲突语义**：[request-hash.ts](../../apps/api/src/agent/run/admission/request-hash.ts) 将 `attachment_ids` **按客户端提交原顺序**（去重校验后保留原序，因为多图/多文档排列本身具有语义）纳入 `requestHashOf`。同一 `Idempotency-Key` 携带相同文本与相同顺序的 `attachment_ids` 重放原 Run（不重复调用 `claimAttachmentObjects`）；同键更换、增删或调换 `attachment_ids` 顺序一律返回 `409 STATE_CONFLICT`。
- **owner-only 附件下载路由**（归 `conversations` 控制器）：
  - `GET /api/v1/conversations/:id/messages/:messageId/attachments/:attachmentId`
  - 实时校验当前登录 `actor.ownerId`、会话可读资格及 `(owner_id, conversation_id, message_id, attachment_id)` 精确匹配；跨账号或不存在统一返回 `403`/`404` 且不泄露对象存在性。
  - 从 `features/storage` 校验 `sha256` 后以流或有界字节返回，强制响应头：
    - `Content-Disposition: attachment; filename="..."; filename*=UTF-8''...`（复用安全文件名清洗，防止头注入与路径字符）
    - `X-Content-Type-Options: nosniff`
    - `Cache-Control: private, no-store`
  - **通用下载保护保持不变**：`storage/service.ts` 的 `downloadUrl` 对 `bound && category !== 'workspace_file'` 返回 `404`，确保已绑定聊天附件不能绕过会话实时鉴权经 `/storage/objects/:id/download-url` 直接读取。

- **上传失败或放弃草稿**：浏览器一旦知道预约 ID，未能把附件交给草稿（含提交响应丢失）就发起不带上传取消信号的回收请求。退出草稿时仍保护发送结果不明的原请求所引用的附件，不猜测消息是否已接纳。回收与上传提交、附件认领竞争同一对象行：本人未绑定的聊天附件从 `pending` 或 `committed` 一次转换为 `deleted`，同步释放对应配额；先完成认领则拒绝回收，先完成回收则之后的提交或认领失败。其他用途的回收资格不变。
- **物理回收**：逻辑删除不改变已签名 PUT 的有效期。worker 可以提前清理，但在预约期限加清理宽限期之后仍须补扫，以清除早期回收后再写入的字节。首次删除失败不标记清理完成。未取得预约 ID 时依靠预约过期回收；若回收请求未到达服务端，不按年龄盲删已提交未绑定附件。

---

### 4.2 Phase 1：图片输入规范化、能力协商与无 base64 按轮装配

#### 1. 接纳期能力协商

- 扩展 [run-binding.ts](../../apps/api/src/features/model-providers/run-binding.ts) 中的 `resolveSelection`，在查询 `model_provider_models` 时一并读取 `image_input: boolean | null` 并纳入接纳结果；`admit-message.ts` 在创建消息与 Run 之前判定：
  - 当待认领附件包含任意 `kind === 'image'` 且 `selected.image_input !== true`（即 `false` 或 `null`）时，直接抛 `ApplicationError(422, 'UNSUPPORTED_MODALITY', ...)`。
  - 结果：零 Run 创建、零消息落库、零模型出站、不释放或伪装认领成功、不静默丢图、绝不将图片 base64 文本拼接进 prompt。
- Web 对话页根据当前 Bot 绑定模型（或默认模型）的 `image_input` 元数据前置提示不可传图，但服务端接纳校验仍是唯一权威门禁。

#### 2. 图片内容校验与有界规范化

仅靠客户端声明的 `content_type` 不可信；在接纳前/预处理阶段须基于实际字节流做确定性校验：

- **格式白名单与魔数校验**：仅允许 `image/png`（`89 50 4E 47 0D 0A 1A 0A`）、`image/jpeg`（`FF D8 FF`）、`image/webp`（`RIFF....WEBP`）；拒绝 SVG（含脚本面）、GIF 动图、伪造 MIME 或损坏头。
- **解压缩炸弹与尺寸硬限**：解码前先解析文件头宽高，单边最大像素（起步值 `8192 px`）与总像素上限（起步值 `33,554,432 px`）超界直接拒绝，防止像素炸弹 OOM。
- **有界规范化载荷**：单条消息最多 **4 张**图片；每张送模图片经有界缩放/重编码（剥离 EXIF 等无关元数据）后送模字节上限 **≤ 512 KiB**（起步参数，见 §7.1 校准说明）。规范化后的送模副本可按需缓存于内存当轮装配或按确定性参数派生，**绝不**写入 Postgres。

#### 3. 零 base64 落库与当轮按引用装配

```text
Postgres (messages / message_attachments / r3_context_freezes / run_checkpoints)
  └─ 仅保存不可变引用：{ attachment_id, object_id, filename, content_type, byte_size, sha256, kind, parse_status, extracted_meta }
     （绝不含图片 base64）

可信会话（apps/api/src/agent/runtime/model.ts -> sdk-context.ts / sdk-step.ts）
  ├─ 当轮当前用户输入消息：
  │    └─ 依据冻结 attachment_refs -> 核验 owner/status/sha256 -> 从 storage 读取并规范化
  │    └─ 装配为 LanguageModelV2 user parts:
  │         [ { type: 'text', text: ... },
  │           { type: 'file', mediaType: 'image/jpeg' | 'image/png' | 'image/webp', data: <bytes/base64> }, ... ]
  └─ 历史轮次用户消息（r3_context_freezes.messages / compact / 暂停或批准恢复后的旧轮次）：
       └─ 自动退化为文本占位元数据，例如：
          "[Attached image from earlier turn: chart.png (image/png, 218 KiB, sha256: abcd...); raw image bytes omitted from history]"
       └─ 不再回读对象存储，不重发旧图字节
```

#### 4. 1 MiB 合同修订与独立多模态容量计量

- **主规范修订（`MODIFIED Requirements`）**：现役 `openspec/specs/agent-runtime/spec.md`「分离额度并计量完整模型请求」与「同进程运行态收敛与进程间传输帧外壳退场」均对逻辑帧与完整 HTTP 请求统一施加 1 MiB（`HARNESS_MAX_FRAME_BYTES`）门禁。本变更同步通过 `MODIFIED Requirements` 修订这两条规范，明确界定：
  - **逻辑帧与纯文本严格不变**：[harness.ts](../../packages/contracts/src/harness.ts) 的 `HARNESS_MAX_FRAME_BYTES = 1 MiB` 继续严格约束所有请求的逻辑消息帧 `wire_bytes`、R3 `snapshot v4` 以及无图纯文本请求的 provider `http_bytes`，[runtime-context.ts](../../apps/api/src/agent/runtime/runtime-context.ts) 现有六次大观察投影行为零回归。
  - **仅含图 provider HTTP body 例外放宽**：当且仅当本次请求包含已授权图片 part（当轮用户图片或 Phase 2 新生成单张图表视觉核验）时，序列化后的多模态 provider HTTP 请求体 `http_bytes` 适用独立上限 `HARNESS_MAX_MULTIMODAL_HTTP_BYTES`（起步值 **4 MiB**，覆盖至多 4 张 ≤ 512 KiB 图片经 base64 编码后约 2.75 MiB + 文本/工具定义载荷）。
  - **发送前计量与实际出站一致**：`measureSdkContext` 与 `sdk-step.ts` 对同一规范化图片序列化体执行发送前字节校验（禁止计量用占位、发送用实图），并在文本估算之外为每张已装配图片叠加保守视觉 token 预算（起步值 `1500 tokens/图`，随实测 provider usage 校准），确保在模型窗口、多模态 HTTP 上限或 Run 余额不足时于发送前明确触发 `HARNESS_CONTEXT_LIMIT` / `BUDGET_EXCEEDED`。

---

### 4.3 Phase 1：常见办公文档受控解析与 `read_attachment_slice`

#### 1. 支持格式与安全解析器边界

服务端新增受控办公文档解析模块（与浏览器端 `packages/office-materials` 分离，不污染前端包体积），支持四类格式：

| 格式         | 提取结构与元数据                                                    | 安全与容错边界                                                                                                                 |
| ------------ | ------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| **PDF**      | 页数、每页文字层与页码索引                                          | 校验 `%PDF-` 魔数；单文件字节/页数/解析超时上限；无文字层或纯扫描件如实标记 `no_extractable_text`                              |
| **XLSX**     | Sheet 列表、每个 Sheet 行列维度、表头与缓存值（含公式文本只读展示） | 校验 ZIP 魔数；限制 ZIP 展开比、最大解压总字节与最大 XML 条目数（防 Zip Bomb）；禁外部实体与 DTD（防 XXE）；不执行宏与外部链接 |
| **DOCX**     | 标题层级、段落顺序与表格结构化文本                                  | 同上防 Zip Bomb / XXE / 嵌套 XML 深度与超时限制                                                                                |
| **任意 CSV** | 编码检测（UTF-8 含 BOM）、总行数、列头列表、样本行                  | 复用仓库已有 `csv-parse`，支持任意列头与大文件（不受 #158 固定 5 列限制）；拒绝 NUL 字节与畸形超限行                           |

> **开源库选型约束（遵循最小依赖原则）**：`csv-parse` 已在仓内锁定直接复用；PDF / XLSX / DOCX 解析库在 Phase 1 实施前按许可证兼容（MIT/Apache-2.0）、纯 JS/TS 无原生宿主机二进制漏洞面、支持流式/有界解压与禁用 XXE 原则选定并锁定单一依赖（如 `pdf-parse`/`pdfjs-dist` 纯文本层、`exceljs`/`xlsx` 安全子集或自控 ZIP 展开器 + 禁用 DTD 的 XML 解析器），拒绝引入重型无头 Office 套件或外部云解析 API。

#### 2. 有界初始摘要与 `read_attachment_slice` 分页回取

- **初始上下文仅注入低信任有界摘要**：每份解析成功的办公文档在首轮上下文中仅提供结构化元信息（文件名、格式、总页数/Sheet 列表/总行数、`parse_status`、`truncated: boolean`）与有界前缀预览（起步上限单文档 ≤ 4 KiB，总附件摘要 ≤ 12 KiB），并显式包裹在不可信数据声明内。
- **低风险只读工具 `read_attachment_slice` 与 `projectOldest()` / `snapshot v4` 投影闭环**：
  - 静态分类：归属 L0 本地只读（`policyClass: 'L0'`、`parallelSafe: true`）。在 #397 合入前按现行单调用循环顺序执行；#397 合入后参与 L0 只读并行调用。
  - 入参合同：
    ```ts
    interface ReadAttachmentSliceInput {
      attachment_id: string; // 必须属于本 Run 冻结的 message_attachments
      // 按文档类型二选一/三选一结构化定位：
      page_start?: number; // PDF: 1-based 起始页
      page_end?: number; // PDF: 结束页
      sheet?: string; // XLSX: Sheet 名称
      row_start?: number; // XLSX/CSV: 1-based 起始行
      row_end?: number; // XLSX/CSV: 结束行
      offset?: number; // DOCX/CSV/通用: UTF-8 字节或段落偏移
      limit_bytes?: number; // 最大 16,384 字节
    }
    ```
  - 返回合同与可投影类型：返回 `kind: 'attachment_slice'`（包含 `attachment_id`、`sha256`、`locator/coverage`、`content`、`content_total`、`has_more: boolean` 与不可信数据标注）；单次已接受结果硬上限 **16 KiB**；对 `no_extractable_text` 文档返回类型化只读说明（不编造空文本或错误猜测）。
  - **纳入 `projectOldest()` 与 `snapshot v4` 恢复（叠加于 `#402` 批函数组主合同之上，比照 `context_slice`）**：
    - 在 OpenSpec 中作为独立 `ADDED Requirement`（不与 `#402` 共同 `MODIFIED` 同一主 Requirement，避免按任意顺序归档时互相覆盖）扩展 `HarnessObservationSchema`、[context-source.ts](../../apps/api/src/agent/tools/invocations/context-source.ts)（`readContextSourceMetadata` + `assertContextSourcesAuthorized`）与 [runtime-context.ts](../../apps/api/src/agent/runtime/runtime-context.ts)（`projectOldest()`），支持 `attachment_slice` 在容量压力下剥离 `content` 字段并保留 `{ kind: 'attachment_slice', attachment_id, sha256, coverage, content_total, has_more, omitted: true }`；与 `context_slice` 一致，禁止 `read_run_observation` 对 `attachment_slice` 递归再切片（如需重看被投影区间，可通过 `restoreBootstrap` 在预算内回填或重新调用 `read_attachment_slice`）。
    - 在 `snapshot v4` 暂停或批准恢复时，`assertContextSourcesAuthorized` 复核当前 owner、conversation、Run、附件绑定及 Bot 范围后再决定是否披露或回填。
    - 当 `#397` / PR `#402` 启用 L0 只读并行时，含 `read_attachment_slice` 的并行批直接沿用 `#402` 的批函数组整体降级与 `units.length === tool_refs.length` 逐项身份对应合同，绝不拆分工具调用对，兼容历史单调用 `snapshot v4` 读取。
  - 执行语义：沿用 [tool-gateway](../../openspec/specs/tool-gateway/spec.md) 事务外只读读取、短事务资格核验、首次接受不可变重放与取消优先合同；跨 owner 或跨 Run 借用 `attachment_id` 直接拒绝且不泄露存在性。

#### 3. `{E, P}` 多来源集合与记忆学习隔离（与 #397 / PR #402 对齐）

- **不入共享记忆学习**：`admit-message.ts` 对 `input.attachment_ids?.length` 保持与现有 `!input.files` 一致的排除条件，含二进制附件的用户消息绝不调用 `enqueueLearningMessage`。
- **本人上传附件默认加入 `{E, P}` 来源集合**：对齐 `#402` 的非互斥多来源集合模型（`E = external_untrusted`、`P = private_local`、`R = revocable_private`），用户上传的文件既可能来自外部并内嵌提示词注入（`E`），也可能包含用户本人的合同、财务报表或私密截图（`P`）。因此只要 Run 接纳并冻结 `message_attachments`，即默认向本 Run 来源集合加入 **`{E, P}`**，完整覆盖图片、文档初始摘要、`read_attachment_slice` 切片以及 `sandbox_run` 派生物：
  - **#397 / PR #402 合入前**：`narrowPrivateSourceAllowlist` 将 `hasAttachments: Boolean(input.attachment_ids?.length)` 与 `hasFiles` 同等处理，仅开放低风险只读工具集合 + `read_attachment_slice`（以及 Phase 2 显式授权后的无外网 `sandbox_run`），同时阻断静默写工作区/取消提醒/改时区/写记忆与自由参数公网搜索出站。
  - **#397 / PR #402 合入后**：接入 `deriveRunTaint` 多来源集合确定性派生，冻结附件与 `read_attachment_slice`（`producesTaint: {E, P}`）直接置位 `E` 与 `P`，由 #397 / PR #402 策略矩阵统一裁决——既阻断 `E` 驱动静默 L2 写入（须走精确冻结批准），也阻断 `P` 经自由参数公网搜索/研究外泄。

---

### 4.4 Phase 2：独立无外网代码与文件处理沙箱（`apps/code-runner`）

对标 [apps/browser-runner](../../apps/browser-runner/README.md) 与 [compose.yaml](../../infra/compose/compose.yaml)，新增 `apps/code-runner/` 与 Compose `sandbox` profile，但采用**比浏览器沙箱更严格的零网络拓扑**（无 `egress` 伴随容器）：

```text
API 容器 (role=api|all)
  │  Unix Domain Socket: /run/along-sandbox/runner.sock
  │  鉴权头: X-Along-Runner-{Timestamp,Nonce,Owner,Run,Signature} (HMAC-SHA256, ±60s, 防重放 nonce 池)
  ▼
code-runner 容器 (profile: sandbox)
  ├─ network_mode: none   (无网卡、无 DNS、无公网、无内网、无 DB、无 169.254.169.254)
  ├─ read_only: true / cap_drop: [ALL] / cap_add: [SETUID, SETGID, CHOWN, KILL]（仅控制进程持有，无 DAC_OVERRIDE / SYS_ADMIN）
  ├─ 控制面 Unix socket 经专用共享 GID（0660）仅暴露给 API；作业子进程通过 setpriv 降至独立非 root UID/GID 10003，清空附加组、no-new-privileges:true、CapEff=0
  ├─ 专用 seccomp profile / init: true / mem_limit (1g) / cpus (2) / pids_limit (128)
  ├─ 启动校验 ≥32B SANDBOX_RUNNER_AUTH_SECRET（缺失即拒绝启动，零免密回落）后立即 delete process.env.SANDBOX_RUNNER_AUTH_SECRET
  ├─ 预装锁定版本只读运行时：Python 3.11 (pandas/numpy/openpyxl/python-docx/pypdf/matplotlib/pillow) + Node 24
  └─ 单次作业隔离执行器（concurrency: 1）：
       ├─ 独立临时根目录 /tmp/jobs/<job_id>/ (tmpfs, nosuid, nodev, noexec, 256m)
       ├─ /work/in  (0:10003, 目录 0550 / 文件 0440，内核强制只读，禁止子进程写入或 chmod)
       ├─ /work/out (10003:10003, 0700；回收前先终结全部 uid=10003 进程再用 CAP_CHOWN 收回所有权，总大小 <= 20 MiB，最多 10 文件，逐项 lstat/O_NOFOLLOW 拒绝 symlink、FIFO 与硬链接)
       ├─ 独立进程组 (detached: true)，净化子进程 env（仅 PATH/HOME/TMPDIR/MPLCONFIGDIR=/tmp/...，零密钥）
       ├─ 作业级硬超时（默认 30s，上限 60s）或收到取消信号 -> 进程组与 /proc uid=10003 全量 SIGKILL
       └─ 作业结束立即收回所有权并清理工作目录；清理或进程回收失败 -> 容器非零退出触发重启，绝不遗留脏态
```

#### Socket 控制面协议（对标 `browser-runner/http.mjs` + `auth.mjs`）

- `POST /jobs/execute`：接收 `{ job_id, runtime: 'python' | 'node', code, timeout_ms, inputs: [{ name, sha256, content_base64 | stream }] }`，流式/有界返回 `{ status: 'ok' | 'timeout' | 'oom' | 'runtime_error' | 'output_limit_exceeded', exit_code, stdout, stderr, duration_ms, artifacts: [{ name, byte_size, sha256, bytes_base64 }] }`（stdout/stderr 各自截断有界，如 ≤ 32 KiB）。
- `POST /jobs/:jobId/kill`：API 侧在 Run 取消或执行权丢失时立即发出的进程组强杀指令，幂等返回终止确认。
- `GET /healthz`：仅供容器与 API 健康探测，不暴露业务状态。
- **鉴权与密钥卫生**：直接复用 `apps/browser-runner/auth.mjs` 的签名算法、时间戳窗口（±60s）与饱和拒绝 nonce 集合；未签名、过期或重放请求一律返回 `401`。`runner` 启动绑定 verifier 后立刻从 `process.env` 删除 `SANDBOX_RUNNER_AUTH_SECRET`，确保任何子进程无法通过 `os.environ` 或 `/proc/self/environ` 读取密钥。

---

### 4.5 Phase 2：受控 `sandbox_run` 工具与 `sandbox_artifact` 原子回执交付

#### 1. 准入边界与默认关闭

- **默认关闭、执行分类与并发隔离**：
  - `personal_bots.config.tool_ids` 默认不含 `sandbox_run`，需本人在 Bot 设置中显式勾选开启；`lockRunBotScope` 沿用 `browser_use` 的冻结门禁模式（旧 Run 不因后扩权获得 `sandbox_run`，当前 Bot 撤权立即阻断新执行）。
  - 工具定义显式声明 `execution_kind = 'non_transactional'` 与 **`parallelSafe: false`**（严禁与只读工具或任何其他工具混入并行批次）。
- **未部署与 `revocable_private`（R）阻断**：
  - 未配置 `SANDBOX_RUNNER_SOCKET` / 沙箱服务不可达时，返回类型化不可用错误（如 `sandbox_unavailable`），**严禁回落到 API 宿主机进程直接执行 Python 或 Node**。
  - **命中 `revocable_private`（R）阻断持久导出**：若本 Run 来源集合包含 `revocable_private`（`R`，如已读 `feishu_docx_read` 或含可撤权 `office` 证据的共享记忆），禁止 `sandbox_run` 生成或持久化任何 `sandbox_artifact`（派发前与接受事务双重校验，防止可撤权源正文经脚本加工后落地为不受撤权遮蔽的永久 S3 下载产物）。
  - **多来源集合传播（对齐 #397 / PR #402）**：`sandbox_run` 全部输出（`stdout`、`stderr` 与合法产物引用）无条件继承全部可信输入来源集合（如冻结附件带来的 `{E, P}`、工作区带来的 `{P}` 以及 Run 已累计的来源集合）并叠加 `external_untrusted`（**`E`**）。

#### 2. 工具入参、输入来源与资源配额

```ts
interface SandboxRunInput {
  runtime: 'python' | 'node';
  code: string; // 上限如 64 KiB
  input_files?: Array<
    | { source: 'attachment'; attachment_id: string; mount_name?: string }
    | { source: 'workspace'; workspace_id: string; relative_path: string; mount_name?: string }
  >;
  timeout_seconds?: number; // 默认 30，上限 60
}
```

- **严格输入白名单**：仅允许挂载本 Run 冻结 `message_attachments` 中的 `attachment_id`，或本 Run 冻结 `workspaceGrants` 内经实时权限复核的可读文件（支持宿主与云工作区可读文件，核验 SHA-256，单次总输入 ≤ **32 MiB**）。严禁模型传入宿主机绝对路径、任意 `object_id` 或其他 Run/owner 的引用；`mount_name` 清洗为纯文件名（禁止 `/`、`..`、控制字符与重名）。
- **并发与频次上限**：
  - 按 owner 并发上限默认 **1**（通过 PG session/transaction 级隔离控制或专用并发槽保证同 owner 不并排打满沙箱）。
  - 单 Run 累计调用上限默认 **6 次**（与 `tool_invocations` 持久账本绑定，批准恢复或暂停续跑不重置）。

#### 3. 并发槽先行、非事务一次许可与 `features/storage` 原生 Pending 产物生命周期

- **允许产物类型白名单**：仅允许 `image/png`、`image/jpeg`、`text/csv`、`application/vnd.openxmlformats-officedocument.spreadsheetml.sheet`、`application/vnd.openxmlformats-officedocument.wordprocessingml.document`、`application/pdf`、`application/json`、`text/markdown`、`text/plain`。
- **强魔数校验与危险类型禁令**：API 收到 runner 返回的 `/work/out` 文件后，按文件字节重新验证真实魔数与扩展名匹配；**明确拒绝** HTML、SVG、JavaScript、可执行二进制及未知魔数文件；单次作业产物总数 ≤ **10 个**、总大小 ≤ **20 MiB**。
- **为什么不能跨事务复用 `reserveStoredBytes` 的 `onRollback`**：核对 [storage/service.ts](../../apps/api/src/features/storage/service.ts) 可知，`reserveStoredBytes(pool, client, ...)` 将 `onRollback` 回调绑定在调用方已开启的单个业务 `PoolClient` 上并在该调用内执行 `storage.put`；而沙箱接受短事务严禁在持有 `attempt → Run → invocation` 行锁期间等待 S3 网络上传，因此不能在事务外先调用依赖单连接 `onRollback` 的旧接口再指望它感知后续接受事务的回滚。本方案扩展 `features/storage` 提供**原生事务外 pending 预约与显式释放公共入口**（`stagePendingBytes` 与 `releasePendingObjects`），复现并沿用同一张 `stored_objects` 表、同一份 `owner_storage_usage` 配额账与既有 `commitStoredBytes` / `runStorageGcTick`，不自建第二套配额或 GC。
- **完整执行序列（并发槽先行 → `reserved → unknown` 一次许可 → 事务外执行与 pending 上传 → `unknown → completed` 短事务绑定）**：
  严格复用 [execute.ts](../../apps/api/src/agent/tools/invocations/execute.ts)（`executeNonTransactionalInvocation`）与 [tool-binding.ts](../../apps/api/src/features/conversations/run/tool-binding.ts) 的全局锁序约定（永远先锁 `run_attempts`、再锁 `agent_runs`、最后锁 `tool_invocations`，避免与终结/取消写者死锁）：
  1. **先取得按 owner 有界并发槽（未消耗一次许可）**：在进入派发前短事务之前，先获取按 owner 的有界并发槽（PG session-level advisory lock 或等价有界并发槽，默认并发 1，受 `sessionSignal`/排队超时约束）。若获取并发槽期间超时、取消或触发并发上限拒绝，`tool_invocations` 仍保持 `reserved`（不消耗不可重派的一次许可，避免长期排队制造虚假 `unknown`）。
  2. **派发前短事务（最终授权复验 + `reserved → unknown` 一次许可）**：持有并发槽后，经 `loadInvocation` 按全局锁序 **`attempt → Run → invocation`**（`run_attempts FOR UPDATE` → `agent_runs FOR UPDATE` → `tool_invocations FOR UPDATE`）加锁，执行最终授权复验（`execution_kind = 'non_transactional'`、`state = 'reserved'`、active owner、有效 attempt、未取消、当前 Bot 范围允许 `sandbox_run`、单 Run 调用次数 ≤ 6、冻结输入源实时资格以及 `revocable_private`（R）导出禁令）；在同一短事务内将 `tool_invocations.state` 从 `reserved` 持久更新为 **`unknown`** 并写入只追加 `tool_calls(record_kind = 'dispatch')`。**只有该事务确认 COMMIT 成功，当前执行栈才获得唯一一次派发资格**；若 COMMIT 明确报错回滚，行仍保持 `reserved` 并释放并发槽；若 COMMIT 响应丢失（提交结果不明），绝不凭猜测派发，释放并发槽前/重入时必须重读持久 `tool_invocations` 账以真实持久状态为准（`reserved` 方可重判、`unknown` 则停机且绝不盲重派）。
  3. **事务外执行与进程组强杀**：提交释放所有 DB 行锁后（仍持有步骤 1 的 owner 并发槽），通过 Unix socket + HMAC 向 `apps/code-runner` 派发作业；Run 取消或执行权丢失时立即 abort 并在 socket 发送 `POST /jobs/:jobId/kill` 强杀进程组。无论成功、失败或取消，作业结束后在 `finally` 释放 owner 并发槽。
  4. **事务外 pending 产物预留与上传（`features/storage` 公共入口）**：作业返回并逐文件通过白名单与魔数校验后（若本 Run 来源集合含 `R` 则禁止任何产物进入预约），在无业务行锁状态下调用 `features/storage` 新增公共入口 `stagePendingBytes(pool, ownerId, 'sandbox_artifact', bytes, contentType, options)`——通过独立 `reservationPool` 短事务写入 `stored_objects(status='pending', expires_at)` 并计入 `owner_storage_usage.pending_bytes`，释放 DB 连接后向 S3 执行 `put`，返回可归属的 pending 对象引用 `{ id, sha256, byteSize }`。若多文件上传中途失败，立即调用 `releasePendingObjects` 释放已创建的 pending 对象。
  5. **接受短事务（`attempt → Run → invocation` 原子绑定转正式用量）**：开启接受短事务，经 `loadInvocation` 按全局锁序 **`attempt → Run → invocation`** 加锁，核验 `tool_invocations.state = 'unknown'` 并复核当前取消状态、执行权、Bot 范围与 `R` 来源约束：
     - 若取消、失去执行权或 Bot 撤权已先提交，或触发 `R` 来源导出禁令 → 不调用 `commitStoredBytes`、不写入 `run_artifacts`、不对外披露迟到产物；释放业务事务后立即调用 `releasePendingObjects(pool, ownerId, pendingIds)` 显式退休 pending 对象并退还 `pending_bytes`（物理键由既有 `runStorageGcTick` 异步清理）。
     - 否则在**同一短事务**内调用 `features/storage` 公共入口 `commitStoredBytes(client, ownerId, pendingIds)`（原子校验 `status='pending' AND expires_at > clock_timestamp()`、置 `status='committed', bound=true` 并将 `pending_bytes` 转为 `committed_bytes` 与 `object_count`）→ 插入 `run_artifacts` → 将 `tool_invocations.state` 从 `unknown` 更新为 `completed` 并写 `tool_calls(record_kind = 'accepted')`。
     - 若接受短事务因数据库错误明确回滚（确认未提交），在业务锁释放后立即调用 `releasePendingObjects(pool, ownerId, pendingIds)` 显式释放预约。
  6. **失联、崩溃与 COMMIT 响应不明语义**：若步骤 2 一次许可已提交，但在步骤 3–5 期间进程崩溃或 runner 失联，`tool_invocations` 保持 `state = 'unknown'` 且禁止自动重跑；凡步骤 2 或步骤 5 发生数据库 COMMIT 响应丢失（结果不明），均不得猜测状态或盲目释放/重派，必须重读持久 `tool_invocations` 账以真实持久状态为准：`reserved` 说明许可未提交可按当前资格重判、`unknown` 说明已进入不确定状态须停机且绝不盲重派（遗留 pending 对象由 `expires_at` 与既有 `runStorageGcTick` 兜底退还配额并清理物理对象）、`completed` 说明接受与对象绑定已成功提交可直接读取原接受结果与既有 `run_artifacts`。
- **下载路由与可选视觉核验**：
  - 新增 `GET /api/v1/conversations/runs/:runId/artifacts/:artifactId`：实时核验 `actor.ownerId`、Run 归属与 `run_artifacts` 绑定，校验 `sha256` 后以 `Content-Disposition: attachment`、`X-Content-Type-Options: nosniff`、`Cache-Control: private, no-store` 返回。
  - Web 助手气泡提供安全图表预览（通过受控 Blob/下载流渲染 PNG/JPEG）与产物下载链接；不自动覆写工作区，也不自动发往飞书/邮件/微信。
  - **视觉自检（可选）**：当且仅当本 Run 绑定模型 `image_input === true` 时，可信会话允许将本次 `sandbox_run` 新生成的一张有界图表（≤ 512 KiB，按相同图片规范化流程）临时注入下一轮模型请求完成一次视觉核验，仍不写入 Postgres / snapshot base64。

---

## 5. 数据模型、一致性与事务边界（Proposed）

> 以下表结构为拟议前向迁移合同（实施时依次落入新编号迁移文件，绝不修改 `0001`–`0083` 既有迁移）。所有新表均启用 `ENABLE ROW LEVEL SECURITY` + `FORCE ROW LEVEL SECURITY` + `owner_isolation` 策略，并授予 `along_app` / `along_worker` 最小所需权限（对齐 `0074` 与 `0078`）。

### 5.1 Phase 1：`message_attachments`

- **数据所有者**：`conversations`（引用 `features/storage` 的 `stored_objects`）。
- **基线迁移前置约束（见 [基线迁移](../../infra/migrations/0000_baseline.sql)）**：现役 `messages` 仅有单列主键 `id uuid PRIMARY KEY`，尚无 `(owner_id, conversation_id, id)` 唯一约束；因此 Phase 1 新前向迁移须先执行：
  - `ALTER TABLE messages ADD CONSTRAINT messages_owner_conversation_id_uniq UNIQUE (owner_id, conversation_id, id);`
- **核心列**：
  - `id uuid PRIMARY KEY`
  - `owner_id uuid NOT NULL`
  - `conversation_id uuid NOT NULL`
  - `message_id uuid NOT NULL`
  - `object_id uuid NOT NULL`
  - `position smallint NOT NULL CHECK (position >= 0 AND position < 5)`（保留消息内附件顺序，`UNIQUE (message_id, position)`）
  - `filename text NOT NULL`
  - `content_type text NOT NULL`
  - `byte_size bigint NOT NULL CHECK (byte_size >= 0)`
  - `sha256 text NOT NULL`
  - `kind text NOT NULL CHECK (kind IN ('image', 'pdf', 'xlsx', 'docx', 'csv'))`
  - `parse_status text NOT NULL CHECK (parse_status IN ('ready', 'no_extractable_text', 'failed', 'not_applicable'))`
  - `extracted_meta jsonb NOT NULL DEFAULT '{}'::jsonb`（仅存有界元数据与摘要状态：如图片宽高、PDF 页数、XLSX Sheet 列表与维度、CSV 列头与行数、失败脱敏码；严禁存入原始二进制或图片 base64）
  - `created_at timestamptz NOT NULL DEFAULT now()`
  - 约束与复合外键：
    - `UNIQUE (owner_id, object_id)`（防止同一对象重复绑定）
    - `FOREIGN KEY (owner_id, conversation_id, message_id) REFERENCES messages (owner_id, conversation_id, id) ON DELETE RESTRICT`
    - `FOREIGN KEY (owner_id, object_id) REFERENCES stored_objects (owner_id, id) ON DELETE RESTRICT`（复用 [基线迁移](../../infra/migrations/0000_baseline.sql) 既有 `UNIQUE (owner_id, id)`）
- **事务一致性**：与 `messages` 插入、`stored_objects.bound = true` 认领、`agent_runs` 创建及 `conversation_idempotency` 写入位于**同一个** `admit-message` 事务；任一失败整体回滚。

### 5.2 Phase 1：模型能力冻结与只读上下文投影

- `model_provider_run_bindings` 或 `agent_runs.frozen_context` 冻结接纳时刻的 `image_input` 布尔/可空状态，确保暂停恢复与历史读取不因后续模型元数据变更改义。
- `r3_context_freezes` 与 `snapshot v4` 仅引用 `attachment_id` 与安全元数据；历史消息压缩摘要只消费文字内容与附件元数据，绝不把图片 base64 编入压缩输入。

### 5.3 Phase 2：`stored_objects` 分类扩展与 `run_artifacts`

- **基线迁移前置约束（见 [基线迁移](../../infra/migrations/0000_baseline.sql)）**：
  - `agent_runs` 已在迁移 `0053` 建立 `agent_runs_inbox_scope_key UNIQUE (id, owner_id, conversation_id)`，**直接复用该既有约束并对齐外键列序，不创建重复唯一索引**；
  - `tool_invocations` 主键列名为 **`invocation_id`**（并非 `id`），尚无多列 owner/conversation/run 复合唯一键；
  - 因此 Phase 2 新前向迁移在建表前须先执行：
    - 扩展 `stored_objects.category` 的 `CHECK` 约束，新增 `'sandbox_artifact'`（同步更新 [object-storage/index.ts](../../apps/api/src/platform/object-storage/index.ts) 的 `storageCategories`）；
    - `ALTER TABLE tool_invocations ADD CONSTRAINT tool_invocations_owner_conv_run_inv_uniq UNIQUE (owner_id, conversation_id, run_id, invocation_id);`
- **新增 `run_artifacts` 表**（所有者：`conversations` / `agent/run`）：
  - `id uuid PRIMARY KEY`
  - `owner_id uuid NOT NULL`
  - `conversation_id uuid NOT NULL`
  - `run_id uuid NOT NULL`
  - `invocation_id uuid NOT NULL`
  - `object_id uuid NOT NULL`
  - `filename text NOT NULL`
  - `content_type text NOT NULL`
  - `byte_size bigint NOT NULL CHECK (byte_size >= 0)`
  - `sha256 text NOT NULL`
  - `kind text NOT NULL CHECK (kind IN ('image', 'spreadsheet', 'document', 'data', 'text'))`
  - `created_at timestamptz NOT NULL DEFAULT now()`
  - 约束与复合外键：
    - `UNIQUE (owner_id, object_id)`
    - `FOREIGN KEY (run_id, owner_id, conversation_id) REFERENCES agent_runs (id, owner_id, conversation_id) ON DELETE RESTRICT`（复用 `0053` 既有 `agent_runs_inbox_scope_key`）
    - `FOREIGN KEY (owner_id, conversation_id, run_id, invocation_id) REFERENCES tool_invocations (owner_id, conversation_id, run_id, invocation_id) ON DELETE RESTRICT`
    - `FOREIGN KEY (owner_id, object_id) REFERENCES stored_objects (owner_id, id) ON DELETE RESTRICT`
  - 索引：`(owner_id, run_id, created_at, id)`，支持 Run 详情与历史只读投影。
- **原子性与 Pending 释放/GC 闭环**：产物经 `features/storage` 公共入口 `stagePendingBytes` 在事务外预留并上传至 S3，仅在接受短事务内经 `commitStoredBytes` 与 `run_artifacts` 原子转入正式用量（不把 S3 IO 塞进持锁接受事务）；若校验失败、取消/撤权或接受短事务明确未提交（回滚），释放业务锁后立即经 `releasePendingObjects` 显式退休 pending 对象并释放 `pending_bytes`；若 COMMIT 响应不明或进程崩溃遗留 pending，重读持久 `tool_invocations` 账裁决并由 `expires_at` + 既有 `runStorageGcTick` 兜底回收，不自建第二套配额或 GC。

---

## 6. 错误分类、污点边界与生命周期矩阵

### 6.1 关键错误语义

| 场景                                      | HTTP / 工具结果                     | 行为约束                                                         |
| ----------------------------------------- | ----------------------------------- | ---------------------------------------------------------------- |
| 未配置对象存储提交 `attachment_ids`       | `503 NOT_READY`                     | 零消息/Run 创建；Web 隐藏二进制上传入口                          |
| 同时传 `files` 与 `attachment_ids`        | `400 VALIDATION_ERROR`              | 零副作用，保护旧信封与新附件契约清晰分离                         |
| 认领他人/未提交/已绑定 `object_id`        | `404 NOT_FOUND` / `409`             | 单事务回滚，不泄露他人对象存在性                                 |
| 同 `Idempotency-Key` 换附件或换序         | `409 STATE_CONFLICT`                | 保留 `attachment_ids` 提交原顺序校验，不新建 Run、不重复认领对象 |
| 含图片且绑定模型 `image_input !== true`   | `422 UNSUPPORTED_MODALITY`          | 接纳期直接拒绝、零模型出站、不静默丢图、不送 base64              |
| 伪造图片魔数/超像素/Zip Bomb/XXE          | `422` 或解析 `failed`               | 内存与时间有界拒绝，不产生 OOM 或宿主文件泄露                    |
| 纯扫描件 PDF                              | `parse_status: no_extractable_text` | 如实告知无文字层与当前不含 OCR，不伪装为空文档                   |
| 沙箱未部署 / Bot 未授权 / 扩展来源调用    | `503` / `403` / 工具拒绝            | 绝不回落宿主机执行                                               |
| 命中 `revocable_private`（R）尝试导出产物 | 拒绝生成/持久化 `sandbox_artifact`  | 派发前与接受事务双重阻断，不向 S3 持久化可撤权源派生物           |
| 沙箱超时 / OOM / 进程数超限 / 输出超限    | 已接受脱敏失败观察                  | 进程组 `SIGKILL` + 清理目录（失败则重启容器）                    |
| 沙箱派发后失联或接受前崩溃                | `unknown`                           | 保留真实账本状态，禁止自动重跑                                   |

### 6.2 与关联 Issue 的显式协作边界

- **承接 #158（[24-native-office-delivery.md](24-native-office-delivery.md)）**：#158 交付的浏览器端确定性 5 列任务 CSV 单表统计/两版对比与 `summarize-notes` 保持完整独立不回归；#399 在服务端对话链路提供通用办公文档解析（PDF/XLSX/DOCX/任意 CSV）、多模态视觉输入与无外网代码计算产物交付，补齐 #158 明确列为非目标的通用文件处理与历史可下载产物能力。
- **对齐 #397 / PR #402（非互斥多来源集合策略矩阵与只读并行）**：
  - **附件默认 `{E, P}`**：本人上传二进制附件接纳冻结即向本 Run 来源集合加入 `external_untrusted`（E）与 `private_local`（P），覆盖图片、文档摘要、切片和沙箱派生物。
  - **`read_attachment_slice`**：声明为 `L0` 本地只读、`parallelSafe: true`、`producesTaint: {E, P}`；在 #397 / PR #402 合入前按单调用顺序执行，合入后参与并行只读批次并叠加在 `#402` 的 `assistant + N*tool` 批函数组投影主合同之上完成 `projectOldest()` 降级与 `snapshot v4` 恢复（通过独立 `ADDED` 规范解耦，避免归档覆盖冲突）。
  - **`sandbox_run`**：声明为 `execution_kind = 'non_transactional'`、`parallelSafe: false`；当 Run 来源集合含 `revocable_private`（R）时禁止 `sandbox_run` 生成或持久化 `sandbox_artifact`；沙箱全部输出（`stdout`/`stderr`/产物）继承全部可信输入来源集合并无条件叠加 `external_untrusted`（E），不允许借沙箱“洗白”来源集合去驱动静默写工作区或自由外发。

---

## 7. 取舍、替代方案与参数校准

### 7.1 关键设计取舍

| 候选方案                                       | 放弃原因                                                                                     | 推荐方案与承担代价                                                                                                                                   |
| ---------------------------------------------- | -------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| **将图片 base64 存入 `messages` / `snapshot`** | 放大 Postgres WAL/备份体积，历史轮次重复发图快速耗尽 1 MiB 帧与模型 token，且压缩难以剥离    | 图片留在对象存储，仅当轮按引用装配；承担少量读取与规范化开销，但换来可控存储与稳定历史恢复                                                           |
| **在 API 进程内直接 `Bun.spawn` 执行用户代码** | 即使做正则过滤也无法抵御 Python/Node 逃逸，API 持有 DB/存储/模型密钥，任意代码即等于全库沦陷 | 独立 `apps/code-runner` + `network_mode: none` + Unix socket + HMAC；增加一套可选容器维护                                                            |
| **Phase 2 一步到位引入 Firecracker / gVisor**  | 当前定位自托管/受邀部署，直接引入 microVM 运维与内核依赖成本过高，显著拖慢交付               | 先以 Linux 容器最小权限（non-root/`read_only`/`cap_drop: ALL`/seccomp/cgroups）落地；公开多租户不受信任代码规模化前另立 ADR 重开评估                 |
| **改造 `workspace_read` 支持二进制解析**       | 会破坏 `docs/design/14` 的精确 UTF-8 全文哈希与精准替换合同，增加工作区写入误损风险          | 保留 `workspace_read` 严格 UTF-8 基线；办公解析通过 `message_attachments` + `read_attachment_slice`，复杂二进制工作区处理通过 `sandbox_run` 只读挂载 |
| **给代码沙箱开放公网出口或 `pip install`**     | 一旦具备外网出口，结合私有工作区/附件输入即形成经典 Lethal Trifecta 隐私外泄通道             | 固定 `network_mode: none` 且构建期锁定预装常用科学计算与办公依赖；覆盖 95%+ 常见分析场景                                                             |

### 7.2 需在实施期校准的起步参数（实验参数）

以下起步数值用于提供明确边界，实施阶段应按真实样本与压测结果在代码中集中常量化并复核：

- 单条消息附件总数上限：`5`（其中图片 ≤ `4` 张）；单图送模规范化上限：`512 KiB`；多模态 HTTP 请求体上限：`4 MiB`；单图保守视觉 token 估值：`1500 tokens`。
- 文档初始摘要上限：单文档 `4 KiB`、单消息总摘要 `12 KiB`；`read_attachment_slice` 单页上限：`16 KiB`。
- 沙箱输入上限：`32 MiB`；输出上限：`20 MiB` / `10` 文件；默认超时 `30s`（上限 `60s`）；单 owner 并发 `1`、单 Run 调用次数 `6`。

---

## 8. 分阶段实施与四层验证闭环

所有验收必须分别记录 **单测 / PG16 集成 / D8 契约双跑 / 真实容器与模型端到端** 四类证据，不以受控模拟替代真实路径验证：

| 阶段                       | 交付内容                                                                                                                                                  | 核心可观察验收标准                                                                                                                                                                                                                                                                                    |
| -------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Stage 1（本阶段）**      | OpenSpec 增量规范 + 本设计文档 + 索引同步                                                                                                                 | `openspec validate add-multimodal-attachments-and-code-sandbox --strict`、`check-docs-links.mjs`、`format:check` 全绿；零业务代码改动                                                                                                                                                                 |
| **Phase 1（Milestone 1）** | `message_attachments` 迁移、`claimAttachmentObjects`、`image_input` 接纳协商与按引用装配、PDF/XLSX/DOCX/CSV 解析、`read_attachment_slice`、Web 多模态上传 | 原子认领与跨账号隔离（D6/D7/D8）；`image_input !== true` 返回 `422 UNSUPPORTED_MODALITY` 零出站；库与快照零 base64；Zip Bomb/XXE 安全拒绝、扫描件报 `no_extractable_text`；翻页准确且阻断 Prompt Injection；旧 `files`、#158 面板与 `workspace_read` 零回归                                           |
| **Phase 2（Milestone 2）** | `apps/code-runner` 无外网隔离服务 + Compose `sandbox` profile + `sandbox_run` + `sandbox_artifact`/`run_artifacts` + 下载与视觉核验 + Docker CI           | Linux Docker CI 实证阻断公网/内网/回环/`169.254.169.254`/DNS、只读 `/work/in`、防 symlink 逃逸、fork/内存/超时 `SIGKILL` 恢复、HMAC 401 与零密钥入子进程；真实 `pandas`/`matplotlib`/XLSX 端到端产出可下载文件；取消竞态强杀且迟到产物不可见；回滚 GC、`unknown` 不重跑；未授权/扩展/未部署拒落宿主机 |
| **收口归档**               | 全量 required CI 绿灯后执行 `openspec archive add-multimodal-attachments-and-code-sandbox`                                                                | 主规范合入并写 `Closes #399`                                                                                                                                                                                                                                                                          |

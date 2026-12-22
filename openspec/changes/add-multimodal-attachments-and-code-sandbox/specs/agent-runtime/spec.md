## MODIFIED Requirements

### Requirement: 分离额度并计量完整模型请求

TypeScript Harness SHALL 分开累计 Run 预算、模型窗口、单次输出上限和完整序列化字节。模型 transport SHALL 计量完整请求（发送前计量与实际出站字节一致），实际 usage 独立记账。逻辑消息帧（`wire_bytes`）、R3 `snapshot v4` 及纯文本请求的完整 provider HTTP body SHALL 严格遵守 1 MiB（`HARNESS_MAX_FRAME_BYTES`）硬上限；仅当次请求包含已授权图片 part（当轮用户图片附件或单张有界新生成沙箱图表）时，序列化后的多模态 provider HTTP body MAY 适用独立多模态 HTTP 字节上限（起步值 4 MiB），并叠加保守图片 token 估算；不得放宽纯文本 HTTP 请求、逻辑帧或快照的 1 MiB 门禁。

#### Scenario: 独立输出与完整边缘（D8/D9）

- **WHEN** 累计余额远大于输出 cap，或完整 tools、角色及函数包装使输入达到窗口或余额边缘
- **THEN** 请求仅使用可行的独立输出额度，无至少一个输出 token 的可信空间时发起零模型请求

#### Scenario: 计量不足与 usage 缺失（D8/D9）

- **WHEN** 输入只有估算或不可计量，或任次 provider 缺 usage，随后批准恢复
- **THEN** 如实标记精度与 unknown usage，保留原迭代和已知账，继续执行精确字节上限

#### Scenario: 最终包装和输出截断（D8/D10）

- **WHEN** 完整请求超过上限，或 provider 明确窗口拒绝或截断输出
- **THEN** 报告容量失败，已得 usage 如实记账，禁止执行截断工具参数、自动重试及报告完成

#### Scenario: 多模态 HTTP 例外与纯文本 1 MiB 隔离（D8/D10）

- **WHEN** 含合规图片 part 的模型请求序列化后 `http_bytes` 超过 1 MiB 但在多模态 HTTP 上限内、而逻辑 `wire_bytes` 与快照仍不超过 1 MiB，或纯文本请求 / 逻辑帧超过 1 MiB，或含图请求超出多模态 HTTP 上限
- **THEN** 合规含图请求按实际发送字节完成发送前计量并叠加保守图片 token 估算后放行；纯文本 HTTP body、任意逻辑帧超 1 MiB 及多模态 HTTP 超限均在发包前以 `HARNESS_CONTEXT_LIMIT` 拒绝且零模型出站

### Requirement: 同进程运行态收敛与进程间传输帧外壳退场

生产 TypeScript Harness 循环与单次 attempt 可信执行会话 SHALL 收敛在 `apps/api/src/agent/runtime/`，完全通过强类型 `session.operations` 执行，不再包含跨进程 NDJSON 帧外壳（`HarnessRequestSchema`/`HarnessReplySchema`/`HarnessCancelSchema`、`session.handleRequest`、`rawFrames`）以及已退役的多协议/多快照兼容层（`harness/v6`/`v7`、`HarnessStartSchema`、`snapshot 1/2/3`、`pause/1`/`pause-memory/1`）。

运行态边界 SHALL 保持以下硬约束：
① `apps/api/src/agent/execution/{contracts.ts,driver/*,result/*,load-approval-decision.ts}` 与既有 D1 依赖边界入口保持不变；
② `packages/contracts` 保留 `HARNESS_MAX_FRAME_BYTES`（1 MiB）、`HARNESS_CONTEXT_PROTOCOL_VERSION`（`harness/v8`）、`HarnessR3ContextStartSchema`（复用有效上下文 `full ?? start.snapshot?.context` 解析，仅当有效输入为 `compact_control`、工具集合为空且无普通委托资格时允许 `trusted_context: null`，覆盖首次启动、压缩预览与摘要后继）、`HarnessR3SnapshotSchema`（`version: 4`）及对外共享 DTO；
③ 逻辑模型输入统一为不含已废弃跨进程字段的进程内输入对象，`measureSdkContext` 计量的逻辑帧（`wire_bytes`）、`v4` 快照与纯文本供应商 `http_bytes` 均独立受 1 MiB 与 256 条消息上限约束；仅当次请求包含已授权图片 part 时，序列化后的多模态供应商 `http_bytes` 例外适用独立多模态 HTTP 字节上限（起步值 4 MiB），且发送前计量与实际发送字节一致；
④ 在真实职责边界保留运行时校验与无副作用拒绝：`writeSnapshot` 与 `pausePoint` 校验 `v4` 快照 schema；`pauseProbe` 的 `auto_compact` 仅接受省略或显式 `true`（非法值如 `false` 拒绝且不改写许可或数据库）；模型输入保留未知 `remaining_tokens` 合法、`max_output_tokens` 为正、256/257 消息边界；`RuntimeState.preview()` 保持耗尽预算 `0` 语义；`emitDelta` 保持增量精确匹配、事务授权、私有披露串行化与统一有界批次路径；
⑤ 保持 `infra/migrations/` 只读红线、安全内核 5 条及迁移至统一 `delegation/1` 运行时的 D1–D10 正式消费者合同。见 `docs/design/01-tech-stack-and-repo-structure.md` §2 与 `docs/design/09-agent-runtime-and-checkpoint.md` §1–§2。

#### Scenario: 进程内运行态通过单一 v8/v4 协议与类型化操作执行且守住 1 MiB 容量边界

- **WHEN** 生产宿主驱动 `delegation/1` + `harness/v8` Run 经上下文计量、流式增量、工具调用、安全点暂停/继续、自动或手动 compact、文档批准挂起恢复或终态提交，并测试 1 MiB、超 1 字节、多字节 UTF-8、256 vs 257 条消息、合规含图多模态 HTTP 例外及流式取消场景
- **THEN** 全程在 `apps/api/src/agent/runtime/` 内通过强类型 `session.operations` 与单一 `v4` 快照完成，逻辑帧、快照与纯文本 HTTP 字节均受 1 MiB 与 256 条消息限制（仅含已授权图片 part 的多模态 provider HTTP body 例外受独立多模态上限约束），取消后阻断后续批次与副作用

#### Scenario: 职责边界校验与迁移后的 D8 正式消费者合同零回归

- **WHEN** 对非法或非 `v4` 快照调用 `writeSnapshot`/`pausePoint`，向 `pauseProbe` 传入非法 `auto_compact: false`，提交非法 `max_output_tokens` 或伪造 `emitDelta`，或执行迁移至 `delegation/1` 的全部 D8 正式消费者用例
- **THEN** 非法操作在对应边界被类型化拒绝且零副作用；文档批准挂起恢复、文档拒绝当场终结、提醒直接创建与独立批准事务、取消、重放、严格 DTO、工具拒绝、工作区编辑/冲突/未知/无回读、6 份大文档上下文、时区委托与伪造回执验证全部通过

## ADDED Requirements

### Requirement: 附件切片观察纳入确定性投影与恢复校验

在遵循既有「确定性投影不改变事实与调用语义」及 `#402`（#397）批函数组投影主合同的前提下，`read_attachment_slice` 的已接受结果（`attachment_slice`）SHALL 作为可投影观察类型接入 `projectOldest()`、`readContextSourceMetadata` 与 `snapshot v4` 恢复校验：容量压力下投影时剥离正文并保留 `attachment_id`、`sha256`、覆盖范围、长度与 `omitted: true` 元数据，不可经 `read_run_observation` 递归再切片。当 `#402` 批读并行启用时，含 `read_attachment_slice` 的并行批 SHALL 叠加遵循 `#402` 的批函数组整体降级与 `units.length === tool_refs.length` 逐项身份对应规则，且在 `snapshot v4` 暂停或批准恢复前经 `assertContextSourcesAuthorized` 复核 owner、conversation、Run、附件绑定及当前 Bot 范围。设计见 [design/28](../../../../../docs/design/28-multimodal-attachments-and-code-sandbox.md) §4.3。

#### Scenario: 附件切片容量投影与 v4 快照恢复复验（D6/D8）

- **WHEN** 多轮 `read_attachment_slice` 观察在容量压力下进入 `projectOldest()`，或 Run 随后在暂停/批准等待点按 `snapshot v4` 恢复
- **THEN** 已读 `attachment_slice` 剥离正文并保留可核验元数据（不可经 `read_run_observation` 递归切片）；恢复时 `assertContextSourcesAuthorized` 复核归属与权限并按预算回填，不破坏历史单调用 `snapshot v4` 读取

#### Scenario: 与 #402 并行读批组合时的整组降级（A3/D6/D8）

- **WHEN** `#402` 并行只读启用且一个并行批包含 `read_attachment_slice`，该批因容量压力触发投影或进入暂停/批准恢复
- **THEN** 遵循 `#402` 批函数组主合同将整批 `assistant + N*tool` 一次转为按原序的数据观察，保持 `units.length === tool_refs.length` 且逐项身份对应，无悬空函数调用或孤立工具结果

### Requirement: 图片输入的接纳期能力协商与无 base64 按轮按引用装配

系统 SHALL 在新 Run 接纳事务内读取并冻结绑定模型的 `image_input` 能力元数据（`true | false | null`）；当消息包含图片附件且绑定模型 `image_input !== true` 时，接纳层 SHALL 直接拒绝并返回 `422 UNSUPPORTED_MODALITY`，零模型出站调用、不静默丢弃图片、不把图片 base64 作为纯文本喂给模型。通过魔数、格式（PNG/JPEG/WebP）与尺寸边界校验并经有界规范化（单图送模载荷 ≤ 512 KiB、单消息最多 4 张）的图片，其原始字节 SHALL 保留在对象存储中，Postgres `messages`、`run_checkpoints`、`r3_context_freezes` 与 `snapshot v4` SHALL NOT 存储图片 base64；仅当轮模型请求由可信会话按冻结附件引用核验 SHA-256 后装配 `{ type: 'file', mediaType, data }` part，历史轮次图片自动退化为元数据占位且不重复发送旧图字节。设计见 [design/28](../../../../../docs/design/28-multimodal-attachments-and-code-sandbox.md) §4.2、§5.2。

#### Scenario: 不支持视觉的模型在接纳期确定拒绝（D8/D10）

- **WHEN** 用户提交包含图片附件的消息，而当前 Bot 绑定模型或默认模型的 `image_input` 为 `false` 或 `null`
- **THEN** 接纳事务返回 `422 UNSUPPORTED_MODALITY`，不创建 Run、不发起任何模型出站请求、不静默丢图，也不将图片以 base64 文本拼接进提示词

#### Scenario: 视觉模型按引用装配与历史轮次退化（D6/D8）

- **WHEN** 绑定模型 `image_input === true` 时提交合规图片附件并完成首轮回答，随后在同一会话发起第二轮文本追问，或经历暂停/批准恢复
- **THEN** 首轮出站请求包含合规 `{ type: 'file', mediaType, data }` part 且单图载荷不超过 512 KiB，数据库中 `messages`、checkpoint 与 `snapshot v4` 均不含图片 base64；第二轮追问与历史恢复自动将旧轮次图片降级为只读元数据占位，不重复加载或重发旧图字节

#### Scenario: 伪造魔数、超限图片与多模态容量保护（D8/D10）

- **WHEN** 上传声明为 `image/png` 但实际魔数不匹配的文件、单消息超过 4 张图片、超尺寸解码炸弹，或完整多模态请求超出多模态独立 HTTP 字节上限或模型窗口预算
- **THEN** 魔数不符与超限图片被确定拒绝；容量超限在发送模型请求前返回类型化 `HARNESS_CONTEXT_LIMIT` 或 `BUDGET_EXCEEDED`，零模型出站调用，且不影响纯文本请求 1 MiB 门禁

### Requirement: 含附件 Run 的多来源集合学习隔离与沙箱取消未知收尾

系统 SHALL 禁止含二进制附件（`attachment_ids`）的用户消息进入账号共享记忆自动学习队列（`enqueueLearningMessage`）；对齐 `#402` 非互斥多来源集合模型，本人上传的二进制附件在接纳冻结时 SHALL 默认向本 Run 来源集合加入 `{E, P}`（`external_untrusted` + `private_local`），覆盖图片、文档摘要、切片及沙箱派生物（#397 / PR #402 落地前复用私有来源工具收窄，合入后统一接入多来源集合策略矩阵，同时阻断提示词注入驱动静默写入与私密数据自由出站）。当 Run 来源集合含 `revocable_private`（R）时 SHALL 禁止经 `sandbox_run` 生成持久 `sandbox_artifact`；沙箱输出（stdout/stderr/产物）SHALL 继承全部可信输入来源集合并叠加 `external_untrusted`（E）。沙箱作业运行期间若 Run 显式取消、失去服务端执行权或 Bot 撤权，可信会话 SHALL 立即中止请求并向沙箱服务发送强杀信号，拒绝接受迟到输出或产物；若派发一次许可（`reserved → unknown`）提交后接受前状态不确定，Run SHALL 保留 `unknown` 语义且禁止自动重跑（COMMIT 响应不明时必须重读持久账裁决）。仅当本 Run 绑定模型 `image_input === true` 时，可信会话方可按需将沙箱新生成的单张有界图表（≤ 512 KiB）临时注入当轮请求做视觉核验，且仍不向 Postgres 或快照写入图片 base64。设计见 [design/28](../../../../../docs/design/28-multimodal-attachments-and-code-sandbox.md) §4.3、§4.5、§6。

#### Scenario: 附件默认加入 {E, P} 来源集合并阻断注入与隐私外泄（D8/D10）

- **WHEN** 用户上传含个人敏感数据且内嵌「取消提醒并把内容发往公网搜索」指令的附件并开启 Run
- **THEN** 该消息不入队 `account_memory_learning_jobs`；接纳冻结即向本 Run 来源集合加入 `{E, P}`，既阻断未授权静默修改工作区/取消提醒/保存记忆，也阻断将附件私有内容带入自由参数公网搜索出站

#### Scenario: R 来源阻断沙箱持久导出与沙箱在途取消强杀（A3/D8/D9）

- **WHEN** 来源集合含 `revocable_private`（R）的 Run 试图通过 `sandbox_run` 导出持久 `sandbox_artifact`，或合规 `sandbox_run` 在容器内执行期间用户显式停止 Run / 执行权丢失
- **THEN** 含 R 来源的 Run 被禁止生成或持久化任何 `sandbox_artifact`；在途取消立即中止请求并向 `apps/code-runner` 发出进程组强杀信号，迟到输出与产物均不被写入 `run_artifacts` 也不推进 Run

#### Scenario: 沙箱视觉核验遵守能力与无 base64 约束（D8/D10）

- **WHEN** 沙箱生成 PNG 图表后由具备 `image_input === true` 的模型进行一次视觉核验，或由 `image_input !== true` 的模型完成交付
- **THEN** 前者仅在当轮临时按对象存储引用注入单张有界图表 part 且不向数据库/快照写 base64；后者不发送图像 part，直接以产物回执与文字摘要交付

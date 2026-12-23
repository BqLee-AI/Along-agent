## ADDED Requirements

### Requirement: 附件办公文档的有界分页只读回取工具

网关 SHALL 向包含可解析文档附件的合格 Run 提供低风险只读工具 `read_attachment_slice`（归属 L0 本地只读、`parallelSafe: true`、`producesTaint: {E, P}`；在 #397 / PR #402 合入前按单调用顺序执行，合入后参与 L0 只读并行并叠加遵循 `#402` 批函数组主合同），按本 Run 冻结的 `attachment_id` 与结构化区间参数（PDF 页码、XLSX Sheet 与行范围、DOCX/CSV 段落或 UTF-8 偏移）有界分页回取解析文本；单页已接受结果 SHALL 不超过 16 KiB 且显式返回覆盖范围与 `has_more`。切片结果类型 `attachment_slice` SHALL 纳入 `projectOldest()` 与 `snapshot v4` 授权校验（不可经 `read_run_observation` 递归切片），并保持与原附件一致的 `{E, P}`（`external_untrusted` + `private_local`）多来源集合边界。网关 SHALL 在每次调用核验当前 owner、conversation、Run 与附件归属，严禁跨 owner 或跨 Run 借用 `attachment_id`，并沿用 `tool_invocations` 不可变重放、事务外读取与取消优先合同。设计见 [design/28](../../../../../docs/design/28-multimodal-attachments-and-code-sandbox.md) §4.3。

#### Scenario: 超大文档摘要截断后的精确翻页回取与可投影闭环（D6/D8）

- **WHEN** 多页 PDF、多 Sheet XLSX 或大 CSV 初始仅注入有界摘要并标注 `truncated: true`，模型调用 `read_attachment_slice`（单次或 `#402` 并行批次）读取指定页码或 Sheet 行区间
- **THEN** 网关在事务外读取并校验冻结对象后返回准确区间正文、总范围与 `has_more`，单页结果不超过 16 KiB，同 `invocation` 重放返回原接受快照而不重复解析；容量压力下 `attachment_slice` 可被 `projectOldest()` 确定性投影并在 `snapshot v4` 恢复时复验授权

#### Scenario: 跨 Run 借用、扫描件与取消优先（D8/D9/D10）

- **WHEN** 模型传入其他 Run 或他人账号的 `attachment_id`，或对 `no_extractable_text` 的纯扫描件 PDF 调用切片，或调用在途时 Run 取消先提交
- **THEN** 跨 Run/跨 owner 引用被拒绝且不泄露附件存在性；无文字层文档返回明确类型化结果而不编造文本；取消先提交后迟到读取不被接受或披露

### Requirement: 默认关闭、无外网隔离的代码与文件处理沙箱工具

网关 SHALL 注册默认关闭的 `sandbox_run` 工具（`execution_kind = 'non_transactional'`、`parallelSafe: false`），仅在部署启用独立 `apps/code-runner` 服务、当前 Bot 获本人显式开启该能力、请求非浏览器扩展来源且本 Run 冻结名单包含该工具时开放；服务未部署或不可用时 SHALL 返回类型化不可用错误，绝不回落到 API 宿主机进程执行代码。`sandbox_run` 的输入文件 SHALL 仅允许引用本 Run 冻结的 `attachment_id` 或本 Run 冻结 `workspaceGrants` 内当前仍具读权的文件（服务端核验 SHA-256 后挂载至只读 `/work/in`，单次输入总上限 ≤ 32 MiB），严禁接受宿主路径、任意 `object_id` 或其他 Run 引用。对齐 `#402` 多来源集合模型，当 Run 来源集合含 `revocable_private`（R）时 SHALL 禁止 `sandbox_run` 生成或持久化任何 `sandbox_artifact`；沙箱全部输出（stdout/stderr/产物）SHALL 继承全部可信输入来源集合并叠加 `external_untrusted`（E）。执行顺序 SHALL **先取得按 owner 有界并发槽（默认并发 1），再进入派发前短事务**按全局锁序 `attempt → Run → invocation` 执行最终授权复验并提交 `reserved → unknown` 一次许可与 `dispatch` 审计后方可事务外调用沙箱（避免消耗不可重派许可后长期排队制造虚假 `unknown`）。产物上传 SHALL 经 `features/storage` 原生事务外 pending 预约接口完成（不把 S3 上传塞进持锁接受事务），再于接受短事务（锁序 `attempt → Run → invocation`）内经 `commitStoredBytes` 绑定并转正式用量、写 `run_artifacts` 与 `unknown → completed`；明确未提交时释放业务锁后经 `features/storage` 显式释放 pending 预约，COMMIT 响应不明时重读持久 `tool_invocations` 账裁决并由既有存储 GC 兜底。沙箱容器 SHALL 固定 `network_mode: none`（零外网/内网/回环/云元数据/DNS 出口），通过专用 Unix socket + HMAC-SHA256 防重放鉴权通信，单次作业独立临时目录即毁，受硬超时（默认 30s、上限 60s）、内存/CPU/进程数限额与单 Run 调用次数上限（默认 6）约束。设计见 [design/28](../../../../../docs/design/28-multimodal-attachments-and-code-sandbox.md) §4.4、§4.5、§6。

#### Scenario: 容器隔离、防逃逸与鉴权边界（D7/D8）

- **WHEN** 沙箱内代码尝试访问公网 HTTPS、容器内网、宿主机回环、`169.254.169.254` 或 DNS，尝试写入 `/work/in` 或只读根文件系统，尝试用 symlink 逃逸出 `/work/out`，触发 fork 炸弹/超内存/死循环，或外部向 socket 发送未签名、过期或重放 nonce 的请求
- **THEN** 所有网络与 DNS 尝试均确定失败；写 `/work/in` 或根文件系统失败；symlink 逃逸产物被拒绝；资源超限与超时由内核限额或进程组 `SIGKILL` 终结并在清理后保持服务可承接后续作业；非法或重放 socket 请求返回 401 且沙箱子进程环境不含任何 API 密钥或 `SANDBOX_RUNNER_AUTH_SECRET`

#### Scenario: 未授权、扩展来源、R 来源阻断导出与拒绝回落宿主机（D8/D10）

- **WHEN** 未启用 `sandbox_run` 的 Bot、浏览器扩展来源请求、历史旧 Run 或未配置 `apps/code-runner` 的部署尝试调用 `sandbox_run`，或来源集合含 `revocable_private`（R）的 Run 尝试借 `sandbox_run` 产生持久 `sandbox_artifact`，或模型试图将 `sandbox_run` 混入并行只读批次
- **THEN** 未授权/扩展/未部署请求被确定拒绝或报类型化不可用且绝不回落宿主机；含 R 来源的 Run 被禁止生成持久 `sandbox_artifact`；混入并行批次因 `parallelSafe: false` 零预约零执行

#### Scenario: 并发槽先行、一次许可、原生 Pending 存储生命周期与取消/不明裁决（A3/D6/D8/D9）

- **WHEN** 合格 Run 在并发槽排队期间遇取消/超时，或取得并发槽后经 `attempt → Run → invocation` 复验并提交 `reserved → unknown` 一次许可执行沙箱并产出白名单图表/表格（总大小 ≤ 20 MiB、≤ 10 文件），或产出非白名单 HTML/JS，或接受短事务遇取消/回滚/COMMIT 响应丢失
- **THEN** 排队期间失败不消耗一次许可（仍保持 `reserved`）；合规产物经魔数校验后事务外预约 pending 上传，在接受短事务内经 `commitStoredBytes` 原子转正式用量并落盘 `run_artifacts` 与 `unknown → completed`（输出继承全部可信输入来源集合并叠加 E，不自动覆写工作区或外发）；非白名单产物被拒；取消或明确回滚后显式释放 pending 预约；COMMIT 响应不明时重读持久 `tool_invocations` 账裁决（`reserved` 可重判、`unknown` 停机绝不盲重派、`completed` 读原结果）且遗留 pending 由既有存储 GC 兜底回收

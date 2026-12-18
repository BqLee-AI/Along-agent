# 18. R2-A 单 Run 有界上下文

单个合法工具结果不代表聚合后的模型请求也合法。运行时将累计预算、单次输出、模型窗口和字节容量分开处理；原接受事实不可变，压力下只替换模型视图。现役协议为 Bun 进程内 `harness/v8`、`compact-memory/1`、`snapshot v4`，跨轮摘要和新 Run 历史选择见 [23](23-r3-short-term-memory-and-compact.md)。

## 1. 决定、事实与驱动力

`agent/runtime/runtime-context.ts` 负责确定性上下文装配，可信会话提供计量和授权来源查询。大资料及多次观察可远超单请求容量，因此只在压力下投影已呈现、可回取的旧单元，不靠静默截断或增加额度解决增长。保留完整输入和事实引用；保护集无法容纳时停止。用户消息、外部资料和工具观察均不能晋升系统规则或授权。

## 2. 四种额度与计量

| 额度         | 规则                                                                                                                       |
| ------------ | -------------------------------------------------------------------------------------------------------------------------- |
| Run 累计预算 | 默认 24 次迭代、64000 tokens；接纳冻结，等待继续不重置                                                                     |
| 模型窗口 W   | 配置的模型能力，未知为 null；不能由模型名称或 Run 预算推导                                                                 |
| 单次输出 C   | 独立正整数 `completion_cap`；摘要另有独立 cap（见 09、23）                                                                 |
| 字节容量     | 逻辑 wire 与最终完整 HTTP body 各不超过 1048576 UTF-8 bytes，含工具 schema、stream 等包装；最多 256 模型消息和 64 工具引用 |

计量 `{quality:'verified'|'estimated'|'unavailable', input_tokens:number|null, meter_revision:string}`。verified 要有完整模型包装计量依据，生产 `openai-json-utf8-estimate/1` 仅估算序列化 UTF-8 字节（每三字节一 token 向上取整），不填入 provider usage。不可用为 null。

设完整输入 P、窗口 W、单次 cap C、可信剩余累计 R、预留 S，运行时选择 `1 <= O <= min(C, W-P-S, R-P)`。未知 W 或 R 时不以假定窗口/重置余额代替；估算 P 可用于保守限制但不是精确保证。没有 P 时仍受 C、可得 R 和实际字节门限制。最终候选须重新测量实际请求。已知累计耗尽报 `BUDGET_EXCEEDED`，字节/消息数/窗口空间不足报 `HARNESS_CONTEXT_LIMIT`；若输入只可估算或不可得，单次在途请求可能令累计超限，取得真实 usage 后停止，不能承诺账单硬上限。provider 明确窗口拒绝或输出 length 不执行残缺工具，保留可得 usage 和已接受 delta，不猜测其他错误为容量不足或擅自裁剪重试。

## 3. 冻结策略及旧 Run

conversations 的 `run_context_policies` 按 Run 唯一且不可变，字段为 `revision`、`completion_cap`、`model_window_tokens`、`input_meter`、`meter_revision`、`reserve_tokens`、无凭据 `model_binding:{model,adapter_revision}`；当前修订 `r2a/1`。`bootstrap/harness-services.ts` 读取 `HARNESS_COMPLETION_CAP`、可选 `HARNESS_MODEL_WINDOW_TOKENS` 和默认 0 的 `HARNESS_CONTEXT_RESERVE_TOKENS`，接纳时结合本人实际选定模型冻结。恢复使用原模型配置版本、策略和实际计量资格，不换当前默认或提升冻结工具权限。

退役历史 Run 按 [09 §3](09-agent-runtime-and-checkpoint.md#3-事件词汇与内部快照) 只读或显式停止，不回填快照、策略或能力以尝试恢复。DDL 见 `infra/migrations/0019_conversation_context_policies.sql` 及后续模型接入迁移；共享字段见 `packages/contracts/src/harness.ts`。

## 4. 事实账、保护集与投影类型

原始 messages、`tool_invocations.accepted_result`、批准冻结目标及当前决议分别为事实权威。模型视图是派生数据；快照 v4 保持引用、usage、next_call_no 和等待身份。保护完整当前输入、系统规则、接受调用身份、失败/冲突/zero_write、批准及 apply/新读关系、精确修改与核实所必需的正文；非事务 unknown 不进入可恢复观察。

观察包含 `full` 原接受结果，或 `projected` 可信来源摘要（invocation_id、tool_id、原结果版本、kind、可回取字段、数量/单位及省略标记）。read 保留 path/version/byte_length，list/search 保留路径与条目/匹配/失败数量，context_slice 保留原来源和范围；批准、冲突、操作失败及小的不可省略结果保留完整事实。相同路径不同版本不合并，省略正文不等于空文件，省略匹配不等于零匹配。不用投影把不完整搜索说成穷尽；来源损坏不从当前文件修补。当前权限在查询前后核验，无权不披露元数据或正文。

部分专用资料还有明确模型视图，例如 `feishu_docx_read` 大全文显示带 UTF-8 覆盖范围的 `excerpt`（8192 bytes），原接受正文及身份不变；恢复的 browser snapshot 不将旧截图伪装成实时页面。

## 5. 确定性装配

1. 系统规则与完整冻结当前输入保留，工具 schema 由冻结目录发布。
2. 真实 assistant.tool_calls / role=tool 成对保留，新观察先获得实际模型请求可见机会；若保护集无法容纳则停止，不先抹去刚返回正文。
3. 检查消息数、逻辑 wire 字节，再由可信会话测量完整 HTTP 请求和 token 计量。在当前候选容量不足时，从最旧的已呈现且可回取单元开始投影。
4. 旧函数对整体移出，以普通低信任数据消息保留原来源，不伪造调用参数、悬空 tool_calls 或孤立 role=tool；恢复来源同样是资料而非重造函数对。旧片段可再次投影，但不保留递归副本。
5. 需要已省略正文时，模型通过 `read_run_observation` 新调用回取。无法进一步缩减时失败，不通过删 refs、换 slot 或新 Run 延长额度。

## 6. 进程内会话接口

`runtime/context.ts`、`runtime/runtime-context.ts` 和 `runtime/session.ts` 共同实现有界上下文。`session.operations` 的能力边界如下：

| 接口              | 合同                                                                                                                                                                                                        |
| ----------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| start             | 冻结上下文策略、R3 输入/快照、真实当前决议、工具与安全资源摘要，先检查 1 MiB 容量                                                                                                                           |
| measureContext    | 候选 `messages`、`remaining_tokens`（未知 null）、`max_output_tokens`；复用实际请求构造，返回 `wire_bytes/http_bytes/input_meter/output_ceiling/limit_reason`；纯本地计量，不发 provider 请求、不计模型轮次 |
| model             | 使用同一冻结工具及测量规则，显式输出 cap，校验可信余额；在途流保持同一候选，失败保留已接受输出和可得 usage                                                                                                  |
| readContextSource | 接受同 Run 已合法取得的 invocation_id 和 full/projected 视图，当前资格和引用身份必须一致；不创建免费工具调用、不扩大范围、不重新执行原读取                                                                  |

恢复首轮只逐个尝试装入原观察正文（从最新开始），计量失败退回该来源投影，不聚合全量再截断。模型主动要求省略资料的具体字段/分页仍须走网关。完整引用和等待身份不可省略，保护集超界如实失败。

## 7. 原接受观察的网关回取

`read_run_observation` 为 low 风险、read_only 工具，严格输入：

```ts
{
  source_invocation_id: UUID,
  field: 'content' | 'matches' | 'entries' | 'failures',
  offset: nonnegativeSafeInteger,
  limit: positiveSafeInteger
}
```

仅映射 read.content、search.matches/failures、list.entries/failures，不递归切 context_slice，也不开放飞书文档结果分页。不支持来源/字段映射返回 `operation_error(unsupported_source)`；不存在或未接受、跨 owner/conversation/Run、当前撤权或无资格返回权限拒绝，不以空页泄漏存在性。新 invocation 消耗调用号、64 refs 和相关额度；同引用重放原页。可信前序收据接续另按 [20 §5](20-goal-scoped-delegation.md#5-澄清与接续复用可信跨-run-来源) 核验，不开放任意跨 Run 查询。

`context_slice` 包含原 invocation/tool/result 版本、kind、field、unit、offset/end/total/has_more 及 content 或 items；原 read 另含 path/version/byte_length，数组保持源元素。半开区间 `[offset,end)`，下页 offset=end；offset>=total 时空页且无 has_more，不等于缺失来源。正文按 Unicode 标量分页，不拆代理对、不规范化 BOM/CRLF；数组按接受时稳定下标而非当前文件顺序。整页接受 JSON UTF-8 最多 16384 bytes，同时受全局 240000 门限制；按实际转义后的容量缩小请求前缀，不能容纳单元素或单标量返回 range_too_large，不给半元素或零进展下一页。

片段不是完整 workspace_read，不能充当精确替换基线或 apply 后的新读取。提议须引用同 Run 原完整接受全文，写后仍须新 slot、新接受的真实 workspace_read。回取不重复 MCP、文件 IO 或批准动作。

## 8. 生命周期与错误

| 条件                                     | 结果                                             |
| ---------------------------------------- | ------------------------------------------------ |
| 保护集、完整包装、窗口或 refs/消息数超限 | HARNESS_CONTEXT_LIMIT，不丢事实或发下一动作      |
| 累计预算耗尽                             | BUDGET_EXCEEDED，不重置                          |
| 当前撤权、旧 attempt、取消               | 拒绝模型/回取/工具新动作及无权披露               |
| 可信引用缺失或损坏                       | HARNESS_PROTOCOL_ERROR，不从当前数据补造         |
| 非事务效果 unknown                       | TOOL_EFFECT_UNKNOWN 正常失败，不可恢复、不盲重发 |

批准恢复、普通暂停继续和历史隔离遵循 [09](09-agent-runtime-and-checkpoint.md)；投影/回取不新增 SSE 词、不修改历史、不自动继续。

## 9. 验收依据

行为真源为 [agent-runtime](../../openspec/specs/agent-runtime/spec.md)、[tool-gateway](../../openspec/specs/tool-gateway/spec.md) 与 [workspaces](../../openspec/specs/workspaces/spec.md)。`apps/api/test/runtime-context.test.ts`、`harness-context-model.test.ts`、`test/integration/context-observation-sources.test.ts`、`run-context-policy.test.ts` 等覆盖候选重测、旧单元投影、新观察保护、恢复与容量、Unicode 分页、权限及策略冻结。真实资料、真实 provider 和实际文档验收分别记录，尤其须验证读后写、写后新读、无法容纳保护集的负例，不以合成容量实验推断任务质量或供应商成本。

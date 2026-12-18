# 06. 独立批准与冻结授权

## 0. 设计结论

批准不是所有写入的统一队列。统一 `delegation/1` 对明确本人提醒与正常受管资料操作直接执行领域用例，仅对实际缺口或新增影响请求授权（[20](20-goal-scoped-delegation.md)）。独立提醒批准保持冻结、按钮消费、修改及同事务安全内核；新消息不再通过旧提醒提议工具制造批准，也不恢复任务批准挂起的旧 Run。文档批准授权具体文件编辑，授权与实际应用、验证分别记录（§11）。

## 1. 提醒批准对象

`approvals` 属于 approvals 模块。`id`、owner、conversation 关联、`original_text`、`fire_at_utc`、`wall_time`、`timezone_id`、`fold`、`resolved_utc_offset_seconds`、`tzdb_version`、`presentation_version`、`presentation_hash`、`occurrence=single` 及创建/有效期为冻结事实。种类 `create_task` 或 `cancel_task`；后者绑定目标 task 和原版本。`consumed_task_id` 为创建结果关联，`supersedes_approval_id` 指向旧提议，唯一直接后继可反查。24h 是现行有效期；目标时间已过同样失效。短号 `A-XXXX` 仅供显示，不授权或定位资源。

字段、索引和状态约束见 [承诺数据模型](../schema/commitments-schema.md)；HTTP `status` 对应 DB `state`。

## 2. 快照与回显

`features/approvals/reminder/create.ts#createTaskApproval` 冻结原话、归一事实、模板版本和 hash。普通 v1 回显明示单次提醒以及确认前不创建、不排期；第二次 DST 选定的 v1 特殊模板明示第二次与 `UTC±HH:MM`；显式 first 且 fold=0 的新提议冻结 v2，明示第一次出现及数字偏移。取消模板使用 v1，回显绑定目标提醒而不宣布撤销完成。没有独立 fold_choice 列。

详情按行内冻结版本重建回显，不拿当前默认模板或新规则替换。旧普通 v1 不自动按 v2 重画；发现展示错误则拒绝或显式修改生成后继，不改旧冻结字段、不重算已建任务。

## 3. 状态机

```text
pending -> consumed    （创建任务或提交取消的确认事务）
        -> rejected    （拒绝）
        -> expired     （有效期或目标时刻已过）
        -> superseded  （有唯一直接后继）
```

confirm/reject/revise 在 owner 校验和行锁之后以 `clock_timestamp()` 检查到期，及时持久化 pending→expired，再返回 410。GET 只投影有效状态，不顺路修改。午夜不会改变已冻结批准的日期；任务批准不因重新读取延寿。

## 4. 按钮确认

唯一消费入口为 `POST /api/v1/approvals/{id}/actions/confirm`，路径 `approval_id`、`seen_content`、`presentation_hash` 绑定所见的完整材料，另带幂等键。缺必填材料为 `400 VALIDATION_ERROR`。整句“确认 A-XXXX”或“好/嗯/行”不消费旧批准。

服务端重算冻结 hash 并核对 seen_content；模板排版空白容忍、原话精确匹配，未知模板版本或不匹配返回 `409 PRESENTATION_MISMATCH`。当前 owner、有效状态与相关 Bot 仍允许的操作才可新消费；已消费重复请求返回同一 task，不重新执行。旧历史关联不会因此获得写资格。

## 5. presentation_hash 与版本

编码真源 `apps/api/src/features/approvals/reminder/presentation.ts#encodePresentationCanonical`。顺序固定为 `[domain, presentation_version, original_text, local_datetime, timezone_id, fold, offset_seconds, occurrence]`；其中 domain 为 `along-presentation/v1`，本地冻结格式 `YYYY-MM-DD HH:mm`，fold 为 `0|1`，偏移十进制秒，occurrence 为 `single`。

每字段用 UTF-8 字节数长度前缀 `len:bytes`，直接拼接无分隔符；`hash="ph_" + sha256(canonical, hex)`。模板排版不入 hash，original_text 逐字节精确。v2 仅改变冻结模板版本，编码域不变，用行内 `presentation_version`，不能把普通 v1 所见内容用于 v2。

## 6. 受控同事务（创建与取消）

`confirm.ts` 在同一事务锁定批准 → 核对 owner/状态/有效期/历史写资格 → 校验 hash/所见及适用 Bot 范围 → 调 `tasks` 公共用例 → 消费批准。创建分支包含 task(saved)、`created`、schedule outbox；取消分支包含取消状态、事件、旧工作失效、取消命令与 consumed。失败回滚全部写入，不先消费批准再异步提交创建或取消。撤销回执仍由 tasks 核验，consumed 不等于外部效果已撤销。重复 confirm 回原目标。

## 7. 展示只读

只展示冻结的原话、墙上时间和真实时区等材料，不在 Web 推算 UTC 或重绘模板。批准前未建任务；创建后只说明提醒已经记录，调度成功运行时才尝试通知；设备休眠、服务中断等可能导致错过，不承诺准时响。

## 8. 错误码

| 错误码                | HTTP | 含义                                   |
| --------------------- | ---- | -------------------------------------- |
| PRESENTATION_MISMATCH | 409  | 冻结与所见不符，不消费                 |
| APPROVAL_EXPIRED      | 410  | 有效期或触发目标已过                   |
| APPROVAL_SUPERSEDED   | 409  | 有唯一后继，返回 successor_approval_id |
| STATE_CONFLICT        | 409  | 操作与状态不相容                       |

## 9. 显式修改待确认提议

### 9.1 精确目标

只允许明确修改本人有效 pending `create_task`；已建任务改期要取消/重新创建，`cancel_task` 不可修改。会话里的普通新委托不自动 supersede，卡片引用不是修改授权。`0013_approval_revision_requests.sql` 保证旧项只有一个直接后继；旧 frozen 字段不改。新详情使用 `recreated_from` 关联旧 ID。

### 9.2 HTTP、时间与展示

`POST /api/v1/approvals/{id}/actions/revise` 提交完整 `raw_text`、显式 `confirmed_timezone`、fold_choice 及幂等键，见 [批准 API](../api/approvals/approvals_routes.md)。不接受 patch，不从旧会话或账户默认暗补信息，不创建 conversation/message/run。通过 owner 与写资格核验，并消费共享 `normalizeTime`（[05 §5.2](05-time-core.md)），不复制时间规则。

首次有效持久接收将 DB `clock_timestamp()` 写入幂等预约并独立提交；这才是接受时间，非旧会话锚或客户端时钟。重启同键固定原 anchor，归一传两个接收时间均为该 anchor；锁后 DB 实际时间独立判定旧项、目标是否已过。缺信息为 400，四类时间错误按 A4 返回 422/503 与真实候选；失败不废旧项。新批准使用实际创建时间加 24h，重新冻结完整快照及 hash；相同 canonical presentation 可得相同 hash，不加 ID 或盐。用户仍需读取新详情并重新按钮确认。

### 9.3 幂等预约与事务

`approval_revision_requests` 主键 `(owner_id,idempotency_key)`，不含目标；同键异目标或异内容冲突 409，不误重放其他目标。摘要 SHA-256，domain `along-approval-revise/v1`，顺序为 `[domain, target_approval_id, raw_text, confirmed_timezone, fold_choice]`，使用 §5 的 UTF-8 长度前缀；UUID 小写，省略 fold 等价 none，其他字符串不 trim 或 Unicode 归一。不存原始请求副本。

1. 认证、CSRF、路径、body、目标存在/owner 先于预约；新预约还校验历史写资格及真实规则上下文。
2. 预约独立提交，按 owner/key 查询或插入；完成结果优先重放原关联，`duplicate=true`，不检查旧项 pending、不再归一，不受后继当前状态或规则故障影响。
3. 业务事务按预约→目标行锁顺序，重新检查 owner、写资格、kind、状态、锁后实际有效期。归一后再检查有效期与新目标是否未来。
4. INSERT 新 pending（`supersedes_approval_id=旧id`），旧项置 superseded、预约写 successor，三项一次提交；失败全部回滚，但已提交预约保持原 anchor 与摘要可恢复。修改及成功重放不创建 task、事件、schedule/send outbox 或 notification。

预约无自动短期键复用窗口；数据有效生命周期内保留键与结果关联，后续清理不能把旧成功变成新提交。

### 9.4 错误优先级与竞争

非法 UUID/不存在为 404，跨 owner 为 403，均无预约或他人状态更新；已完成匹配预约优先回放。未完成请求拒绝 cancel_task；superseded 返回 409 与 successor，consumed 返回 409 与原 task，rejected 为 409，expired 或已到期 pending 为 410。锁后发现到期必须把 pending→expired 正常提交后返回错误，不能 throw 回滚；GET 仍只读。未知 DB 异常沿用脱敏 500。

| 先提交            | 竞争请求结果                                             |
| ----------------- | -------------------------------------------------------- |
| revise            | 旧 confirm/reject/异键 revise 均 409 APPROVAL_SUPERSEDED |
| confirm 或 reject | revise 为 409 STATE_CONFLICT，无替代                     |
| 同键同请求 revise | 只产生同一个后继，重复返回同关联                         |
| 等锁期间旧项过期  | 410，持久 expired，零新 task/后继                        |

后继再次修改须明确指定该 pending 后继 ID，不能再次替代前驱。旧确认键不能穿透 superseded；实质改变展示后旧材料确认新 ID 返回 PRESENTATION_MISMATCH，相同展示材料可相同但 ID 必须为新详情且重新按钮确认。

### 9.5 迁移与恢复

`0013` 在独占锁和迁移账本内先检查重复后继、缺前驱、自指、环、跨 owner、错误状态或非法种类；脏链停止事务并保留原数据，不自动修补。新增 partial unique index 和预约表。升级使用受控停写与备份，迁移成功后恢复兼容新行为的写者；不混跑不同修改语义的版本，不修改已合并迁移或逆向丢数据。

### 9.6 客户端与回归

有效本人 pending 创建批准的详情可完整编辑，保存未决 body/键用于同请求重试，实际改变输入或候选时换键。失败保留输入和旧详情，成功跳到返回的后继详情，展示真实状态、完整回显和确认入口；不乐观消费旧项。

`apps/api/test/integration/approvals-revise.test.ts`、`approvals-revise-http.test.ts`、`approvals-revise-migration.test.ts` 覆盖完整替代、body/owner/规则错误、预约与结果重放跨午夜/重启、并发单后继、与确认拒绝竞争、写入回滚及脏链迁移；独立确认回归见 `approvals-confirm.test.ts`。验收仍按安全规范 A2/A4、D1–D10 覆盖真实会话、CSRF、Web、HTTP、SQL 及部署恢复，不以预置 superseded 行替代完整修改链。

## 10. 已接受结果的原子边界

现役 `create_reminder` / `cancel_reminder` 无需旧提议工具。在 `agent/tools` 的调用预约后，同一事务接受领域事实、调用结果及 tool_calls 审计；失败回滚创建/取消承诺，不以工具返回文字冒充持久效果。已接受结果幂等回放，不再应用原动作。

保留历史提醒批准结果的读取：`reminder/tool-result.ts#readFrozenToolApproval` 根据 owner、原 approval_id、fireAt/hash/版本校验冻结材料，返回原 CreatedApproval、回显、卡片引用与期限，不带动态状态或倒计时；不延寿、不重算、不新建替代。当前状态另读详情。历史读取不恢复已退役的任务批准挂起协议。文档批准创建与工具接受结果/审计也同事务；不同批准种类不混用结果或恢复资格。见 [五缝合同](04-five-seams-contract.md) 与 [运行时](09-agent-runtime-and-checkpoint.md)。

## 11. R1 文档批准

精确文件编辑授权见 [文档闭环](14-r1-document-task-loop.md) §5–§7。`features/approvals/document/` 拥有批准状态和决议账，`agent/tools` 管理实际调用许可与效果。`document_approvals` 为 `pending → approved | rejected`，无 task consumed、TTL 或调度含义。

- `workspace_propose_replace` 仅引用同 owner/conversation/Run、同登记同目标的已接受精确全文 read，可采用唯一字面量替换或完整内容变更，经编译验证非空有效变更、当前基线及版本，再冻结 before/after、目标版本、`document_replace.v1`、完整预览及 hash；批准与 proposal receipt/审计同事务。
- `document_approval_decisions` 只追加，owner/key 绑定目标、动作和请求 hash；同键异请求 409。`GET /api/v1/document-approvals/{id}` 是 owner-scoped 冻结历史读取。confirm 严格核对 ID、完整 `seen_content=preview.body` 和 hash，不 trim；新决议核验原 Run 活授权及精确登记，已完成决议可回放但不授新动作。确认不写文件、不建任务。
- `approval_required` 按 `approval_kind=document` 关联真实批准；同 Run 继续使用新 attempt 及受控执行资格（[09](09-agent-runtime-and-checkpoint.md)）。`workspace_apply_replace` 的调用预约与 `apply_invocation_id` 唯一绑定同事务，不同 slot 不得复用批准。应用前再验 Run、登记、approved 与 invocation。一次许可 `reserved→unknown` 持久提交后，仅获得明确 COMMIT 回答的当前执行可写；文件应用不塞入 PG 确认事务。
- 只有绑定 apply 已接受 `conflict` 且 `zero_write=true`，才允许在冲突之后新创建且接受精确全文 read、形成同目标唯一 `replaces_approval_id` 后继并重新批准；拒绝、unknown、未执行不得换新批准绕门。
- 详情 `effect.status=not_started|reserved|unknown|failed|conflict|applied|verified` 是效果证据投影而非批准状态。verified 要求实际绑定 applied 及其后新接受的独立全文 read，登记/目标/完整内容/版本/字节数一致；文件内容相同不能独立证明某调用写入。Run 完成核验冲突链最终结果。unknown 不重写、不凭 hash 补成功；撤权或取消保留历史及迟到事实，不启新动作。
- 提议完整确认 JSON（含转义后的 preview.body、hash、UUID 键）不得超过 131072 原始字节，工具接受结果不得超过 240000 UTF-8 字节；超限 `range_too_large`，不截断确认材料。

`0016` 定义文档批准与决议的数据库约束；`document-approvals.test.ts` 覆盖精确基线与预览、完整内容提议、拒绝伪造来源、按钮只授权、决议回放、确认 body 边界及活动事实。文档批准的唯一 apply 绑定不套用独立提醒批准。

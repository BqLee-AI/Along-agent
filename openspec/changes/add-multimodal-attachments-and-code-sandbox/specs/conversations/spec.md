## ADDED Requirements

### Requirement: 聊天二进制附件的对象存储原子绑定与 owner 隔离下载

系统 SHALL 复用既有对象存储两阶段上传（`category: 'attachment'` 预约、预签名 PUT 与提交）在消息接纳单事务内原子认领本人已提交且未绑定的附件对象（`attachment_ids`，每条消息 1–5 个），持久化不可变 `message_attachments` 关联并将 `stored_objects.bound` 置为 `true`；`attachment_ids` SHALL 与既有纯文本内联 `files` 信封互斥，并按客户端提交原顺序纳入入站幂等请求哈希（换序视为不同请求意图）。系统 SHALL 提供独立的 owner-only 附件下载路由并强制实时鉴权与安全下载头（`Content-Disposition: attachment`、`X-Content-Type-Options: nosniff`、`Cache-Control: private, no-store`），同时保持通用对象存储下载入口对已绑定附件的阻断。未配置对象存储时 SHALL 返回 `503 NOT_READY` 并隐藏 Web 二进制上传入口，不破坏无对象存储的本地部署及既有纯文本 `files` 兼容合同。设计见 [design/28](../../../../../docs/design/28-multimodal-attachments-and-code-sandbox.md) §4.1、§5.1。

#### Scenario: 正常认领、重复复用拒绝与跨账号隔离（D6/D8）

- **WHEN** 本人经对象存储提交 `attachment` 对象后随消息提交 `attachment_ids`，随后尝试重复绑定同一 `object_id`、绑定未提交对象或他人对象，或另一账户请求附件下载路由
- **THEN** 首次提交在消息接纳单事务内创建消息与 `message_attachments` 并将 `stored_objects.bound` 置为 `true`，本人可经附件下载路由取回原字节并收到 `attachment` 与 `nosniff` 响应头；重复绑定、未提交或他人对象一律被拒绝且不创建消息或 Run；跨账号访问返回 403/404 且不泄露对象存在性

#### Scenario: 附件幂等重放与换附件或换序冲突（D6/D8）

- **WHEN** 客户端使用同一 `Idempotency-Key` 携带相同文本与相同顺序的 `attachment_ids` 重试，或使用同一键更换、增删或调换 `attachment_ids` 顺序
- **THEN** 同键同序附件重放原 Run 而不重复认领或新建 Run；同键换附件或换序均返回 `409 STATE_CONFLICT` 且不产生新消息或新绑定

#### Scenario: 未配置对象存储与旧纯文本 files 兼容（D7/D8）

- **WHEN** 部署未配置对象存储时提交含 `attachment_ids` 的消息，或在任意部署继续提交既有纯文本 `files` 信封或同时传入 `files` 与 `attachment_ids`
- **THEN** 未配置存储提交 `attachment_ids` 返回 `503 NOT_READY` 且 Web 不展示二进制上传入口；旧纯文本 `files` 信封保持原有 20,000 字符合同零回归；同时传入 `files` 与 `attachment_ids` 返回 `400 VALIDATION_ERROR`

### Requirement: 沙箱交付产物的 owner-only 下载回执与历史只读恢复

系统 SHALL 将沙箱工具已接受的合法文件产物与 Run 及工具调用绑定为不可变 `run_artifacts` 记录，并通过专用 owner-only 路由（`GET /api/v1/conversations/runs/:runId/artifacts/:artifactId`）按当前账户、会话与 Run 归属实时鉴权后以安全附件方式提供下载，禁止活动或脚本类内容同源内联渲染。历史读取与重开原会话 SHALL 只读展示已接受产物入口与图表安全预览，不因刷新或重开重新执行沙箱代码。设计见 [design/28](../../../../../docs/design/28-multimodal-attachments-and-code-sandbox.md) §4.5、§5.3。

#### Scenario: 本人重复下载已接受产物与刷新恢复（D6/D8）

- **WHEN** 沙箱任务产出的白名单文件（如 PNG 图表或 XLSX 表格）已被原子接受，本人从助手消息下载该产物，并在刷新或重开原会话后再次下载
- **THEN** 本人始终下载到与 `sha256` 一致的真实文件并收到 `Content-Disposition: attachment`、`X-Content-Type-Options: nosniff` 与 `Cache-Control: private, no-store`；刷新与重开仅执行 GET，不触发新的沙箱作业

#### Scenario: 跨账号或跨 Run 访问产物被拒绝（D8）

- **WHEN** 其他账户携带真实 `runId`/`artifactId` 请求下载，或本人以其他 Run 的 `runId` 拼接该 `artifactId` 访问
- **THEN** 服务端拒绝请求且不泄露产物存在性、文件名或签名下载地址

#### Scenario: 未接受、取消或回滚产物不可见且 Pending 释放（D8/D9）

- **WHEN** 沙箱已通过 `features/storage` 事务外预留并上传 pending 产物，但在接受短事务提交前 Run 被取消、撤权或接受事务明确回滚，或接受 COMMIT 响应丢失后进程崩溃
- **THEN** 未提交时不写入 `run_artifacts` 也不向会话或下载路由暴露任何产物入口；明确未提交时释放业务锁后经 `features/storage` 显式释放 pending 预约并退还 `pending_bytes`，COMMIT 不明或崩溃遗留由重读持久账及既有存储 GC 兜底回收

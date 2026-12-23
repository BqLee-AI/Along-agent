# API 总览与通用约定

## 1. 入口与领域索引

业务路径以 `/api/v1` 为前缀，下表省略该前缀。探针不带前缀。HTTP 入口的路由、方法与准入以 [Elysia 应用装配](../../apps/api/src/http/app.ts) 和对应控制器为准；字段级合同见 [contracts](../../packages/contracts/src) 与控制器引用的 schema，SSE 见 [stream-protocol](../../packages/stream-protocol)。行为验收以 [OpenSpec 主规范](../../openspec/specs) 为准。

下表按实际挂载顺序列出业务控制器及探针控制器；一行是一个控制器，不是一个端点。`A` 表示当前有效 actor；`S` 表示另需签名会话；`C` 表示写操作的 session-bound CSRF；`O` 表示写操作还须核对应用 Origin。扩展令牌限于 §3 白名单，不能凭表中的 A 或 S 获得额外权限。

| 控制器 / 路径范围                                                                                                                             | 鉴权与写入门禁                                                       | 职责与参考                                                                                                  |
| --------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| [health](../../apps/api/src/http/health/controller.ts)：`/healthz`、`/readyz`（根路径）                                                       | 匿名 GET                                                             | 存活与就绪，§6                                                                                              |
| [me](../../apps/api/src/features/identity/account/controller.ts)：`/me`                                                                       | GET A                                                                | 会话自检、CSRF、头像与时区，[账户](auth/auth_routes.md)                                                     |
| [search-budget](../../apps/api/src/http/search-budget-controller.ts)：`/me/search-budget`、`/admin/search-budget`                             | GET A；PUT S+C+管理员                                                | 本人搜索额度、后端及当日用量，管理员修改额度                                                                |
| [brief](../../apps/api/src/features/brief/controller.ts)：`/brief`                                                                            | GET A                                                                | 本人当天提醒与待确认投影，[简报](brief/brief_routes.md)                                                     |
| [workspaces](../../apps/api/src/features/workspaces/http/controller.ts)：`/workspaces`                                                        | A；POST、DELETE C                                                    | 工作区摘要、云工作区与文件，§8；无任意宿主目录写入口                                                        |
| [entitlements](../../apps/api/src/features/entitlements/controller.ts)：`/me/entitlements`、`/admin/entitlement-overrides`                    | GET A；POST S+C+O+管理员                                             | 本人生效套餐与用量；管理员按账户调整额度                                                                    |
| [billing](../../apps/api/src/features/billing/controller.ts)：`/billing`、`/webhooks/billing/stripe`                                          | GET A；POST S+C+O；回调验签                                          | 订阅状态、结账、客户门户和 Stripe 事件                                                                      |
| [storage](../../apps/api/src/features/storage/controller.ts)：`/storage`                                                                      | A；POST、DELETE C                                                    | 对象上传、下载和个人用量                                                                                    |
| [model-providers](../../apps/api/src/features/model-providers/http/controller.ts)：`/model-providers`、`/model-selection/actions/set-default` | A；POST C+安全连接校验                                               | 配置、模型、检测、默认选择及纪要摘要，[模型接入](model-providers.md)                                        |
| [account](../../apps/api/src/features/identity/account/controller.ts)：`/auth`、`/me/audit-events`                                            | 精确匿名入口；安全记录 GET A（禁扩展）；其余 S，POST C+O（匿名仅 O） | 开户、注册、登录、受邀准入、联系与恢复、会话、扩展配对、[本人安全记录](auth/auth_routes.md#本人的安全记录)  |
| [approvals](../../apps/api/src/features/approvals/controller.ts)：`/approvals`、`/document-approvals`                                         | A；POST C                                                            | 提醒确认/拒绝/修改、文档授权，[批准](approvals/approvals_routes.md)、§8                                     |
| [followup-notices](../../apps/api/src/features/followups/controller.ts)：`/followup-notices`                                                  | GET A                                                                | 站内已受理复查通知，[对话](conversations/conversations_routes.md)                                           |
| [bots](../../apps/api/src/features/bots/controller.ts)：`/bots`                                                                               | A；POST C                                                            | 个人 Bot、头像、技能、开场及会话，[对话](conversations/conversations_routes.md)                             |
| [skills](../../apps/api/src/features/skills/controller.ts)：`/skills`                                                                         | A；POST/PATCH C                                                      | 文本技能、导入预览、版本与停用，§14                                                                         |
| [tasks](../../apps/api/src/features/tasks/controller.ts)：`/tasks`、`/recurring-reminders`                                                    | `/tasks` A；POST C；`/recurring-reminders` S；POST C+O               | 一次性提醒、重复提醒管理、取消、事件账及站内通知投影，[任务](tasks/tasks_routes.md)                         |
| [memory](../../apps/api/src/features/memory/controller.ts)：`/memories`                                                                       | A；POST C                                                            | 本人记忆与账号共享记忆，§12                                                                                 |
| [feishu](../../apps/api/src/features/office-connectors/controller.ts)：`/office/feishu/bot`                                                   | S；POST C+O                                                          | 飞书机器人配对与撤销，§7.1                                                                                  |
| [office-learning](../../apps/api/src/features/office-connectors/learning/controller.ts)：`/office/learning`                                   | S；POST C+O；OAuth 回调验证原会话                                    | 本人飞书资料、日历授权及范围，§7.2                                                                          |
| [email-connectors](../../apps/api/src/features/email-connectors/controller.ts)：`/connectors/email`                                           | S；POST C+O；凭据入口另验安全连接                                    | 只读 IMAP，§19                                                                                              |
| [proactive-service](../../apps/api/src/features/proactive-service/controller.ts)：`/proactive-service`                                        | S；POST C+O                                                          | 主动服务设置、事项、反馈及草稿，§16                                                                         |
| [standing-tasks](../../apps/api/src/features/standing-tasks/controller.ts)：`/standing-tasks`                                                 | S；POST C+O；扩展预填 POST 仅扩展令牌                                | 常事设置、试跑、暂停、报告及预填，§18                                                                       |
| [oversight](../../apps/api/src/features/oversight/controller.ts)：`/oversight`                                                                | S；POST C+O                                                          | 行迹、权限边界、后台用量和暂停，§17                                                                         |
| [tencent-docs](../../apps/api/src/features/office-connectors/tencent-docs/controller.ts)：`/office/tencent-docs`                              | S；POST C+O；凭据入口另验安全连接                                    | 空间绑定、搜索、读取及创建，§15                                                                             |
| [news](../../apps/api/src/features/news-briefings/controller.ts)：`/news`                                                                     | A；PUT C                                                             | 新闻订阅及历史简报，§13                                                                                     |
| [wechat](../../apps/api/src/features/news-briefings/wechat-controller.ts)：`/channels/wechat`                                                 | S；POST/DELETE C+O                                                   | 微信配对、试发及解绑，§13                                                                                   |
| [conversations](../../apps/api/src/features/conversations/controller.ts)：`/conversations`                                                    | A；POST C                                                            | 消息、Run、SSE、历史、复查、暂停/继续/压缩、浏览器操作和附件，[对话](conversations/conversations_routes.md) |

## 2. Envelope

普通 JSON 业务成功响应示例：

```json
{
  "code": 0,
  "data": {},
  "msg": "ok",
  "error": null,
  "request_id": "req_9f2c7a1b4d5e"
}
```

失败时 `data:null`，`code` 是 numeric（业务目录编号或 HTTP 状态），`error` 为 `{code,message,request_id,details?}`，其中 `error.code` 是符号名，不从文案解析错误。`X-Request-Id` 经 trim 后非空且不超过 200 字符则沿用，否则生成 UUID；响应头与 envelope 的请求标识一致。新调用的 request_id 不替代幂等键。

JSON 之外有探针、SSE、OAuth 回调 303 及授权的文件附件下载。普通 JSON 响应使用 `no-store`；SSE 保持流式传输与独立流内错误。详见 [HTTP envelope](../../apps/api/src/http/errors.ts)、[设计 §1、§4](../design/10-api-and-stream-design.md)。

## 3. 鉴权与 CSRF

- Better Auth credential 签名 Cookie 会话要求 active、已准入的账户，原身份转正拥有窄例外。`GET /me` 必须有有效身份，不匿名预览。认证依赖不可用不是会话失效。管理员资格不授予其他 owner 业务资源读取权；详情路由按各自合同返回 403 或隐藏为 404。
- `/auth/status`、`/auth/initialize`、`/auth/sign-in`、`/auth/invitations/accept`、`/auth/password/forgot`、`/auth/password/reset` 为精确匿名入口；公开注册模式另有 `/auth/sign-up`、`/auth/sign-up/verify`。账户 POST 校验真实 Origin，签名会话写入还校验 CSRF。飞书 OAuth 回调无有效原会话时不能完成绑定，而是跳回连接设置的失效状态。
- 签名会话通过 `/me` 获得 `csrf_token`，状态修改在 `X-CSRF-Token` 回传。缺失或不匹配返回 403 `FORBIDDEN`、`details.reason:"CSRF_MISMATCH"`。GET 不需 CSRF；显式本机开发身份与配对扩展令牌无 session CSRF，不得因此降低真实签名会话要求。详情见 [auth](auth/auth_routes.md) 与 [access.ts](../../apps/api/src/http/access.ts)。
- 扩展使用 Bearer 令牌。入口先解析 Authorization，再按真实方法和路径限制范围；只开放必要的会话、Bot、账号记忆设置读取/手动创建以及常事临时预填，不开放账户和凭据管理、确认、工作区、模型接入及交互浏览器。准确名单及受控 Chrome extension Origin/CORS 规则见 [extension-policy.ts](../../apps/api/src/http/extension-policy.ts)。合法预检返回 204，不使用通配 Origin 或跨域 Cookie；吊销后不再授权新读取和动作。
- 受保护写入先验身份和适用 CSRF，再收集业务 JSON；原始累计字节上限 128 KiB（131072），含 chunked。空/畸形 JSON 为 400，超限 413；未消费上传的有限响应与关闭、合法连接复用见 [design/10 §1.1](../design/10-api-and-stream-design.md)。凭据敏感入口还会核验安全连接边界，非一律 Origin 校验即可。

## 4. 幂等与并发

- API 写入按账户或来源 IP 限流，命中时返回 429 `RATE_LIMITED` 和 `Retry-After`。同一账户的排队及运行中对话另有并发上限，命中时返回 429 `BUDGET_EXCEEDED`，`details.reason` 为 `OWNER_CONCURRENT_RUN_LIMIT`。浏览器会话另按账户限制，见 [浏览器运行器](../guides/browser-runner.md)。
- 入站消息优先使用 `Idempotency-Key`，其次 body `idempotency_key`，兼容缺省时使用 request_id；客户端应持有稳定显式键以便跨请求重试。同 owner 同键同请求意图补读原 Run，异请求冲突。Run 取消/批准恢复、任务取消、提醒与文档批准使用各自 body 键；用户暂停/继续/压缩使用头部 UUID。其他写操作可能按 revision 或 requestId 裁决，不存在跨所有资源的统一保留期。
- revise 只认必填 body `idempotency_key`，不从 header/request_id 补缺；`(owner, revise, key)` 的预约与结果持久保留，不按 24 小时清理。跨目标及异 body 冲突见 [批准 §6](approvals/approvals_routes.md)。
- 提醒确认消费与创建 task/created/outbox，或取消批准与 tasks 公共取消用例同事务；重放返回真实原结果。重复 task 取消读取当前状态，无撤销回执仍为 `cancel_pending`。改期先取消旧 task，再显式创建新 task，不假定全局原子替换。

## 5. 错误码总表

业务目录的 numeric 映射见 [design/10 §6](../design/10-api-and-stream-design.md) 及 [ERROR_CODES](../../packages/contracts/src/errors.ts)。实际 HTTP 状态由错误 numeric 映射，普通传输错误直接使用 HTTP 状态作顶层 code。

| HTTP | error.code               | 含义                                |
| ---- | ------------------------ | ----------------------------------- |
| 400  | `VALIDATION_ERROR`       | 请求体空、JSON 语法或字段非法       |
| 401  | `UNAUTHENTICATED`        | 缺失或失效身份                      |
| 403  | `FORBIDDEN`              | 访问范围、Origin 或 CSRF 等准入拒绝 |
| 404  | `NOT_FOUND`              | 不存在、未公开路径或按资源约定隐藏  |
| 409  | `PRESENTATION_MISMATCH`  | 冻结所见与请求不一致                |
| 409  | `APPROVAL_SUPERSEDED`    | 批准已被替代                        |
| 409  | `STATE_CONFLICT`         | 非法状态、版本或幂等冲突            |
| 410  | `APPROVAL_EXPIRED`       | 提醒批准已过期或目标已过            |
| 413  | `PAYLOAD_TOO_LARGE`      | 原始 body 超限                      |
| 422  | `NONEXISTENT_LOCAL_TIME` | 本地不存在的时刻                    |
| 422  | `AMBIGUOUS_LOCAL_TIME`   | 本地重复时刻，带两候选              |
| 422  | `UNKNOWN_TIMEZONE`       | 未知或不支持的时区                  |
| 422  | `HARNESS_CONTEXT_LIMIT`  | 完整冻结输入或运行上下文无法容纳    |
| 429  | `BUDGET_EXCEEDED`        | 迭代或累计可得用量超限              |
| 429  | `RATE_LIMITED`           | 适用入口的持久配额命中              |
| 500  | `INTERNAL_ERROR`         | 未预期内部错误，脱敏                |
| 503  | `TZDB_UNAVAILABLE`       | 新归一所需实际规则不可用            |
| 503  | `NOT_READY`              | 依赖不可用                          |
| 503  | `HARNESS_UNAVAILABLE`    | 新 Run 缺执行或模型依赖，不回退     |

领域错误见对应控制器和分组文档（例如模型出站错误见 [模型接入](model-providers.md)）。已建立 SSE 的外层 HTTP 200 不变，错误通过 `thread.failed.payload.error` 的符号码和 `http_status` 表达；委托中的工具失败也可作为已接受观察，最终目标状态不能只从 Run 完成推断。时间候选结构见 [design/05 §9.1](../design/05-time-core.md)。通知和触发只陈述已记录步骤，不承诺必达。

## 6. 探针

`GET /healthz` 不依赖数据库，返回 `200 {"status":"ok"}`。`GET /readyz` 同时要求实际 time-core 规则上下文与 DB 连通；成功形状相同，不用 envelope。非就绪为 `503 {"status":"not_ready","reason":"…"}`，规则、alias、标识不匹配时优先 `TZDB_UNAVAILABLE`，仅数据库失败时为 `NOT_READY`；不拼组合原因或降级。DB 探测不要求已经迁移，实际规则版本须匹配（`fixture-v1`）。健康规则下单个用户输入越界不改变全局探针。旧冻结读取/确认/取消/执行不套新归一门。见 [design/05 §5](../design/05-time-core.md)。

## 7. 飞书连接

### 7.1 飞书机器人配对

`GET /office/feishu/bot` 与 `POST` 的 `/scan`、`/cancel`、`/disconnect` 无业务请求体。返回状态 `idle/preparing/waiting/other_session/connected/failed`；只向发起会话披露 waiting 的扫描材料，connected 只附机器人显示名。不返回凭据或文档允许列表。配对不授予个人身份权限；实际读取仍受部署配置、冻结文档范围和飞书实时权限约束。

### 7.2 本人飞书资料

`/office/learning` 与机器人配对独立，根路径 GET 分别返回资料及日历状态。`POST /authorize` 或 `/device/start` 提交 `purpose`（documents/calendar），设备授权以 `/device/check` 查询申请；OAuth `/callback` 验证一次性 state 与原本人会话后 303 返回连接设置。`GET /roots` 浏览 wiki/drive 根，`POST /add-root`、`/remove-root` 修改已授权范围，`/disconnect` 按用途停止本地使用，上游撤销结果单列。选择凭证不能跨账户或授权代次；不把缺读权、暂不可用或不完整目录当作空目录。

## 套餐与结账

`POST /admin/entitlement-overrides/{override_id}/revoke` 仅允许安装管理员撤销指定覆盖。撤销和安全审计在同一事务中完成；首次和重复撤销均返回 `{id}`，仅首次写审计，找不到覆盖时返回 404。账户重新按其余有效覆盖和套餐计算权益。

`POST /billing/checkout/cancel` 取消本人的待支付结账，不取消已生效的订阅。返回 `canceled: true` 后可立即换月付、年付；没有待支付记录时返回 `canceled: false`。Stripe 会话已支付时返回 409，无法确认失效时返回 502，均不释放待支付名额。两个接口均要求有效登录会话、CSRF 令牌和匹配的 Origin。

## 对象存储

启用私有 S3 兼容桶后，`POST /storage/uploads` 提交 `category`、`filename`、`content_type`、`byte_size` 和小写十六进制 `sha256`。按响应中的 `headers` 向 `upload_url` PUT 原始字节（浏览器根据 Blob 自动设置长度），再在 5 分钟内 `POST /storage/uploads/{object_id}/commit`。预留与已提交字节共同计入限额，过期预留由 worker 释放。

`GET /me/entitlements` 的 `usage.storageBytesUsed` 包含已提交和预留的字节，`usage.cloudWorkspacesCount` 只统计本人的活跃云工作区。启用计费后，存储总量、单个 `attachment` 和活跃云工作区数量分别受 `maxStorageBytes`、`maxAttachmentBytes` 和 `maxCloudWorkspaces` 限制。超限返回 429 `BUDGET_EXCEEDED`，`details.quota_key` 指明命中的额度。关闭计费时不限制套餐用量，存储仍受部署的 `MAX_STORAGE_BYTES_PER_OWNER` 限制（默认 1 GiB）。

`GET /storage/usage` 返回本人已提交字节、预留字节及已提交对象数。`GET /storage/objects/{object_id}/download-url` 返回有效期 120 秒的下载链接，不应记录或转发签名地址。私人草稿和浏览器产物仍须从原功能入口核验权限后下载。`DELETE /storage/objects/{object_id}` 释放未绑定对象的用量，实际字节异步回收。已绑定的对象随所属资料管理。

<a id="8-r1-工作区与文档批准-required"></a>

## 8. 工作区与文档批准

`GET /workspaces` 返回本人可用登记摘要，不披露宿主 root、物理身份或登记摘要。消息使用 `workspace_ids`（可选子集），不接受已退役单数 `workspace_id`。原 Run 冻结权限不因当前登记变化而扩大。

`POST /workspaces/{workspace_id}/archive` 需要本人的登录会话、CSRF 令牌和匹配的 Origin，仅适用于活跃云工作区。成功返回 `{workspace_id,status:"archived"}`。归档会移除文件、立即释放存储用量和工作区名额，实际对象异步回收。原 Run 和文档批准不能再向该工作区写入。

`WORKSPACE_BACKEND` 可选 `host`（宿主登记）、`cloud`（对象存储）或 `hybrid`（两者合并）。有宿主登记文件或未配置对象存储时默认 `host`。启用云工作区后，`POST /workspaces` 以 `{label}` 创建，`GET /workspaces/{workspace_id}/files` 列出文件和版本。向同一路径 POST `{relative_path,content}` 写入 UTF-8 文本，或提交 `{relative_path,object_id}` 绑定本人已提交且未使用的 `workspace_file`，都不会覆盖已有文件。`DELETE /workspaces/{workspace_id}/files?relative_path=…` 删除文件并释放用量。替换必须匹配读取时的 SHA-256，写后仍需独立回读才能验证。

`GET /document-approvals/{id}` 返回完整冻结预览、授权状态和独立 `effect`。`POST .../actions/confirm` 提交 `{presentation_hash,seen_content,idempotency_key}`，seen_content 必须是原 `preview.body`；拒绝提交 `{idempotency_key,reason?}`。两者只认 body 键，确认只记录授权，不执行文件写入；原 Run 显式恢复后执行。真实独立回读才为 `verified`；未知效果不自动重做。历史与当前授权资格分别判断。详见 [批准 §7](approvals/approvals_routes.md)、[受管文档设计](../design/14-r1-document-task-loop.md)。

## 9. 维护方式

增删领域时更新 §1 控制器索引，通用协议及错误更新对应段落。字段以共享 contracts、控制器 schema 为真源，不重复手维护端点总数或整份 DTO；不复制真实凭据、私有正文或外部产物。

## 10. 会话历史读取

列表、事件补读及 Run 订阅见 [对话 §3、§6](conversations/conversations_routes.md)。GET 不产生 Run、批准或执行动作；刷新、重登不重放业务 POST。批准结果按真实 task/后继资源导航。[历史设计](../design/17-r1-conversation-history.md)。

## 11. 客户端边界

只读展示冻结时间、内容和实际回执。401 才引导安全重登；403、404、503 或不完整响应不伪装为空集合。授权、效果与运行状态独立读取；URL 参数不赋予授权。

## 12. 本人短期记忆

`/memories` 支持列表、详情、手动创建（category、content、idempotencyKey），以及 `/actions/correct-manual`、`/actions/correct`、`/actions/stop-recall`。更正与停止召回带 `expectedRevision`；聊天来源校验本人原用户消息，手动来源独立。`category` 为 project/preference/goal（聊天来源为 null）。停止召回不删除原消息及已接受事实。索引管理无 HTTP 入口。

### 12.1 账号共享记忆

`GET/POST /memories/account/settings` 管理用途、学习开关及模型版本；`GET/POST /memories/account` 列表及显式手动创建，`GET /memories/account/items/{id}` 返回修订与可披露来源，`POST .../correct` 或 `/forget` 按修订修改。撤权或无法核验的来源不披露内容。记忆是低信任历史，不是授权或当前事实。详见 [记忆设计](../design/23-r3-short-term-memory-and-compact.md)。

## 13. 每日新闻简报和微信绑定

`GET/PUT /news/subscription` 读写主题、地区、启用和微信绑定；`GET /news/editions` 与 `/news/editions/{id}` 读取历史，采集与投递状态独立。空会话首次消息可引用本人 `news_edition_id`。`GET/DELETE /channels/wechat` 读取/解除绑定，`POST /pair`、`/poll`、`/test`（此前缀下）配对、检查及试发。扫码后须本人发送绑定消息才完成激活。渠道受理不等于手机实收。见 [新闻设计](../design/25-daily-news-briefing.md)。

## 14. 本人技能

`GET /skills` 分页读取，`GET /skills/{id}` 返回正文及版本；`POST /skills/actions/preview-import` 校验 Markdown 导入，`POST /skills` 带 `Idempotency-Key` 创建。`PATCH /skills/{id}`、`POST .../actions/disable`、`POST .../actions/enable` 与 `POST .../actions/delete` 均带 `expected_revision`；停用可重新启用，软删除从列表与 Bot 可选范围移除，同时保留已接纳历史的不可变版本。Bot 绑定 `skill_ids`，`GET /bots/{id}/skills` 返回可用元数据；消息可用 `skill:{id,revision}` 冻结一次 Run 的选择。

技能列表、详情、Bot 技能列表、导入预览及写入响应统一通过 `?format=tools-v1` 协商 `allowed_tools`。结构化保存或编辑接受工具名数组；编辑时省略继承原声明，显式空数组清除额外限制。旧响应不增加字段。导入使用 Markdown 头中的 `allowed-tools` 声明；权限仍须取 Run 冻结范围、当前 Bot 和已激活技能的交集。

### 14.1 本人远程 MCP

`GET /mcp-servers` 和 `GET /mcp-servers/{id}` 读取本人服务及同步目录，`POST /mcp-servers` 登记，`PATCH /mcp-servers/{id}` 按 `expected_revision` 更新。`POST /mcp-servers/{id}/actions/{sync,disable,enable,delete}` 按服务修订执行同步和生命周期变更。凭据修改须显式选择保留、替换或清除，响应仅以 `has_credential` 表示存在性。管理要求本人签名会话，写入还核对 Origin 和 CSRF。Bot 配置只绑定同步目录中可选的只读工具，不允许手写动态工具名；同步或撤销不会替换原 Run 的冻结映射。

## 15. 腾讯文档空间

`GET /office/tencent-docs` 返回 ownerId 和本人连接状态；`POST /spaces` 用 token 浏览候选空间，`/connect` 用 token、revision、spaceId、spacePage 复验并绑定。`/disconnect` 清除凭据及轮换 revision；`/search`、`/read`、`/create` 均提交绑定 revision，换绑须重新选材。过期版本返回 409 `STATE_CONFLICT`，`details.reason:TENCENT_DOCS_CONNECTION_CHANGED`。搜索限定实际绑定空间，读取前再核所属空间；创建包含节点及正文两步，失败可能留空白或部分写入文档，须用户核对后才可再次显式提交。纪要摘要与外部创建独立，见 [办公交付设计](../design/24-native-office-delivery.md)。

## 16. 后台主动服务

`/proactive-service` 的 GET 为设置摘要，`POST /settings`（相对该前缀）提交 policy、destination。`GET /brief` 和 `/conversations/{id}` 查询到期事项及进度，`POST /conversations/{id}/feedback` 按请求 ID 提交反馈，`GET /matters/{id}/drafts/{revision}` 核验当前授权后下载私人 Markdown。资料、日历、记忆及草稿分别授权，源文档不改写。微信只提供站内入口，unknown 不自动重发。

## 17. 行迹与边界

`GET /oversight` 汇总账号暂停、最近行迹、当前授权及 UTC 日后台模型用量，读取时核对当前资格，部分来源失败单列 unavailable。`POST /oversight/background-pause` 提交 `action:two-hours|until-tomorrow|indefinite|resume`；到明天暂停须已设置账户时区，否则 422 `UNKNOWN_TIMEZONE`（`ACCOUNT_TIMEZONE_REQUIRED`）。暂停影响新的后台扫描、学习、评估及投递；恢复不补跑已错过机会。明确区分已发调用、估算 token、预留及未知用量；显式提醒取消及一次性提醒仍按各自安全内核。

## 18. 常事

`/standing-tasks` 下 GET 列表、详情、options、brief、`/{id}/runs` 与 `/{id}/runs/{runId}/draft` 提供本人设置、下一槽位、来源和报告。POST `/prefill` 准备表单，根路径创建、`/{id}/edit` 修改，`/{id}/{action}` 支持 pause/resume/stop/trial；提交 requestId，修改另验 revision，试跑不移动下一槽位。扩展专用 `POST /extension-prefill` 只生成临时预填引用，Web 签名会话 `GET /extension-prefill/{ref}` 读取后由本人显式确认创建。恢复不补跑暂停期间槽位，渠道 unknown 不自动重发。

## 19. 个人邮箱连接器（只读 IMAP）

`GET /connectors/email` 列本人连接与授权范围；POST `/probe` 探测连通性和文件夹，根路径确认并保存连接，`/{id}/update` 按 revision 更新，`/{id}/disconnect` 清除凭据及授权代次。凭据加密保存，不回传授权码/密文；改变地址、主机、端口或 TLS 模式需显式替换凭据。只读 IMAP 检索，不发信、不写远端草稿、不改变邮件状态或移动/删除邮件。已授权文件夹在常事选项和行迹授权总览中可见。

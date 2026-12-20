# Auth 路由：会话与受邀账户

## 1. 认证边界

Better Auth credential 自建认证，只有精确的应用接口，不挂载库全量 handler。空安装初始化唯一管理员、已有身份转正、受邀账户准入、自助注册、邮箱验证和恢复、会话管理及扩展配对均通过 [account controller](../../../apps/api/src/features/identity/account/controller.ts)；行为见 [账户访问](../../design/16-r1-account-access.md)、[受邀账户](../../design/21-invited-account-access.md)。默认仅邀请，不开放任意在线管理员交接、OAuth/SSO 登录或滑动续期。

业务资格要求 active 且已准入；管理员资格不授予其他 owner 的业务读取权。未登录返回 401，依赖不能核验返回 503，不猜空安装。接口统一 `/api/v1`、普通 envelope、no-store。密码不 trim，敏感字段不进入 query、日志或普通 DTO。

## 2. 路由：GET /me

`GET /api/v1/me` 需要有效 actor（不匿名、不跳转），是前端会话自检和 CSRF 来源。200 的 data 示例：

```json
{
  "user": { "id": "550e8400-e29b-41d4-a716-446655440000", "display_name": "…", "avatar": null },
  "csrf_token": "csrf_…",
  "confirmed_timezone": "Asia/Shanghai"
}
```

`user.id` 是资源隔离 owner；未设置头像为 null。`interactive_browser_enabled:true` 只在实际配置与资格通过时附加。`confirmed_timezone` 为本人默认时区，可 null；GET 不保存偏好，不把缓存的默认时区当作新消息明确提示。签名会话提供 `csrf_token` 字符串，显式受控开发身份和配对扩展身份可为 null；不得将合法 null 判断为会话失效，也不能借此跳过签名会话的 CSRF。

显式保存/清除本人时区由 profile 或授权的 `set_user_timezone` 工具进入同一 identity 规则校验，支持实际规则包和别名表。未知时区返回 `UNKNOWN_TIMEZONE`，所需规则不可用为 `TZDB_UNAVAILABLE`；null 真实清除，不要求规则可用。工具的接受结果与审计同事务，单次时区提示不自动保存。

### 本人的安全记录

`GET /api/v1/me/audit-events` 按记录时间从新到旧返回 `{items, next_cursor}`。只读当前账户，管理员也不能指定其他用户；匿名失败记录不归入任何账户。未登录返回 401，扩展令牌无此权限。`limit` 默认 25、范围 1–100；下一页把上次的 `next_cursor` 原样传入 `before`，返回 null 表示已到末页。重复、未知或无效参数返回 400。

每项只包含 `id`、`event_type`、`outcome`、`resource_type`、`action`、`recorded_at_utc`。不返回网络标识、原始元数据、关联账户或资源 ID。

## 3. CSRF 约定

Cookie 签名会话通过 `/me` 取得 token，状态修改通过 `X-CSRF-Token` 回传。缺失/错误返回 HTTP403 `FORBIDDEN`，`details.reason:"CSRF_MISMATCH"`；不是顶层独立错误码。全部账户 POST 均核对真实 Origin 与 APP_ORIGIN；匿名开户/登录/邀请接受/密码找回重置不需要不存在的会话 CSRF。签名会话写入仍必须验 CSRF；开发身份和扩展令牌不能替代账户签名会话。有效旧会话可仅通过 claim 窄例外转正。

业务 JSON 原始累计上限 131072 UTF-8 字节，适用身份/CSRF、Origin 检查先于 body 解析；未结束上传的有限响应及关闭见 [design/10 §1.1](../../design/10-api-and-stream-design.md)。

## 4. R1 账户访问（#68）

### 4.1 通用输入、输出与来源

POST strict JSON，不接受额外 user_id/owner_id、rememberMe、callbackURL 或模型配置。登录名 trim+lowercase，规范化后 1–128 字符；展示名 trim 后 1–128，密码不 trim、8–128 个 UTF-16 code units。用户名与邮箱登录为 strict 联合 `{login_name,password}` 或 `{email,password}`，不可同时提交、不按 `@` 猜分支。邮箱登录只能经已验证联系地址找到原不透明 auth_email。真实 Cookie 由认证库产生，不在 JSON 返回原始 session token、hash、auth_email 或完整内部账户。

### 4.2 窄路由

| 方法/路径（相对 `/api/v1`） | 资格                           | strict body                                     | 成功 data                                                                  |
| --------------------------- | ------------------------------ | ----------------------------------------------- | -------------------------------------------------------------------------- |
| GET `/auth/status`          | 匿名有限状态                   | 无                                              | `{state,registration_mode}`，有效会话另有本人资格摘要                      |
| POST `/auth/sign-up`        | 公开注册 + Origin              | `{email,password,display_name?,captcha_token?}` | 202 `{accepted:true}`                                                      |
| POST `/auth/sign-up/verify` | 公开注册 + Origin              | `{token}`                                       | 200 `{verified:true}`，不自动登录                                          |
| POST `/auth/initialize`     | 空安装 + Origin                | `{login_name,password,display_name}`            | 201 `{authenticated:true,workspace_binding:"pending_local_configuration"}` |
| POST `/auth/claim`          | 当前旧签名会话 + Origin + CSRF | `{login_name,password,confirmed:true}`          | 200 与 initialize 同形                                                     |
| POST `/auth/sign-in`        | Origin                         | `{login_name,password}` 或 `{email,password}`   | 200 `{authenticated:true}`                                                 |
| POST `/auth/sign-out`       | 签名会话 + Origin + CSRF       | `{}`                                            | 200 `{signed_out:true}`                                                    |

status.state 为 `setup_required | legacy_claim_required | ready`。只有确证无管理员、无原用户/历史 owner/登记才 setup_required；依赖故障不冒充空安装。已绑定后不因管理员停用、工作区失败或会话失效重新开放初始化。有效会话可附 `can_claim`、`workspace_state`，不披露其他用户或全局登记诊断。GET 不开户、认领、模型调用或自动重载。

初始化原子提交 user、credential、session 和安装绑定后才发 Cookie；claim 仅当前 actor，不接受目标 owner，不覆盖已有凭据、不激活停用身份、不迁移业务归属。无会话原用户须正式本机维护明确选人。登录验证密码及 active/admitted 资格，七天固定到期，不 refresh。退出确认 PG 撤销后才清 Cookie；提交未知不伪报退出。

### 4.3 错误

| HTTP / error.code       | 含义                                                      |
| ----------------------- | --------------------------------------------------------- |
| 400 `VALIDATION_ERROR`  | 字段、类型、长度、JSON 错误                               |
| 401 `UNAUTHENTICATED`   | 不存在、错误密码、无 credential、未准入、停用、会话失效   |
| 403 `FORBIDDEN`         | Origin/CSRF、无管理资格、无签名会话资格等；原因见 details |
| 409 `STATE_CONFLICT`    | 初始化关闭、需本机维护、凭据冲突、管理员已绑定            |
| 404 `NOT_FOUND`         | 未列路径或受限资源                                        |
| 413 `PAYLOAD_TOO_LARGE` | 原始 body 上限                                            |
| 503 `NOT_READY`         | PG/认证依赖不可核验、写失败或提交未知                     |

初始化及 claim 不使用通用业务幂等键。丢响应先读真实状态，已 ready 则登录，不重建或覆盖密码。

### 4.4 页面和本机收尾

仅受保护请求的 HTTP401 引导登录及安全站内返回；登录表单 401 是表单错误，403/503/流错误不一律跳转。重登后只 GET 原任务、批准或 Run，不保存或自动重放消息、确认、取消、恢复等 POST。返回位置限安全站内路径。账户成功与工作区可用分开：`workspace_binding:pending_local_configuration` 指引本机 `local:account` 检查登记，见 [本机指南](../../guides/local-lifecycle.md)。登记失败不回滚已提交账户，不重新开户；API 不让浏览器写宿主私有配置。

## 5. 受邀账户

`REGISTRATION_MODE=invite_only`（默认）只允许邀请，两个注册入口返回 403 `REGISTRATION_CLOSED`。设为 `open` 后，先初始化安装管理员，再开放普通账户注册。需配置身份密钥和邮件服务；`CAPTCHA_PROVIDER` 默认 `none`，使用 `turnstile` 时必须提供 `CAPTCHA_SECRET_KEY`。验证失败或超时不创建账户。已绑定邮箱同样返回 202，不改凭据、不发信。重复申请使旧验证链接失效。邮件 `/sign-up/verify#token=…` 需在 30 分钟内显式提交 token；验证前不能登录，成功后使用邮箱和密码登录。邀请相关行为见 [design/21](../../design/21-invited-account-access.md)。

API 固定窗口限流默认开启。按 IP：注册每小时 10 次、验证每 15 分钟 20 次、初始化和认领各每 15 分钟 10 次；另按邮箱每小时 3 次、按验证 token 每 15 分钟 10 次。按账户：发送消息、模型供应商、办公和连接器写入各每分钟 30 次，扩展令牌写入每 15 分钟 10 次，其他写入每分钟 120 次。超限返回 429 `RATE_LIMITED` 和 `Retry-After` 秒数。`API_RATE_LIMIT_ENABLED=false` 关闭该层，`API_RATE_LIMIT_MULTIPLIER` 按正数倍调整额度（默认 1），不改变原有身份配额。

默认只认 socket 对端。固定且不可绕过的代理链可设置 `TRUST_PROXY_HOPS`；`TRUST_PROXY_CIDRS` 为逗号分隔的 IPv4/IPv6 网段，单独设置时按网段向左回溯，同时配置时还受跳数上限约束，显式 0 关闭信任。代理须追加或重写 `X-Forwarded-For`。仅当对端匹配网段且该头缺失时才依次考虑 `Forwarded`、`CF-Connecting-IP`，代理应清除客户端提供的备用头。

### 5.1 协议和输入

全部账户 POST 校验 Origin。下表 S 为有效签名会话（POST 另需 CSRF 和 Origin），A 为 S 加管理员资格（写操作还要求当次复验 current_password），O 为匿名 Origin。邮箱使用单一 ASCII mailbox 策略、最多 254 字节，见 design/21 §3；token 为 32 随机字节的 base64url 无 padding（43 字符），通过邮件 fragment 读取后显式 POST，不在 GET/query 消费。语法错 400，有效格式不可消费统一 409 `TOKEN_INVALID`。邀请接受必须无有效 Along 会话，避免错绑。

### 5.2 窄路由

| 方法/路径                           | 资格          | strict body / query                          | 成功 data                                        |
| ----------------------------------- | ------------- | -------------------------------------------- | ------------------------------------------------ |
| GET `/auth/account`                 | S             | 无                                           | AccountView                                      |
| POST `/auth/account/profile`        | S             | `{display_name?,timezone_id?,avatar?}`       | `{display_name,timezone_id,avatar?}`             |
| POST `/auth/contact/request`        | S             | `{email,current_password}`                   | 202 `{contact_state:"pending",delivery}`         |
| POST `/auth/contact/verify`         | 发起本人 S    | `{token}`                                    | `{contact_state:"verified"}`                     |
| GET `/auth/invitations`             | A             | `limit?,cursor?`                             | 邀请分页                                         |
| POST `/auth/invitations`            | A，邮箱已验证 | `{email,current_password,idempotency_key}`   | 201 `{invitation}`，重放 200                     |
| POST `/auth/invitations/:id/resend` | A             | `{current_password,idempotency_key}`         | `{invitation}`                                   |
| POST `/auth/invitations/:id/revoke` | A             | `{current_password}`                         | `{revoked:true}`                                 |
| POST `/auth/invitations/accept`     | O，无有效会话 | `{token,login_name,password,display_name}`   | 201 `{account_created:true,authenticated:false}` |
| POST `/auth/password/forgot`        | O             | `{email}`                                    | 202 `{accepted:true}`                            |
| POST `/auth/password/reset`         | O             | `{token,new_password}`                       | `{password_changed:true,authenticated:false}`    |
| POST `/auth/password/change`        | S             | `{current_password,new_password}`            | `{password_changed:true,signed_out:true}`        |
| GET `/auth/sessions`                | S             | `limit?,cursor?`                             | 本人会话分页                                     |
| POST `/auth/sessions/:id/revoke`    | S             | `{}`                                         | `{revoked:true,signed_out:boolean}`              |
| POST `/auth/sessions/revoke`        | S             | `{scope:"others" \| "all",current_password}` | `{revoked:true,signed_out:boolean}`              |
| GET `/auth/users`                   | A             | `limit?,cursor?`                             | 管理账户分页                                     |
| POST `/auth/users/:id/disable`      | A             | `{current_password,confirmed:true}`          | `{disabled:true}`                                |
| POST `/auth/deletion-request`       | S             | `{current_password,confirmed:true}`          | `{deletion_requested:true,signed_out:true}`      |

唯一管理员禁止 disable/deletion-request；后者是请求停用删除流程，不是物理删除完成。接受邀请、匿名重置无自动登录及新 Cookie；本人改密提交后清 Cookie；撤销会话仅撤销含当前 session 时清 Cookie。联系验证不签新会话。

profile 至少一字段，省略保留，timezone_id:null 清除偏好，avatar:null 移除头像；头像最多 65536 字符的 Base64 JPEG data URL。保存名称与规范时区，多项原子提交；仅显式传入头像时回执含 avatar（包括 null）。读头像仍用 `/me`。列表 query strict：limit 默认20、1–50；cursor 最多2048字节，签名绑定 actor、集合及末项，不能跨作用域复用。GET 不消费 token、不续期、不重发。

### 5.3 公共 DTO

字段级合同见 [account model](../../../apps/api/src/features/identity/account/model.ts) 与 [contracts](../../../packages/contracts/src)。账户摘要只返回当前用户、管理资格、脱敏联系/待验证状态和本人可用工作区摘要，不披露宿主目录。邀请显示 ID、遮盖邮箱、状态（pending/accepted/revoked/expired）、代次、各时间及当前代次邮件状态；DeliveryView 状态为 queued/submitting/submitted/failed/unknown/suppressed，submitted 仅指供应商受理，不证明真实邮箱收到。邮箱遮盖只留 local-part 首字符、`***@` 与域名。

会话分页包含本人当前及历史撤销会话、起止及撤销时间、current 和有限 device_summary，无 raw token、HMAC、完整 IP。管理列表只公开管理对象的 ID、名称、active/disabled/deleted_requested、准入与管理资格、遮盖邮箱和创建时间；不授予跨 owner 业务读取。

### 5.4 错误、竞争与响应丢失

- 沿用 §4.3，409 `STATE_CONFLICT` 的原因包括 `TOKEN_INVALID`（过期、消费、撤销、旧代、错用途、无资格统一）、`SIGN_OUT_REQUIRED`、`CONTACT_UNAVAILABLE`、`LOGIN_NAME_UNAVAILABLE`、`INVITATION_CLOSED`、`IDEMPOTENCY_MISMATCH`、`IDEMPOTENCY_EXPIRED`、`CONTACT_VERIFICATION_REQUIRED`、`SOLE_ADMIN_PROTECTED`。先验邀请 token，才允许披露用户名冲突。
- 匿名恢复无论邮箱不存在、未验证或账号停用均同形 202，不返回 delivery ID。当前密码错误统一 401，表单反馈而非递归跳登录。限流 HTTP429 `RATE_LIMITED` 与 `Retry-After`（整数秒）；可信来源 IP 配额耗尽时不再创建新主体配额记录。代理没有可信来源配置时不相信外来 X-Forwarded-For。邮箱查找/解密 key 不可核验统一 503，不将依赖失败伪装为邮箱不存在。
- 邀请创建与重发按 (管理员,action,key) 幂等，同规范输入回原 DTO，异参冲突。消费邀请、验证及恢复无通用幂等重放；响应丢失应先读安全状态或正式登录，不自动开户/重写密码/签会话。事务提交未知不发布 Cookie。
- 外部供应商原文不直接返回。邮件扫描、页面预览及 GET 都不消费 token；所有含口令或 token 的表单必须显式 POST，即使尚未 hydration 也不写入 query。

## 6. 浏览器扩展配对

| 方法/路径                                | 资格              | body                                      | 成功 data             |
| ---------------------------------------- | ----------------- | ----------------------------------------- | --------------------- |
| GET `/auth/extension-tokens`             | S                 | 无                                        | `{items}`             |
| POST `/auth/extension-tokens`            | S + Origin + CSRF | `{name}`（trim 后 1–80 字符，无控制字符） | 201 `{token,item}`    |
| POST `/auth/extension-tokens/:id/revoke` | S + Origin + CSRF | `{}`                                      | `{revoked:true,item}` |

token 仅创建时展示一次；列表只返回 id、name、active/revoked、创建、最后使用、撤销时间，不返回 token 或其哈希。扩展通过 Bearer 获取精确白名单内权限，不读取浏览器 Cookie，不以扩展令牌管理账户、凭据或其他令牌。撤销生效后新请求拒绝，活跃订阅在授权复核时断流。字段见 [extension contracts](../../../packages/contracts/src/extension.ts)，准入名单见 [extension-policy](../../../apps/api/src/http/extension-policy.ts)。

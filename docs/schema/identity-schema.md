# Identity Schema

`identity` 拥有账户、准入、credential、会话、联系方式与扩展配对身份。行为见 [管理员开户](../design/16-r1-account-access.md)、[受邀账户](../design/21-invited-account-access.md) 和 [认证 API](../api/auth/auth_routes.md)。DDL 见 [0001](../../infra/migrations/0001_identity_core.sql)、[0017](../../infra/migrations/0017_identity_account_access.sql)、[0024](../../infra/migrations/0024_invited_accounts.sql)、[0026](../../infra/migrations/0026_reconcile_0024.sql)、[0048](../../infra/migrations/0048_account_avatars.sql)、[0071](../../infra/migrations/0071_browser_extension_tokens.sql)。

## `users`

- UUID 主键是所有个人资源的原始业务归属；`status` 只允许 `active/disabled/deleted_requested`，`users_no_delete` 禁止物理删除。不迁写原 owner、复用或任意替换身份。
- `auth_email` 为不透明的登录句柄，而不是联系邮箱；`primary_email_hash`、`email_verified` 是既有字段，不是新恢复资格的事实来源。`auth_provider` 可空或 `local`；非空主体按 provider/subject 唯一。展示名、默认时区和可选头像是本人的独立配置。0048 的 `avatar` 约束 JPEG data URL 及长度。
- `timezone_id` 可空。`readUserPreferences` 与 `setUserTimezoneWithinTransaction` 属于 identity；写入锁定 active 本人行，只更新默认时区及更新时间。非空值由当前实际别名表与规则包解析为规范 ID；未知时区或规则不可用时零写入，显式清除不依赖规则包。接受结果记录之前/之后的时区与 alias 版本（不可用时明确标记），与工具接受账及审计同事务。单次时区提示不自动成为本人偏好，也不复制旧会话的时区作为新授权。

## `sessions`

`user_id` 引用 `users`（RESTRICT）；`token_hash` 唯一，存储会话 token 的 HMAC-SHA256，而不是 Cookie 原文。`expires_at > created_at`，另外记录 `revoked_at`、`last_seen_at` 及客户端信息。`ip_address`、`user_agent` 为 0017 补充的库标准字段。

- 固定七天会话，禁止滑动有效期及 Cookie cache。读取不延长过期；服务端判定过期、当前资格及软撤销。单会话登出只撤销该会话，不应修改原建立时间或凭据。
- Better Auth adapter 映射 `updatedAt` 到 `last_seen_at`；只有掌握原 token 的调用才向库提供原值，不将哈希当作原 token 签发 Cookie。改密、恢复或停用使原会话失效；这类全局撤销也使扩展 token 失效，单次登出不撤销扩展配对。

## `auth_accounts`

Better Auth credential 表。`user_id` 引用原账户（RESTRICT），`provider_id` 限 `credential`，`(provider_id,account_id)` 唯一，0024/0026 增加 `UNIQUE(user_id)`。正式 credential 的 `account_id` 为原 `users.id` 的文本形式；历史 seed 只经显式维护转正。

`password_hash` 映射库的 `password`，使用锁定 Better Auth 实现哈希、验证，不自研口令算法、不存明文。迁移预检拒绝重复 credential、主体不一致、无效哈希及缺可用 credential 的管理员绑定；不批量覆盖、删行、合并或给旧账户补默认密码。

## R1 账户与安装绑定（#68）

`installation_admin` 使用 `singleton boolean PRIMARY KEY CHECK (singleton)`，`user_id` 唯一并引用原账户，另存 `created_at`。空安装无行；没有公开重绑/删除入口，也不以此引入组织或角色表。初始化持独立全局事务互斥，重查空安装后同事务创建账户、credential、session、绑定；提交不确定不发布 Cookie。旧账户、业务 owner 或已有工作区登记存在时，不得匿名视为空安装。

数据库中的管理员绑定与宿主工作区登记是不同事实。私有登记文件由本机维护入口发布；文件或 reload 失败不能伪装 PG 事务回滚，需保留原已提交账户、显式补做。

## 受邀账户增量（#112）

0024 与 0026 最终收敛到以下关系。准入不会把普通历史 user 自动变为获准账户；迁移仅从明确绑定的管理员补准入。历史主体需要显式本机维护并核验本人身份。`users.status` 仍是账户启停的唯一事实。

| 关系                          | 键与事实                                                                                                                                                                   |
| ----------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `identity_account_admissions` | `user_id` 主键，来源限定 `installation_admin/invitation/local_maintenance`，邀请来源绑定唯一邀请；保存 credential revision、恢复与联系验证代次。                           |
| `identity_contacts`           | 每 user 一个已验证联系方式；`lookup_digest` 全局唯一，保存加密地址、脱敏展示、密钥版本及联系 revision。                                                                    |
| `identity_invitations`        | 记录发起者、目标地址摘要与加密载荷、代次、时效及决定；`pending/accepted/revoked/expired`，同摘要至多一个 pending。                                                         |
| `identity_challenges`         | 一次凭证用途限 `invitation/verify_contact/reset_password`，绑定邀请或本人（互斥）和当前用途代次；恢复还绑定已验证 contact revision。token 摘要唯一；同身份/用途/代次唯一。 |
| `identity_mail_deliveries`    | 一个 challenge 对应一个投递；保存用途、代次、加密最小 payload、领取与供应商受理事实；独立状态机。                                                                          |
| `identity_action_keys`        | `(actor_id,action,key)` 主键；邀请创建及重发的原请求摘要、原响应快照、邀请/代次/投递引用与重放窗口。                                                                       |
| `identity_rate_limits`        | `(action,dimension,subject_digest,window_started_at,window_seconds)` 主键；用途分离摘要、计数与到期；窗口和维度由服务端选择。                                              |

### 加密、校验与事务

- `*_digest` 为用途分离 HMAC-SHA256（32 字节）；AEAD 密文组包含 nonce（12 字节）、tag（16 字节）及 key ID，按 owner/邀请、记录、用途等绑定 AAD。`BETTER_AUTH_SECRET` 和原登录 HMAC 不由迁移轮换。联系 lookup 轮换不能将 key ID 变为唯一性分区；全量核对地址唯一后再切换。
- 只保存已验证联系地址；候选地址在验证 challenge 中，不长期预占 contact。地址操作先持 lookup 摘要的事务互斥，再锁用户与邀请/凭证及后续记录；完整摘要的唯一性裁决竞争。换绑递增联系 revision、撤销旧恢复资格，不改变 `users.auth_email`。获取地址失败不当作无线索的空联系人。
- 邀请当前代有效 48h；验证与恢复凭证有效 30min。过期判断使用取锁后的数据库实时时钟。消费一次性凭证必须同时检查用途、绑定、当前代、联系 revision、状态和期限；消费与开户或改密同事务提交，失败不留半开户或已消费孤儿。
- 邮件记录随业务事务提交，提交确认后才发送。`queued → submitting → submitted/failed/unknown`，不再有效的 queued 可 suppressed。`submitting` 在出站前持久化，未知受理结果不盲重投；`submitted` 只表示供应商受理。终态擦除必要的加密邮件载荷，清理用例还处理凭证到期超过 24h 的残留载荷和验证候选；不能将明文凭证或完整供应商响应带入审计。
- 邀请重放按原请求摘要和原 key ID 核验，返回原快照，不因之后的代次、决定和投递变化重新发信。重放期限为 7 天，超期保留键身份，不按删除键来重新授权。固定窗口配额在独立事务提交，多维度一致检查；后续业务失败不清空计数。无账户和无效凭证也受配额约束。
- 改密、恢复、停用与登录按 user 锁及 credential revision 裁决；改密/恢复提交时更新 credential、凭证代次与会话撤销。停用不反向取得任务或 Run 锁，其他写者通过 identity 公共资格函数复验账户。Cookie/headers 只在事务确认后发布。

## 浏览器扩展配对

0071 的 `browser_extension_tokens` 含账户 FK、名称、唯一 `token_hash`（SHA-256）、非敏感 `token_prefix`、创建/最后使用/撤销时间，明文只在签发时返回一次。撤销后不得用于新的请求；有副作用的操作在事务内重新验有效身份。它是范围受限的扩展凭证，不是 Web Cookie、第三方连接授权或任意 API 通行证。

关联页面上下文及短期常事预填由 conversations / standing-tasks 持有，见[对话](conversation-and-runs-schema.md)与[常事](commitments-schema.md)。

## 代码与测试入口

- [`features/identity`](../../apps/api/src/features/identity/)：会话、身份资格、账户、邮件投递及扩展入口。
- [受邀账户集成](../../apps/api/test/integration/identity-invited-core.test.ts)、[恢复测试](../../apps/api/test/integration/identity-password-reset.test.ts)、[邮件测试](../../apps/api/test/integration/identity-mail.test.ts)、[扩展测试](../../apps/api/test/integration/browser-extension.test.ts)覆盖身份、竞争、原会话及令牌撤销等边界；迁移兼容与正式外部邮件放行要求查[迁移说明](../../infra/migrations/README.md)及[账户设计](../design/21-invited-account-access.md)。

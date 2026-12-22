## ADDED Requirements

### Requirement: 对话和主动评估共用有界只读邮箱来源

系统 SHALL 在本人授予的用途、连接、文件夹及读取上限内提供对话查询和主动评估，复用 `office-materials` 的只读 IMAP 合同。读取结果是可撤权、不可信的数据，不能授予写权限。见 `docs/design/connectors-and-office.md`「邮箱」。

#### Scenario: 有界查阅跨文件夹（A1/D8）

- **WHEN** `email_search_read` 请求多个文件夹，或运行中扩大、收窄读取范围
- **THEN** 仅在冻结与当前授权交集内 `EXAMINE`、`BODY.PEEK`，回看不超过 30 天，同连接跨文件夹共用不超过 20 封的上限，正文截断单列。未读、星标、位置及远端草稿不变，零 SMTP 请求

#### Scenario: 邮件变化与读取失败（A1/A3/D10）

- **WHEN** 本人允许主动评估的邮箱出现需回复的变化，或遇认证失效、文件夹不可读、超时或部分截断
- **THEN** 有依据的变化可形成事项和私人回复草稿，不建发送许可；失败、覆盖不完整与确无匹配分别可见，不冒充无变化或已发信

#### Scenario: 撤权及后台暂停（D8/D9/A3）

- **WHEN** 文件夹移出范围、连接换代、`UIDVALIDITY` 改变，或暂停生效后又触发扫描
- **THEN** 旧证据不得作为新推理、披露或外发依据；暂停期间后台新增 IMAP 连接及读取均为零，恢复不补扫，未暂停账户仍可正常读取

### Requirement: 发送邮件使用独立可撤写通道

系统 SHALL 保持 `assertReadOnlyImapCommand` 与只读 provider 不变。发信需本人独立启用的 SMTPS 或强制 STARTTLS 通道、有效 `write_grant_revision` 和本次精确批准；独立写凭据受 `emailCredentialKey` 保护。

#### Scenario: 仅有读授权或仅有草稿（A2/D8）

- **WHEN** 仅配置 IMAP，或把私人草稿、远端 `email_draft` 批准当作 `email_send`，或尝试通过 IMAP 写草稿
- **THEN** 不发信、不修改远端邮箱。SMTP 不模拟远端存稿，不具备独立草稿写能力时明确拒绝该动作

#### Scenario: 明确发送与单独撤销（A1/D8）

- **WHEN** 本人核对发件身份、全部实际收件人含抄送和密送、主题与正文后确认，或在许可前只撤销发信授权
- **THEN** 前者仅按冻结信封和内容提交一次并核对上游受理 ID；后者旧批准不能发信，未撤销的只读范围仍可使用

#### Scenario: 独立轮换写密文（D6/D8/A3）

- **WHEN** 同一账户同时有 IMAP 和 SMTP 凭据，通过 `email-connectors/rotation.ts` 轮换密钥并停用旧密钥
- **THEN** 两条通道各自按原绑定可解密，不能互换密文，纯重封不改变写授权代次，也不恢复已撤销的授权

#### Scenario: 写凭据与安全连接（D6/D7/D8）

- **WHEN** 写目标变更、解析含非公网地址、DNS 重绑定、STARTTLS 不可用或证书与主机不符
- **THEN** 不向新目标转发旧凭据，解析结果逐一校验并固定合格地址，TLS 失败不降级；凭据按本人、写用途和目标加密，模型、响应、日志与预览中均无明文

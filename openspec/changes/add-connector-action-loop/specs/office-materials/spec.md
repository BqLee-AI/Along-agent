## MODIFIED Requirements

### Requirement: 标准只读 IMAP 个人邮箱连接与凭据保护

系统 SHALL 在 `/connectors` 提供 provider 无关的只读个人邮箱连接器，允许本人配置邮箱地址、IMAP 主机、端口、TLS 模式及授权码或应用专用密码，支持连接探测与文件夹列表读取。协议与认证分离，保留后续 OAuth 扩展边界。IMAP 通道与只读 provider SHALL 严格只读，保持 `assertReadOnlyImapCommand` 不变；只读打开和读取使用 `EXAMINE` 与 `BODY.PEEK`，禁止借此通道发信、写远端草稿、改变已读或星标、移动或删除邮件。独立加密写通道与逐项外部行动批准分别遵循 `email-connectors` 与 `approvals`，不能为只读路径放行。凭据 SHALL 按既有密钥环与 owner/连接绑定加密持久化，保存后不向客户端、错误或日志回传明文；更新时显式保留或替换。所有出站 IMAP 探测与读取受既有反 SSRF 与私有网络策略约束，禁止凭客户端参数绕过。见 `docs/design/02-modular-monolith-and-split-triggers.md` §1–2、`docs/design/22-model-provider-settings.md` §2、`docs/design/connectors-and-office.md`「外部行动」。

#### Scenario: 连接探测、文件夹发现与严格只读读取（A1/D8）

- **WHEN** 本人以有效的邮箱地址、IMAP 主机、端口、TLS 模式和授权码完成连接探测、拉取文件夹列表，并对含未读邮件的邮箱执行读取
- **THEN** 探测与读取经标准只读 IMAP 命令（`EXAMINE` 与 `BODY.PEEK` 语义）完成，远端邮件的未读状态、星标、所在文件夹及远端草稿均保持不变；全过程不发起 SMTP 连接或任何邮箱写入命令

#### Scenario: 凭据加密保存、显式更新与零明文泄露（D6/D8/D10）

- **WHEN** 本人保存邮箱凭据后查询连接详情、触发连接错误、仅更新非凭据选项（保留原凭据）、显式替换授权码，或在未显式替换时修改 IMAP 主机，或另一账号试图读取/修改该连接
- **THEN** 凭据加密落库，普通响应、错误提示、日志与快照均不含明文授权码或凭据片段；保留语义仅复用绑定到原目标的凭据，替换后旧凭据失效；修改主机或账号目标而未显式替换时拒绝静默转发旧凭据；跨账号或失效会话请求被拒绝且不披露连接存在性

#### Scenario: 出站反 SSRF、DNS 固定与 TLS 校验（D7/D8）

- **WHEN** 提交指向回环、私网、link-local、云元数据地址的 IMAP 主机，或域名解析包含私网/保留地址，或客户端尝试通过额外参数跳过主机或 TLS 校验
- **THEN** 服务端在发送凭据前逐一校验解析结果并拦截非公网目标，实际连接固定到通过校验的地址且强制执行主机 TLS 证书校验；客户端参数不能绕过出站策略或静默降级为明文传输

#### Scenario: 跨供应商标准边界与禁止写操作（D8/D10）

- **WHEN** QQ、163、Gmail（应用专用密码）或支持标准密码/授权码认证的企业 IMAP 通过只读连接器接入，服务端在 TLS 后声明 `LOGINDISABLED`，或已有独立写批准的调用尝试通过只读 provider 发信或改邮箱
- **THEN** 支持标准认证的服务商无需 OAuth 即可完成只读闭环；按 RFC 3501 对声明 `LOGINDISABLED` 的服务不发送 `LOGIN`，明确拒绝并提示需要 OAuth2（已禁用基本认证的 Outlook.com / Microsoft 365 留待后续扩展）。只读路径硬拒绝所有写入和发信，不因按钮确认、模型指令或降级回退改走写通道

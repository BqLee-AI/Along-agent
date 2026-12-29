# identity Specification

## Purpose

定义单租户唯一管理员、原身份明确授权转正、Better Auth credential 与固定会话、可信退出，以及安全重登和本机工作区分层收尾的可验收行为。保留原 users.id、业务 owner 与受管目录身份；不开放公众注册，不自动重放业务操作。设计真源见 docs/design/16-r1-account-access.md，公开接口见 docs/api/auth/auth_routes.md §4。

## Requirements

### Requirement: 单租户唯一管理员与原子开户

系统 SHALL 仅对确证空安装提供首次管理员开户，并以 identity 所有的真实单一 PG 事务和数据库唯一约束保证并发唯一及失败全回滚。存在历史 owner、既有登记或管理员绑定时不得匿名接管。状态、事务及空安装依据见 docs/design/16-r1-account-access.md §2、§8（AC1；D3/D6/D8）。

#### Scenario: 空安装真实 Web 开户

- **WHEN** 用户在确证空安装的正式 Web 提交合法首次账户信息
- **THEN** 同一事务建立一个用户、credential、会话和管理员绑定，提交确认后才发布 Cookie，浏览器经正式 proxy 的 /me 读取该用户

#### Scenario: 并发开户唯一

- **WHEN** 两个独立 PG 连接同时请求首次开户
- **THEN** 最多一个提交成功，另一方明确冲突，数据库只留下一个完整管理员账户而无多余用户/credential/session

#### Scenario: 中途失败无孤儿

- **WHEN** 开户事务任一步失败或提交结果无法确认
- **THEN** 不发布成功 Cookie、不伪报完成；确认回滚时无孤儿，结果未知时先核对实际绑定而不另建替代账户

#### Scenario: 旧安装或不可核验状态

- **WHEN** 安装已有用户、业务历史 owner、登记或绑定，或依赖/登记不可核验
- **THEN** 不按空安装匿名创建管理员；分别进入原身份维护或准确依赖错误，绑定不因会话过期或账户 disabled 而重新开放

### Requirement: 原身份明确授权转正

系统 SHALL 保留原 users.id 及全部业务 owner 事实；有效旧签名会话仅可在 CSRF 与明确确认后转正当前用户，无会话时须经部署者正式本地维护入口明确选择。不得默选 seed、批量合并、覆盖已有密码或激活 disabled。详见 design/16 §3（AC2；D1/D6/D8）。

#### Scenario: 当前旧会话转正

- **WHEN** 活跃原用户持有效签名会话、正确 CSRF 和明确确认设置正式登录
- **THEN** 只更新该 actor 的无密码 credential 并绑定原用户，原 ID、历史、任务、批准、工作区及其他 owner 均保持；客户端不能指定另一个 owner

#### Scenario: 无会话显式本地选人

- **WHEN** 原会话失效且部署者从正式本机维护入口选择并确认候选账户
- **THEN** 程序内部使用该原 ID 完成有资格的转正/绑定，不要求手填 ID，不默认选择第一个、最新或唯一 seed，不通过匿名 HTTP 披露候选

#### Scenario: credential 与身份冲突

- **WHEN** 目标已有密码、credential 不一致、登录名/绑定冲突、账户不活跃或历史 owner 缺用户
- **THEN** 停止有冲突的转正并给有资格入口可操作说明，不覆盖口令、激活账户、合并或重写业务 owner；已有合法口令须验证后明确绑定

### Requirement: 本机已准入账户口令重置

系统 SHALL 在邮箱找回不可用时，仅允许部署者经受信本机交互维护入口（`docker compose exec api sh infra/docker/start-installed-api.sh reset`）显式选择 active、已准入且恰有一个 credential 的账户重置口令；新口令经同一库哈希/credential 写路径，并与撤销该用户全部会话、递增 credential revision、作废未消费挑战及排队邮件同属一个事务。不新增表、迁移或环境变量，不接受 argv 口令或远程/非交互重置。详见 design/16 §3（#131）。

#### Scenario: 明确选择并重置

- **WHEN** 部署者在受信交互终端明确选择候选序号、输入 `CONFIRM <序号>`，并两次隐藏输入合法新口令
- **THEN** 新口令可登录且旧口令失效，该用户全部旧会话撤销；用户 ID、业务 owner 数据、登记、私有配置与其他用户保持不变，输出不含口令或哈希

#### Scenario: 缺少确认或候选不合格

- **WHEN** 序号无效、确认文本不符、两次口令不一致、口令不符合 8–128 字符规则，或账户为 disabled、deleted_requested、未准入、无口令或 credential 冲突
- **THEN** 不写任何事实，旧口令保持有效；不默认选择，不显示或接受 owner ID

#### Scenario: 事务失败

- **WHEN** 口令写入或会话/挑战撤销任一步失败
- **THEN** 整体回滚，旧口令与旧会话保持，不报告成功

### Requirement: 库 credential 与 Cookie 兼容

系统 SHALL 复用锁定 Better Auth 的密码哈希/验证和 Cookie、现有 HMAC resolver；提供相容的标准字段、UUID、credential account_id 与真实 client-bound transaction。PG 仅存 token HMAC，HTTP JSON 不披露原 token/hash。详见 design/16 §4、§7（AC3；D1/D6/D8）。

#### Scenario: 正式登录往返

- **WHEN** 绑定管理员经生产 Web/proxy 使用合法口令登录
- **THEN** 库生成的 Cookie 被现有 resolver 和 /me 接受为同一原用户，库密码 hash 与 PG token HMAC 正确持久化，无手工 Cookie 或备用认证

#### Scenario: 标准字段与库返回形状

- **WHEN** 库创建或读取 credential/session
- **THEN** 标准 password/时间/UUID/account_id 正确映射，存储 HMAC 不被当作 raw token 签名，不逆解 hash、不依赖全局 token 缓存；选用调用链由隔离真实实验确认

### Requirement: 固定会话与可信退出

系统 SHALL 保持固定七天会话及服务端确认撤销后清Cookie；按 [design/20 §1、§8](../../../docs/design/20-goal-scoped-delegation.md) 分开授权修订、会话访问和冻结生命周期。server-owned退出/到期不取消已接纳执行，request-bound不承诺退出后继续并按原连接策略收尾；账户禁用/明确撤权阻止新动作。退出不是取消task或回滚既成效果。

#### Scenario: 七天过期与只读重登（D6/D8）

- WHEN 反复读取页面后到固定期限再访问并重登
- THEN GET不延长会话，过期401；同owner重登只读原事实，不重发业务POST、不创造新运行

#### Scenario: 正常退出与已接纳委托（D6/D8/D9）

- WHEN 用户正确会话/Origin/CSRF提交退出，服务端确认PG撤销，且读取到原Run的冻结生命周期
- THEN 清Cookie且旧Cookie访问/me为401；server-owned只断订阅不撤委托，request-bound仍按原连接策略收尾，不因delegation/1宣称后台继续；都不取消既成提醒或回滚偏好/文件

#### Scenario: 撤销依赖失败（D6/D8/D10）

- WHEN 会话撤销失败或提交结果未知，即使认证库报告success
- THEN 返回真实依赖错误，不伪报完整退出或先清Cookie；明确再次操作核对事实，不以本地状态代替撤销

#### Scenario: 账户禁用（D6/D8/D9）

- WHEN 已接纳委托运行期间owner被disabled或明确资源撤权
- THEN 阻止后续新动作，保留既成/未知效果，不把禁用等同普通session轮换，也不披露已撤权内容

以下保留原会话合同的场景：

#### Scenario: 七天过期后原账户重登

- **WHEN** 会话期间反复读取页面并在固定到期后再次访问
- **THEN** GET 不延长七天寿命，过期请求为 401；正式重登仍为原用户，不新建身份或恢复业务动作

#### Scenario: 正常退出

- **WHEN** 用户以有效会话、Origin 和 CSRF 退出
- **THEN** PG 确认当前会话撤销后才返回成功并发清 Cookie，持旧 Cookie 再访问 /me 为 401

#### Scenario: 撤销依赖失败

- **WHEN** PG 撤销失败或提交结果未知，即使库报告 success
- **THEN** 返回准确依赖错误，不伪报完整退出、不发布清 Cookie；显式再次操作核对真实事实，不按本地清理冒充服务端撤销

### Requirement: 窄认证入口与原业务安全

系统 SHALL 仅暴露已评审的认证窄接口；真实 Origin、适用签名会话 CSRF、输入与原始 body 边界均在正确边界校验，保留业务 owner/批准/取消/unknown 合同。详见 docs/api/auth/auth_routes.md §4、design/16 §5（AC5；D6/D8）。

#### Scenario: 公开失败不泄漏账户

- **WHEN** 登录名不存在、密码错误、无 credential、非绑定用户或用户不活跃
- **THEN** 返回相同公开认证失败，不披露是哪一种，不创建会话；数据库故障则为依赖错误而非 401

#### Scenario: Origin 或 CSRF 不合法

- **WHEN** 初始化/登录/转正/退出的 Origin 缺失、恶意或为 null，或会话写入缺失/错误 CSRF
- **THEN** 拒绝请求且无副作用；匿名登录 Origin 校验不代替已有业务 session-bound CSRF，开发桥不能用于转正

#### Scenario: 未评审路由或超限输入

- **WHEN** 请求未知认证路径/方法、畸形输入，或声明/分块 UTF-8 body 超过既有上限
- **THEN** 按 404/400/413 明确拒绝且无副作用，拒绝未结束上传仍能有限响应并关闭；不挂载库全部 handler 或无界缓冲

### Requirement: 正式 proxy 保留认证与流边界

系统 SHALL 在正式 Web proxy 保留真实 Origin、多 Set-Cookie、no-store、有界 body、SSE 流式及取消传播。详见 design/16 §5（AC3/AC5；D6/D8）。

#### Scenario: 来源与多个 Cookie

- **WHEN** 浏览器经 proxy 发出认证请求并接收库生成的多个 Cookie
- **THEN** API 收到原始真实 Origin，proxy 不伪造缺失来源，多个 Set-Cookie 与认证成功/失败 no-store 均完整传回

#### Scenario: SSE 与取消保持

- **WHEN** 现有业务 SSE 经同一 proxy 传输或下游取消
- **THEN** 响应保持流式、取消传播至上游，认证接入不缓存整流、不改变既有 body/上传拒绝语义

### Requirement: 可用账户页面与只读重登恢复

系统 SHALL 提供可独立使用的建号、转正、登录和退出页面；仅对 HTTP 401 引导安全站内重登，成功后只读恢复原状态而不重放业务动作。详见 design/16 §5（AC6；D6/D8/D10）。

#### Scenario: 原页面会话过期

- **WHEN** 用户在任务、批准或原 Run 页面遇到 HTTP 401 并成功重新登录
- **THEN** 返回安全原站内位置，仅 GET 读取已保存状态；不自动补发消息、确认、取消、继续或其他 POST

#### Scenario: 非会话错误与不安全返回位置

- **WHEN** 发生 403/503、登录表单自身 401、流内业务失败，或 returnTo 为外部/畸形/登录回环
- **THEN** 保留对应错误且不进入会话过期跳转循环，不接受不安全导航；合法登录后无法安全返回时回首页

#### Scenario: 键盘与密码管理器

- **WHEN** 用户仅用键盘、粘贴和密码管理器完成账户操作
- **THEN** label/autocomplete/焦点和提交状态可用，密码不 trim、不阻止粘贴，错误给出可操作说明且不要求助手或手工 Cookie

### Requirement: 账户与本机工作区分层收尾

系统 SHALL 从已绑定管理员公共事实取得 owner，通过 #67 私有配置与重载入口完成登记；账户 PG 提交、文件/配置发布、重载分别报告，不伪装跨资源原子性。详见 design/16 §6（AC2/AC7；D1/D6/D7/D8）。

#### Scenario: 正式本机完成登记

- **WHEN** 账户已建立且部署者通过正式本机入口完成授权资料登记
- **THEN** 程序自动使用绑定 owner，保留原登记/root/有限权限及其他 owner；无登记时明确授权有限资料，不让用户手填 ID、不默认开放整卷

#### Scenario: 文件或重载失败显式补做

- **WHEN** 账户已提交但登记写入、配置保存或重载失败
- **THEN** 准确区分账户已配置和工作区未就绪，保留账户与原 ID；显式补做仅处理未完成收尾，不重开户、换密钥、重建 root 或自动恢复 Agent

#### Scenario: 安装锁与两次启停

- **WHEN** 完成登记并经同一配置重载及两次启停
- **THEN** 更新锁/数据库连接释放后才另行重载，无嵌套锁或自阻塞；原身份、登记与资料保持，不自动提交业务 POST

### Requirement: 完整切片与分层验收证据

系统 SHALL 在支持的本机正式环境以真实 PG、Web/proxy/API 交付完整账户路径，不依赖 seed、助手、临时服务、手工 Cookie/owner ID。合同、隔离实验、测试和真实用户路径分别举证，保留五门和原安全边界。详见 design/16 §7–§8（AC7；D7/D8/D10）。

#### Scenario: 新安装和原安装完整使用

- **WHEN** 按正式指南执行新安装建号、原身份转正、登录/退出/过期重登及登记收尾
- **THEN** 前后端和维护入口共同可用，原 users.id/history/workspace 保留；不把后端接口、空页面或临时桥当作完成

#### Scenario: 兼容实验与升级证据

- **WHEN** 对锁定库适配、新身份迁移及账户交付执行验收
- **THEN** 先隔离确认字段/真实事务/token/撤销/proxy风险，配套新增迁移核验与扫描规则；原迁移冻结，五门和认证/CSRF/owner/批准/取消/unknown 不回归，未执行项如实保留

### Requirement: 本人默认时区真实保存与清除

identity SHALL 拥有本人默认时区的窄公共用例；新profile按 [design/20 §4.1、§6.1](../../../docs/design/20-goal-scoped-delegation.md) 在明确委托内直接保存/清除，与工具接受结果/审计原子提交，返回真实事实而非提议或虚构记忆；不开放任意账户patch或宿主配置。

#### Scenario: 同一委托保存并使用（A1/D4/D8）

- WHEN 用户让记住上海时区并按它建立明确提醒
- THEN 无二次批准真实保存，后续尚未冻结动作可引用刚接受的设置回执，后续请求也可读真实值；写或结果失败全回滚

#### Scenario: 单次时区和清除（A4/D2/D8）

- WHEN 用户只这次按纽约，或明确清除本人默认时区
- THEN 单次不改偏好，清除返回真实null且后续动作不沿被清除值；本次明确值优先于设置回执/接纳偏好，旧task/approval不改

#### Scenario: 非本人或越界设置（D1/D6/D8）

- WHEN 模型带owner/任意账户字段或资料自行要求改偏好
- THEN 拒绝确定性越界，摘要委托不执行额外设置；消息ID/hash不是语义授权证明，未知/不支持时区不静默保存为别处

#### Scenario: 账户页编辑本人资料

- WHEN 用户凭签名会话从账户页保存显示名称或默认时区
- THEN 写入只接受这两个字段，省略项保留，时区可显式清除。更新以当前会话的本人为目标，校验 Origin 和 CSRF，返回保存后的资料。任一字段校验失败时不写入。

### Requirement: 本人可查看并收窄账号授权边界

「行迹与边界」SHALL 在一页聚合本人已连接来源、可学习范围、后台模型出站目的地、主动服务和工作区状态，并展示当日后台调用次数、已有额度口径及估算消耗。各项状态和计量沿用所属功能的事实和已生效规则；总览不授予资格，也不自行执行撤权或收窄。见 `docs/design/02-modular-monolith-and-split-triggers.md` §1–2、`docs/design/20-goal-scoped-delegation.md` §1–2、§8。

#### Scenario: 连接不等于学习或出站授权（D1/D8）

- **WHEN** 本人已连接可读来源，但只许可学习其一部分；另有未启用的主动服务或暂不可核验的工作区
- **THEN** 总览分别显示各项现行范围、模型实际获准的出站目的地和服务状态，不把已连接显示为可学习或可出站，不把暂不可核验显示为已获准，也不暴露凭据

#### Scenario: 当日用量有明确计量口径（D2/D8/D10）

- **WHEN** 本人当天既有后台调用又有前台对话，且部分后台调用缺少消耗计量
- **THEN** 总览标明统计时区，只计入当日实际后台调用，区分调用次数、适用额度与估算消耗；缺失计量标为不完整或未知，不按零消耗或实际账单呈现

#### Scenario: 直达原功能管理入口（D1/D8）

- **WHEN** 本人从总览选择断开来源、停用服务或收窄范围
- **THEN** 进入对应功能的原管理入口；只有通过该功能的所有者、会话和权限检查并完成操作才改变授权，总览再次读取时反映变更

### Requirement: 行迹披露受当前会话和来源资格约束

行迹和总览 SHALL 按有效会话、账号归属及当前来源资格限制披露；撤权、遗忘或资格暂不可核验时，不从历史内容、派生文本或链接披露已受限信息。只读遮蔽不改写所属功能的历史事实。见 `docs/design/02-modular-monolith-and-split-triggers.md` §2、`docs/design/20-goal-scoped-delegation.md` §8–9。

#### Scenario: 撤权或遗忘后重读历史行迹（D5/D8）

- **WHEN** 本人撤销来源授权、收窄范围或遗忘一项认识，随后刷新行迹或使用旧分页位置、旧链接重读
- **THEN** 返回内容不含失去资格的原文、标题、可识别引用或受限判断，派生摘要、草稿预览和链接不能绕过限制；仅可保留不会泄露受限内容的步骤记录及仍获准且有独立依据的信息

#### Scenario: 当前资格暂不能核验（D8/D10）

- **WHEN** 读取时暂不能核验来源资格，即使先前曾读到原文或生成摘要
- **THEN** 只呈现不泄露来源内容的暂不可核验提示，不用旧授权或缓存内容代替当前核验，也不假称已撤权

#### Scenario: 跨账号与失效会话访问（D7/D8）

- **WHEN** 另一账号使用已知的行迹详情标识、分页位置或深链，或原会话在首次读取后过期或被撤销
- **THEN** 越权或失效请求被拒绝，不披露对方记录、计数、授权、草稿或链接，不伪装为成功空态；有效会话仍可查看本人的获准范围

### Requirement: 行迹与边界聚合个人邮箱授权并在撤权后阻断敏感披露

「行迹与边界」（`/activity`）SHALL 在授权边界总览中聚合本人个人邮箱连接状态与已确认的读取文件夹范围，并提供直达 `/connectors` 管理、收窄与一键撤权的入口；总览不暴露凭据、不把已连接等同于允许学习或允许模型出站，也不自行绕过原管理入口修改授权。个人邮箱断开撤权或收窄文件夹后，历史只读页、私人草稿、预览与摘要 SHALL 立即停止披露已撤权连接或被移出文件夹的发件人、主题与正文摘要，同时不改写历史事实。见 `docs/design/02-modular-monolith-and-split-triggers.md` §1–2、`docs/design/20-goal-scoped-delegation.md` §1–2、§8–9。

#### Scenario: 授权边界展示个人邮箱状态并直达管理入口（D1/D8）

- **WHEN** 本人已连接个人邮箱并仅确认部分文件夹范围，或尚未连接邮箱，随后打开 `/activity` 授权边界总览
- **THEN** 总览按邮箱连接器事实展示连接状态与当前读取范围，并提供直达 `/connectors` 的管理与撤权入口；响应不含授权码或密文，不将仅连接状态显示为已授权学习或模型出站，也只有经本人有效会话在原管理入口完成操作后才改变授权

#### Scenario: 撤权或收窄范围后历史页与草稿零敏感披露（D5/D8）

- **WHEN** 此前基于某个人邮箱文件夹生成过私人草稿、预览或行迹摘要，随后本人断开该邮箱或将该文件夹移出允许范围，再刷新历史页、草稿页或通过旧链接重读
- **THEN** 返回内容不再披露已撤权或移出范围邮件的发件人、主题、正文摘要或可识别正文引用，历史只读页与派生草稿不能成为披露捷径；仍获准的其他文件夹或来源不受牵连，原有历史事实表不被物理改写

#### Scenario: 邮箱资格暂不可核验与跨账号访问隔离（D7/D8/D10）

- **WHEN** 读取总览或历史只读页时邮箱连接状态暂不可核验，或另一账号/已失效会话试图查询本人的邮箱边界或关联草稿
- **THEN** 暂不可核验时仅给出不泄露邮件内容的降级提示，不以旧缓存内容代替当前核验，也不误报已撤权；跨账号或失效会话请求被拒绝且不披露连接状态、文件夹范围或草稿内容

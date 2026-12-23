# 受控远程 MCP 与自动技能加载设计（Proposed）

## 1. 冻结可用范围，执行时只收窄

[Learn 客户端](../../../apps/api/src/features/remote-mcp/learn-client.ts)固定服务、工具和查询合同；[工具表](../../../apps/api/src/agent/tools/definitions.ts)与[恢复检查](../../../apps/api/src/agent/runtime/frozen-tool-eligibility.ts)只认识内置能力。把陌生服务直接注册到进程全局表会跨账户共享定义，恢复时也无法证明模型当时看见哪一版。Phase 1 只让**名称与数据**随 Run 变化，处理器、执行类别、授权和校验规则仍由宿主控制。

[消息接纳](../../../apps/api/src/agent/run/admit-message.ts)只锁定显式选择，[提示装配](../../../apps/api/src/agent/runtime/bot-prompt-scope.ts)直接附加该版正文。把一次分配当成每轮都已选用，会挤占预算，还会触发搜索和记忆的旧互斥。改为冻结候选元数据，用已接受的本地加载结果判定激活，不另建分类器或可变会话状态。

以下是 #398 的增量，沿用 [04 §3](../../../docs/design/04-five-seams-contract.md)、[09 §7](../../../docs/design/09-agent-runtime-and-checkpoint.md) 的调用与版本边界。#219 的[显式选择合同](../add-personal-skills/specs/personal-skills/spec.md)继续成立；「未选择」仍是普通消息，不等于排除本轮主动调用加载工具。

## 2. 服务管理、凭据与外发

`features/remote-mcp` 拥有 `/api/v1/mcp-servers` 的列表、创建、更新、停用、删除和显式 `sync`。只接受本人签名会话，写入含同步须通过 [S+C+O](../../../docs/api/README.md) 与适用的安全连接检查，扩展令牌无权管理。跨账户同不存在；更新比较所见修订，过期返回 409。创建与重新启用在账户事务中按活跃数调用 `entitlements` 的 `maxMcpServers`，覆盖套餐、覆盖值和用量视图；具体套餐数值不在此决定。

新增 `mcp_servers`，账户内 `slug` 唯一、稳定，不从展示名推导。`revision` 防配置丢更新；`grant_revision` 标识实际出站授权，不以配置编辑次数或目录版本代替。`endpoint_url` 先规范化，拒绝 userinfo、片段和 URL 携密，凭据只通过明确的认证配置写入。`auth_kind` 区分匿名与受管认证，认证头名规范化，不允许覆盖 Host、转发、Cookie 或协议控制头。模型和远端都不能改地址、头名或传输策略。

### 租户隔离与最小权限

新迁移遵循 [0074](../../../infra/migrations/0074_rls_roles_and_policies.sql) 和 [0078](../../../infra/migrations/0078_storage_objects.sql)、[0079](../../../infra/migrations/0079_cloud_workspaces.sql) 的归属约束。`mcp_servers` 与 `mcp_server_tool_snapshots` 都持有非空 `owner_id`，均执行 `ENABLE ROW LEVEL SECURITY` 和 `FORCE ROW LEVEL SECURITY`，建立 `owner_isolation`，`USING` 与 `WITH CHECK` 同为 `owner_id = NULLIF(current_setting('app.current_owner_id', true), '')::uuid`。应用事务未设置或清空 owner 时不可读写。服务表唯一键 `(owner_id, id)` 供快照复合外键 `(owner_id, server_id)` 引用，禁止跨账户挂接和级联删除。

[角色初始化](../../../infra/db/init-roles.sql)既对存量表批量授权，也设置未来表的默认权限；单独追加较窄的 `GRANT` 不会收回旧权限。新迁移对已存在的角色先显式 `REVOKE` 多余权限再按需授权，角色初始化在表已存在时同样须保留以下例外：

- `mcp_servers`：`along_app` 仅 `SELECT, INSERT, UPDATE`，停用和删除是状态变更；`along_worker` 仅 `SELECT` 与轮换所需的 `UPDATE (credential_ciphertext)`，不授整表更新或删除。
- `mcp_server_tool_snapshots`：`along_app`、`along_worker` 仅 `SELECT, INSERT`，绝不授 `UPDATE`、`DELETE` 或 `TRUNCATE`。另以 `BEFORE UPDATE OR DELETE` 触发器拒绝变更，不能只靠角色权限证明不可变。
- `along_worker` 有 `BYPASSRLS`，`FORCE` 不能替它隔离。运行和回写按可信 owner 与服务 ID 联合定位；系统轮换仅扫描键，再按复合键锁定原行并重读绑定，不从请求指定租户。

### 凭据变更与安全审计

- 用 [platform/crypto](../../../apps/api/src/platform/crypto/) 的 AES-256-GCM 密钥环保存 `credential_ciphertext`；MCP 独立域，AAD 绑定 owner、server ID、规范 endpoint、认证类型及头名。无可用密钥不保存明文。沿用批量轮换接口，换封装密钥不改变业务授权；缺钥或认证失败禁止出站。
- 新迁移按 [0080](../../../infra/migrations/0080_entitlements_and_billing.sql) 的完整集合扩展 [0077](../../../infra/migrations/0077_audit_security_events.sql) 的 `security_audit_events_event_type_check`，保留计费、额度及所有旧事件，新增 `credential.mcp_server`；同步 [SecurityAuditEventType](../../../apps/api/src/platform/audit/security-audit.ts)。凭据写入、替换、清除或随服务删除时，在变更事务中调用 `recordSecurityAuditEvent`，记录本人、操作者、服务 ID、动作与结果，审计失败一起回滚。不记录地址、凭据、密文或认证头。[密钥轮换](../../../apps/api/src/platform/crypto/rotation.ts)实际重封仍记 `credential.key_rotation`，不重复记业务替换，试运行不写入。
- 有凭据时改地址、认证类型或认证头必须同时替换凭据，否则 422，不能把旧密钥发往新目的地。显式改为匿名须清除凭据。目的地、认证或凭据变更、停用和删除使旧授权失效，递增 `grant_revision`。删除保留不可复用的身份和历史引用，清除密文，不级联删除快照。接口、模型、Run、审计、错误、SSE 和浏览器持久存储不带凭据或原始认证头。
- 从[模型出站](../../../apps/api/src/features/model-providers/outbound/outbound.ts)抽出 `platform/net/outbound-fetch.ts`，复用 `platform/public-address.ts`。平台不导入 feature。保留模型接入的本地及 Fake-IP 例外，但不传给 MCP。MCP 生产只走公网 HTTPS；注册、改址检查目的地，每次连接重查全部 DNS 答案，任一非公网单播即拒绝，实际连接固定到已验 IP，TLS 仍验证原主机。拒绝所有重定向，不向跳转目标建连。受控本机 HTTP 仅由隔离测试装配放行，非用户配置。

## 3. 同步、绑定与防止远端换包

复用 `@modelcontextprotocol/client` 的 Streamable HTTP 与底层 `request`，避免自动翻页和编译远端 Schema 的快捷接口。单次同步或调用只允许对固定地址初始化、发初始化通知，再执行此次授权的 `tools/list` 或 `tools/call`。不打开 GET 订阅、不自动重连或重试、不执行远端反向请求。每次操作总时限 15 秒，覆盖解析、握手、授权等待及完整读体；累计响应体上限 **131 KiB（134144 字节）**，包括 SSE 尾部。固定 Learn 仍用自己的 131072 字节上限与发现流程。

1. 同步在短事务取得本人服务和版本，事务外发现，逐次派发核验会话与授权。只收完整单页，最多 32 个工具，每份输入 Schema 的 UTF-8 JSON 至多 16 KiB。`tools/list` 逐项校验 `description`，缺省按空串处理，最长 8192 个 UTF-16 码元，与 `HarnessToolSchema.description` 的 `max(8192)` 一致。分页、重名原始工具、非法结构或超限整体失败，不截断或发布部分目录。可列出但不能勾选未满足只读或不支持 Schema 子集的工具，注明原因，不能丢弃约束后放行。
2. 回写在 §2 的租户事务中按 `(owner_id, server_id)` 锁定服务，比较活动状态、配置、授权和起始目录版本，过期结果不发布。`mcp_server_tool_snapshots` 以 `(owner_id, server_id, catalog_revision)` 唯一，归属取自被锁定的服务，保存授权代次、规范化 `tools_json` 及 `catalog_sha256`；覆盖原名、说明、标注、Schema 和名称映射。只追加，不以覆盖或删除解决冲突。失败保留原版，成功不改 Bot 或 Run。
3. Bot 的 `mcp_bindings: [{ server_id, catalog_revision, allowed_tools }]` 以快照内**原始工具名**勾选。保存时 Bot 锁内经远程模块公共用例核对 owner、活动授权、目录和精确成员，拒绝重复或过期选择；只允许 `readOnlyHint === true && destructiveHint !== true` 且输入可严格校验的成员。`PersonalBotConfigSchema` 与新迁移的 `personal_bot_config_shape` 一致，保留头像、技能和旧配置兼容。普通 `tool_ids` 不能直接授予保留前缀或加载器。
4. 模型名为 `mcp__<server_slug>__<sanitized_tool_name>`。slug 使用不含双下划线的规范标识；工具名转小写、非法字符替换为下划线。空名、截短或同名冲突以服务 ID 和原名的稳定短指纹消歧，不依赖发现顺序；仍不唯一或无法满足模型名称限制则不可绑定。派发只查映射，不反解字符串。技能声明引用**完整模型名**，不匹配远端裸名。
5. 新消息在原接纳事务读取绑定版本，冻结 `agent_runs.frozen_context.mcpTools`（模型名、服务 ID、授权代次、目录修订与摘要、原名、说明、只读分类及 `input_schema`），把有效名称写入 `tools_allowlist`。禁止从远端通知、重启或当前最新目录补齐。同步发现已选定义改变、消失或不再只读，旧选择停止使用，需本人重新核对绑定；新增无关工具不授予旧 Bot。授权换代后需在新授权下同步和绑定。

### 同步时处理远端说明

工具 `description` 和输入 Schema 各层的 `title`、`description` 都是外部不可信元数据。同步先按原始定义检查容量和结构，再统一说明文本的换行、去除伪装成系统消息、角色分隔符或工具调用的控制包装，只保留普通文本。不得改写属性名、枚举值或校验约束。规范化后的定义参与快照摘要、冻结、预算和模型投影，不把原文拼进宿主提示。去除包装不能证明内容可信；即使说明为空，向模型展示外部工具定义也适用 §5。

### 创建入口与绑定容量

[扩展路由白名单](../../../apps/api/src/http/extension-policy.ts)允许 `POST /api/v1/bots`，不等于允许授权。在 [Bot 创建入口](../../../apps/api/src/features/bots/controller.ts)的零权限检查中，`extension_token` 只可省略 `mcp_bindings` 或传 `[]`，其余权限限制不变。在身份确认和有界 JSON 解析后，非空数组统一返回 `403 FORBIDDEN`，先于绑定成员校验、幂等回读、配额、服务或目录查询。不能只在路由处理函数中追加判断：框架可能先用 `PersonalBotConfigSchema` 校验成员。不得因 `server_id` 是否存在、归属或 `catalog_revision` 是否过期而分别返回 404、409、422；不建 Bot、不外发。

由[上层装配入口](../../../apps/api/src/http/app.ts)向 `features/bots` 注入必需的目录预算校验回调。Bot 创建和更新用例在保存事务内核实绑定后、写入配置或修订前，传入拟保存的**完整配置**和已核验的工具定义。回调复用运行时的[工具目录](../../../apps/api/src/agent/tools/catalog.ts)，只做本地计算，不执行工具。`features/bots` 不导入 `agent/`（含类型），不复制内置定义，也不放宽 [D1 依赖规则](../../../.dependency-cruiser.cjs)。回调检查两个独立上限，不按单服务或本次新增项计数：

- 每 Bot 跨服务合计最多 **32 个 MCP 工具**。按可用内置工具的最大集合计算，含记忆等附加定义，预留 `load_skill`，并为模型侧 `finish_goal` 留位。候选总数不得超过 [HarnessR3ContextStartSchema.tools](../../../packages/contracts/src/harness.ts) 的 64 项，即使当前消息可能收窄也不折抵。内置目录变化时重新计算余量，不把 32 当作总能用满的承诺。
- 对最终名称、说明、参数 Schema 和风险字段按 `HarnessToolSchema` 校验，再按实际 JSON 序列化计 UTF-8 字节，含转义和数组包装。上述完整工具数组最多 **512 KiB**，为非工具内容至少保留半帧。任一上限不满足，保存时返回 422，不改配置或修订，不删减候选。部署新增内置工具前对已支持的目录上界做兼容验证。

保存时无法预知用户消息、历史、快照或观察的大小。[消息接纳](../../../apps/api/src/agent/run/admit-message.ts)与恢复仍在 [buildHarnessStart](../../../apps/api/src/agent/runtime/context.ts) 对实际工具数、字段及完整 `start` 的 UTF-8 JSON 做最终检查，不能把 512 KiB 当成整帧保证。整帧不得超过 `HARNESS_MAX_FRAME_BYTES`（1 MiB）；容量不足返回 `422 HARNESS_CONTEXT_LIMIT`，不提交新 Run、不外发，不让未捕获的 Schema 错误变成 500。模型 wire 和 HTTP body 仍各自计量，见 [18](../../../docs/design/18-r2a-harness-context.md)。

这能防止本地定义被悄悄替换，不能证明服务端仍按声明执行。只读标注是准入条件，不是服务无副作用的证明；Web 应在绑定时明确目的地、传参范围和这一限制。

## 4. 只读调用、失败和恢复

`agent/tools/catalog.ts` 从同一映射生成描述，`definitions.ts` 保留内置静态表，保留前缀仅路由至一个 `read_only` 处理器。未知名称、无映射、非只读或不在交集均不能执行。`features/remote-mcp/schema-validator.ts` 以数据遍历冻结 Schema：根为对象，支持明确类型的对象属性、必填项、封闭附加属性、数组单一元素类型、标量类型、枚举及长度、数量、数值上下界。严格检查关键字和值类型，限制嵌套和遍历工作量；不支持引用、组合、正则或未知约束，不取外部资源，不 `eval`、不 `new Function`、不转换类型或补默认值。同步判定可支持性，调用前按同一规则校验实参；不符为 `TOOL_INPUT_INVALID`，初始化也不发送。

沿用 `executeReadOnlyInvocation` 和原调用键、参数摘要。先按 attempt、Run、invocation 锁序预约和检查，再核对 Bot、服务与授权，网络等待在事务外。每个 HTTP 请求完成 DNS 与序列化准备后，`authorizeDispatch(enqueue)` 在短事务中复核当前执行权、取消、Bot 绑定、服务状态、授权代次、技能和污点，并在释放锁前同步入队。同步管理请求改核本人会话及服务版本，不伪造 Run。取消或撤权先提交则阻止新派发；在途联动中止信号，最终接受事务再次核验，不接受迟到成功。已发送的字节不可撤回。

`HarnessToolPayloadSchema` 增加 `remote_mcp_result`，仅投影有界来源与文本块，合计 UTF-8 不超过 64 KiB，仍受接受结果总上限约束。拒绝非文本、资源、协议错误与远端错误，不跟随链接。传输或投影超限为 `REMOTE_MCP_RESULT_TOO_LARGE`，不截断。超时、服务和协议错误分别保留 `REMOTE_MCP_TIMEOUT`、`REMOTE_MCP_SERVICE_FAILED`、`REMOTE_MCP_PROTOCOL_ERROR`；`runtime-loop.ts` 与 `invocations/run-state.ts` 把已完成的只读失败传回模型，不把拒绝、取消或未知写效果当可恢复成功。

首次接受与审计同事务。已有接受结果的合格重放只读原快照，不重调；同键异参冲突。`frozen-tool-eligibility.ts` 校验新增名称和冻结依据成对存在，`bots/run-scope.ts` 比较当前精确绑定。缺新字段且无新工具的旧 Run 沿用原恢复规则；新名称缺依据则拒绝恢复，不猜版本。摘要、检查点、观察回读与后续模型提交均不能绕过撤权。

## 5. 与 #397（PR #402）共用来源与工具策略

沿用 `deriveRunTaint(client, context, states)`，从冻结输入、经复验的记忆、本 Run 的定义暴露和全部持久调用事实单调派生来源。E、P、R 分别表示 `external_untrusted`、`private_local`、`revocable_private`，可同时存在。模型目录、预约、执行、派发、接受和恢复共用同一策略，不从 `risk` 或执行类别推断。两类新工具均为 `parallelSafe: false`，不得混批。

### 定义先于调用进入模型

1. 先按冻结映射、当前资格、技能交集和来源排除不可用工具。同步、Bot 绑定、冻结候选或仅本地计量都不等于模型看过定义。
2. 若本次模型请求将包含任一外部 `mcp__*` 定义，计量和发送均先把 E 并入本次策略，再过滤同一请求的敏感工具。首次向模型提交前，由可信会话在 Run 锁内持久记录定义暴露事实；记录失败不提交，提交结果不明保留 E。该事实不冒充 `tools/call`、工具回执或业务授权。后续按同一 Run 重建，即使从未调用、定义已隐藏、压缩、暂停或切换 attempt 也不清除。
3. 从该次请求起，模型看不到静默 `workspace_replace`，网关也拒绝直调、取消提醒或复查、改时区、记忆写及登记复查。覆盖只能在其余资格满足时走冻结预览、本人按钮确认和显式恢复应用；不放宽 R 的禁止项。E 本身不禁止本人明确委托的不覆盖创建或新建提醒。共享策略未接入时沿用更严隔离，不能让外部定义与未经授权的静默敏感写混用。

### 公共策略解析与研究证据

- `mcp__*` 不是静态 `ToolId`。策略解析器按完整模型名精确查本 Run 的 `mcpTools`，包括重建历史观察来源时；无唯一映射即拒绝，不按前缀猜测或注册全局名称。命中后由宿主指定 `policyClass: L1`（自由参数外发读）、`producesTaint: external_untrusted`。接受远端观察也累加 E，不是首次防护时点。
- P 或 R 任一命中即隐藏并拒绝外部 MCP。另按冻结来源硬排除 `feishuDocx`、附件 `files` 和扩展 `page_context`，即便后两者只标成 E。不得借 Learn 的独立取词例外外发。扩展最小名单、浏览器独占及原有更严格的限制优先。
- 直接消费 #395 的记忆披露判断：`private_readonly` 或旧记录缺级别按私有处理，有可撤权办公证据按 R；仅核验过的 `work_preference` 不因名称为记忆就误判为私有，也不产生新外发授权。后续读入工作区、任务或私有记忆时立即重算。无法证明来源时不外发。
- `load_skill` 是 L0 纯上下文加载，只继承已有来源，不自带 P，不清除 E/P/R，也不充当批准。运行时与 `validateResearchCompletion` 在判断是否混用其他业务工具时均忽略该加载，恢复亦然。仅查链接的 `find_sources` 仍须引用非空来源回执；实际调用 MCP 等其他业务工具或核实事实仍须引用同 Run 含非空正文的研究读页回执，技能正文不能替代证据。

## 6. 与 #219 的修订、目录与激活约定

[导入器](../../../apps/api/src/features/skills/import.ts)解析的 `extras['allowed-tools']` 在[创建入口](../../../apps/api/src/features/skills/controller.ts)被舍弃。改为预览和保存使用同一解析：沿用空白分隔的工具 ID 字符串，转为去重的精确名称数组 `allowed_tools`，不接受通配符、参数表达式或非法名称。语法合法但本 Bot 没有的名称不授予权限，也不能过滤到空后当作无限制。结构化创建、编辑、详情和元数据共享 [zod 契约](../../../packages/contracts/src/skills.ts)。

新增 `personal_skill_revisions.allowed_tools text[]` 可空，保留不可变触发器。旧修订 `NULL`、新建省略和空集合不额外限制；编辑省略沿用原值，显式清空才解除新修订的限制。原文件创建仍按原字节幂等；结构化创建将非空声明纳入请求摘要，无声明保留旧算法。重放读首版及其真实声明，不能从旧文件重新推断权限。其他预览扩展不成为执行字段。

- 显式 `input.skill = { id, revision }` 沿用原分配、启用、版本、发送幂等与历史语义，同步冻结正文和声明，从第一步激活，不附加目录。旧 Run 不反查新声明。
- 未手选的普通模型消息，在 Bot 锁内按 `skill_ids` 分配顺序取本人有效技能，最多前 20 条。`skillCatalog` 只含 `id/revision/name/description/allowed_tools`。仅非空且入口允许才加入 `load_skill`；无目录不提供加载器。`hasSkill` 仍表示显式选择，检索和记忆路由按原业务工具判断，不把加载器当外发能力。模型只看名称、说明，目录、实际正文与工具定义按相同输入计量和发送，超限沿用 `HARNESS_CONTEXT_LIMIT`。
- `load_skill({ name })` 是 `executionKind: 'local'`。按冻结名称精确唯一定位，重名不任选，提示用显式 ID 单选。先锁 Bot 核对当前分配，再用 `assertSkillActive` 验本人有效性，按冻结 ID 与修订读取正文，编辑不追新。正文作为低于宿主和当轮明确要求的用户步骤，不作为可信事实。一个事务提交 `skill_loaded` 观察与 `tool_invocations`、`tool_calls` 审计。每 Run 最多激活 3 个不同修订身份；同一调用重放不重复计数，新调用仍受工具预算约束。
- 显式选择及已接受加载构成激活集，不依据模型消息或摘要。提交模型请求前复核分配和有效性；未加载项撤销后不再展示或加载，已激活项撤销则阻止带正文的后续提交，不能丢弃限制后继续。停用、删除、移除不改写历史。按接受引用恢复，压缩不复制正文到长期摘要，不给下一 Run 继承激活状态。

`runtime/model.ts` 与 `tools/invocations/reserve.ts`、`accept.ts` 共用一个交集函数。对业务工具先取 `RunFrozenAllowlist ∩ CurrentBotScope`，再与每个激活技能的非空 `allowed_tools` 逐一取交集，最后仍须通过污点、资源、预算、批准和当前资格门。`load_skill` 的当前范围来自有效分配，也受已激活限制；未授权的后续加载不能借此扩大交集。`finish_goal` 是保留的控制出口，不是业务授权，真实结果校验不变。

例如 Bot 允许查任务和读文件，第一项技能声明 `list_tasks cancel_reminder load_skill`，则只能查任务或继续加载，不能取消提醒。若再加载只允许 `workspace_read` 的技能，业务交集为空，只能如实收尾。强行调用被排除的工具返回 `TOOL_DENIED`，零效果。

## 7. 发布、恢复和 Phase 2

按[任务清单](tasks.md)先部署兼容旧数据的读取与新增迁移，再开放管理、接纳和执行。旧消费者不得认领含新工具的 Run。回退先停止新绑定和新接纳，已冻结 Run 由兼容执行器收尾或明确停止；保留快照、修订、回执及只读历史，前向修复，不删列、不改旧迁移或用旧执行器跳过限制。

Phase 2 另立合同：远程写入要有 `mcp_tool_approvals`，冻结服务、授权、工具版本、参数与影响预览，核对哈希和本人确认后才可取得 `non_transactional` 一次许可，`unknown` 停机且不得盲重发。资源化技能只考虑 `features/storage` 的 `stored_objects` 与 `personal_skill_resources` 按修订绑定纯文本、Markdown、JSON、YAML，由 `read_skill_resource` 按需分页只读。管理员预设仅作候选模板。Phase 1 不建这些表、不发布这些工具，也不以脚本、目录扫描或远端安装替代。

## 1. 合同与评审

- [ ] 评审三份 delta、两份领域设计与索引，核对 #219 未手选语义、#397 污点来源及 Phase 2 禁用边界。运行 `bunx --bun --no-install openspec validate add-managed-mcp-and-auto-skills --strict`、`bun scripts/check-docs-links.mjs` 和 `bun run format:check`。

## 2. 平台出站与本人服务管理

- [ ] 先用真实受控 HTTP 服务记录连接和派发，覆盖地址、DNS、重定向、取消及模型接入例外隔离；抽离 `apps/api/src/platform/net/outbound-fetch.ts`，两类消费者共用并回归模型传输。平台不得反向导入 `features/`，`packages/contracts` 保持 zod-only，`packages/time-core` 零外部依赖（D1/D8）。
- [ ] 用新增迁移、密钥环与配额实现服务管理和显式同步。PG16 验证跨账户、扩展令牌、并发超额、凭据换址、停用删除、过期同步、分页与容量失败不发布半份目录；`tools/list` 覆盖 `description` 的 8192/8193 个 UTF-16 码元边界（D6/D8）。
- [ ] 新迁移为 `mcp_servers`、`mcp_server_tool_snapshots` 设置非空 `owner_id`、`ENABLE/FORCE ROW LEVEL SECURITY` 和 `owner_isolation` 双向策略，以 `(owner_id, server_id)` 复合外键绑定服务。PG16 以 `along_app` 验证缺失、空及错误 owner 不可越权读写；验证复合外键阻止跨租户挂接，`along_worker` 的系统路径按原归属定位（D6/D8）。
- [ ] 回收默认宽授权，覆盖先初始化角色、后初始化角色及重复初始化。检查 `along_app`、`along_worker` 的有效权限：服务表按 §2 区分管理与密文轮换，快照表仅 `SELECT, INSERT`，无 `UPDATE/DELETE/TRUNCATE`；另用有表权限的受控身份实测 `BEFORE UPDATE OR DELETE` 触发器拒绝变更（D6）。
- [ ] 新迁移保留 0080 全部事件并扩展 `security_audit_events_event_type_check` 及 `SecurityAuditEventType`。验证凭据写入、替换、清除和删除同事务追加脱敏 `credential.mcp_server`，审计失败全回滚，实际重封只记 `credential.key_rotation`、试运行零写入（D6/D8）。

## 3. Bot 绑定与只读执行

- [ ] 扩展 Bot 配置及数据库形状约束，验证只读标注、同名消歧、旧配置、修订竞争和同键重放；冻结映射、Schema 与权限，验证同步改名或换 Schema 不改变旧 Run（D6/D8）。
- [ ] 在 `POST /api/v1/bots` 的零权限门覆盖 `extension_token`：非空 `mcp_bindings` 对本人、他人、不存在的 `server_id` 和过期 `catalog_revision` 均在查询前拒绝，统一 403，不泄露 404/409/422 差异、不建 Bot；空数组和省略字段保持原行为（D8）。
- [ ] 由上层装配注入目录预算校验，验证 Bot 保存和运行时复用同一套工具定义，`features/bots` 不导入 `agent/`，不放宽 D1。创建和更新按整份配置验证跨服务 32/33 项、含内置与 `load_skill` 和结束出口预留的 64/65 项、转义及多字节文本下工具数组 512 KiB 与多一字节，超限 422 且不改修订。验证接纳和恢复整帧 1 MiB 及多一字节的成功与 `HARNESS_CONTEXT_LIMIT` 边界，不产生 500（D1/D6/D8）。
- [ ] 接通静态只读处理器、`features/remote-mcp/schema-validator.ts` 的纯数据参数校验、结果投影及可恢复失败。计数证明非法参数、伪造名称、撤权先提交、私有来源和已接受重放均零新出站；覆盖在途取消、迟到结果、失败恢复及 Learn 回归（D6/D8/D9/D10）。
- [ ] 用含伪控制包装的工具说明和嵌套 Schema 验证同步规范化、不改参数约束。捕获首次模型输入，验证定义暴露即限制同一步敏感写，未调用也拒绝网关直调，恢复保留 E；对照仅绑定、被过滤或仅本地计量的候选（D6/D8/D9）。
- [ ] 与 #397（PR #402）共用来源和策略，验证动态名称按本 Run 冻结映射解析，接受观察增加 E；在未开启并行及开启并行的环境验证不可混批、读取私有资料后立即禁发、外部观察不能驱动越权写入、暂停及恢复不清除污点（D8/D9）。

## 4. 技能目录、加载与权限

- [ ] 新迁移保留旧修订和不可变触发器。更新导入预览、原文件与结构化保存、编辑、读取和重放合同；用现有个人技能测试验证旧请求哈希、错误声明、旧客户端编辑和版本并发（D6/D8）。
- [ ] 用受控模型捕获计量和发送输入，覆盖未选、显式单选、同名、20 项上限、3 个加载名额与预算；对照仅有目录时公开搜索和 #395 记忆路由不变（D8）。
- [ ] 落账本地加载，按接受事实重建激活集。覆盖多技能交集、仅余结束出口、强行调用、同调用重放、停用及移除与提交竞争、压缩和跨 attempt 恢复（D6/D8/D9）。
- [ ] 验证 `load_skill` 不自带 P、不清除已有来源；在研究、恢复与完成校验中对照纯 `find_sources`、核实事实和实际混用 MCP，只有纯链接发现可凭非空来源回执完成（D8/D10）。

## 5. Web、验收与归档

- [ ] 浏览器走通本人登记、同步、勾选、导入和编辑限制、按需加载、显式发送、撤权、历史只读；核对实际调用与失败，不回显凭据、不把目录项显示成已执行（A1/A2/D10）。同步实现对应的 API、schema 与操作说明。
- [ ] 对以上行为先保留目标失败再通过的证据。PG16 新库及历史库升级演练，真实本地受控 HTTP MCP + 同进程 Harness + 签名 HTTP 消费者双跑，验证重启、停用新入口和前向恢复（A3/A4/D6/D8）。不以模拟请求替代连接、事务或浏览器证据。
- [ ] 运行 `bun run depcruise`、`bun run verify`、`bun run test:integration`、`bun run test:contracts`。保留 D1 平台依赖和纯度、D2 冻结展示、D3–D5 唯一及只追加、D6 不可变、D7 空环境、D8 双跑、D9 取消零触发、D10 事实口径的门禁和变红证据。
- [ ] 与 #219 的 `personal-skills` 归档口径对齐，避免重新引入无条件「未选择即无目录」。证据齐备后仅在收口变更执行 `openspec archive add-managed-mcp-and-auto-skills`，复核合并后的三份主规范并关联 `Closes #398`。

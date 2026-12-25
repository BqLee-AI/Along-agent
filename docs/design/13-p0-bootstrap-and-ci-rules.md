# CI 规则与合并条件

## 1. 入口与证据

[根脚本](../../package.json)统一安装、构建与测试。[工作流](../../.github/workflows/ci.yml)处理 PR 和 `main` 推送，不使用 `pull_request_target`。仓库权限限于读取内容和 Actions。分支合并要求 `checks`、`integration` 成功，不能把未执行、沿用和本次通过混为一谈。

D1–D10 每项都必须有能因目标行为缺失而变红的真实测试或静态检查；D8 必需消费者清单见 [d8-cases.json](../../ci/d8-cases.json)，由 [d8-contracts.mjs](../../scripts/d8-contracts.mjs) 直接校验当次 JUnit 报告。行为改动在 PR 中附基线、失败原因与恢复结果。

## 2. 本地验证与依赖隔离

`bun run verify` 依次执行 lint、类型检查、依赖边界、冻结名、文案、文档链接、单元测试、OpenSpec 严格校验和格式检查。任一步失败即停止。显式跳过的步骤不计为通过。数据库、镜像和浏览器验收有独立入口，见[贡献指南](../../CONTRIBUTING.md)。

D1 使用 [dependency-cruiser 配置](../../.dependency-cruiser.cjs)动态识别业务所有者。跨功能与 agent 到功能的导入仅允许 `public.ts` 和明确列出的窄入口，含类型和再导出。业务代码不得依赖 HTTP 实现或反向导入装配层。Web 不加载 API 运行时，只消费允许的客户端声明；普通 Web 代码与单测不得依赖 E2E 或 Playwright。

`time-core` 只依赖自身源码；`contracts` 和 `stream-protocol` 只额外允许 Zod。调度策略只额外允许 contracts 与 time-core，通知策略只额外允许 contracts。真实 CLI [正反夹具](../../scripts/test/boundaries.test.ts)核对违规规则、来源和目标；未解析依赖不能充当有效红例。SQL 归属、授权和写锁另由真实行为测试验证。

## 3. D1–D10 不变量

| 门  | 保护结果                                       | 失败证据                                                                                                                         |
| --- | ---------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| D1  | 时间归一零外部依赖，不读取时钟、环境或网络     | 非法导入被拒；改变时区和时钟仍须与固定输入一致                                                                                   |
| D2  | 展示只读冻结字段，不重新计算时间               | 改变底层 UTC 值不能改写冻结展示；Web AST 规则拒绝 `new Date` 与 `Date.now`                                                       |
| D3  | `UNIQUE(task_id, fire_at)`                     | 迁移与 PG 约束存在；同键并发仅一次成功，另一次唯一冲突                                                                           |
| D4  | `recreated_from` 唯一                          | 同一旧任务的第二个后继被拒绝                                                                                                     |
| D5  | `task_events` 只追加                           | 迁移扫描和数据库实际 UPDATE/DELETE 拒绝测试                                                                                      |
| D6  | 修订、提示版本、检查点和工具审计保留原记录     | 重复版本报唯一冲突，覆盖或删除受保护记录被触发器拒绝                                                                             |
| D7  | 新卷空环境能区分存活、就绪和认证               | `/healthz` 200；未登录本人和简报入口 401；缺时间资源时 `/readyz` 503、`TZDB_UNAVAILABLE`，匹配后 200                             |
| D8  | 生产消费者在本地与签名 HTTP 下执行同一行为合同 | 实际用例报告及必要步骤负例，见 §4.2                                                                                              |
| D9  | 取消提交后触发数为零，不明先后按违规处理       | [故障注入](../../apps/api/test/integration/scheduler-fault.test.ts)覆盖触发窗口与 `security_events` 违规账；违规记录独立保留一年 |
| D10 | 文案只说明已记录的事实，不声称保证投递或阅读   | [文案扫描](../../scripts/scan-copy-claims.mjs)覆盖应用、共享包和基础设施，包括 Markdown                                          |

## 4. CI 布局（Required）

公共门禁包含[文档链接检查](../../scripts/check-docs-links.mjs)，纯文档改动也执行。在根目录运行 `bun scripts/check-docs-links.mjs` 可按来源文件和行号定位失效目标。检查现役文档里的相对文件和目录，不核验外站和标题锚点。历史归档与变更草案不作为扫描源。

[范围选择](../../scripts/ci/select-scope.mjs)计算 PR 累计差异或 push 前后差异。新增、删除和重命名涉及的路径取并集。输入未知、基线无效或空差异时完整验证。文档白名单仅豁免 Markdown 文档，目录内的非 Markdown 脚本或 SQL 不享受文档豁免。

- `checks` 先运行[公共门禁](../../scripts/ci/checks.mjs)，再按 Web、API、packages、tooling 分域。选择后三者之一时，先在无 `dist` 条件下运行 `verify -- --skip typecheck`，前后都检查产物不存在。同 job、run 和 attempt 的有效凭据只能抵扣等价检查，不能抵扣类型检查和应用构建。
- `database` 用隔离 PG16 运行选定集；完整范围应用 Drizzle 基线与受控自定义 SQL 迁移，并覆盖源码态调度、MCP 与 [迁移生命周期测试](../../scripts/test/local-database.test.ts)。
- `runtime` 构建正式镜像，执行消费者合同；完整模式另跑宿主与 Compose 新卷冒烟。`browser` 验证独立沙箱，`web-e2e` 使用 Chromium、Web、API、隔离 PG 和受控模型跑用户旅程，报告缺失、跳过、重复或失败都不能放行。
- `integration` 核对计划与实际结果：选中须成功，未选中须符合预期跳过。无计划、意外跳过、取消或失败均阻塞。祖先复用须匹配目标 SHA、合并树相关输入、CI 定义和成功作业；数据库还要覆盖本次用例。无法取证时重新执行，Web E2E 不复用。

### 4.1 静态与格式检查

Oxlint 的 D2 规则按 AST 选择器约束 Web 源码，不以文本匹配替代。修改 lint 配置要对照[真实 CLI 测试](../../scripts/test/lint.test.ts)中的拒绝和合法用例，保留未使用变量、显式 any、无用表达式与指令边界。故意非法的夹具只作为输入。Oxfmt 的 `format:check` 是阻塞检查，失败后用 `bun run format` 修复。

### 4.2 D8 正式消费者合同

`bun run test:contracts` 在 Linux x64 或 WSL 使用 Docker，从当前树构建正式镜像，建立独立网络、测试身份和新 PG16。生产 Bun 解析受控模型响应，执行真实工具、权限、预算和停止逻辑。进程内用例与签名 HTTP 请求共用业务能力；后者还经过身份、CSRF、SSE 和读取入口。

同一批准等待只能继续一次，原决议和真实结果进入后继请求。非法参数、旧 attempt 或错误检查点不能推进；取消、重放和补读不能产生重复效果。直接提醒创建与独立批准事务分别取证，不能把所有新委托退回逐项批准。

[报告检查](../../scripts/d8-contracts.mjs)直接读取 [d8-cases.json](../../ci/d8-cases.json)，要求清单中每个必需 case 在本次报告中唯一通过。缺失构建或消费者执行、跳过、重复、失败、截断或畸形 XML 均拒绝。变异测试分别省略真实结果纳入和执行资格裁决，确认消费者因结果错误或越权而失败。该范围不推导任意崩溃自动恢复、真实供应商质量或外部效果恰好一次。

### 4.3 文件与 MCP

[文档任务](14-r1-document-task-loop.md)覆盖实际 MCP 观察、有界上下文、原始观察回取、精确批准与授权内直接编辑。写前版本冲突须零写；写后缺少独立回读不能宣称核对完成。效果可能发生而接受失败时保留 unknown，停止继续调用，不自动重做。真实用户材料、外部供应商与最终产物独立取证。

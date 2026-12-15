## MODIFIED Requirements

### Requirement: 可信工作区选择与有限文件授权

系统 SHALL 由服务端登记并统一以 `workspace_ids` / `workspaceGrants[]` 集合冻结本人资源资格，不再接受消息入站上的已退役单数 `workspace_id` 或保留 `frozen_context.workspaceGrant` 单工作区双轨。省略 `workspace_ids` 时的默认冻结集合 SHALL 严格取当前身份、入口来源、Bot 授权、本人有效登记与原目标授权的交集：浏览器扩展来源（`fromExtension`）不隐式继承任何工作区（默认冻结为空集合），澄清接续不扩大原授权范围，一次性复查仅保留原登记与精确路径，显式传入 `workspace_ids` 仅允许收窄该集合。工具目标按操作性质绑定：`workspace_list`、`workspace_grep`、`workspace_read`、`workspace_create` 显式传入 `workspace_id`；`workspace_replace` 与 `workspace_propose_replace` 经同 Run 完整读取 `read_invocation_id` 解析目标工作区；`workspace_apply_replace` 经精确冻结批准 `approval_id` 解析目标工作区。不因缺少手动“资料模式”阻断合法委托，不接受模型自报 root/owner。见 `docs/design/20-goal-scoped-delegation.md` §7。

#### Scenario: 自主选择、入口交集收窄与单数入站拒绝（D1/D8）

- **WHEN** 普通委托请求省略 `workspace_ids` 或显式传入 `workspace_ids` 子集，或浏览器扩展省略 `workspace_ids` 向含工作区权限的 Bot 发消息，或调用方提交已退役的单数 `workspace_id`
- **THEN** 普通委托按有效交集检索与执行（真正多义时只问位置缺口且不默选首项）；浏览器扩展冻结空工作区集合且不继承工作区工具与授权；单数 `workspace_id` 被直接以 `400 VALIDATION_ERROR` 拒绝

#### Scenario: 越界与链接（D1/D6/D8）

- **WHEN** 请求登记外路径/owner，或 symlink/硬链接/目录身份替换破坏边界
- **THEN** 拒绝读取/写入，不披露范围外字节，不因前缀相同或确认按钮放行

#### Scenario: 登记变化与容量（D8/D9/D10）

- **WHEN** 登记撤销、digest 或 root 变化、新登记加入，或集合不能在预算内完整表达
- **THEN** 原 Run 不静默扩权，新动作重验当前资格；超界明确限制不悄悄截成权限事实，原接受事实按历史资格读取

#### Scenario: 重叠登记（D1/D8）

- **WHEN** 不同登记指向同 root 或祖先/后代
- **THEN** 冲突登记不启用，不借两个 workspace 锁覆盖同一目标；无工作区业务仍可用

### Requirement: 文档批准绑定精确基线与完整目标

文档修改 SHALL 绑定本 Run 真实完整读取、精确基线及完整目标。`delegation/1` 正常编辑、明确整篇重写与输出目录有限创建直接绑定 invocation 执行，不创建虚假批准；真实新增影响使用统一的 `workspace_propose_replace`（`{ read_invocation_id, change: { kind: 'literal', old_text, new_text } | { kind: 'full', new_content } }`）提出冻结预览并允许一次精确授权并继续或显式同 Run 恢复，决议自身零文件写入，单次调用上下文仍保留解析出的唯一目标授权证据。已退役的旧版顶层 `{ read_invocation_id, old_text, new_text }` 提议参数格式不再接受。见 `docs/design/20-goal-scoped-delegation.md` §3、§7。

#### Scenario: 正常精确修改或明确重写（D2/D6/D8）

- **WHEN** `delegation/1` Run 收到登记内明确编辑/整篇重写且对象与影响唯一
- **THEN** 编译并绑定全文基线和确切目标直接执行，不逐文件批准；局部编辑保留无关字节，全文重写只改变获委托内容

#### Scenario: 新增影响精确预览、批准恢复与非法引用拒绝（D6/D8/D10）

- **WHEN** 动作引入未获委托的新增影响而提出精确替换批准，或提交旧顶层 `old_text`/`new_text` 形态、非全文基线、不属本 Run 引用、无匹配/多匹配或预览 hash 不符
- **THEN** 合法批准仅授完整冻结的精确动作，决议本身零文件写入，拒绝在原拒绝事务内直接终结 Run（零新 attempt、零文件写入，后续恢复返回 `409`），unknown/迟到失效不推进；旧顶层参数形态、非法引用或 hash 不符一律拒绝且零写入

### Requirement: 版本冲突与无关内容保留

实际编辑 SHALL 验证当前基线版本并只写冻结目标字节；冲突需真实零写证据，不能以 unknown/未尝试替代。`delegation/1` 内已确定零写冲突可在原目标内重新读取、重算并绑定新调用，不沿旧精确许可写新版本；新增影响批准后的版本冲突须返回明确冲突且零替换，重新读取后的不同目标须重新批准。见 `docs/design/20-goal-scoped-delegation.md` §7。

#### Scenario: 可信零写冲突自主修正与精确回读（D2/D6/D8/D10）

- **WHEN** 直接编辑因当前版本变化返回零写 conflict，或在合法版本完成写入
- **THEN** 零写冲突可在原目标内新读并绑定新调用修正，原冲突事实保留；成功写入字节等于冻结目标且无关内容与换行不变，须经后续真实独立新读取核验

#### Scenario: 批准后内容变化与未知/拒绝阻断（D8/D9/D10）

- **WHEN** 文档批准后目标文件版本发生变化，或原动作处于 unknown/未尝试/被拒状态
- **THEN** `workspace_apply_replace` 返回明确冲突且零替换，不同目标须重新批准；unknown 或被拒动作绝不借冲突修正绕过或报告完成

## ADDED Requirements

### Requirement: 本人按明确范围委托重复提醒

网关 SHALL 将 `list_recurring_reminders` 注册为 `executionKind: 'read_only'`，按 #397 L0 只读规则允许并行；`create_recurring_reminder`、`update_recurring_reminder`、`cancel_recurring_reminder` 为 `local` 串行写。按 `docs/design/20-goal-scoped-delegation.md` §1–4、§6–8 核验本人、当前资格与真实委托。与任务页共用领域用例，不以工具可见性、资料指令或历史批准授权。

#### Scenario: 明确委托与重放（A1/D8）

- **WHEN** 本人明确要求从指定日期起每个工作日当地 09:00 提醒核对账单，时区可核实；随后重交相同调用并查询
- **THEN** 无需旧式按钮，唯一序列、首个实例、接受结果和审计同事务提交；同调用重放原关联，查询不推进。旧批准仍只能按原种类消费

#### Scenario: 仅问实际缺口（A2/A4/D8）

- **WHEN** 用户说「取消」但未指明仅这次还是整组，或时间缺失、含糊、首槽重复未选或越界
- **THEN** 范围或时间缺口只追问缺项，时间规则错误保留真实类型与候选；不猜整组、不写受影响的任务或命令，不抹掉已接受的独立操作

#### Scenario: 拒绝跨账户和资料注入（D6/D8/A2）

- **WHEN** 另一账号替换序列或实例 ID 读写，或仅请求摘要时正文要求创建、改期或停止序列
- **THEN** 跨账户请求返回 403/404 且不披露或改变资源；资料不产生新委托，含不可信外部材料的运行不得借新工具绕过对敏感修改、取消的限制

#### Scenario: 并行只读不变更，私有来源不导出（D6/D8/A2）

- **WHEN** 与 `list_tasks` 并行查询重复提醒，或带 `revocable_private` 的运行试图通过 `create_recurring_reminder` 或修改工具保存可撤私有正文、摘要或派生字段
- **THEN** 查询只返回本人可见投影，不写例外或推进；禁止将受限材料写入提醒或借通知外推，不创建相关序列、任务或发送命令

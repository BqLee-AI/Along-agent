## 1. 日历规则与实例（Phase 1 第一交付块）

- [x] 1.1 扩展 `nextWallOccurrence` 及共享时间入口，覆盖锚定日/周步长、星期集合、月底缺日、次数/截止、DST 与规则覆盖。保留常事旧输入与一次性归一行为。
- [x] 1.2 追加序列和例外迁移，重建 `0023` 来源触发器，落实三列成组、冻结守卫、实例唯一约束及 `0074` 强制 owner RLS 和最小授权。实现单实例物化、跨期归并、前驱与代次、暂停恢复、终态扫描和停止栅栏。演练旧数据升级、故障回退和恢复。
- [x] 1.3 在 `agent/tools/definitions.ts` 注册一个 `read_only` 查询与三个 `local` 写工具，接入资格、私有来源限制、澄清、接受与审计。同步 Web `/tasks`、共享契约、API 与 schema。与外部行动审批内核可独立验收，不依赖外推。
- [x] 1.4 `requestCancel`、`runCancelReminder` 共用无锁探查与按序加锁的单次跳过入口，底层取消校验 `expectedSeriesId`。区分一次性列表、同名消歧与简报、实例详情投影。

## 2. 变红证据、真实路径与归档

- [x] 2.1 D1/D2/D7/A4：dependency-cruiser 拒绝外部依赖，换系统时区/时钟结果不变；黄金用例覆盖各节律、边界及双候选。Oxlint AST 拒绝 Web `new Date`、`Date.now`，核对冻结展示，区分坏包与单请求越界。
- [x] 2.2 D3/D4/D5/D6：PG16 并发实证同槽同代仅一次、`UNIQUE(task_id, fire_at)` 和重建单后继有效，事件封闭且 UPDATE/DELETE 被拒。覆盖单改 `series_id`、三列缺项、冻结列改写、运行角色跨 owner 拒绝；注入例外、取消、重建和 outbox 写失败验证全回滚。
- [x] 2.3 D9/A3：在真实锁屏障下注入停机、旧租约、改期、取消单次与整组停止；自 `cancel_pending` 提交至原定时间加 15 分钟后至少两个 tick，原实例实际调用 0、正对照 1，破零写 `security_events.cancel_breach`。跨多期恢复无历史补跑。
- [x] 2.4 D6/D8/D10/A1/A2：进程内与签名 HTTP 双跑；隔离 PG16、正式编译镜像、真实 Web 会话和 CSRF/Origin 创建工作日提醒、跳过一次、改期、停止，核对真实任务、事件和回执。跨 owner 403/404 零副作用，文案扫描无必达承诺。
- [x] 2.5 D3/D4/D8/D9/A3：覆盖提前挤出与延期跨游标后重启、次数耗尽仍等例外、截止日内外、HTTP 与对话取消竞争、缺失锁断言、同名分页与简报不重列、L0 并行只读和可撤私有材料零导出。
- [ ] 2.6 在 PR 留存各门变红、转绿和真实路径证据，通过 `bun run verify` 及相关集成门后执行 `openspec archive add-recurring-reminders`。仅此块完成用 `Refs #400`。

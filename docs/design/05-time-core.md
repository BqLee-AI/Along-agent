# 05. time-core（确定性时间层）

## 0. 设计结论

`packages/time-core` 是零依赖、零 I/O 的纯函数包：不读时钟、env、文件、网络，不借宿主机时区或模型知识算时间。`apps/api/src/features/time` 装载真实规则与别名，提供共享归一用例；调用方拥有持久接收锚、当前时间、事务和授权。壁钟走 `normalize`；明确的经过时长走 `addElapsed`，不借虚假 tzdb 或默认城市。展示只读冻结事实，单次提醒以创建时确定的瞬间触发。常事的后续壁钟槽位也使用纯规则计算，见 [主动服务与常事](proactive-and-oversight.md)。

## 1. 归一签名

```text
normalize(wallTime, timezoneId, foldChoice, ruleset) -> Result
  wallTime: YYYY-MM-DDTHH:mm:ss
  timezoneId: 规范时区 ID（入口先解析别名）
  foldChoice: first | second | none
  ruleset: 不可变规则内容，含 ruleset_id、tzdb_version、zone 与覆盖范围
  ok: fire_at_utc / offset_seconds / fold (0|1) / ruleset_id
  error: NONEXISTENT_LOCAL_TIME | AMBIGUOUS_LOCAL_TIME（两候选） |
         TZDB_UNAVAILABLE | UNKNOWN_TIMEZONE
```

整数历算独立于系统时钟。对严格 elapsed，`addElapsed(anchorUtc, seconds)` 在显式秒精度 UTC 锚点上加非负整数秒，拒绝非法输入与溢出；`utcToLocal` 仅在真实规则覆盖内将瞬间转换为显示事实，保持同一 UTC 与 fold。

## 2. 入口：可归一、必问与拒绝

### 2.1 唯一格式映射

- `9:20` → `09:20`，未给秒时补 `:00`；“晚上 9 点” → `21:00`，“下午三点二十/三点二十分” → `15:20`，“下午两点半” → `14:30`，不改写提醒事项中的中文数字。
- “中午 12 点” → `12:00`；“凌晨 0 点” → 当日 `00:00`；“10 月 16 日 24:00” → 次日 `00:00`，独立检查范围。
- 可信已保存时区、请求明确时区或同 Run 已接受的合法时区设置可提供事实；只为本次表达的时区不自动保存为偏好。

### 2.2 缺实质事实先问

壁钟提醒需明确日期（含绝对年份或有锚的相对日期）、时刻、时区及非空事项。缺年份不猜今年、缺时区不按位置/设备猜、含义不明的“9 点”“12 点”“0 点”不替选早晚或日界；缺日期为 `DATE_MISSING/ASK_DATE`。唯一格式换写不等于替用户补日期/时段。

`features/time/normalize.ts#normalizeTime` 调用 `classifyEntry → normalize`。`requireCompleteReminder=true` 开启完整提醒检查，直接创建工具传独立的 `reminderContent`（note），不拼进或改写时间原话；独立审核的 revise 从完整 `raw_text` 提取事项。普通缺信息返回澄清，不建提醒。

### 2.3 模糊表达

“左右”“尽快”“有空时”等不能唯一确定一次触发点，不猜范围、不提前触发、不借日历或空闲监测创造提醒。询问明确时间。严格 elapsed 明确时长不要求无关壁钟日期、时段或时区。

## 3. 请求级锚点与可信澄清

`agent/run/admit-message.ts` 在消息接纳事务冻结服务端接收时间 `receivedAtUtc` 和权威 `anchorReceivedAtUtc`；新独立请求使用本轮锚。“明天”一次解释为该锚在确认时区中的相对日期，不复用会话建立时间，不信客户端或模型自报时钟。

- 明确携带 `clarification_of_run_id` 的同目标补充才进入来源核验。`features/conversations/run/reminder-date-continuation.ts` 检查同 owner、同 conversation、紧邻上一条 user 消息、有唯一未完成的时间/时区澄清来源，源需有 `create_reminder` 资格且结构化 GoalResult 为 blocked/partial。已被后继引用的源不能再次充当未完成候选。引用不是授权，不是任取旧 Run 的日期。
- `frozen_context.reminderDateSource={version:1,kind:new|clarification|unresolved,inputMessageId,sourceRunId?,sourceInvocationId?}` 保存来源关系；成功 DST 补充须核实原文与真实候选，记录实际失败调用。可信补充可沿来源链提供缺失事实；不清楚的来源不授权创建，不能从历史拼凑新日期。
- 直接创建工具读取已冻结输入及来源链，要求时间来自实际用户输入或与可信补充归一出的同一时间事实。多动作选择各自的时间，不把整个多动作原文的第一个时刻套给其他任务。
- 同日澄清保留原锚：当地 10:00→10:02 的 120 秒不构成日期变化；实际跨本地午夜（如 23:59:50→00:00:10）要明确日期，不能把旧“明天”滚成另一天。壁钟工具以服务端当前时间检查过窗与跨日；新完整独立请求使用新锚。
- 同键重放、已接受调用恢复、旧批准和历史只读使用各自冻结材料，不读当前钟重算旧目标；新创建仍以真实 DB 当前时间核验 UTC 尚未来，过时不顺延。

## 4. DST 与选定语义

不存在时刻（如 `2027-03-14T02:30:00 America/New_York`）返回 `NONEXISTENT_LOCAL_TIME`，无可存快照。重复时刻（如 `2027-11-07T01:30:00`）在 none 时返回 `AMBIGUOUS_LOCAL_TIME`，候选为第一次/第二次及数值偏移、真实 UTC。选择必须结构化：first→0、second→1（非重复成功亦为 0），不虚构持久化 `fold_choice` 列。

现役委托使用真实候选作后续直接创建澄清（§9.2）；独立提醒批准仍冻结回显版本、偏移和 fold，first 选定使用 v2 明示第一次与偏移，second 使用 v1 第二次模板，详见 [06 §2](06-approvals-confirmation-gate.md)。旧批准和任务不借当前规则重算歧义。

## 5. 规则包与 readyz

`features/time/context.ts` 装配不可变规则上下文，`/readyz` 和壁钟归一共享它。`normalize` 只接收实际规则值。结果携 `ruleset_id`；任务、批准存真实 `tzdb_version`、墙上时间、时区、fold、偏移和 UTC，不虚构 `ruleset_id` 数据列。

### 5.1 实际规则及有限覆盖

生产资源位于 `apps/api/resources/time/fixture-v1.json` 和 `aliases-v1.json`；纯包内基准定义在 `packages/time-core/src/fixtures/fixture-v1.ts`。实际 `ruleset_id=FIXTURE_V1`、`tzdb_version=fixture-v1`。上海与基里巴斯固定偏移 +28800/+50400 秒，纽约基础偏移 −18000 秒，以下转换瞬间即使用新偏移：

| UTC 转换瞬间         | 新偏移（秒） |
| -------------------- | ------------ |
| 2026-03-08T07:00:00Z | -14400       |
| 2026-11-01T06:00:00Z | -18000       |
| 2027-03-14T07:00:00Z | -14400       |
| 2027-11-07T06:00:00Z | -18000       |

三 zone 的本地墙上范围均为 `[2026-01-01T00:00:00, 2028-01-01T00:00:00)`；下界包含，上界排除，`2027-12-31 24:00` 归一后已越界。各 zone 对应 UTC 半开区间：

| zone               | UTC 范围                                       |
| ------------------ | ---------------------------------------------- |
| Asia/Shanghai      | `[2025-12-31T16:00:00Z, 2027-12-31T16:00:00Z)` |
| Pacific/Kiritimati | `[2025-12-31T10:00:00Z, 2027-12-31T10:00:00Z)` |
| America/New_York   | `[2026-01-01T05:00:00Z, 2028-01-01T05:00:00Z)` |

入口校验规范墙上范围，候选 UTC 均须在其 zone 范围；相对日期与跨日计算所需锚点也受相应 UTC 范围约束。越界返回 `TZDB_UNAVAILABLE`，不沿用末偏移。绝对完整输入不因无关的当前年月而重写日期。有限静态 profile 不是全 IANA 发布物，不承诺任意历史/未来年份；扩展需真实版本化规则和边缘转换证据。

### 5.2 共享规则上下文

`loadTimeContext` 实际读取上述两个文件，`createTimeContext` 通过 `isSupportedRuleset`、`sameValue` 验证实际内容与版本，冻结独立副本。`TZDB_VERSION` 必须与 `fixture-v1` 精确匹配，zone 集合、转换、偏移、覆盖范围和别名都必须与版本一致。`ALIAS_TABLE_V1`：北京时间/上海时间→Asia/Shanghai，纽约时间/美东时间→America/New_York，基里巴斯时间→Pacific/Kiritimati。缺失或损坏输入不得靠排序、跳过或环境标签假装可用。

| 场景                                                                | 结果                                                  |
| ------------------------------------------------------------------- | ----------------------------------------------------- |
| 规则/alias 缺失、损坏、版本不符                                     | `TZDB_UNAVAILABLE 503`，readyz 非就绪                 |
| 健康规则内未知用户 ID/别名（也包括本 profile 不支持的合法 IANA ID） | `UNKNOWN_TIMEZONE 422`，不污染 readyz                 |
| 健康规则内请求日期或所需锚点越界                                    | 请求 `TZDB_UNAVAILABLE 503`，不污染 readyz            |
| 健康规则覆盖内不存在/重复未选                                       | `NONEXISTENT_LOCAL_TIME` / `AMBIGUOUS_LOCAL_TIME 422` |

共享 `normalizeTime` 只返回澄清/类型化时间错误/成功值，不创建批准、任务，不负责幂等或权限。调用方显式传接收锚和接收时刻；revise 以本次修改首次持久接收锚固定两个参数，锁后实际有效期另验（[06 §9](06-approvals-confirmation-gate.md)）。

### 5.3 探针和旧冻结对象

`/healthz` 不依赖 DB；`/readyz` 非 envelope，成功 `200 {"status":"ok"}`，失败 `503 {"status":"not_ready","reason":"…"}`，缺版本可带 `details.missing`。规则故障优先 `TZDB_UNAVAILABLE`；规则可用而 DB 不可达则 `NOT_READY`。DB 探测总截止时间 1500ms，探针不依赖业务迁移。见 [API 设计 §6](10-api-and-stream-design.md)。

统一委托允许规则无关的步骤和纯 UTC elapsed 正常执行；壁钟动作遇坏包返回真实 typed 错误，不因此抹掉已接受的设置。既有冻结批准读取、按钮确认、任务取消、worker 执行、成功结果重放不重新归一。独立 revise 新预约前校验规则；已完成的同请求重放不受当前规则可用性影响。

## 6. 四个基准

```text
2026-10-17T09:20:00 Asia/Shanghai -> 2026-10-17T01:20:00Z / +08:00 / fold=0
2026-03-08T02:30:00 America/New_York -> NONEXISTENT_LOCAL_TIME
2026-11-01T01:30:00 America/New_York none -> AMBIGUOUS_LOCAL_TIME
  first/-04:00/05:30Z, second/-05:00/06:30Z
同上 second -> 2026-11-01T06:30:00Z / -05:00 / fold=1
```

## 7. 冻结、展示与严格 elapsed

壁钟存 UTC 触发点、墙上时间、时区、fold、数值偏移和真实库版本。展示只读存储的本地时间、时区、原话，重复时刻提供次数与偏移；设备时区切换不改变原目标。

严格 elapsed 冻结 `time_basis`（`kind=elapsed`、`anchor_utc`、`duration_seconds`、`source_message_id`、`revision=elapsed/1`）与 `display_version=elapsed/1`。无可靠显示时区的 elapsed 可用 UTC、偏移 0、fold 0、空 tzdb_version；已明确要求的显示时区不可用时返回对应 typed 错误，不偷换 UTC。非显式偏好只在真实规则可用且覆盖该瞬间时用于显示。触发仍以可信 UTC 锚加时长确定，不因偏好、DST 或重试移动。常事的壁钟节律绑定本人确认时区；其后续槽位计算不等同于 elapsed。

## 8. 错误口径

`NONEXISTENT_LOCAL_TIME 422` 请重定，`AMBIGUOUS_LOCAL_TIME 422` 给两个真实候选，`UNKNOWN_TIMEZONE 422` 请求支持的时区，`TZDB_UNAVAILABLE 503` 如实报告规则故障或超覆盖。普通缺信息为澄清，不混作这些 typed 失败。

## 9. A4 类型化时间结果与候选

### 9.1 真实错误与独立已接受事实

时间四错使用真实符号码和 HTTP 语义；新委托 `create_reminder` 工具接受 `kind=time_error` 与真实 typed error，由结构化 GoalResult 表达未完成部分。缺信息为 `kind=clarify`。保留已接受的独立时区设置、其他明确动作；不能标全部目标完成、不凭空产批准/任务，不把 typed 时间错误压成普通缺字段。流建立后 HTTP 仍为 200，SSE 错误/终结与 Run 持久事实合同见 [运行时](09-agent-runtime-and-checkpoint.md)。独立 revise 的 typed 失败使用 HTTP envelope。

歧义的 `error.details` 形状：

```json
{
  "wall_time": "2026-11-01T01:30:00",
  "timezone_id": "America/New_York",
  "ruleset_id": "FIXTURE_V1",
  "candidates": [
    { "fold_choice": "first", "offset_seconds": -14400, "fire_at_utc": "2026-11-01T05:30:00Z" },
    { "fold_choice": "second", "offset_seconds": -18000, "fire_at_utc": "2026-11-01T06:30:00Z" }
  ]
}
```

候选恰好两个，先早后晚，源自纯规则，客户端不合成 UTC 或偏移。结构化 fold 与原话冲突须澄清。时间失败的相应提醒不建或改写 task、approval、task_events、outbox、notification，不调用 provider；允许持久化消息、Run 和真实失败工具证据。

### 9.2 明确时区和 Web 重提

明确原文时区优先；请求兼容字段取 `confirmed_timezone_id ?? confirmed_timezone`，其后才是可信本人偏好。工具输入有明确 `timezone_hint` 或同 Run 已接受的合法设置时使用相应事实，最终 `classifyEntry` 处理明确原文时区。多个不同有效时区指示要澄清；未知显式指示不能无视并回落到已知值。缺实际规则或别名映射为服务错误。

Web 从已接受时间错误取得原输入、失败来源 Run、候选 wall_time/timezone_id、first/second 与数值偏移。点击候选仅以新幂等键、原文、服务端实际候选时区、`fold_choice`、`clarification_of_run_id` 重提；服务端核验 §3 来源并继承原锚，再由统一委托直接创建。不是批准 confirm，不生成旧式 pending；日期、时间、时区改变时不能套用旧候选。既有独立批准修改仍须读取后继冻结详情重新按钮确认。Web 不用 Date/Intl 算排期，不提交客户端 UTC 作为触发依据。

## 10. 回归与验收

`packages/time-core/test/` 保留 golden、DST、reverse-clock、profile、elapsed、表达入口、请求级日期上下文与常事墙上节律用例；`apps/api/test/integration/direct-reminder-continuation.test.ts`、`direct-reminder.test.ts`、`approvals-revise-http.test.ts` 覆盖实际委托补充与 HTTP 规则错误边界。覆盖应包含三 zone 本地和 UTC 半开界限、各次转换前/中/后一秒、24:00/相对跨界、同日 120 秒和跨午夜 20 秒、同 Run 独立已接受设置保留、结构化双候选及冻结旧记录。

A4 真实装载故障验收需在实际生产装载源制造缺规则/别名/版本不符并重启，串联 readiness、HTTP/SSE、SQL 以及旧冻结对象的读取、取消或自然执行；mock 坏包仅覆盖分支。D7 两轮新卷验证缺版本 503、真实匹配 fixture-v1 且 DB 可达 200、healthz 200 与未认证业务 401。已过的黄金日期只作计算/错误回归，不确认过期目标冒充真实创建。行为要求见 [安全规范](../../openspec/specs/v0-safety-contract/spec.md)。

## 11. 通用重复提醒（#400 提案）

重复提醒按本人确认的当地日历提醒同一件事，不是按固定秒数倒计时，也不需要像常事一样每期运行模型。[壁钟计算](../../packages/time-core/src/wall-occurrence.ts)已有每日、每周单日、每月指定日的能力。提案扩展 `nextWallOccurrence`，不改变常事原有输入和错误处理，也不让模型决定 UTC。

### 11.1 起算、截止与原槽位

- 冻结起算当地日期、明确的 24 小时时刻和规范时区。每 N 天按日历日差、每 N 周按起算日所在的周一为第零周推进，`interval` 为正整数，默认 1。每周的 `weekdays` 是 1..7 的非空升序无重复集合，周一为 1，工作日为 1..5，不推断节假日。首周不取起算日前的日期。改设备、旅行或换默认时区不移动序列。
- 每月只取指定日，缺日不构成槽位。可不设结束，也可选正整数 `count` 或含当日的 `until_local_date`。从起算日起按规则产生的原槽计数；错过、跳过和显式跳过的春季缺口占一次，改期仍是原来那一次，不因重启、成功次数或 UTC 跨日增减。原槽和改后时刻均以冻结时区的当地日期判断；改期越过截止日返回 422，保留原安排。
- 原槽是未改期的当地日期和时刻。`skip` 移除该次，`override` 只替换该次，须重新归一并仍在未来。未核销改期独立于原槽游标，与普通槽按有效 UTC 取最早；提前执行后不再排原槽，被挤出的实例按原槽、前驱和下一代次重建。原槽耗尽后须等剩余例外与实例结账才自然结束，不再索取范围外规则。

### 11.2 夏令时与阻断

所有候选都由 §1 的纯规则裁决，不用 `86400 × N` 秒推进。首槽命中春季缺口一律 `422 NONEXISTENT_LOCAL_TIME`，要求重定；后续默认保留 `schedule_error` 并阻断，只有本人创建时明确选择 `skip_nonexistent` 才跳过，不顺延。月末缺日与夏令时缺口不同。

秋季重复时 `fold=none` 返回 §9 的两个真实候选，按 UTC 从早到晚列偏移。序列可明确采用 `first`、`second`，或 `ask` 遇重即阻断待选。未选不排该槽；两候选之间仍展示完整事实，不能选择已过的瞬间或自动换到另一次。一次选定只消耗一个原槽。等待期间已错过的槽不补跑。

请求遇覆盖越界返回 `503 TZDB_UNAVAILABLE`，后台记录阻断原因，不将其解释为序列结束。规则恢复后按真实覆盖重选未来槽，不能自动解除需本人处理的歧义。单请求越界不污染健康探针；坏包仍按 §5 阻断就绪。

### 11.3 只向前安排一次

tasks 在创建、修改、恢复和推进时传入锁后 DB `clock_timestamp()` 作为严格下界。纯包只算候选；tasks 将下一次存成一条冻结的 `once` 任务，复用[事件账](07-task-events-ledger.md)与[调度回执](08-scheduler-and-delivery.md)。未物化历史不补建；既有实例按原发送窗口核对，不把 15 分钟宽限当成补跑周期的授权。只跳过一次与停止整组均遵守取消优先，改期建新实例，不改旧快照。Web 只读服务端冻结的下一次、时区、偏移、出现次序或阻断原因。

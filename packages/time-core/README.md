# @along/time-core

确定性时间内核，为 API 的提醒、常事、简报和其他日历时间计算提供纯函数。所有时钟、时区规则及时间锚点均由调用方显式传入。

## 代表性导出

- `normalize`：将本地民用时间、规范时区、折叠选择及规则集归一为 UTC；成功结果包含 UTC、偏移、fold 和规则集 ID。
- `FIXTURE_V1`、`ALIAS_TABLE_V1`：冻结的时区规则集与别名表；`isSupportedRuleset`、`utcInCoverage`：规则及覆盖范围检查。
- `classifyEntry`、`findReminderDirective`：时间表达式分类及提醒指令识别。
- `addElapsed`、`utcToLocal`：经过时间计算与 UTC 到本地时间的反向换算；`nextWallOccurrence`：计算日、周、月历周期的下一墙钟时刻。

## 使用方式

在工作区消费者中声明 `"@along/time-core": "workspace:*"`，通过包名导入：

```ts
import { FIXTURE_V1, normalize } from '@along/time-core';

const result = normalize('2026-10-17T09:20:00', 'Asia/Shanghai', 'none', FIXTURE_V1);
// kind: 'ok', fire_at_utc: '2026-10-17T01:20:00Z'
```

`FoldChoice` 为 `first | second | none`。归一失败返回 `NONEXISTENT_LOCAL_TIME`、`AMBIGUOUS_LOCAL_TIME`、`UNKNOWN_TIMEZONE` 或 `TZDB_UNAVAILABLE`；重复时刻未选 fold 时返回两个候选，不自行猜测。当前 `FIXTURE_V1` 仅涵盖 2026–2027 年的上海、纽约和基里蒂马蒂时区规则，不是全量 IANA 时区库。

## 职责边界

内核保持零运行时依赖，不读取系统时钟、环境变量、数据库或外部时区服务，也不执行排期、批准、通知。时间锚点、冻结字段、错误映射和持久化由 [API 时间模块](../../apps/api/src/features/time/) 及对应业务调用方负责。

## 测试与定位

从仓库根目录执行（先安装工作区依赖）：

```bash
bun run --filter @along/time-core test:unit
bun run --filter @along/time-core test:contracts
bun run --filter @along/time-core build
```

包内两项测试命令均运行 [test/](test/)，覆盖黄金基线、DST、时区覆盖、相对时间、回拨时钟和周期计算。Bun 通过条件导出消费源码，构建生成 `dist/`。

详细接口见 [源码入口](src/index.ts)，规则与安全边界见 [时间内核设计](../../docs/design/05-time-core.md)，可复现实例见 [黄金用例](../../docs/demo/time-core-golden-cases.md)。

# Brief 路由：每日简报

本人提醒和待确认的确定性只读投影，不调用模型、不创建 briefs/cards 表。按本人浏览时区计算 UTC 半开日区间，卡片保留各自冻结的本地时间和时区。新闻简报另见 [API §13](../README.md#13-每日新闻简报和微信绑定)。

## 1. 路由

`GET /api/v1/brief` 需要有效身份，无 CSRF。实现见 [brief controller](../../../apps/api/src/features/brief/controller.ts)、[service](../../../apps/api/src/features/brief/service.ts) 与 [schema](../../../apps/api/src/features/brief/schemas.ts)。

## 2. GET /brief

- `date` 可选，真实日历日 `YYYY-MM-DD`；省略为浏览时区当天。
- `timezone` 可选，仅用于与浏览时区比较，差异写入 `meta.timezone_note`，不覆盖本人保存的默认时区。未设置偏好时以 UTC 为浏览时区。
- 按实际规则得到半开 UTC 区间，取本人区间内 task 与有效 pending approval，按触发时刻、card_id 排序。不用数据库的时区规则替代时间纯层。

成功响应 `200`，`data` 示例：

```json
{
  "date": "2026-10-17",
  "timezone_id": "Asia/Shanghai",
  "summary": { "pending_count": 0, "fired_count": 0 },
  "cards": [
    {
      "card_id": "card_task_550e8400-e29b-41d4-a716-446655440001",
      "kind": "task",
      "schema_version": 1,
      "title": "喝水",
      "status": "scheduled",
      "fire_at_local": "2026-10-17 09:20",
      "timezone_id": "Asia/Shanghai",
      "time_basis": null,
      "display_version": null,
      "ref": { "task_id": "550e8400-e29b-41d4-a716-446655440001" }
    }
  ],
  "meta": { "brief_state": "day-in-progress", "timezone_note": null }
}
```

业务卡片 `kind` 为 task 或 approval；后者 `status:pending` 且 `ref.approval_id` 指向冻结详情。task 卡片的 `fire_at_local`、`timezone_id`、`time_basis`、`display_version` 直接展示冻结值，不重新换算跨时区记录。`pending_count` 统计有效待确认，`fired_count` 统计已触发任务。空卡片仍 200、`brief_state:empty`；非空为 `day-in-progress`，不判断是否全为终态。Schema 保留 stale 状态，但当前即时组装不生成过期快照状态，无 generating 状态。

## 3. 非法卡片处理

服务端逐卡 schema 校验，失败时原位置返回 `kind:text`、schema_version 1 及固定安全标题，并记带 request_id 的 `BRIEF_CARD_INVALID` 日志；不披露未通过校验的结构载荷，不污染 envelope。前端收到未知 kind/更高版本只安全呈现标题，不猜测其余字段。详情跳转依真实 ref，不拼 ID。

## 4. 错误

无有效身份为 401 `UNAUTHENTICATED`；路径准入错误沿用 403 `FORBIDDEN`。非法日期等查询返回 400 `VALIDATION_ERROR`；DB 或非 UTC 浏览缺实际规则上下文时为 503 `NOT_READY`，规则覆盖范围外或无法计算日边界时为 503 `TZDB_UNAVAILABLE`，不伪装成空简报。UTC 浏览不需要全局 readiness 通过才读取。测试覆盖见 [brief.test.ts](../../../apps/api/test/integration/brief.test.ts)。

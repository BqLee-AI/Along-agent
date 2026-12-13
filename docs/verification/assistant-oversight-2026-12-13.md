# #287 行迹与边界实测验收

[规格 PR #289](https://github.com/BqLee-AI/Along-agent/pull/289) 定义「行迹与边界」及账号级后台暂停的行为契约；[实现 PR #292](https://github.com/BqLee-AI/Along-agent/pull/292) 交付 `0068_assistant_oversight.sql`、`/api/v1/oversight` 聚合投影、`/activity` 页面与暂停闸门。以下是 2026-12-13 在合并后 `main`（`edc27eee`）上的隔离真实部署验收记录，不替代外部生产监控。

## 真实部署与跨重启取证

部署环境：独立 PostgreSQL 16（全量迁移 `0001`–`0069`）、生产构建 `@along/api`（`ROLE=all`）与 `@along/web`（`next start`）、Chromium，以及真实第三方模型 `deepseek-v4.1-flash`（Live Probe `text_stream`、`tool_round_trip`、`usage` 均通过）与本人微信绑定通道。

| 场景                               | 验证方式                                                                           | 真实观察结果                                                                                                                                                                                                                                        |
| ---------------------------------- | ---------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 行迹、授权边界与当日用量           | Chromium 打开 `/activity` 并核对 `GET /api/v1/oversight`                           | 返回 `Cache-Control: no-store`；时间轴独立呈现运行结果与投递状态（12 条）；聚合展示连接、学习、主动服务、常事与工作区边界；当日后台用量记录为 `calls: 7 / 64`、`estimatedTokens: 12800 / 120000`、`measurement: complete`                           |
| 限时暂停跨真实进程重启             | 页面点「暂停 2 小时」并刷新持久化后，强制结束并重建 `@along/api`（`ROLE=all`）进程 | 重启后 `/activity` 与 `GET /api/v1/oversight` 维持一致的 `paused: true` 与同一截止时间                                                                                                                                                              |
| 暂停期零调用与恢复不补跑           | 重启后等待暂停窗口内到点槽位过点并尝试手动试跑，随后点击「恢复后台」静置 22 秒     | 暂停期到点运行与试跑均记为 `blocked (background_paused)`，待发投递记为 `skipped (background_paused)`；`account_inference_calls` 计数维持 `18 -> 18`（实际调用增量为 `0`）；手动恢复后仍维持 `18 -> 18`（不补跑），随后新试跑正对照增至 `19`（`+1`） |
| 撤权（遗忘记忆）后脱敏与零调用     | 遗忘作为来源的共享记忆后再次试跑并重读 `/api/v1/oversight`                         | 后续试跑拦为 `blocked (authority_changed)`、模型调用增量为 `0`；`/api/v1/oversight` 响应中不泄露已遗忘记忆摘要                                                                                                                                      |
| 故障不冒充静默                     | 真实模型返回未通过来源依据校验的结果                                               | 运行如实记录为 `failed (accept_result_failed)`，未生成静默记录且未触发外发                                                                                                                                                                          |
| 站内记录、通道受理与手机端实收分层 | 分别执行站内会话、晚报及本人微信交付的真实运行                                     | 站内会话记为 `recorded`；晚报排入当地 18:00 `pending`；微信通道复核授权后记为 `accepted`（`/activity` 显示微信「已连接」与投递 `accepted`，未越界宣称已送达），并经本人手机微信独立确认于 23:42 左右实际收到提醒消息                                |
| 失效会话拒绝                       | 登出后复放旧 Cookie 并访问受保护路由                                               | `GET /api/v1/oversight` 与 `GET /api/v1/standing-tasks` 均返回 `401` 且带 `no-store`；Chromium 访问 `/activity` 与 `/tasks?tab=standing` 均重定向至 `/login`                                                                                        |

## 合并后定向回归与 CI 门禁

- 在 `edc27eee` 上执行真实 PostgreSQL 16 定向集成测试与 Web 行为测试全部通过（42/42）：`assistant-oversight.test.ts`（7 项，含跨账号隔离、缺时区 422、读取失败不冒充空列表与跨日/跨账号用量隔离）、`standing-tasks.test.ts`（11 项，含暂停账号不饿死健康账号正对照、到期恢复与手动恢复）、`standing-authority.test.ts`（1 项）、`standing-tasks-http.test.ts`（2 项）、`tasks-cancel.test.ts`（9 项，含取消提交进入 `cancel_pending`、撤销回执门与触发数为零），以及 Web `oversight.test.ts`（9 项）与 `standing-tasks.test.ts`（3 项）。
- 实现 PR #292 交付前已完成原生 Worker 暂停与取消烟测（取消提醒触发数 `0`、同账号正对照 `1`）、390px 视口键盘与错误回读验证及完整 CI（[CI 49112829886](https://github.com/BqLee-AI/Along-agent/actions/runs/49112829886)）。

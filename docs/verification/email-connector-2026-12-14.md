# #295 标准只读 IMAP 个人邮箱连接器实测验收

[规格 PR #298](https://github.com/BqLee-AI/Along-agent/pull/298) 定义只读 IMAP 个人邮箱接入、凭据加密、反 SSRF、有界范围、常事只读来源与行迹/暂停集成契约；[实现 PR #299](https://github.com/BqLee-AI/Along-agent/pull/299) 交付 `0070_email_connector.sql`、`apps/api/src/features/email-connectors/` 及 `/connectors`、`/tasks?tab=standing`、`/activity` 闭环；后续体验与安全打磨经 [PR #301](https://github.com/BqLee-AI/Along-agent/pull/301)、[PR #303](https://github.com/BqLee-AI/Along-agent/pull/303)、[PR #305](https://github.com/BqLee-AI/Along-agent/pull/305) 与 [PR #306](https://github.com/BqLee-AI/Along-agent/pull/306) 合入 `main`（`aad6db13`）。以下分别记录受控 IMAP 测试桩证据与真实个人邮箱（QQ 邮箱 IMAPS）实测证据，两者不互相替代。

## 真实个人邮箱（QQ 邮箱 IMAPS）端到端取证

部署环境：独立 PostgreSQL 16（全量迁移 `0001`–`0071`）、生产构建 `@along/api`（`ROLE=all`）与 `@along/web`（`next start`）、真实 Edge 浏览器、真实第三方模型 `deepseek-v4.1-flash`，以及本人真实 QQ 邮箱（`imap.qq.com:993` IMAPS + 客户端授权码；以下记录不含真实邮箱地址、授权码、会话 Cookie 或私网地址）。

| 场景                         | 验证方式                                                                                        | 真实观察结果                                                                                                                                                                                      |
| ---------------------------- | ----------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 连接探测、目录确认与凭据脱敏 | 在 `/connectors` 经三步引导弹窗接入真实 QQ 邮箱，探测目录并显式确认 `INBOX` 与有界窗口/封数上限 | 成功经 IMAPS 993 探测并读取文件夹列表，凭据经密钥环绑定 AAD 加密落库，保存后 API 响应与页面零明文回显；`/activity` 授权边界展示当前连接与目录范围                                                 |
| 只读拉取不改远端未读状态     | 创建绑定真实 QQ 邮箱 `INBOX` 的「常事」并触发试跑，随后由本人于 QQ 邮箱客户端独立核查原未读邮件 | 协议层仅执行 `EXAMINE` + `BODY.PEEK`（不发 `SELECT`/`STORE`/SMTP），常事结合真实模型产出私人 Markdown 草稿；本人独立确认远端目标邮件仍保持未读状态                                                |
| 账号级全局暂停与恢复不补跑   | 在 `/activity` 开启全局暂停后触发邮箱常事试跑与草稿下载，再点恢复并观察恢复后窗口               | 暂停期试跑拦截为 `blocked (background_paused)`、模型调用增量 `0`、`imap` 复核时间戳未变化、草稿下载返回 `503`；恢复后不补跑暂停期槽位（增量 `0`）                                                 |
| 断开撤权与零敏感披露         | 经二次确认断开个人邮箱连接后，重试常事试跑、下载历史草稿并刷新 `/activity`                      | 断开返回 `200`，数据库状态落为 `revoked` 且密文字段清空；历史草稿下载返回 `404` 阻断披露；断开后试跑拦截为 `blocked (authority_changed)`、模型调用增量 `0`；`/activity` 个人邮箱边界回归 `未连接` |
| Along 原生三步引导与交互验收 | 在 `aad6db13` 上于 Edge 实测 `/connectors` 双列目录、`+` 触发三步契约弹窗、动画与选择器         | 三步切换无纵向拉伸，高级参数手风琴与 LumenUI `<Select>` 正常，切换服务商/关窗/`pagehide` 立即清空内存与输入框中的密码                                                                             |

## 受控 IMAP 测试桩与自动化门禁取证

- **受控 TLS IMAP 测试桩 + 真实 PostgreSQL 16 集成回归**（`apps/api/test/integration/email-connector.test.ts` 与 `apps/api/test/email-imap-client.test.ts`）：
  - 覆盖只读命令白名单（`EXAMINE` + `BODY.PEEK`，无写/改标/发信命令）、IMAPS/强制 STARTTLS 拒绝明文降级、STARTTLS 清空明文解析缓冲、零长度 literal `{0}\r\n` 与非法 `* SEARCH` UID 报错、解析期累计字节上限与严格 `INTERNALDATE` 窗口/单连接多文件夹共享封数预算。
  - 覆盖 DNS 解析途中与 `BODY.PEEK` 前并发触发暂停或收窄范围（暂停后新建 IMAP 连接数 `0`、正文读取 `0`，同期未暂停健康账号正对照正常读取）、上游改密/撤目录/`UIDVALIDITY` 缺失阻断交付与草稿披露、反 SSRF 私网/回环/元数据拦截、显式 `keep`/`replace` 凭据代次轮换与换主机阻断、跨账号与失效会话拒绝，以及邮件正文提示注入隔离。
  - `0070_email_connector.sql` 升级收敛与漂移检测经 `local-116-convergence.test.ts` 验证通过。
- **Web 与 CI 门禁**：`apps/web/test/email-connector.test.ts` 全部通过；主实现 [PR #299 CI 49252844624](https://github.com/BqLee-AI/Along-agent/actions/runs/49252844624) 与体验收口 [PR #306 CI 49307847220](https://github.com/BqLee-AI/Along-agent/actions/runs/49307847220) 的 `plan`、`checks`、`database`、`history`、`runtime`、`integration` 均全绿。

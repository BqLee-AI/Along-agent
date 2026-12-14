Issue: #295

# 标准只读 IMAP 个人邮箱连接器与常事/行迹接入

## Why

「行迹与边界」（#287）与「常事」（#288）已建立后台审计、账号级暂停与固定节律托管能力，但个人高频信息源——个人邮箱（账单、日程邀约、审批通知与重要往来邮件）——尚未接入。需要一个默认安全、严格只读、不卡第三方 OAuth 审核即可在真实邮箱闭环的个人邮箱连接器。

Spec：`docs/design/02-modular-monolith-and-split-triggers.md` §1–2、`docs/design/07-task-events-ledger.md` §1–4、`docs/design/08-scheduler-and-delivery.md` §1–3、§6–7、`docs/design/20-goal-scoped-delegation.md` §1–2、§4、§8–9、`docs/design/22-model-provider-settings.md` §2。

## What Changes

- 在 `/connectors` 提供标准只读 IMAP 个人邮箱连接器，支持配置邮箱地址、IMAP 主机、端口、TLS 模式与授权码/应用专用密码（覆盖 QQ、163、Gmail 应用专用密码及支持标准密码/授权码认证的企业 IMAP，并按 RFC 3501 拒绝 `LOGINDISABLED`），提供连接探测与文件夹列表读取；内部保持 provider 无关的只读边界以便后续扩展 OAuth（如已禁用基本认证的 Outlook.com / Microsoft 365）。
- 严格只读不写（`EXAMINE` 与 `BODY.PEEK` 语义），禁止发信、建改远端草稿、修改已读或星标状态及移动/删除邮件；凭据加密持久化且绝不明文回传，更新遵循显式保留/替换语义，出站主机受既有反 SSRF 与 TLS 策略约束。
- 要求本人显式确认允许读取的文件夹范围与有界时间窗口/读取上限，支持随时收窄或断开撤权；超时、认证失效、TLS 异常或文件夹不可读如实暴露，不冒充无新邮件或无变化。
- 接入 #287「行迹与边界」与账号级暂停：展示邮箱连接与读取范围并直达管理/撤权入口；时间轴保留必要事实投影而不披露已撤权来源的发件人、主题或正文摘要；暂停期间后台扫描、学习与常事发起零新 IMAP 读取。
- 接入 #288「常事」作为冻结只读来源：允许按固定当地时刻巡检获准文件夹并产出私人 Markdown 草稿，执行与交付前复核连接有效、范围未撤回与账号未暂停，并将邮件正文隔离为不可信外部材料。

## 非目标 / Deferred

不发信（SMTP）、不创建或修改远端草稿、不改变已读/未读/星标、不移动或删除任何邮件；第一版不实现 Gmail / Outlook.com / Microsoft 365 第三方 OAuth（Outlook.com / Microsoft 365 已禁用基本认证，归入后续 OAuth2 扩展，第一版仅预留 provider 无关边界）；不做全量历史邮箱无限期同步或向量 RAG 检索。不改既有鉴权方案，不选定目标市场、LLM 供应商、统一推送平台或计费，也不改变一次性提醒的确认、取消与回执合同；本 change 不启用运行时权限。

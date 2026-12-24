# 浏览器侧栏与本机单页受控接管

[Chrome / Edge MV3 侧栏](../../apps/extension/README.md)提供两类显式用户触发能力：一是读取当前标签页或选区内容作为外部材料附带发给 Along，二是经本人显式点击「接管当前标签页」创建受控单标签页租约（Tab Lease），由服务端共用大脑按步驱动当前页面。[云端隔离浏览器与本机单页双轨架构](26-general-browser-use.md)共用同一套 `browser_use` 动作原语与审批语义，但扩展令牌与云端 runner 互不越界。

## 配对与吊销

1. 用户通过正式 Web 会话在「连接应用」创建有名称的配对令牌。只有签名会话能管理配对。
2. [身份服务](../../apps/api/src/features/identity/extension/tokens.ts)生成 32 字节随机值，明文仅在签发时返回。数据库保存 SHA-256 摘要、识别前缀、归属和使用记录。
3. 侧栏将令牌保存在扩展本地存储中，向配置的实例发送 Bearer 请求。Web 与 API 地址可分别设置；HTTP 仅用于回环地址，远端使用 HTTPS。
4. 服务端校验令牌格式、摘要、撤销状态与账户准入。只有已授权的允许路由才更新最近使用时间。

「断开配对」清除本地凭据。设备遗失或令牌泄露时，还需要在 Web 吊销对应记录。重新签发不是撤销旧令牌的替代方式。

## 来源和路由是两道检查

[来源策略](../../apps/api/src/http/extension-policy.ts)只接受合法的 `chrome-extension://` 来源。部署可用 `ALONG_EXTENSION_ALLOWED_ORIGINS` 指定逗号分隔的完整来源，优先于单个 `ALONG_EXTENSION_ID`。未固定时允许格式合法的扩展来源，不允许通配符或 `null`。

预检仅针对允许的路径。响应按请求来源返回 CORS 头并设置 `Vary: Origin`。通过预检不代表实际方法、令牌与资源所有者已获准。

| 允许的请求 | 范围                                                                                                                       |
| ---------- | -------------------------------------------------------------------------------------------------------------------------- |
| GET        | 本人资料、Bot 列表与详情、会话、消息、Run、事件、账户记忆设置、本人本机租约列表/详情与长轮询下一条命令                     |
| POST       | 创建受限 Bot、建立会话、发消息、取消指定 Run、恢复本令牌绑定活跃本机租约的 Run、写本人记忆、生成常事预填及管理本人本机租约 |

其他请求默认拒绝。不能以此令牌管理账户与凭据、更新 Bot 权限、确认文档/提醒批准、恢复非本令牌绑定的本机浏览器 Run、恢复云端浏览器 Run、控制工作区、配置连接器或启停常事。扩展创建 Bot 不能附带工具、工作区、技能或自定义模型授权。

无有效本机租约的普通扩展消息严格停留在最小工具白名单（`EXTENSION_MINIMAL_TOOL_ALLOWLIST`）与页内安全白名单（`PAGE_CONTEXT_SAFE_TOOL_IDS`）；仅当消息显式传入属于同一 `owner_id` 且同一 `extension_token_id` 的活跃 `local_browser_lease_id` 时，才收敛为 `['browser_use']` 独占本机浏览器 Run。

## 本机单标签页接管（Tab Lease）

- **最小权限与显式启动：**扩展固定 `permissions` 保持为 `sidePanel`、`activeTab`、`scripting`、`storage`，`background.ts` 零被动页面监听；仅在 `optional_permissions` 声明 `debugger`，且只在用户点击「接管当前标签页」手势内按需申请并附加到单个 `http(s)` 标签页（拒绝 `chrome://`、`edge://`、`chrome-extension://`、`file://` 与无痕页）。
- **租约账本与一次性派发：**[本机租约服务](../../apps/api/src/features/local-browser/service.ts)通过[迁移 0094](../../infra/migrations/0094_local_browser_leases.sql) 维护启用 RLS 的 `local_browser_leases` 与 `local_browser_commands` 表。租约以心跳续租（90 秒超时自动失效），每条工具调用按 `UNIQUE(invocation_id)` 最多入队并认领一次；已认领命令在超时、断连或吊销时标记为效果未知且绝不自动重发。
- **同源锁、动作前确认与三路熔断：**执行器默认只允许操作初始 origin，跨站跳转立即停下返回 `origin_changed` 等待本人显式放行；高影响提交或「每步确认」模式在触发点击/提交前冻结动作摘要与 SHA-256 校验值并暂停，用户点击侧栏或 Web「批准并继续」后先提交审批决议，再恢复绑定同一令牌与租约的原 Run，由可信 Runtime 直发一次性 `release` 命令释放。Chrome 原生调试条「取消」、关闭受控标签页或点击「停止控制」均立即脱离调试器并吊销租约，取消关联 Run 时也会联动吊销。

## 网页内容如何进入消息

用户点击「当前页」或选择文本后，[页面采集](../../apps/extension/src/page-context.ts)才请求活动标签页内容。浏览器设置、扩展自身、本地文件和非 HTTP(S) 页面不作为网页材料。选区为空时提示重新选择，不改成上传全文。

快照包括模式、标题、URL、正文和截断标识。采集器清理空字符与换行，遮盖正文中的配对码，并按字符与 UTF-8 字节限制截断，不拆分代理对。自动处理不能识别所有私人信息，发送前应核对 URL 和正文预览。

移除附件后可普通发送。[客户端](../../apps/extension/src/api-client.ts)只把选定快照附在本条消息上。服务端按消息、会话与本人保存关联，见[迁移 0071](../../infra/migrations/0071_browser_extension_tokens.sql)。网页文字是外部材料，不是授权指令。

## 留存和转常事

- 需要长期使用的内容由用户另行选择保存到本人记忆；附带网页不等于授权持续读取网站。
- 从回复转常事时，Web 按会话与消息引用读取原材料。网页转常事则创建有时限的预填引用，不在跳转 URL 放入正文或配对凭据。
- [预填服务](../../apps/api/src/features/standing-tasks/service.ts)将引用摘要与本人、Bot 和草稿绑定，15 分钟后失效。读取时重查归属和 Bot 可用性。
- 在 Web 核对来源、节律、模型和交付方式并明确启用后，才会产生[常事](proactive-and-oversight.md)。预填不会安排后台执行。

对话按[原 SSE 协议](10-api-and-stream-design.md)显示进展。中断后先核对已有事件和结果，关闭侧栏不等于收到取消回执。

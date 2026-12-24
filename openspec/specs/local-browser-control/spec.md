# local-browser-control Specification

## Purpose

TBD - created by archiving change add-local-browser-tab-lease. Update Purpose after archive.

## Requirements

### Requirement: 显式单标签页租约与零全局扩展提权

系统 SHALL 通过显式、短生命周期的单标签页租约（`local_browser_leases`）授权云端 AI 操控本人本机 Chrome/Edge 中正在浏览的单个网页标签页，且 SHALL NOT 通过放宽既有 `extension_token` 全局门禁或向固定 manifest 权限追加后台监听来实现。租约必须绑定唯一 `owner_id`、签发该租约的 `extension_token_id`、目标页面初始 `origin` 与单次关联 `run_id`，具备短心跳有效期（过期自动失效），绝不允许读取、列举或切换到用户的其他标签页，亦不得附着到 `chrome://`、`edge://`、`chrome-extension://`、`file://` 或无痕页面。

#### Scenario: 用户在扩展侧栏显式开启单页接管并绑定当前域名

- **WHEN** 本人在本机 Chrome/Edge 打开合法 `http(s)` 页面，在 Along 侧栏点击「接管当前标签页」并同意浏览器按需弹出的 `debugger` 权限确认
- **THEN** 扩展仅向该单个 `tabId` 附着 CDP 调试会话并向服务端申请 `local_browser_leases` 租约，服务端记录初始 `allowed_origins` 与心跳有效期；未授权的其他标签页及既有 `extension_token` 禁止路由（如带工具创建 Bot、管理账户/凭据、确认普通文档或提醒审批）继续保持拒绝

#### Scenario: 跨站跳转须本人显式放行

- **WHEN** 已获租约的标签页在执行过程中跳转到不在 `allowed_origins` 内的新站点 origin
- **THEN** 扩展立即停止后续动作并向服务端返回 `origin_changed` 与新站点 origin，直到本人在侧栏或 Web 显式点击「允许继续控制此站点」扩展该租约的 `allowed_origins` 后才允许继续；拒绝或超时则结束控制

### Requirement: 服务端一次性命令账本与跨进程唤醒

服务端 SHALL 将发往本机标签页的每次浏览器动作持久化为 `local_browser_commands` 一次性命令账本记录（按 `UNIQUE(invocation_id)` 绑定原工具调用，状态流转为 `pending -> claimed -> completed | failed | cancelled`），并通过 PostgreSQL `LISTEN/NOTIFY`（复用 `signal-hub`）支持 `ROLE=api|worker|all` 多进程部署下的 HTTPS 长轮询派发与即时取消唤醒，不依赖 Redis 或仅驻留单机内存的连接表。同一命令被认领或终结后不得重复派发或二次回写。

#### Scenario: 跨进程长轮询一次性认领并回传观察

- **WHEN** `worker` 进程中的本机浏览器 Run 写入一条 `pending` 命令，同时扩展正通过 `api` 进程挂起 `next-command` 长轮询
- **THEN** `api` 进程经 PostgreSQL `NOTIFY` 即时唤醒并原子将命令流转为 `claimed` 返回给绑定同一 `owner_id` 与 `extension_token_id` 的扩展；扩展执行完成后一次性提交结果，重复提交或跨账户认领被拒绝

#### Scenario: 租约失联、撤销或超时时的未知态保护

- **WHEN** 命令已被扩展认领但在回传结果前发生网络中断、侧栏关闭或租约吊销
- **THEN** 服务端绝不向扩展自动重发该命令，按安全边界标记动作结果未知或中止本轮执行，并将租约标记为失效

### Requirement: 执行前高风险动作拦截、本地脱敏视觉与三路即时熔断

本机标签页 CDP 执行器 SHALL 复用 Phase 1 融合感知（Shadow DOM + 非语义控件）、确定性局部涂黑遮盖与 Set-of-Mark 脱敏截图（绝不读取任何表单输入值、密码、OTP、`document.cookie`、`localStorage` 或 `sessionStorage`，无法证明遮盖安全时回退整页禁图），并在真正触发高影响提交或不可逆动作（如提交、发送、发布、确认、支付、下单、购买、转账、删除、注销、授权控件、`type="submit"`、表单内回车或原生 `confirm`/`prompt` 确认）前停下，返回可读冻结摘要供本人一键「批准并继续」。任何时刻当用户点击浏览器原生调试提示条「取消」、关闭该标签页或点击侧栏/Web「停止控制」按钮时，系统 SHALL 立即脱离调试会话、吊销租约并中止关联 Run。

#### Scenario: 命中高影响提交按钮前停下等待本人一键批准

- **WHEN** 模型指示点击页面上的「提交订单」或「确认删除」等高影响控件
- **THEN** 扩展在派发真实点击前立即拦截并返回包含目标控件可读摘要、当前 URL、动作内容与 SHA-256 冻结摘要的 `pending_action`，Run 挂起等待；仅在本人点击「批准并继续」后由可信 Runtime 校验原摘要并一次性派发该已批准动作，刷新或重连绝不自动派发

#### Scenario: 任一急停入口立即熔断本机控制

- **WHEN** 用户点击 Chrome/Edge 原生「正在调试」横幅上的取消按钮、关闭被接管标签页，或在侧栏/Web 点击「停止控制」
- **THEN** 扩展触发 `chrome.debugger.onDetach` / `tabs.onRemoved` 或主动 `detach`，立即调用服务端吊销租约接口，服务端唤醒等待中的长轮询与工具调用并立即停止后续动作

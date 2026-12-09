## 1. 合同与前置试验

- [x] 独立审查用户流程、动作和网络授权、批准后确定性、人工接手与退出；OpenSpec-only PR 通过适用门禁。
- [x] 在真实 Chromium 和隔离网络中证明动态渲染、跨源重定向、子资源、提交、下载和取消的传输行为，记录不支持的传输及阻断证据。不用模拟替代。

## 2. 正式实现

- [x] 接入 Bot 独立授权、原聊天显式入口、站点扩展、有限预算和状态投影，沿现有 Harness/网关派发，不改旧路径。
- [x] 实现隔离任务、动作/观察、标签、用户接手与显式交回；禁止私网和浏览器直连，隔离 owner、文件、凭据和并行操作。
- [x] 完成新增外部影响的精确批准、可控派发和可核对回执；同一 Run 可取消，未知不重放。完成原回复持久文件交付、访问控制与清理。
- [x] 在实现 PR 将正式设计纳入 `docs/design/`、同步文档中心和 PRD，并让规范引用可归档的正式设计。更新部署与使用指南；接入按影响路径触发的 runner 与正式聊天/批准/产物集成检查。独立审查生产改动，提交实际适用 CI 及兼容证据。

## 3. D/A 证据与归档

- [x] **D1/D5/D8：**适用边界检查和真实生产运行合同；未授权、未获支持、旧 Run、跨 owner/任务访问及停止后无派发；真实浏览器与出口证据覆盖主文档、重定向、脚本子请求、子框架、下载及非允许传输。
- [x] **A2/A3：**真实 PostgreSQL 和可计数 HTTPS 站端：原请求批准前零次、并发恢复仅一个有效 attempt、精确批准后一次；篡改、拒绝、取消、撤权、lease 换手和丢回执不重发；接受失败时不泄露文件。关闭页面后，活跃和批准等待的原 Run 均能从同一存活浏览器继续；终结历史不执行且已交付字节不变。
- [x] **A1 用户路径：**在原聊天以真实模型完成两项无站点专用脚本的任务，一项覆盖动态控件、表单、标签页和真实下载，另一项覆盖人工登录/验证、交回后继续及明确批准的提交。改变一项任务的页面布局或中间结果，核对模型确实重新观察且调整了下一步；以实际目标站、文件和 Run 证据核对。复查旧读取、搜索和固定 CSV 路径。
- [ ] 验收绑定实现版本且适用 CI 全绿后，用独立归档 PR 执行 `openspec archive add-general-browser-use`，使用 `Closes #280`。

验收证据区分真实站点的计数与可控故障注入：

- [原聊天私密接手、批准和文件字节](https://github.com/BqLee-AI/Along-agent/pull/282#issuecomment-7544676034)；[动态布局、跨 Run 文件拒绝与活跃/等待时重开](https://github.com/BqLee-AI/Along-agent/pull/282#issuecomment-7545298845)。
- [两个真实 HTTPS origin 的网络对照](https://github.com/BqLee-AI/Along-agent/pull/282#issuecomment-7545702656)；[真实撤权与可控 lease 换手](https://github.com/BqLee-AI/Along-agent/pull/282#issuecomment-7545783706)。
- [真实站端的篡改、拒绝、批准后取消及并发恢复计数](https://github.com/BqLee-AI/Along-agent/pull/282#issuecomment-7545877083)。
- [历史 Run 不增权，旧读取、搜索和 CSV 兼容证据](https://github.com/BqLee-AI/Along-agent/pull/282#issuecomment-7545815241)。DeepSeek Search/Fetch 验证协议与 Run 行为，不包含线上供应商可用性或计费。

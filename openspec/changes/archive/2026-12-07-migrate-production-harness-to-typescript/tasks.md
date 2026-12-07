## 1. 生产基线

- [x] 固定通过宿主验收的混合镜像。源标签 `baseline/ts-host-4d6b219` 指向 `4d6b21912a1137a6472408ae8358bef1d219de42`，对应 `linux/amd64`、schema `0056`。镜像为 `ghcr.io/bqlee-ai/along-agent-runtime@sha256:e1369cd39219572e405a791f8ba40abaae7b996e2138bbf0a02766ee3374c1d1`。[独立 Runner](https://github.com/BqLee-AI/Along-agent/actions/runs/47674498570) 使用有包读取权限的凭据按 digest 拉取，验证源码标记、Bun 启动及原 Harness 可执行文件。
- [x] 对照公开 Run/SSE、积累用量、真实调用回执与历史快照，完成阶段验收映射。

## 2. 执行切片

- [x] 接通 Bun 单循环，保留增量持久接受、预算与单工具决策、调用归属及取消围栏。
- [x] 迁入上下文、完整 provider 请求计量、确定性观察投影、首步只读路由及授权撤销。
- [x] 迁入批准和暂停恢复，覆盖待消费模型结果、原授权效果与真实新读取。
- [x] 迁入空闲、活动及自动 compact 的摘要与后继预演，保留一次发布和真实用量。
- [x] 对照 DeepSeek 多轮研究、既有工具与结果通知，检查同 Run 来源、失败和未知回执。

## 3. 切换与退役

- [x] 在同一隔离 PostgreSQL 分别验证两个方向的批准、暂停、compact、撤权和回执幂等；演练启动失败和提交后回退。
- [x] 通过真实模型与获准资料副本验收，记录受控模型测试覆盖范围。
- [x] 用 Bun 生产核心接替开发、镜像、安装和 CI。保留 D7–D9，迁移持久格式、公开合同和模型消费者的相关原生测试。
- [x] 移除仓颉宿主与 Harness 剩余产物、私有进程协议与构建工具，更新发布和安装文档。

## 验证记录

- 执行提交 `785d39438d` 在隔离 PostgreSQL 上分两个起始方向交替运行。仓颉与 TypeScript 分别恢复对方的待批准和暂停快照，保持原提案一次消费、resume 重放和已完成 compact 回执可读。TLS 配置错误导致新实例退出后，已恢复上一实例，随后启动修正实例接续原 Run。
- 独立 Bun 镜像 `sha256:78f6ecc51f17efa62bff01ec2ef79b8f2094b7ab8ef17fa5eff4db60cdcf7086` 与混合基线在隔离库双向切换，两边都接续了另一核心发布后的 compact 后继，保留原回执且未重放已接受的模型响应。
- 撤销暂停 Run 绑定的模型供应商后，两个方向切换均返回 `409`，保持暂停状态，且没有向供应商发送新请求。
- Linux 运行时门槛使用独立 Bun 镜像 `sha256:7232e5243a0d654153fe89259e9b5fae0ccf0e6bd6989e52d80ef218084caefe` 通过 Compose 和产品 smoke。D8 当轮严格报告通过，合同测试 461 通过、1 跳过。
- 受控测试覆盖研究同 Run 来源校验、成功与未知回执、批准后继续、累计预算、停止和 compact 后继测量。
- 隔离安装演练在同一个 PostgreSQL 上升级为独立 Bun 镜像，再回退混合基线。两个版本均观察到 `/readyz` 200 和未登录 Web `/api/v1/me` 401。
- [#263 验证记录](https://github.com/BqLee-AI/Along-agent/pull/263)记录真实 DeepSeek 研究的成功 Run、匹配用量和重开历史。获准资料副本实测一次 `not_found` 后调整选择，读取新资料并引用接受回执。登录态浏览器显示资料中的独有校验码，数据库保留两次操作的实际结果。
- 独立镜像 `ghcr.io/bqlee-ai/along-agent-runtime@sha256:96fefbf146c0b405f1eb979a9fc73bd4cbbfee05312f1701cc873c78ff764ea5` 来自 `6603cc87ab7da14c6df70586fee4d677ba5e9437`。[独立 Runner](https://github.com/BqLee-AI/Along-agent/actions/runs/47755883499) 按 digest 拉取并验证源码标记、Bun 进程、启动探针及干净退出。
- 仓颉构建与进程适配器退役。CI 的 `checks`、`database` 和 `integration` 通过，生产镜像合同 324 项、D8 当轮报告及 Bun 宿主冒烟通过。[退役 PR](https://github.com/BqLee-AI/Along-agent/pull/264) · [CI](https://github.com/BqLee-AI/Along-agent/actions/runs/47760291862)
- 真实 DeepSeek 多轮研究保留查证来源和用量。结果通知覆盖持久化投影和未知效果重放门槛。[研究验证](https://github.com/BqLee-AI/Along-agent/pull/257)
- 原安装从 `0041` 升级到 `0057`。原账户能读取原链接中的历史消息。普通 Bot 运行真实模型，HTTP/SSE 回传预期回复，Run 持久终结，刷新后仍能读到回复。[兼容实现](https://github.com/BqLee-AI/Along-agent/pull/269)

# 技术栈与仓库结构

## 1. 运行形态

服务端是 TypeScript 模块化单体。Bun 直接运行 HTTP/SSE、Worker 和 Harness。PostgreSQL 16 记录身份、执行权、任务、批准和回执。执行循环与可信会话同进程，不用消息中间件代替数据库事务；选择原因见 [ADR 0011](../adr/0011-inprocess-typescript-runtime.md)。

[启动入口](../../apps/api/src/main.ts)调用[应用装配](../../apps/api/src/bootstrap/application.ts)。`api` 开放 HTTP，`worker` 驱动调度、跟进和账户后台工作，`all` 在同一进程启用两者。关闭时停止接入和后台工作，释放驱动、信号与连接池。运行状态的最终裁决在数据库，不靠进程存活推断。

## 2. Monorepo 布局

| 入口                                                          | 职责                                                               | 何时查看                        |
| ------------------------------------------------------------- | ------------------------------------------------------------------ | ------------------------------- |
| [apps/api](../../apps/api/README.md)                          | Elysia 组装请求；`features/` 持有业务规则，`agent/` 编排跨功能执行 | 权限、事务、工具、后台任务      |
| [apps/web](../../apps/web/README.md)                          | Next.js App Router、React 19、Lumen UI、Tailwind v4                | 工作台、同源 API 代理、用户交互 |
| [apps/extension](../../apps/extension/README.md)              | Chrome MV3 侧边栏                                                  | 配对、标签页上下文与常事预填    |
| [apps/browser-runner](../../apps/browser-runner/README.md)    | 无网络 Chromium 与独立受控出口                                     | 公网页面、下载、交互与沙箱      |
| [contracts](../../packages/contracts/README.md)               | Zod 数据结构与错误契约                                             | 跨入口输入输出                  |
| [stream-protocol](../../packages/stream-protocol/README.md)   | SSE 事件与投影                                                     | 流式解析、补读与版本            |
| [time-core](../../packages/time-core/README.md)               | 纯时间归一                                                         | 墙上时间、相对时长和歧义        |
| [office-materials](../../packages/office-materials/README.md) | 资料解析与报告生成                                                 | 纪要、任务表与导出              |

[基础设施](../../infra/)持有镜像、Compose 和迁移。[根脚本](../../package.json)编排工作区；[本机生命周期](../../scripts/local/)管理安装与升级，不属于业务路由。

## 3. 依赖方向

- HTTP 适配器通过显式依赖调用领域用例；只有装配层选择实际连接、服务和驱动。跨功能调用走公共接口与窄投影，见[所有权表](02-modular-monolith-and-split-triggers.md)。
- Web 的 JSON 调用消费 Eden 推导的 API 客户端类型，不能加载 API 运行时代码。事件流独立消费版本化协议，不能把私有快照直出给客户端。
- Bun 条件导出让单测直接读取四个共享包源码。类型与默认导出使用编译产物。开发启动先构建包，API 构建依赖共享包，完整构建再编译应用。避免跨 job 借用旧声明。
- 调度策略与通知策略分别位于 [tasks/scheduler](../../apps/api/src/features/tasks/scheduler/policy.ts) 与 [notifications](../../apps/api/src/features/notifications/policy.ts)，受 [D1](13-p0-bootstrap-and-ci-rules.md) 纯度约束。

## 4. 六项架构原则

1. **执行核心可替换**：模型传输和工具实现与循环分开，供应商变更不能改写执行资格。
2. **恢复有边界**：检查点用于补读或有资格的接续；续跑需重新取得执行权，不能重复未知外部效果。
3. **可自托管**：一个服务镜像按角色运行，Compose 组合数据库和可选沙箱。
4. **版本不可变**：运行引用冻结版本与输入，不能让后续设置修改已接受的事实。
5. **事件是投影**：界面按 SSE 事件显示进展，不从展示结果反写执行状态。
6. **失败可识别**：规则缺失或依赖未就绪时返回类型化错误，不用替代数据假装可用。

## 5. 环境与构建

Bun 1.4.2 workspaces 使用单一 `bun.lock`。开发环境默认 Web 3100、API 3000；`APP_ORIGIN` 必须匹配浏览器实际来源，`API_BASE` 供 Web 服务端使用。时间资源版本与部署配置匹配后才能就绪。安装配置与开发进程变量分离，见[快速开始](../../README.md)和[本机指南](../guides/local-lifecycle.md)。

## 6. Web 职责边界

Next.js 页面负责加载与导航，交互状态由对应功能持有。聊天负责发送、跟踪原 Run、接收 SSE 和显式继续；工作区显示任务、批准和资料。滚动、主题和动效不改变请求资格。恢复页面只读取原记录，网络断开不能充当取消回执。

校样提交使用冻结内容，不能从渲染后的差异重新生成。批准、执行和写后回读分别显示；未知状态不提供盲重做。认证过期后回到安全的站内路径，仅重读页面，不重放写请求。403 保留权限或来源错误，503 只按明确的领域错误解释。

Web 从 npm 安装 `@lorelum/lumen-ui@1.1.0`（MIT），由根锁文件固定分发包。组件与主题接入见 [Web 指南](../../apps/web/README.md#组件库与主题)，上游来源与许可见[第三方声明](../../THIRD_PARTY_NOTICES.md)。

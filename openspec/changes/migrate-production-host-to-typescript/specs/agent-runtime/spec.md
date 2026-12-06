## REMOVED Requirements

### Requirement: 仓颉生产宿主拥有入口与运行编排

**Reason**: 生产入口与运行编排迁入 Bun。

**Migration**: 发布固定的 TS 宿主制品并继续使用正式仓颉 Harness，由新宿主条款接替真实入口验收。

## ADDED Requirements

### Requirement: TypeScript 生产宿主拥有入口与运行编排

生产部署 SHALL 由 Bun 内的 TypeScript 宿主接收 HTTP/SSE、编排 Run 生命周期并驱动 Worker。宿主 SHALL 以 PostgreSQL 已提交事实决定公开事件和副作用。正式仓颉 Harness SHALL 继续负责模型循环与下一步选择。见 design/08 §2–9、design/09 §1–8、design/10 §1–6。

#### Scenario: 聊天提醒经真实入口完成

- **WHEN** 用户通过生产 HTTP/SSE 入口请求一个具备执行资格的到点提醒
- **THEN** TypeScript 宿主接收请求并编排 Run，Worker 推进到点投递，最终状态由独立回执支撑

#### Scenario: SSE 断开后的行为与补读

- **WHEN** 用户断开流连接后使用既有游标重新连接
- **THEN** 请求绑定 Run 按原合同取消，服务端所有权 Run 继续，并按公开游标返回可披露事件

#### Scenario: 生产角色与后台效果

- **WHEN** 生产制品分别以 `api`、`worker` 和 `all` 运行，或在处理后台任务后重启
- **THEN** `api` 只监听，`worker` 只执行后台工作，`all` 同时提供两者，已提交或不确定的外部效果不重复发送

#### Scenario: 同库切换与回退

- **WHEN** 已演练的同 schema 安装在两种宿主制品间交接
- **THEN** 旧写者退出后才启动目标写者，安装身份、公开历史和已接受回执保持一致，支持的批准等待、显式暂停与 compact 后继可以由接任宿主继续

# Along-agent

Along-agent 是自托管的个人 AI 助理。你可以在 Web 工作台或 Chrome 侧边栏里发起对话，让助理安排提醒、整理获准的资料，或通过隔离浏览器查阅网页。

试试「10 分钟后提醒我检查构建结果」。明确的本人委托可以直接执行，时间有歧义时先澄清。回到「提醒」或「行迹」核对结果：**创建、排期、触发和生成通知是四件不同的事**。

[本机使用指南](docs/guides/local-lifecycle.md) · [文档中心](docs/README.md) · [参与贡献](CONTRIBUTING.md) · [安全报告](SECURITY.md) · [第三方许可](THIRD_PARTY_NOTICES.md)

## 可以做什么

- **对话**：通过 SSE 查看进展，按会话查阅消息和运行记录；配置个人 Bot、文本技能、本人记忆和模型服务。Bot 可指定模型，也可继承账户默认模型。
- **提醒与后台事项**：查看今日安排、创建或取消提醒；管理常事、主动事项与后台暂停，在行迹里核对操作。订阅每日新闻简报，绑定微信后可按配置投递。
- **资料与连接**：在登记的工作区检索、校样和回读文件；处理纪要与任务表。按需连接飞书、腾讯文档空间或只读 IMAP 邮箱。授权一种来源不会自动开放其他资料。
- **网页**：在侧边栏附上当前页面或选区；按授权搜索公开资料、读取网页、下载任务表或进行浏览器操作。服务端浏览器与本机标签页分离，见[隔离部署](docs/guides/browser-runner.md)。
- **账户**：首次建号创建管理员，其他用户受邀加入。各账户独立管理模型、资料授权和历史。对外开放注册与恢复前请核对[部署条件](docs/design/21-invited-account-access.md)。

## 快速开始

安装 Git 和 **Bun 1.4.2**，在终端执行：

```sh
git clone https://github.com/BqLee-AI/Along-agent.git
cd Along-agent
bun install --frozen-lockfile
```

### A. Windows 本机安装

准备 Docker Desktop（Linux x64 引擎）和 Docker Compose 2.24.4+。首次构建需要联网。**只有没有旧安装需要保留时才使用 `--new`**：

```powershell
bun --no-env-file run local:init --new
bun --no-env-file run local:start
```

1. 打开命令输出的 Web 地址（默认端口 3100），不要混用 `localhost` 和 `127.0.0.1`。选择「首次建号」，创建管理员并登录。
2. 到「设置 → 模型服务」添加接入，配置默认模型，或在 Bot 设置里指定模型。登录成功不等于模型调用成功。
3. 发送上面的提醒，再到任务页核对。处理本机文件前，请先按[使用指南](docs/guides/local-lifecycle.md)登记工作区。

私有配置默认在 `%LOCALAPPDATA%\Along-agent\local.json`，不读仓库 `.env`。已有安装先备份，再按指南接管；启停、账户维护与升级使用同一份配置。使用 `bun --no-env-file run local:stop` 停止，显式运行 `bun --no-env-file run local:upgrade` 升级，启动不代替迁移。

### B. 开发进程

准备 PostgreSQL 16、`psql` 和 Bash。按[变量示例](.env.example)设置进程环境：显式指定空的独立开发库 `DATABASE_URL`、`TZDB_VERSION=fixture-v1`、开发认证密钥、Web 来源 `APP_ORIGIN` 与服务端 `API_BASE`。保存模型凭据还需要独立的加密密钥。不要把真实值提交到仓库。

```sh
bash scripts/db/apply.sh
bun run dev
```

确认迁移成功后再启动。`dev` 构建共享包并启动 API（3000，`ROLE=all`）和 Web（3100）。访问与 `APP_ORIGIN` 一致的地址；时间资源缺失或版本不匹配时 `/readyz` 返回 `503 TZDB_UNAVAILABLE`。扩展配对与浏览器服务需要单独配置。

### 可选：BYOK 订阅

`BILLING_ENABLED=false`（默认）使用自托管无限套餐，沿用部署的搜索预算和运行并发设置。启用时为 API 和 worker 同时设置 `BILLING_ENABLED=true`，并为 API 配置：

- `APP_ORIGIN`：用户访问 Web 的完整来源，用于写入来源校验和结账返回。
- `STRIPE_SECRET_KEY`、`STRIPE_WEBHOOK_SECRET`：Stripe 服务端密钥和该回调端点的签名密钥，通过部署的秘密管理设施注入。
- `STRIPE_PRICE_ID_PRO_MONTHLY`、`STRIPE_PRICE_ID_PRO_YEARLY`：Pro 月付和年付的订阅价格 ID。

在 Stripe 配置客户门户，将结账完成、订阅创建／更新／删除和付款失败事件发送至 `POST /api/v1/webhooks/billing/stripe`。反向代理须保留原始请求体和 `Stripe-Signature`。套餐降级不删除已有资料。`GET /api/v1/me/entitlements` 查看生效额度及用量，浏览器会话按 UTC 月、搜索按 UTC 日计数。`GET /api/v1/me/usage-summary` 只用于了解自带模型的调用情况，模型用量、估算值和搜索预算都不是账单。

## 数据和执行边界

```mermaid
flowchart LR
  W[Web 工作台] -->|同源代理| A[Bun API 与进程内 Harness]
  X[Chrome 侧边栏] -->|配对令牌| A
  A --> P[(PostgreSQL 16)]
  K[Worker] <--> P
  A -->|获准工具| M[工作区和连接器]
  A -->|Unix socket| R[无网络 Chromium]
  R -->|Unix socket| E[受控公网出口]
```

1. 提醒批准核对本人、有效期和冻结内容；消费批准与创建或取消在同一事务中提交。
2. 时间由 `time-core` 归一，以可信锚点计算相对时间；展示层不重新解释时间。
3. 任务事件只追加，数据库约束阻止重复触发记录。
4. 取消请求优先；没有排期或撤销回执，不宣称相应操作已经完成。
5. 展示冻结内容和已记录的步骤。运行结束不等于外部效果成功，未知结果先核对，不盲目重试。

## 从哪里读代码

```text
apps/
  api/             HTTP、SSE、Agent、业务功能与 Worker
  web/             Next.js 工作台
  extension/       Chrome MV3 侧边栏
  browser-runner/  Chromium 沙箱与独立出口
packages/
  contracts/       共享数据契约
  stream-protocol/ SSE 事件协议
  time-core/       确定性时间归一
  office-materials/ 纪要与任务表处理
infra/             compose、docker、migrations
scripts/           本机生命周期、数据库、测试与 CI
openspec/          行为规范与变更提案
docs/              使用指南、设计、API、数据与决策
```

从 [API](apps/api/README.md)、[Web](apps/web/README.md)、[扩展](apps/extension/README.md)或[浏览器](apps/browser-runner/README.md)进入；跨模块协作先读[架构边界](docs/design/02-modular-monolith-and-split-triggers.md)。

## 验证速查

| 目标                       | 根目录命令                                                                     |
| -------------------------- | ------------------------------------------------------------------------------ |
| 构建共享包、API 或全部应用 | `bun run build:packages`、`bun run build:api`、`bun run build`                 |
| 静态检查                   | `bun run lint`、`bun run typecheck`、`bun run depcruise`                       |
| 格式修复与检查             | `bun run format`、`bun run format:check`                                       |
| 单元与统一门禁             | `bun run test:unit`、`bun run verify`                                          |
| 真实契约与数据库           | `bun run test:contracts`、`bun run test:integration`、`bun run test:scheduler` |
| Web 端到端                 | `bun run test:e2e`                                                             |
| 行为规范                   | `bunx --bun --no-install openspec validate --all --strict`                     |

环境前提、证据和提交规范见[贡献指南](CONTRIBUTING.md)。进度与建议请查 [Issues](https://github.com/BqLee-AI/Along-agent/issues)，待决边界见[产品清单](docs/prd/04-acceptance-open-questions.md)。

## 许可

项目采用 [Apache-2.0](LICENSE)，归属见 [NOTICE](NOTICE)。Web 使用来自 npm 的 `@lorelum/lumen-ui@1.1.0`（MIT）。再分发时请保留[第三方声明](THIRD_PARTY_NOTICES.md)中的适用许可与版权信息。

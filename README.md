# Along-agent

Along-agent 是自托管的个人 AI 助理。你可以在 Web 工作台里发起对话，让助理安排提醒、整理获准的资料，或通过隔离浏览器查阅网页。

试试「10 分钟后提醒我检查构建结果」。明确的本人委托可以直接执行，时间有歧义时先澄清。回到「提醒」或「行迹」核对结果：**创建、排期、触发和生成通知是四件不同的事**。

[本机使用指南](docs/guides/local-lifecycle.md) · [文档中心](docs/README.md) · [参与贡献](CONTRIBUTING.md) · [安全报告](SECURITY.md) · [第三方许可](THIRD_PARTY_NOTICES.md)

## 可以做什么

- **对话**：通过 SSE 查看进展，按会话查阅消息和运行记录；配置个人 Bot、文本技能、本人记忆和模型服务。Bot 可指定模型，也可继承账户默认模型。
- **提醒与后台事项**：查看今日安排、创建或取消提醒；管理常事、主动事项与后台暂停，在行迹里核对操作。订阅每日新闻简报，绑定微信后可按配置投递。
- **资料与连接**：在登记的工作区检索、校样和回读文件；处理纪要与任务表。按需连接飞书、腾讯文档空间或只读 IMAP 邮箱。授权一种来源不会自动开放其他资料。
- **网页**：按授权搜索公开资料、读取网页、下载任务表或通过云端隔离浏览器进行操作，见[隔离部署](docs/guides/browser-runner.md)。
- **账户**：首次建号创建管理员，其他用户受邀加入。各账户独立管理模型、资料授权和历史。对外开放注册与恢复前请核对[部署条件](docs/design/21-invited-account-access.md)。

## 快速开始

### 一键部署

准备 Git、Docker（Linux x64 容器，支持 Chromium 用户命名空间沙箱）和 Compose 2.35+。首次构建需要联网。**已有其他部署或需要保留历史时，先读[维护边界](docs/guides/local-lifecycle.md)，不要用新项目代替原安装。**

```sh
git clone https://github.com/BqLee-AI/Along-agent.git
cd Along-agent
docker compose up -d --build --wait
```

默认一起启动生产 Web、API 和 Worker、PostgreSQL 16、SeaweedFS 对象存储、SearXNG 搜索、隔离浏览器与公网出口、代码沙箱。不需要宿主 Bun、手填数据库密码、复制环境文件或额外开启 profile。

1. 打开 [http://localhost:3100](http://localhost:3100)，选择「首次建号」创建管理员。使用同一地址登录，别混用 `127.0.0.1`。
2. 到「设置 → 模型服务」添加自己的模型接入并设为默认。服务启动不会自动调用模型或授权工具。
3. 在工作区上传资料或试试上面的提醒。文件直传另用本机 `8333` 端口；数据库、API、搜索与执行器不发布宿主端口。

日常停止用 `docker compose down`（不加 `-v`），同版本再次启动用 `docker compose up -d --wait`。启动只初始化新库或核验原库，不执行跨版本升级。

### 开发进程

开发环境另需 Git、Bun 1.5.0；在源码根目录先执行 `bun install --frozen-lockfile`。

准备 PostgreSQL 16、`psql` 和 Bash。按[变量示例](.env.example)设置进程环境：显式指定空的独立开发库 `DATABASE_URL`、`TZDB_VERSION=fixture-v1`、开发认证密钥、Web 来源 `APP_ORIGIN` 与服务端 `API_BASE`。保存模型凭据还需要独立的加密密钥。不要把真实值提交到仓库。

```sh
bash scripts/db/apply.sh
bun run dev
```

确认迁移成功后再启动。`dev` 启动 API（3000，`ROLE=all`）和 Web（3100），共享包直接使用源码。访问与 `APP_ORIGIN` 一致的地址；时间资源缺失或版本不匹配时 `/readyz` 返回 `503 TZDB_UNAVAILABLE`。开发进程需单独配置浏览器服务。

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
  browser-runner/  Chromium 沙箱与独立出口
packages/
  contracts/       共享数据契约
  stream-protocol/ SSE 事件协议
  time-core/       确定性时间归一
  office-materials/ 纪要与任务表处理
infra/             compose、docker、migrations
compose.yaml       正式本机部署
scripts/           数据库、测试与 CI
openspec/          行为规范与变更提案
docs/              使用指南、设计、API、数据与决策
```

从 [API](apps/api/README.md)、[Web](apps/web/README.md)或[浏览器](apps/browser-runner/README.md)进入；跨模块协作先读[架构边界](docs/design/02-modular-monolith-and-split-triggers.md)。

## 验证速查

| 目标                           | 根目录命令                                                                     |
| ------------------------------ | ------------------------------------------------------------------------------ |
| 构建需打包的应用（Web 与扩展） | `bun run build`                                                                |
| 静态检查                       | `bun run lint`、`bun run typecheck`、`bun run depcruise`                       |
| 格式修复与检查                 | `bun run format`、`bun run format:check`                                       |
| 单元与统一门禁                 | `bun run test:unit`、`bun run verify`                                          |
| 真实契约与数据库               | `bun run test:contracts`、`bun run test:integration`、`bun run test:scheduler` |
| Web 端到端                     | `bun run test:e2e`                                                             |
| 行为规范                       | `bunx --bun --no-install openspec validate --all --strict`                     |

环境前提、证据和提交规范见[贡献指南](CONTRIBUTING.md)。进度与建议请查 [Issues](https://github.com/BqLee-AI/Along-agent/issues)，待决边界见[产品清单](docs/prd/04-acceptance-open-questions.md)。

## 许可

项目采用 [Apache-2.0](LICENSE)，归属见 [NOTICE](NOTICE)。Web 使用来自 npm 的 `@lorelum/lumen-ui@1.1.0`（MIT）。再分发时请保留[第三方声明](THIRD_PARTY_NOTICES.md)中的适用许可与版权信息。

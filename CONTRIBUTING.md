# 贡献指南

先看[快速开始](README.md)、[文档中心](docs/README.md)和[社区行为准则](CODE_OF_CONDUCT.md)。漏洞请按[安全政策](SECURITY.md)私下报告，不开公开 Issue。

## 1. 环境与命令

使用 Git、Bun **1.5.0** 和单一 `bun.lock`。根目录执行 `bun install --frozen-lockfile`，不要在 CI 改锁。Node.js 22+ 可调用 `scripts/verify.mjs`，不替代 Bun。格式与静态规则使用仓库锁定的 Oxfmt、Oxlint。

| 用途               | 从仓库根目录执行                                                               |
| ------------------ | ------------------------------------------------------------------------------ |
| 启动与构建         | `bun run dev`、`bun run build`                                                 |
| 静态检查           | `bun run lint`、`bun run typecheck`、`bun run depcruise`                       |
| 格式化与阻塞检查   | `bun run format`、`bun run format:check`                                       |
| 单元测试与统一验证 | `bun run test:unit`、`bun run verify`                                          |
| 契约与 PG16        | `bun run test:contracts`、`bun run test:integration`、`bun run test:scheduler` |
| Web 端到端         | `bun run test:e2e`                                                             |
| OpenSpec           | `bunx --bun --no-install openspec validate <name> --strict`                    |

变量名见[占位示例](.env.example)。只使用开发专用库与凭据。`dev` 不执行迁移；缺少匹配时间资源时 `/readyz` 返回 503。依赖构建由[根 scripts](package.json)编排（共享包与 API 直接从源码运行与类型检查，无 `build:api` / `build:packages`）。

## 2. Issue 与变更分级

**不再要求“凡改动必先建空壳 Issue”**：

- **可直接提聚焦 PR**：独立小修、内部重构、测试/工具清理、文档修订等不需要跨 PR 讨论或跟踪的改动，直接基于最新基线开分支提 PR。
- **先建 Issue**：需要独立设计讨论、跨 PR 协同或问题跟踪时，在 [Issues](https://github.com/BqLee-AI/Along-agent/issues/new/choose) 选择对应模板；标题用 `type(area): description`（前缀英文小写，描述可用中文），中文正文，显式传 `--title` 与 `--label`。
- **核心变更**：涉及跨边界可观察行为契约时，先提交独立 OpenSpec-only PR，再按任务实现。迁移、授权和门禁改动即使代码很少也要说明兼容性、回滚和真实验收。流程见 [OpenSpec](openspec/README.md)。

Windows / PowerShell 下使用 `gh issue|pr create|edit` 时，**一律使用 UTF-8 无 BOM `--body-file`**，严禁双引号内联 `--body`；发布后必须回读核验正文无乱码或截断。

## 3. 分支

禁止直推 `main`。从最新基线创建 `<type>/<N>-<slug>`（无关联 Issue 用 `<type>/<slug>`），例如 `fix/7-reminder-cancellation`。仅提规范用 `docs/<N>-spec-<slug>`。叠栈 PR 以直接前序分支为 base，在正文顶部写明合并顺序；涉及迁移或并发合入时先确认远端无竞争迁移，从底到顶逐层确认 CI 绿灯后再推送下一层。

## 4. 提交与标题

提交信息与 PR 标题统一用英文，格式 `type(area): description (#N)`（无 Issue 时可省略 `(#N)`），如 `docs(governance): add repo AGENTS (#16)`。单行不超过 72 字符，一个 PR 只解决一个问题。合并只用 Squash。提交前检查暂存列表与差异，排除凭据、用户资料、本机配置、日志和构建产物。

## 5. PR 正文

使用[PR 模板](.github/PULL_REQUEST_TEMPLATE.md)，中文填写。过程 PR 写 `Refs #N`；只有完成该 Issue 的 PR 写 `Closes #N`，有 change 时须在收口时归档。

正文必须写清**可观察的 Before / After 行为**、**Compatibility & Migration**、**实际运行命令与结果 / 未跑项及原因**、**Reviewer focus** 与 **AI 辅助/评审结论**；不要只贴文件清单或空泛写“tests pass”。核心变更补上 Spec 章节、OpenSpec 路径与验收证据。

行为验收查 [specs](openspec/specs/)，架构与接口边界查 [design](docs/design/)、[API](docs/api/README.md) 和 [schema](docs/schema/README.md)，字段和 DDL 查代码及迁移，决策原因查 [ADR](docs/adr/README.md)。新设计按领域用英文 kebab-case 命名，原地修订有关段落并更新[索引](docs/README.md)，不要追加顶部补丁。只在待决事项或重开条件变化时更新[待决清单](docs/prd/04-acceptance-open-questions.md)。外部蓝图只引用 B00–B06 / AF 代号，不复制原文。

**重构与修复分开验收。** 修复说明原先哪种行为不正确、如何复现和验证；重构说明保留哪些行为、消除了什么复杂度。两者兼有时分别举证。修好缺陷或 CI 通过本身不算简化。

重构前选定一个实际场景，沿完整调用链按同一口径比较前后。只列相关且能核实的证据，例如独立事实来源、同步点、实际请求数，或下一次同类改动要同步修改的位置。区分源码推断与实测，说明为何不能用更简单的方案、剩余机制保护什么，以及如何验证能力和安全边界未退化。业务代码和测试分开看，增长时解释必要性，不设净减行数门槛。小改动用一两句即可。

## 6. 验证门槛

提交前通过对应范围的类型检查和测试。轻量文档核对命令、链接、格式及示例，缺陷附回归测试。完整范围须通过 `bun run verify`、`bun run test:contracts` 与相关数据库门。`verify` 失败即停，跳过不算通过。安全内核、S0 冻结和不可修改范围见 [AGENTS.md](AGENTS.md)，模块级规则见各目录 `AGENTS.md`，D1–D10 与分域规则见 [CI 设计 §3–4](docs/design/13-p0-bootstrap-and-ci-rules.md)。

### 6.1 测试策略与测试先行

- 按行为选择策略。明确的新行为或重要缺陷先写失败用例，确认因目标行为缺失而红，再最小实现转绿并重构。环境或导入错误不算 Red；不得靠删断言、缩小场景或吞错转绿。
- 保持行为的重构可复用充分覆盖，未知能力先做最小真实实验，纯文档用内容与命令核验。已有测试一开始就通过时先检查覆盖，不制造假红。
- 在 Verification 记录保护的行为、实际命令、结果、未跑项及原因。先行测试给 Red 原因和 Green 结果；其他策略写依据。区分模拟、真实消费者、部署与用户路径，不以事后补测或变异冒充先行测试。无需单独提交红色 commit。

### 6.2 测试金字塔与评审

1. 单元测试覆盖策略、解析、校验、权限规则、协议与视图分支；短超时用可注入时钟或截止时间。集成测试只覆盖真正依赖 PG16 的行为（约束、事务竞争、锁序、RLS、MCP、文件与真实 HTTP 边界）；浏览器 E2E 仅聚焦核心旅程。同一条规则只在最贴近边界的那一层测一次，不跨单测、集成和 E2E 重复铺同一套边界矩阵。
2. 用 `bun:test` 文件级隔离，恢复时钟和 mock。先复用同领域现有测试文件与各应用 `test/helpers/` 共享夹具，多组相近样本用 `test.each`；禁止按 PR/期数新建平行巨无霸文件、整块复制建数样板，或在 CR 补测时为单条缺陷重起整套重型初始化（单文件接近或超过 ~800 行先瘦身或按子能力拆分）。不通过导入另一测试文件共享用例，不用文件内并发共享可变状态。
3. 数据库集成用 `createIntegrationDatabase()` 创建独立 schema，应用原迁移，连接与子进程沿用本测试作用域，不回退 public，结束只清理本文件资源。竞争测试在真正拿到写锁后设置屏障，不以调用先后推断提交顺序。
4. 断言可观察结果、语义角色、载荷与回执，不锁死实现或易变提示。迁移高风险覆盖时列出原行为、新测试位置、保留的真实边界及证据；每条受影响的 D 门附变红测试或变异证明。

## 7. AI 辅助与评审声明

在 `AI assistance` 写清工具、参与的代码或文档、人工/审查复核结论与尚待检查的内容；未使用写「无」。AI 产出遵守相同的门禁与隐私要求，不推测接口、字段或未验证的服务能力。

## 8. 审阅与合并

合并前提供绿色 CI 链接、关键输出与必要的变红证据。`checks` 与 `integration` 必须成功，后者核对 plan 选中的 database、runtime、browser、web-e2e 等结果。复用祖先检查须关联输入未变的原成功运行；Web E2E 不复用。

正式契约在 Linux x64 或 WSL 上用 Docker 构建当前树镜像，使用独立 PG16 与临时身份，覆盖进程内和签名 HTTP 消费者（`bun run test:contracts` 直接以非零退出码阻断失败）。完整数据库与 Web 旅程分别用 `bash scripts/ci/database.sh` 和 `bash scripts/ci/web-e2e.sh`。验收记录放 PR、CI 或 Release，不向文档目录提交运行日志。

# AGENTS.md

TypeScript + Next.js（App Router）+ PostgreSQL 16 云端个人助理；Bun 1.5.0 workspaces（单一 `bun.lock`，无 Turbo）；zod 校验；SSE 实时对话。

## 模块路由

改动落在对应目录前，先读该目录的 `AGENTS.md`：

| 范围        | 指南                                                                                   |
| ----------- | -------------------------------------------------------------------------------------- |
| `apps/api/` | [apps/api/AGENTS.md](apps/api/AGENTS.md) — 功能边界、边界校验一次、PG/迁移/锁序规则    |
| `apps/web/` | [apps/web/AGENTS.md](apps/web/AGENTS.md) — App Router、D2 冻结展示、同源 BFF、类型导入 |
| `packages/` | [packages/AGENTS.md](packages/AGENTS.md) — 共享包纯度、`time-core` D1、源码直出        |
| `docs/`     | [docs/AGENTS.md](docs/AGENTS.md) — 文档归属、原地更新与断链检查                        |

## 常用命令

以根 [package.json](package.json) 为准，禁止自创：

- 安装：`bun install --frozen-lockfile`
- 构建：`bun run build`（仅构建 `@along/web`；共享包与 `apps/api` 从源码直接运行和类型检查，无 `build:api` / `build:packages` 与 `dist/` 链）
- 本地启动：`bun run dev`（`apps/api` 3000 `ROLE=all`、`apps/web` 3100；需 `DATABASE_URL`、`TZDB_VERSION`）
- 静态检查：`bun run lint`、`bun run typecheck`、`bun run depcruise`、`bun run format:check`（修复用 `bun run format`）
- 测试：`bun run test:unit`、`bun run test:contracts`、`bun run test:integration`、`bun run test:scheduler`、`bun run test:e2e`
- 统一检查：`bun run verify`；OpenSpec 校验：`bunx --bun --no-install openspec validate <name> --strict`

## 安全内核 5 条（硬规则）

1. **Confirm 单事务**：创建分支验 owner / pending / 有效期 → 比 `presentation_hash` → 建 task → 写 `task_events.created` → 写 outbox → consumed，全回滚，重复回同一 task；取消分支经相同冻结校验后同事务调用 tasks 公共取消用例并 consumed，重复回原目标，仍受撤销回执门约束（[design/06](docs/design/06-approvals-confirmation-gate.md)）。
2. **时间唯一权威**：`time-core.normalize` 纯函数（零依赖，不读时钟 / env / 网络）；wall 入口缺关键年份/时区/时段才问，模糊词挡（“左右/尽快/有空时”）；拟议 elapsed 按可信 UTC 锚纯计算，不伪造规则版本；`/readyz` 类型化不降级（[design/05](docs/design/05-time-core.md)、[design/20](docs/design/20-goal-scoped-delegation.md)）。
3. **账本与唯一性**：`task_events` 只追加，DB 禁 UPDATE/DELETE；`UNIQUE(task_id, fire_at)`；`recreated_from` 唯一。
4. **取消优先与回执门**：取消赢过一切（`cancel_pending` 提交计时）；无 `schedule_receipt` 不标 `scheduled`，无撤销回执不标 `cancelled`。
5. **冻结展示与口径天花板**：展示只读冻结字段，不换算不改写；口径只说已记录步骤，不承诺必达。

S0 冻结：错误码用 design 系（`PRESENTATION_MISMATCH 409`、时间四错 `422`、`BUDGET 429`）；事件词用 design/07 封闭集；表统一 `outbox`；禁止 `outbox_events`、`schedule_confirmed`、`SERVICE_NOT_READY`、`C-XXXX` 及整句文本确认。新授权模型按 [design/20](docs/design/20-goal-scoped-delegation.md)，仅 legacy profile 保留“全部写入必须按钮/只提议”和 wall 缺字段必问。

## 最少原则

- 在保留产品能力、正确性、安全性和可靠性的前提下，优先减少概念、独立状态、执行路径和协调机制，让下一次同类改动更简单。一个事实只设一个权威来源，能派生就不另存。可以质疑已有实现和规范，但要先追溯其保护的行为，按变更流程保留有效约束。
- **优先消除问题的成因，而不是增加处理问题的机制。** 已有的限制也不是不可修改的前提，需要重新证明它存在的必要性。若限制本身造成了问题，先核对它保护的行为和实际风险；能删除或收窄的，优先删改，不在外围叠加特例或补偿。
- 若同步又要新增状态、去重又要新增请求、简化又要新增包装或透传、异常处理又要新增补偿，先停下，比较直接派生、复用现有能力或调整责任边界。小改动需要大段夹具，先复查测试边界。多项成本同时增长且说不清消除了什么，不按简化交付。
- **委派也受同一约束。** 调查先找必要行为和可删机制，不顺手扩大修复范围。实施时明确责任边界、不可破坏的约束和简化目标；子 Agent 报告删减与新增的理由，主 Agent 沿完整调用链核对有无转移成本。无关发现另记，不自动实施。验收见 [贡献指南 §5](CONTRIBUTING.md#5-pr-正文)。

## 门禁与变更边界

- D1–D10 合并门槛与分域 CI 见 [CI 规则 §3–4](docs/design/13-p0-bootstrap-and-ci-rules.md)。
- **变更规模边界**：独立小修、内部重构、测试/工具清理直接提聚焦 PR，无需先建空壳 Issue；涉及跨边界可观察行为变更、新授权/迁移契约时，先走 OpenSpec 变更并按任务实现（流程见 [CONTRIBUTING.md](CONTRIBUTING.md)）。
- 行为变更须补/改对应测试并记录真实验证；明确行为默认测试先行（Red → Green → Refactor），不以删断言、吞错或跳过检查转绿。
- **预防测试冗余**：同一条规则只在最贴近边界的测试层测一次，不跨单测、PG 集成与 E2E 重复铺同一套边界矩阵；先复用现有领域测试文件与共享夹具，禁止按 PR/期数开平行巨无霸文件或整块复制建数样板（细则见 [apps/api/AGENTS.md](apps/api/AGENTS.md) 与 [CONTRIBUTING §6.2](CONTRIBUTING.md#62-测试金字塔与评审)）。

## 不要碰

- `infra/migrations/` 下已合并的迁移文件（错了另起新迁移，不改旧文件）。
- `task_events` 的 UPDATE/DELETE（DB 级只追加红线）。
- 任何 `.env*` 文件和真实 secret / token / DSN。
- S0 冻结别名及无关仓库名称。

## 提交、PR 与安全护栏

- 禁止直推 `main`。提交信息与 PR 标题用英文 `type(area): description (#N)`（无关联 Issue 时可省略 `(#N)`）；PR/Issue 正文用中文并套用 `.github/` 模板；squash 合并；仅收口写 `Closes #N`，其余 `Refs #N`。
- **Windows / PowerShell 下 `gh issue|pr create|edit` 一律使用 UTF-8 无 BOM `--body-file`**，严禁双引号内联 `--body`；发布后必须回读核验正文无乱码或截断。
- 所有 SQL、JSON 与源码须为 **无 BOM UTF-8**（Windows 禁止 `Set-Content -Encoding UTF8`）。
- 叠栈 PR 涉及迁移或并发合入时，先确认远端无竞争迁移再变基，从底到顶逐层确认 CI 绿灯后再推下一层，避免一次性强推整栈放大返工。
- 提交前检查暂存列表与 diff，排除凭据、敏感运行数据、本地产物、日志与临时文件。
- 待决项见 [docs/prd/04-acceptance-open-questions.md](docs/prd/04-acceptance-open-questions.md)，不自行猜测目标市场、LLM 供应商、推送通道或计费。

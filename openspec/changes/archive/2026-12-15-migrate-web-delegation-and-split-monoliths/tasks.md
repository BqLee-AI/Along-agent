## 1. 迁移 Web 全部旧对话入口至统一 `delegation/1`

- [x] 1.1 更新 `apps/web/src/features/conversations/model/task.ts` 的 `taskAdmission(intent)`，使全部 4 类入口（`chat`、`reminder`、`document`、`browser`）统一返回 `{ execution: 'harness', authorization_revision: 'delegation/1' }`；删除 `apps/web/src/features/approvals/model/document-loop.ts` 中无调用方的死代码 `selectedWorkspace`。
- [x] 1.2 更新 `apps/web/src/features/conversations/viewmodel/use-conversation-task.ts` 与 `apps/web/src/features/conversations/view/task-views.tsx`：
  - 提醒快捷入口权限 `reminderAllowed` 改为按 `delegation/1` 能力 `create_reminder` 判定（不沿用 legacy `propose_task`），确保菜单可见性、直接 `?intent=reminder` 进入、发送资格与不可用提示一致；移除因旧 `business` 路径存在的 `skill && intent === 'reminder'` 发送拦截与禁用锁；
  - 扩展普通澄清显式接续入口 `clarificationSourceId`，支持 `delegation/1` 下 `time`/`timezone` 缺口（以及既有 `destination`/`target_selection`）在 `chat`/`reminder`/`document` 入口显式关联前序 Run 并发送 `clarification_of_run_id`，独立新请求保持不自动关联；DST 重提保留完整原文、真实候选 `timezone_id`（作为 `confirmed_timezone`）、`fold_choice` 与 `clarification_of_run_id`；除 DST 重提外不再由前端覆盖个人档案时区，保留发送前 `loadMe` 身份预检；
  - `intent === 'document'` 发送 `workspace_ids: [workspaceId]`（替代旧单数 `workspace_id`），保留显式选择已读取真实登记（不得默选首项），在发送前显式拦截 `intent === 'document'` 与本地文件附件的非法组合（对齐 `SendMessageBodySchema`），展示 `output_directories` 能力；
  - 更新提醒与资料入口帮助文案及文档批准等待点提示，按 D10 准确区分“委托范围内直接执行修改/创建”“范围外新增影响精确预览后一次授权并继续（授权不等于已保存）”与“legacy 文档批准独立审阅并显式继续”；
  - 识别跨版本从 `sessionStorage` 恢复的遗留待确认发送记录（`execution: 'business'`、缺 `authorization_revision: 'delegation/1'` 或含旧单数 `workspace_id`），保留只读历史核对与事实说明，禁止自动重发、同键改写授权范围、静默换键或在核实原结果前引导重复执行；保留 `delegation/1` 待确认记录的原体同键重试。
- [x] 1.3 更新并补充 Web 单元测试（`apps/web/test/conversation-task.test.ts`、`apps/web/test/chat-presentation.test.ts` 及发送/恢复测试）：
  - 覆盖四入口统一 `taskAdmission`、提醒权限四组合矩阵（仅 `create_reminder`、仅 `propose_task`、两者皆有、两者皆无，不扩权）；
  - 覆盖普通 `time`/`timezone` 澄清显式关联 `clarification_of_run_id` 与独立新请求不自动关联、DST 重提完整载荷（原文、候选时区、`fold_choice`、`clarification_of_run_id`），以及后端既有同日延迟 120s / 跨本地午夜 20s / 非唯一来源 / 部分完成接续验证；
  - 覆盖资料入口 `workspace_ids` 提交、文件附件前置拦截、仅有 `output_directories` 时的能力展示、D10 提醒/资料/等待点文案区分，以及跨版本 `sessionStorage` 遗留待重试记录的只读核对拦截与 `delegation/1` 原体同键重试；
  - 确认新版 Web 不会主动发送 `execution: 'business'` 或非委托 `execution: 'harness'` 请求，且不破坏历史 Run 与独立批准详情页读取。

## 2. 拆解后端两份千行巨石（零行为变化）

- [x] 2.1 将 `apps/api/src/agent/run/admit-message.ts`（1,162 行）按职责拆解为 `apps/api/src/agent/run/admission/` 子模块（`request-hash.ts`、`allowlist.ts`、`continuation.ts`）+ 编排主入口 `admit-message.ts`（复用既有 `run/continuation/target.ts` 与 `acceptReminderDate`，保护入站幂等摘要/重放顺序、工具交集与收窄顺序、同事务澄清接续），保持全部既有导出符号、锁序、事务边界、历史只读保护与兼容接纳行为不变。
- [x] 2.2 将 `apps/api/src/agent/tools/invocations/invocations.ts`（1,159 行）按生命周期拆解为 `binding.ts`（底层共享依赖）、`reserve.ts`、`accept.ts`、`execute.ts` + 薄重导出入口 `invocations.ts`（内部子模块不反向导入 `invocations.ts`，保护 `lockToolRunBinding → invocation` 锁序、`reserved → unknown` 一次执行许可与结果入账/当前资格分离），保持全部既有导出符号、调用方兼容、事务与 unknown 效果边界不变。
- [x] 2.3 验证 `depcruise`（0 violations、零循环依赖）与 D1 `scripts/test/boundaries.test.ts` 全绿，核对 `infra/migrations/` 与 `apps/api/src/db/legacy-history.ts` 只读保护语义无回归。

## 3. 验证与归档

- [x] 3.1 在本地与 GitHub Linux CI 完成全量验证：`bun run verify`（含 `lint`、`typecheck`、`depcruise`、D1–D10 声明、全量单测、`openspec validate --all --strict`、`format:check`）以及按 CI 影响范围选中的全部必需作业（`checks`、`database`、`history`、`runtime` 必须实际执行并验证 D8 44/44 正式消费者合同、`integration`）通过，未选中作业符合 CI 跳过规则。
  - 实施 PR #325 已合入 `main`（`695843cf`），经独立深度审查（R4 Approve，P0/P1/P2 均为 0）及 GitHub Linux CI 全绿验证：Run `49592812160`（最终生产代码提交 `51c3eb94`：`checks` 含零 `dist` `verify -- --skip typecheck` / Web 379 / Extension 22 / API 466 / D1 0 violations、`runtime` 300/300 含 D8 44/44 与 `host-chat-smoke.ts` 三阶段验证、`compose-smoke`、`followup-smoke`）及 Run `49594507242`（最终 HEAD `4c3fe474`：`plan` 按规则复用未变 `runtime`/Web、`checks`、`database` 818/818 跨 110 文件含 5 条新增最小权限与撤权接续负例、`integration` 全通过）。
- [x] 3.2 实施 PR 合并后，独立归档 `openspec/changes/migrate-web-delegation-and-split-monoliths`，同步 `docs/api/conversations/conversations_routes.md`、`docs/design/01-tech-stack-and-repo-structure.md`、`docs/design/09-agent-runtime-and-checkpoint.md`、`docs/design/20-goal-scoped-delegation.md`、`docs/prd/04-acceptance-open-questions.md`、`docs/README.md` 与 `docs/plans/architecture-simplification-and-performance-plan.md`（清晰区分 Web 新请求与后端兼容接纳合同）并关闭 Issue #323。

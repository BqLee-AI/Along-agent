## 1. 迁移 Web 全部旧对话入口至统一 `delegation/1`

- [ ] 1.1 更新 `apps/web/src/features/conversations/model/task.ts` 的 `taskAdmission(intent)`，使全部 4 类入口（`chat`、`reminder`、`document`、`browser`）统一返回 `{ execution: 'harness', authorization_revision: 'delegation/1' }`；删除 `apps/web/src/features/approvals/model/document-loop.ts` 中无调用方的死代码 `selectedWorkspace`。
- [ ] 1.2 更新 `apps/web/src/features/conversations/viewmodel/use-conversation-task.ts` 与 `apps/web/src/features/conversations/view/task-views.tsx`：
  - `intent === 'document'` 发送 `workspace_ids: [workspaceId]`（替代旧单数 `workspace_id`），保留显式选择已读取真实登记（不得默选首项），并在发送前显式拦截 `intent === 'document'` 与本地文件附件的非法组合（对齐 `SendMessageBodySchema`）；
  - `confirmed_timezone` 仅在 DST 歧义澄清重提时发送 `proposal.timezone_id`，不再由前端为提醒/资料入口覆盖持久化个人档案时区；保留发送前 `loadMe` 身份预检；
  - 移除因旧 `business` 路径存在的 `skill && intent === 'reminder'` 发送拦截与禁用锁，并更新提醒入口帮助文案如实反映 `delegation/1` 行为（符合 D10）。
- [ ] 1.3 更新并补充 Web 单元测试（`apps/web/test/conversation-task.test.ts`、`apps/web/test/chat-presentation.test.ts` 及发送请求体/拦截断言），覆盖统一 `taskAdmission`、资料入口 `workspace_ids` 与文件附件拦截、DST 澄清时区传递与提醒文案准确性，确认 Web 生产源码不再发出 `execution: 'business'` 或非委托 `execution: 'harness'` 请求，且不破坏历史 Run 与独立批准详情页读取。

## 2. 拆解后端两份千行巨石（零行为变化）

- [ ] 2.1 将 `apps/api/src/agent/run/admit-message.ts`（1,162 行）按职责拆解为 `apps/api/src/agent/run/admission/` 子模块（`request-hash.ts`、`allowlist.ts`、`continuation.ts`）+ 编排主入口 `admit-message.ts`，保持全部既有导出符号、锁序、事务边界、历史只读保护与兼容接纳行为不变。
- [ ] 2.2 将 `apps/api/src/agent/tools/invocations/invocations.ts`（1,159 行）按生命周期拆解为 `binding.ts`、`reserve.ts`、`accept.ts`、`execute.ts` + 薄重导出入口 `invocations.ts`，保持全部既有导出符号、调用方兼容、事务与 unknown 效果边界不变。
- [ ] 2.3 验证 `depcruise`（0 violations、零循环依赖）与 D1 `scripts/test/boundaries.test.ts` 全绿，核对 `infra/migrations/` 与 `apps/api/src/db/legacy-history.ts` 只读保护语义无回归。

## 3. 验证与归档

- [ ] 3.1 在本地与 GitHub Linux CI 完成全量验证：`bun run verify`（含 `lint`、`typecheck`、`depcruise`、D1–D10 声明、全量单测、`openspec validate --all --strict`、`format:check`）以及按 CI 影响范围选中的全部必需作业（`checks`、`database`、`history`、`runtime` 实际执行 D8 正式消费者合同、`integration`）通过，未选中作业符合 CI 跳过规则。
- [ ] 3.2 实施 PR 合并后，独立归档 `openspec/changes/migrate-web-delegation-and-split-monoliths`，同步 `docs/design/`、`docs/prd/`、`docs/README.md` 与 `docs/plans/architecture-simplification-and-performance-plan.md` 状态并关闭 Issue #323。

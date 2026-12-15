# Change: Unify Web delegation admission and split API monoliths

## Why

Following Stage 3 P3-A (#319), the in-process agent runtime is consolidated under `apps/api/src/agent/runtime/`, yet two Stage 3 structural debt items remain:

1. **Legacy Web admission entries**: `apps/web/src/features/conversations/model/task.ts` still dispatches the `reminder` shortcut to legacy `execution: 'business'` and the `document` shortcut to non-delegated `execution: 'harness'` with singular `workspace_id`, while `use-conversation-task.ts` and `task-views.tsx` maintain legacy timezone overrides, a `business`-only skill block, stale legacy help copy, and a dead `selectedWorkspace` helper.
2. **Backend 1,160-LOC monoliths**: `apps/api/src/agent/run/admit-message.ts` (1,162 lines) mixes request hashing, extension/page-context tool narrowing, clarification/continuation resolution, and transactional admission orchestration; `apps/api/src/agent/tools/invocations/invocations.ts` (1,159 lines) mixes binding/audit, durable reservation, result acceptance/denial, and local/readonly/non-transactional execution in one file.

Migrating all Web entries to the unified `delegation/1` contract and decomposing both monoliths into cohesive modules simplifies both ends of the admission-to-invocation pipeline while preserving historical read-only protection (`db/legacy-history.ts`), historical approval/run viewing, backend `business`/`v6/v7`/`v1` SSE compatibility, and D1–D10 contracts. Backend legacy protocol retirement remains deferred to a separate follow-up after v0/D8 legacy cases are explicitly retired.

## What Changes

- **Conversations (`conversations`) — Web delegation admission (#323)**:
  - Unify `taskAdmission(intent)` in `apps/web/src/features/conversations/model/task.ts` so all 4 Web intents (`chat`, `reminder`, `document`, `browser`) admit under `{ execution: 'harness', authorization_revision: 'delegation/1' }`.
  - Update `apps/web/src/features/conversations/viewmodel/use-conversation-task.ts` so `intent === 'document'` sends `workspace_ids: [workspaceId]` (the `delegation/1` workspace array contract), explicitly blocks combining `intent === 'document'` with local file attachments before admission (matching `SendMessageBodySchema`), sends `confirmed_timezone` only when re-submitting a DST fold clarification (`proposal.timezone_id`), and removes the obsolete `business`-only `skill && intent === 'reminder'` restriction.
  - Update `apps/web/src/features/conversations/view/task-views.tsx` reminder help copy to accurately describe `delegation/1` behavior (D10) and remove the obsolete `skill && intent === 'reminder'` active lock; remove dead `selectedWorkspace` from `apps/web/src/features/approvals/model/document-loop.ts`.
  - Preserve explicit registration selection for `document` (never auto-selecting the first registration), historical `business`/non-delegated Run read-only viewing, standalone approval detail pages, and `db/legacy-history.ts` read-only protection.

- **Agent Runtime (`agent-runtime`) — Monolith decomposition (#323)**:
  - Decompose `apps/api/src/agent/run/admit-message.ts` into cohesive helper modules under `apps/api/src/agent/run/admission/` (`request-hash.ts`, `allowlist.ts`, `continuation.ts`) plus a focused orchestrator `admit-message.ts` preserving all exported symbols, lock ordering, and transactional behavior.
  - Decompose `apps/api/src/agent/tools/invocations/invocations.ts` into cohesive lifecycle modules (`binding.ts`, `reserve.ts`, `accept.ts`, `execute.ts`) plus a thin re-export barrel `invocations.ts` preserving all exported symbols, callers, D1 boundaries, and transaction/idempotency/unknown-effect semantics.

## Impact

- Affected specs: `conversations`, `agent-runtime`
- Affected code & docs:
  - `apps/web/src/features/conversations/{model/task.ts,viewmodel/use-conversation-task.ts,view/task-views.tsx}`, `apps/web/src/features/approvals/model/document-loop.ts`, and `apps/web/test/{conversation-task,chat-presentation}.test.ts`
  - `apps/api/src/agent/run/{admit-message.ts,admission/*}` and `apps/api/src/agent/tools/invocations/{invocations,binding,reserve,accept,execute}.ts`
  - `docs/README.md`, `docs/design/01-tech-stack-and-repo-structure.md`, `docs/design/09-agent-runtime-and-checkpoint.md`, `docs/prd/04-acceptance-open-questions.md`, `docs/plans/architecture-simplification-and-performance-plan.md`
- Non-breaking for `infra/migrations/`, `db/legacy-history.ts`, backend `business`/`v6/v7`/`v1` SSE compatibility, Security Kernel 5 rules, and D1–D10 gates.

# Change: Unify Web delegation admission and split API monoliths

## Why

Following Stage 3 P3-A (#319), the in-process agent runtime is consolidated under `apps/api/src/agent/runtime/`, yet two Stage 3 structural debt items remain:

1. **Legacy Web admission entries**: `apps/web/src/features/conversations/model/task.ts` still dispatches the `reminder` shortcut to legacy `execution: 'business'` and the `document` shortcut to non-delegated `execution: 'harness'` with singular `workspace_id`, while `use-conversation-task.ts` and `task-views.tsx` still gate the reminder shortcut on legacy `propose_task` instead of `create_reminder`, omit ordinary `time`/`timezone` clarification linkage (`clarification_of_run_id`), display legacy "must approve before creating reminder / editing document" copy, ignore `output_directories` in document scope details, allow cross-version `sessionStorage` pending retries to replay legacy bodies, and keep dead `selectedWorkspace`.
2. **Backend 1,160-LOC monoliths**: `apps/api/src/agent/run/admit-message.ts` (1,162 lines) mixes request hashing, extension/page-context tool narrowing, clarification/continuation resolution, and transactional admission orchestration; `apps/api/src/agent/tools/invocations/invocations.ts` (1,159 lines) mixes binding/audit, durable reservation, result acceptance/denial, and local/readonly/non-transactional execution in one file.

Migrating all Web entries to the unified `delegation/1` contract and decomposing both monoliths into cohesive modules simplifies both ends of the admission-to-invocation pipeline while preserving historical read-only protection (`db/legacy-history.ts`), historical approval/run viewing, backend `business`/`v6/v7`/`v1` SSE compatibility, and D1–D10 contracts. Backend legacy protocol retirement remains deferred to a separate follow-up after v0/D8 legacy cases are explicitly retired.

## What Changes

- **Conversations (`conversations`) — Web delegation admission (#323)**:
  - Unify `taskAdmission(intent)` in `apps/web/src/features/conversations/model/task.ts` so all 4 Web intents (`chat`, `reminder`, `document`, `browser`) admit under `{ execution: 'harness', authorization_revision: 'delegation/1' }`.
  - Gate the reminder shortcut (`reminderAllowed`) on the delegated `create_reminder` Bot capability (not legacy `propose_task`) consistently across menu visibility, `?intent=reminder` direct entry, send eligibility, and unavailable copy.
  - Enable explicit `clarification_of_run_id` linkage for ordinary `time`/`timezone` clarifications (in addition to `destination`/`target_selection`) across `chat`, `reminder`, and `document` while keeping independent new requests unlinked; preserve complete DST fold re-submission (`raw_text`, candidate `timezone_id` as `confirmed_timezone`, `fold_choice`, `clarification_of_run_id`).
  - Update `intent === 'document'` to submit `workspace_ids: [workspaceId]`, explicitly block combining `document` with local file attachments before admission, display `output_directories` alongside `readable_paths` and `writable_paths`, and distinguish delegated direct in-scope edits/creations, out-of-scope authorize-and-continue previews, and historical/legacy standalone document approvals in UI copy (D10).
  - Handle cross-version `sessionStorage` pending-send recovery safely: recognize legacy pending bodies (`execution: 'business'` or missing `authorization_revision: 'delegation/1'` or singular `workspace_id`), preserve read-only history verification without auto-resending, rewriting scope under the same key, or silently minting a new key; keep same-key explicit retry for `delegation/1` pending sends.
  - Remove the obsolete `business`-only `skill && intent === 'reminder'` restriction and dead `selectedWorkspace` helper from `document-loop.ts`; preserve explicit registration selection for `document`, historical `business`/non-delegated Run read-only viewing, standalone approval detail pages, and `db/legacy-history.ts` read-only protection.

- **Agent Runtime (`agent-runtime`) — Monolith decomposition (#323)**:
  - Decompose `apps/api/src/agent/run/admit-message.ts` into cohesive helper modules under `apps/api/src/agent/run/admission/` (`request-hash.ts`, `allowlist.ts`, `continuation.ts`) plus a focused orchestrator `admit-message.ts` preserving all exported symbols, lock ordering, and transactional behavior.
  - Decompose `apps/api/src/agent/tools/invocations/invocations.ts` into cohesive lifecycle modules (`binding.ts`, `reserve.ts`, `accept.ts`, `execute.ts`) plus a thin re-export barrel `invocations.ts` preserving all exported symbols, callers, D1 boundaries, and transaction/idempotency/unknown-effect semantics.

## Impact

- Affected specs: `conversations`, `agent-runtime`
- Affected code & docs:
  - `apps/web/src/features/conversations/{model/task.ts,viewmodel/use-conversation-task.ts,view/task-views.tsx}`, `apps/web/src/features/approvals/model/document-loop.ts`, and `apps/web/test/*`
  - `apps/api/src/agent/run/{admit-message.ts,admission/*}` and `apps/api/src/agent/tools/invocations/{invocations,binding,reserve,accept,execute}.ts`
  - `docs/README.md`, `docs/api/conversations/conversations_routes.md`, `docs/design/01-tech-stack-and-repo-structure.md`, `docs/design/09-agent-runtime-and-checkpoint.md`, `docs/design/20-goal-scoped-delegation.md`, `docs/prd/04-acceptance-open-questions.md`, `docs/plans/architecture-simplification-and-performance-plan.md`
- Non-breaking for `infra/migrations/`, `db/legacy-history.ts`, backend `business`/`v6/v7`/`v1` SSE compatibility, Security Kernel 5 rules, and D1–D10 gates.

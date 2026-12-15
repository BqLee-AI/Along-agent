# Change: Consolidate in-process agent runtime and remove IPC frame shell

## Why

Production Harness execution already runs in-process inside Bun (`executeAttempt` passes typed `session.operations` directly to `executeRuntimeLoop`), yet the codebase still maintains two legacy leftovers from the retired cross-process Cangjie NDJSON architecture:

1. **Split in-process runtime directories**: the Harness loop (`apps/api/src/agent/harness/*`) and the single-attempt trusted execution session (`apps/api/src/agent/execution/attempt/*`) live in two separate directories that tightly collaborate across the same attempt lifecycle.
2. **Dead cross-process wire-frame shell**: `packages/contracts/src/harness.ts` still defines and tests `HarnessRequestSchema`, `HarnessReplySchema`, and `HarnessCancelSchema`; `session.ts` still exposes `session.handleRequest(...)` and `dispatchRequest(...)` with zero production callers; `model.ts` still carries a test-only `options.rawFrames` bypass solely for `handleRequest({ type: 'model' })`; and internal modules (`model-providers`, `compact`, `learn-query`, `result`, `attempt/*`, `harness/*`) still couple to `Extract<HarnessRequest, ...>` or attach obsolete `protocol`/`request_ref` fields.

Retiring this dead IPC frame shell and consolidating the in-process runtime under `apps/api/src/agent/runtime/` simplifies the core execution layer before Stage 3 P3-B handles legacy authorization retirement and monolith decomposition—without altering persisted snapshot formats, historical protocol recovery, D8 formal consumer contracts, or security kernel invariants.

## What Changes

- **Agent Runtime (`agent-runtime`) — Stage 3 P3-A (#319)**:
  - Consolidate `apps/api/src/agent/harness/*` and `apps/api/src/agent/execution/attempt/*` into `apps/api/src/agent/runtime/` and remove both obsolete directories while keeping `apps/api/src/agent/execution/{contracts.ts,driver/*,result/*,load-approval-decision.ts}` and D1 boundary entrypoints intact.
  - Remove dead cross-process wire-frame schemas (`HarnessRequestSchema`/`HarnessRequest`, `HarnessReplySchema`/`HarnessReply`, `HarnessCancelSchema`) from `packages/contracts/src/harness.ts` and `packages/contracts/src/index.ts`, replacing all production, unit, integration, and contract-test references to `Extract<HarnessRequest, ...>` with minimal typed DTOs (`HarnessModelInput`, `HarnessProtocolVersion`) while keeping `HARNESS_MAX_FRAME_BYTES` (1 MiB), `v6/v7/v8` protocol constants, and all persisted snapshot, start, observation, model-step, and RunView contracts intact.
  - Standardize the in-process logical model input (`{ type, messages, remaining_tokens, max_output_tokens }`, intentionally removing obsolete `protocol`/`request_ref` fields from `compact-transform.ts`, `learn-query.ts`, and `probe.ts`) for `wire_bytes` sizing while continuing to cap both logical input `wire_bytes` and serialized provider `http_bytes` independently at `HARNESS_MAX_FRAME_BYTES` (1 MiB) and `messages.length <= 256`.
  - Remove `session.handleRequest`, `dispatchRequest`, and the test-only `options.rawFrames` bypass in `model.ts`; delineate trusted internal TypeScript call shapes from runtime-validated boundaries, preserving runtime validation and negative tests for persisted snapshots (`writeSnapshot`/`pausePoint`), protocol & `auto_compact` gating (`pauseProbe` accepting only omitted or explicit `true` on `v8` with zero side effects on rejection), model input capacity/budgets (`remaining_tokens`, positive `max_output_tokens`, 256 vs 257 messages), `RuntimeState.preview()`, `emitDelta` matching, and bounded-batch cancellation.
  - Migrate all 7 `session.handleRequest` integration test suites plus the 8th type-only integration test (`memory-native-wiring.test.ts`), `compact-transform.test.ts`, and contract/unit tests; keep `business` execution, `harness/v6`, `harness/v7`, `harness/v8` persisted snapshot reading and recovery, `infra/migrations/`, Security Kernel 5 rules, and D1–D10 contracts unchanged. Legacy Web entry migration, `business`/legacy profile/`v1` SSE retirement, and `admit-message.ts`/`invocations.ts` decomposition remain explicitly scoped to follow-up Stage 3 P3-B.

## Impact

- Affected specs: `agent-runtime`
- Affected code & docs:
  - `packages/contracts/src/{harness,index}.ts` and `packages/contracts/test/{delegation,harness,harness-context,harness-r3-context}.test.ts`
  - `apps/api/src/agent/runtime/*` (merged from `apps/api/src/agent/harness/*` and `apps/api/src/agent/execution/attempt/*`)
  - All production and test consumers across `apps/api/src/agent/{compact,execution/result,run}/*`, `apps/api/src/features/model-providers/{inference/model-contract,inference/sdk-context,outbound/probe}.ts`, and `apps/api/test/`
  - `AGENTS.md`, `docs/README.md`, `docs/design/01-tech-stack-and-repo-structure.md`, `docs/design/09-agent-runtime-and-checkpoint.md`, `docs/prd/04-acceptance-open-questions.md`, `docs/plans/architecture-simplification-and-performance-plan.md`
- Non-breaking for persisted PostgreSQL state, existing waiting approvals/pauses, external HTTP/SSE contracts, and D1–D10 gates.

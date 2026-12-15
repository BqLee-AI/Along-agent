# Change: Consolidate in-process agent runtime and remove IPC frame shell

## Why

Production Harness execution already runs in-process inside Bun (`executeAttempt` passes typed `session.operations` directly to `executeRuntimeLoop`), yet the codebase still maintains two legacy leftovers from the retired cross-process Cangjie NDJSON architecture:

1. **Split in-process runtime directories**: the Harness loop (`apps/api/src/agent/harness/*`) and the single-attempt trusted execution session (`apps/api/src/agent/execution/attempt/*`) live in two separate directories that tightly collaborate across the same attempt lifecycle.
2. **Dead cross-process wire-frame shell**: `packages/contracts/src/harness.ts` still defines and tests `HarnessRequestSchema`, `HarnessReplySchema`, and `HarnessCancelSchema`; `session.ts` still exposes `session.handleRequest(...)` and `dispatchRequest(...)` with zero production callers; and `model.ts` still carries a test-only `options.rawFrames` bypass solely for `handleRequest({ type: 'model' })`, while internal modules (`model-providers`, `compact`, `result`) couple to `Extract<HarnessRequest, ...>` types.

Retiring this dead IPC frame shell and consolidating the in-process runtime under `apps/api/src/agent/runtime/` simplifies the core execution layer before Stage 3 P3-B handles legacy authorization retirement and monolith decomposition—without altering any persisted snapshot format, historical protocol recovery, D8 formal consumer contract, or security kernel invariant.

## What Changes

- **Agent Runtime (`agent-runtime`) — Stage 3 P3-A (#319)**:
  - Consolidate `apps/api/src/agent/harness/*` and `apps/api/src/agent/execution/attempt/*` into `apps/api/src/agent/runtime/` and remove both obsolete directories while keeping `apps/api/src/agent/execution/{contracts.ts,driver/*,result/*,load-approval-decision.ts}` and D1 boundary entrypoints intact.
  - Remove dead cross-process wire-frame schemas (`HarnessRequestSchema`/`HarnessRequest`, `HarnessReplySchema`/`HarnessReply`, `HarnessCancelSchema`) from `packages/contracts/src/harness.ts` and `packages/contracts/src/index.ts`, replacing internal `Extract<HarnessRequest, ...>` dependencies with minimal typed DTOs (e.g., `HarnessModelInput`, `HarnessProtocolVersion`) while keeping `HARNESS_MAX_FRAME_BYTES` (1 MiB), `v6/v7/v8` protocol constants, and all persisted snapshot, start, observation, model-step, and RunView contracts intact.
  - Remove `session.handleRequest`, `dispatchRequest`, and the test-only `options.rawFrames` bypass in `model.ts`; preserve strict schema and protocol-version validation at the `session.operations` boundary (`writeSnapshot`, `pausePoint`, `pauseProbe`, `emitDelta`, tool reservation/invocation, suspend, finish).
  - Migrate the 7 integration test suites (`auto-compact-probe`, `delegated-document-rejection`, `feishu-docx-gateway`, `harness-authority`, `harness-premodel-answer`, `pause-http`, `private-snapshots`) from `session.handleRequest` to typed `session.operations.*` (and update contract tests to drop pure wire-frame envelope tests while keeping every persisted snapshot, context, R3, delegation, and authority assertion, including real bounded-batch cancellation in `harness-authority.test.ts`).
  - Keep `business` execution, `harness/v6`, `harness/v7`, `harness/v8` persisted snapshot reading and recovery, `infra/migrations/`, Security Kernel 5 rules, and D1–D10 contracts unchanged. Legacy Web entry migration, `business`/legacy profile/`v1` SSE retirement, and `admit-message.ts`/`invocations.ts` decomposition remain explicitly scoped to follow-up Stage 3 P3-B.

## Impact

- Affected specs: `agent-runtime`
- Affected code & docs:
  - `packages/contracts/src/{harness,index}.ts` and `packages/contracts/test/{delegation,harness,harness-context,harness-r3-context}.test.ts`
  - `apps/api/src/agent/runtime/*` (merged from `apps/api/src/agent/harness/*` and `apps/api/src/agent/execution/attempt/*`)
  - Callers in `apps/api/src/agent/{compact,execution/result,run}/*`, `apps/api/src/features/model-providers/{inference/model-contract,outbound/probe}.ts`, and unit/integration tests in `apps/api/test/`
  - `AGENTS.md`, `docs/README.md`, `docs/design/01-tech-stack-and-repo-structure.md`, `docs/design/09-agent-runtime-and-checkpoint.md`, `docs/prd/04-acceptance-open-questions.md`, `docs/plans/architecture-simplification-and-performance-plan.md`
- Non-breaking for persisted PostgreSQL state, existing waiting approvals/pauses, external HTTP/SSE contracts, and D1–D10 gates.

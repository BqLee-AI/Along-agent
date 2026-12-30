import { httpStatusForError } from '@along/contracts';
import {
  HarnessObservationSchema,
  type HarnessObservation,
  type HarnessR3Snapshot,
} from '../../../platform/harness-contracts';
import type { PoolClient } from 'pg';
import { ApplicationError, stateConflict } from '../../../platform/errors.js';
import { canonicalJson } from '../../../platform/canonical-json.js';
import { lockRunBotScope, type BotScope } from '../../../features/bots/public.js';
import { assertToolRunBinding } from '../../../features/conversations/public.js';
import type { ToolContext } from '../contracts.js';
import { resultKind } from '../result-schema.js';
import { readRunSkillScope } from '../skill-scope.js';
import { assertAccountMemoryScopeForRun } from '../../../features/memory/public.js';
import { readAcceptedInvocationResult } from './accepted-result.js';
import {
  authorizeSliceOrigin,
  authorizeContextSource,
  CONTEXT_BODY_BATCH_SIZE,
  contextSourceCorrupt,
  readContextSourceBodies,
  readContextSourceMetadata,
  type ContextSourceBody,
  type ContextSourceMetadata,
} from './context-source.js';

function canProject(ctx: ToolContext, row: ContextSourceMetadata): boolean {
  return (
    row.result_status === 'ok' &&
    (row.kind === 'attachment_slice'
      ? ctx.allowlist.includes('read_attachment_slice') ||
        ctx.allowlist.includes('read_run_observation')
      : row.kind === 'browser_use'
        ? ctx.allowlist.includes('browser_use') && row.source !== null
        : ctx.allowlist.includes('read_run_observation') &&
          (row.kind === 'read' ||
            row.kind === 'list' ||
            row.kind === 'search' ||
            row.kind === 'context_slice'))
  );
}

function projectObservation(row: ContextSourceMetadata): HarnessObservation {
  if (row.outcome_kind !== 'success') throw contextSourceCorrupt();
  const view = HarnessObservationSchema.safeParse({
    view: 'projected',
    invocation_id: row.invocation_id,
    tool_id: row.tool_id,
    outcome: 'ok',
    source: { ...(row.source as object), result_version: 1, omitted: true },
  });
  if (!view.success) throw contextSourceCorrupt();
  return view.data;
}

function bodyReader(
  client: PoolClient,
  ctx: ToolContext,
  invocationIds: readonly string[],
  needsBody: (index: number) => boolean,
) {
  let end = 0;
  let bodies: Map<string, ContextSourceBody>;
  return async (index: number) => {
    if (index >= end) {
      const ids = [invocationIds[index]!];
      end = index + 1;
      while (end < invocationIds.length && ids.length < CONTEXT_BODY_BATCH_SIZE) {
        if (needsBody(end)) ids.push(invocationIds[end]!);
        end++;
      }
      // Only the raw immutable rows are prefetched. Authorization and receipt
      // hydration run in invocation order, before using each body.
      bodies = await readContextSourceBodies(client, ctx, ids);
    }
    return bodies.get(invocationIds[index]!);
  };
}

async function hydrateFullObservation(
  client: PoolClient,
  ctx: ToolContext,
  row: ContextSourceMetadata,
  readBody: () => Promise<ContextSourceBody | undefined>,
): Promise<HarnessObservation> {
  try {
    const accepted = await readBody();
    if (!accepted) throw contextSourceCorrupt();
    const result = await readAcceptedInvocationResult(client, ctx, { ...row, ...accepted });
    if (result.status === 'unknown' || resultKind(result) !== row.outcome_kind)
      throw contextSourceCorrupt();
    return HarnessObservationSchema.parse({
      view: 'full',
      invocation_id: row.invocation_id,
      tool_id: row.tool_id,
      result,
    });
  } catch (error) {
    if (error instanceof ApplicationError && httpStatusForError(error.code) === 403) throw error;
    throw contextSourceCorrupt();
  }
}

// For paging, the caller already authorized this source in this transaction
// and must reauthorize it after asynchronous receipt hydration.
export function hydrateAuthorizedContextSource(
  client: PoolClient,
  ctx: ToolContext,
  row: ContextSourceMetadata,
): Promise<HarnessObservation> {
  return hydrateFullObservation(client, ctx, row, async () =>
    (await readContextSourceBodies(client, ctx, [row.invocation_id])).get(row.invocation_id),
  );
}

async function authorizeObservation(
  client: PoolClient,
  ctx: ToolContext,
  row: ContextSourceMetadata,
  scope: BotScope | undefined,
  metadata: ReadonlyMap<string, ContextSourceMetadata>,
) {
  if (row.state !== 'completed') throw contextSourceCorrupt();
  await authorizeContextSource(client, ctx, row, scope);
  if (row.result_version !== 1 || !row.shape_valid) throw contextSourceCorrupt();
  await authorizeSliceOrigin(client, ctx, row, scope, metadata);
}

// Metadata is fetched/projected in PostgreSQL before any large body is read.
// A frozen Run without the retrieval tool keeps its only original full view.
export async function readRunContextObservations(
  client: PoolClient,
  ctx: ToolContext,
  invocationIds: readonly string[],
  options: {
    project: boolean;
    inspectOnly?: true;
    retainedUnits?: HarnessR3Snapshot['native_state']['units'];
  },
): Promise<HarnessObservation[]> {
  if (!invocationIds.length) {
    if (options.retainedUnits?.length)
      throw stateConflict('snapshot must retain each accepted observation');
    return [];
  }
  // Release inspection runs on a read-only snapshot and never sends these observations.
  if (!options.inspectOnly) await assertAccountMemoryScopeForRun(client, ctx);
  const scope = options.inspectOnly ? undefined : await lockRunBotScope(client, ctx);
  if (scope) await readRunSkillScope(client, ctx, scope);
  const metadata = await readContextSourceMetadata(client, ctx, invocationIds);
  const readBody = bodyReader(client, ctx, invocationIds, (index) => {
    const row = metadata.get(invocationIds[index]!);
    return row?.state === 'completed' && !(options.project && canProject(ctx, row));
  });
  const observations: HarnessObservation[] = [];
  for (let i = 0; i < invocationIds.length; i++) {
    const row = metadata.get(invocationIds[i]!);
    if (!row) throw contextSourceCorrupt();
    await authorizeObservation(client, ctx, row, scope, metadata);
    observations.push(
      options.project && canProject(ctx, row)
        ? projectObservation(row)
        : await hydrateFullObservation(client, ctx, row, () => readBody(i)),
    );
  }
  // Revocation/abort during asynchronous receipt hydration cannot disclose a
  // previously authorized prefix. Reuse the same client; never reacquire locks.
  const current = await readContextSourceMetadata(client, ctx, invocationIds);
  for (const invocationId of invocationIds) {
    const row = current.get(invocationId);
    if (!row) throw contextSourceCorrupt();
    await authorizeContextSource(client, ctx, row, scope);
    await authorizeSliceOrigin(client, ctx, row, scope, current);
  }
  const units = options.retainedUnits;
  if (units) {
    if (units.length !== invocationIds.length)
      throw stateConflict('snapshot must retain each accepted observation');
    const readRetainedBody = bodyReader(
      client,
      ctx,
      invocationIds,
      (i) =>
        units[i]?.observation.view === 'full' &&
        units[i].observation.invocation_id === invocationIds[i] &&
        observations[i]?.view === 'projected',
    );
    for (let i = 0; i < units.length; i++) {
      const expected = units[i]!.observation;
      if (expected.invocation_id !== invocationIds[i])
        throw stateConflict('snapshot observation order conflict');
      let actual = observations[i]!;
      if (actual.view !== expected.view) {
        const row = current.get(expected.invocation_id)!;
        if (expected.view === 'full') {
          await authorizeObservation(client, ctx, row, scope, current);
          actual = await hydrateFullObservation(client, ctx, row, () => readRetainedBody(i));
          // The accepted row is immutable; Run binding and source authority
          // are live and must be checked again after this extra hydration.
          await assertToolRunBinding(client, ctx);
          await authorizeContextSource(client, ctx, row, scope);
          await authorizeSliceOrigin(client, ctx, row, scope, current);
        } else if (canProject(ctx, row)) {
          actual = projectObservation(row);
        }
      }
      if (
        canonicalJson(actual, 'invalid snapshot observation') !==
        canonicalJson(expected, 'invalid snapshot observation')
      )
        throw stateConflict('snapshot observation differs from accepted result');
    }
  }
  return observations;
}

export async function readRunContextSource(
  client: PoolClient,
  ctx: ToolContext,
  invocationId: string,
  view: 'full' | 'projected',
): Promise<HarnessObservation> {
  const observations = await readRunContextObservations(client, ctx, [invocationId], {
    project: view === 'projected',
  });
  const observation = observations[0];
  if (!observation) throw contextSourceCorrupt();
  return observation;
}

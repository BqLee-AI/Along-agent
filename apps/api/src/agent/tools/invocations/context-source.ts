import type { PoolClient } from 'pg';
import { isDeepStrictEqual } from 'node:util';
import { workspaceGrantSchema } from '@along/contracts';
import {
  HarnessObservationSchema,
  type HarnessObservation,
  type HarnessR3Snapshot,
} from '../../../platform/harness-contracts';
import { ApplicationError, forbidden } from '../../../platform/errors.js';
import { botScopeAllows, lockRunBotScope, type BotScope } from '../../../features/bots/public.js';
import { isFrozenMcpToolAuthorizedInTx } from '../../../features/remote-mcp/public.js';
import {
  assertToolRunBinding,
  hasRunBoundDocumentAttachment,
} from '../../../features/conversations/public.js';
import { assertCurrentWorkspaceGrant } from '../../../features/workspaces/public.js';
import { isActiveOwner } from '../../../features/identity/public.js';
import { hydrateWorkspaceReadResult, requireCurrentFeishuBotAuthority } from './accepted-result.js';
import type { ToolContext } from '../contracts.js';
import { findFrozenMcpTool } from '../definitions.js';
import { assertSkillLoadDisclosure, readRunSkillScope } from '../skill-scope.js';
import { assertAccountMemoryScopeForRun } from '../../../features/memory/public.js';
import { lockOwner } from '../../../features/model-providers/public.js';
import { lockLocalEmailFolderGrant } from '../../../features/email-connectors/public.js';

export function contextSourceCorrupt(): ApplicationError {
  return new ApplicationError(422, 'HARNESS_PROTOCOL_ERROR', '原接受工具来源缺失或损坏。');
}

export interface ContextSourceMetadata {
  invocation_id: string;
  tool_id: string;
  state: string;
  result_version: number | null;
  outcome_kind: string | null;
  frozen_context: { workspaceGrant?: unknown; feishuDocx?: unknown; parallelBatch?: unknown };
  result_status: string | null;
  kind: string | null;
  source: unknown;
  shape_valid: boolean;
  slice_length: number | null;
  encoded_result: unknown | null;
}

// Ordinary metadata is projected in PostgreSQL without materializing large
// bodies. JSONB-incompatible results use a private encoded ledger envelope.
const validFailures = `NOT EXISTS (
  SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(p->'failures')='array' THEN p->'failures' ELSE '[]'::jsonb END) AS f(v)
  WHERE CASE WHEN jsonb_typeof(v)='object' THEN (v - ARRAY['kind','path','reason']) <> '{}'::jsonb ELSE true END
    OR v->>'kind' IS DISTINCT FROM 'operation_error'
    OR jsonb_typeof(v->'path') IS DISTINCT FROM 'string'
    OR jsonb_typeof(v->'reason') IS DISTINCT FROM 'string'
    OR v->>'reason' NOT IN ('not_found','unreadable','invalid_utf8','range_too_large','literal_not_found','literal_not_unique','unchanged','version_changed','unsupported_source')
)`;

export async function readContextSourceMetadata(
  client: PoolClient,
  ctx: ToolContext,
  invocationIds: readonly string[],
): Promise<Map<string, ContextSourceMetadata>> {
  await assertToolRunBinding(client, ctx);
  if (ctx.signal?.aborted) throw forbidden();
  if (invocationIds.length === 0) return new Map();
  const { rows } = await client.query<ContextSourceMetadata>(
    `SELECT invocation_id,tool_id,state,result_version,outcome_kind,frozen_context,
       CASE WHEN accepted_result->>'encoding' IN ('feishu-aead/1','feishu-aead/2') THEN 'ok' ELSE accepted_result->>'status' END AS result_status,
       CASE WHEN accepted_result->>'encoding' IN ('feishu-aead/1','feishu-aead/2') THEN 'feishu_docx_read' ELSE p->>'kind' END AS kind,
       CASE p->>'kind'
         WHEN 'read' THEN (p-'content') || jsonb_build_object('content_total',char_length(p->>'content'))
         WHEN 'list' THEN (p-ARRAY['entries','failures']) || jsonb_build_object(
           'entries_total',CASE WHEN jsonb_typeof(p->'entries')='array' THEN jsonb_array_length(p->'entries') END,
           'failures_total',CASE WHEN jsonb_typeof(p->'failures')='array' THEN jsonb_array_length(p->'failures') END)
         WHEN 'search' THEN (p-ARRAY['matches','failures']) || jsonb_build_object(
           'matches_total',CASE WHEN jsonb_typeof(p->'matches')='array' THEN jsonb_array_length(p->'matches') END,
           'failures_total',CASE WHEN jsonb_typeof(p->'failures')='array' THEN jsonb_array_length(p->'failures') END)
         WHEN 'context_slice' THEN p-ARRAY['content','items']
         WHEN 'attachment_slice' THEN p-'content'
         WHEN 'email_search_read' THEN
           CASE WHEN jsonb_typeof(p->'folders')='array' THEN
             jsonb_build_object('kind', 'email_search_read', 'folders', p->'folders')
           ELSE NULL END
         WHEN 'browser_use' THEN
           CASE p->'result'->>'kind'
             WHEN 'snapshot' THEN jsonb_build_object(
               'kind', 'browser_use',
               'result_kind', 'snapshot',
               'url', coalesce(p->'result'->>'url', ''),
               'title', coalesce(p->'result'->>'title', ''),
               'summary', left(coalesce(p->'result'->>'text', ''), 240),
               'elements_total', CASE WHEN jsonb_typeof(p->'result'->'elements')='array' THEN jsonb_array_length(p->'result'->'elements') ELSE 0 END,
               'text_length', char_length(coalesce(p->'result'->>'text', ''))
             ) || CASE WHEN (p->'result'->>'screenshot_captured')='true' THEN jsonb_build_object('screenshot_captured', true) ELSE '{}'::jsonb END
             WHEN 'extract' THEN jsonb_build_object(
               'kind', 'browser_use',
               'result_kind', 'extract',
               'url', coalesce(p->'result'->>'url', ''),
               'title', coalesce(p->'result'->>'title', ''),
               'summary', concat('extract:', coalesce(p->'result'->>'extract_kind', '')),
               'extract_kind', p->'result'->>'extract_kind',
               'items_total', CASE
                 WHEN jsonb_typeof(p->'result'->'tables')='array' THEN jsonb_array_length(p->'result'->'tables')
                 WHEN jsonb_typeof(p->'result'->'links')='array' THEN jsonb_array_length(p->'result'->'links')
                 WHEN jsonb_typeof(p->'result'->'lists')='array' THEN jsonb_array_length(p->'result'->'lists')
                 ELSE 0 END
             )
             ELSE NULL END
         ELSE NULL END AS source,
       CASE WHEN coalesce(accepted_result->>'encoding','') NOT IN ('feishu-aead/1','feishu-aead/2')
         AND (accepted_result ? 'encoding' OR accepted_result ? 'data')
         THEN accepted_result ELSE NULL END AS encoded_result,
       CASE WHEN p->>'kind'='context_slice' THEN
         CASE WHEN jsonb_typeof(p->'content')='string' THEN char_length(p->>'content')
           WHEN jsonb_typeof(p->'items')='array' THEN jsonb_array_length(p->'items') END END AS slice_length,
       coalesce((CASE WHEN p->>'kind' IN ('read','list','search','context_slice','attachment_slice')
         THEN (accepted_result - ARRAY['status','result'])='{}'::jsonb ELSE true END) AND CASE p->>'kind'
         WHEN 'read' THEN jsonb_typeof(p->'content')='string'
         WHEN 'list' THEN jsonb_typeof(p->'entries')='array' AND jsonb_typeof(p->'failures')='array'
           AND ${validFailures}
           AND NOT EXISTS (
             SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(p->'entries')='array' THEN p->'entries' ELSE '[]'::jsonb END) AS e(v)
             WHERE CASE WHEN jsonb_typeof(v)='object' THEN (v-ARRAY['path','kind']) <> '{}'::jsonb ELSE true END
               OR jsonb_typeof(v->'path') IS DISTINCT FROM 'string' OR v->>'kind' NOT IN ('file','directory')
               OR jsonb_typeof(v->'kind') IS DISTINCT FROM 'string')
         WHEN 'search' THEN jsonb_typeof(p->'matches')='array' AND jsonb_typeof(p->'failures')='array'
           AND ${validFailures}
           AND NOT EXISTS (
             SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(p->'matches')='array' THEN p->'matches' ELSE '[]'::jsonb END) AS m(v)
             WHERE CASE WHEN jsonb_typeof(v)='object' THEN (v-ARRAY['path','line','text','version']) <> '{}'::jsonb ELSE true END
               OR jsonb_typeof(v->'path') IS DISTINCT FROM 'string' OR jsonb_typeof(v->'text') IS DISTINCT FROM 'string'
               OR jsonb_typeof(v->'version') IS DISTINCT FROM 'string'
               OR CASE WHEN jsonb_typeof(v->'line')='number' THEN (v->>'line')::numeric < 1 OR trunc((v->>'line')::numeric) <> (v->>'line')::numeric ELSE true END)
         WHEN 'context_slice' THEN
           CASE WHEN p->>'source_kind'='read' THEN
             p->>'field'='content' AND p->>'unit'='unicode_scalar' AND jsonb_typeof(p->'content')='string' AND NOT (p ? 'items')
           ELSE p->>'unit'='items' AND jsonb_typeof(p->'items')='array' AND NOT (p ? 'content') END
         WHEN 'attachment_slice' THEN
           jsonb_typeof(p->'content')='string' AND jsonb_typeof(p->'attachment_id')='string' AND jsonb_typeof(p->'sha256')='string'
         WHEN 'email_search_read' THEN
           jsonb_typeof(p->'folders')='array'
         WHEN 'browser_use' THEN
           CASE p->'result'->>'kind'
             WHEN 'snapshot' THEN jsonb_typeof(p->'result'->'url')='string' AND jsonb_typeof(p->'result'->'title')='string' AND jsonb_typeof(p->'result'->'elements')='array' AND jsonb_typeof(p->'result'->'text')='string'
             WHEN 'extract' THEN jsonb_typeof(p->'result'->'url')='string' AND jsonb_typeof(p->'result'->'title')='string' AND p->'result'->>'extract_kind' IN ('tables','links','lists')
             ELSE true END
         ELSE true END,false) AS shape_valid
     FROM tool_invocations CROSS JOIN LATERAL (SELECT accepted_result->'result' AS p) AS payload
     WHERE invocation_id=ANY($1::uuid[]) AND owner_id=$2 AND conversation_id=$3 AND run_id=$4`,
    [invocationIds, ctx.ownerId, ctx.conversationId, ctx.runId],
  );
  for (const row of rows) {
    if (row.encoded_result == null) continue;
    try {
      const accepted = hydrateWorkspaceReadResult(row.encoded_result);
      row.result_status = accepted.status;
      row.shape_valid = true;
      if (accepted.status !== 'ok') {
        row.encoded_result = null;
        continue;
      }
      const payload = accepted.result;
      row.kind = payload.kind;
      if (payload.kind === 'read') {
        const { content, ...source } = payload;
        row.source = { ...source, content_total: [...content].length };
      } else if (payload.kind === 'list') {
        const { entries, failures, ...source } = payload;
        row.source = { ...source, entries_total: entries.length, failures_total: failures.length };
      } else if (payload.kind === 'search') {
        const { matches, failures, ...source } = payload;
        row.source = { ...source, matches_total: matches.length, failures_total: failures.length };
      } else if (payload.kind === 'context_slice') {
        if ('content' in payload) {
          const { content, ...source } = payload;
          row.source = source;
          row.slice_length = [...content].length;
        } else {
          const { items, ...source } = payload;
          row.source = source;
          row.slice_length = items.length;
        }
      } else if (payload.kind === 'attachment_slice') {
        const { content, ...source } = payload;
        void content;
        row.source = source;
      } else if (payload.kind === 'email_search_read') {
        row.source = {
          kind: 'email_search_read',
          folders: payload.folders.map((folder) => ({
            connection_id: folder.connection_id,
            connection_grant_revision: folder.connection_grant_revision,
            folder_id: folder.folder_id,
            folder_grant_revision: folder.folder_grant_revision,
            folder_name: folder.folder_name,
            uid_validity: folder.uid_validity,
          })),
        };
      } else if (payload.kind === 'browser_use') {
        if (payload.result.kind === 'snapshot') {
          row.source = {
            kind: 'browser_use',
            result_kind: 'snapshot',
            url: payload.result.url,
            title: payload.result.title,
            summary: payload.result.text.slice(0, 240),
            elements_total: payload.result.elements.length,
            text_length: payload.result.text.length,
            ...(payload.result.screenshot_captured ? { screenshot_captured: true } : {}),
          };
        } else if (payload.result.kind === 'extract') {
          const itemsTotal =
            payload.result.tables?.length ??
            payload.result.links?.length ??
            payload.result.lists?.length ??
            0;
          row.source = {
            kind: 'browser_use',
            result_kind: 'extract',
            url: payload.result.url,
            title: payload.result.title,
            summary: `extract:${payload.result.extract_kind}`,
            extract_kind: payload.result.extract_kind,
            items_total: itemsTotal,
          };
        }
      }
    } catch {
      row.shape_valid = false;
    }
    row.encoded_result = null;
  }
  return new Map(rows.map((row) => [row.invocation_id, row]));
}

export async function authorizeContextSource(
  client: PoolClient,
  ctx: ToolContext,
  row: ContextSourceMetadata,
  scope?: BotScope,
): Promise<void> {
  if (ctx.signal?.aborted || !ctx.allowlist.includes(row.tool_id)) throw forbidden();
  // A denied batch receipt has no workspace content to disclose. Keep the
  // refusal in snapshots after revocation; still reauthorize every actual read.
  if (
    row.frozen_context.parallelBatch &&
    row.outcome_kind === 'denied' &&
    row.result_status === 'denied'
  )
    return;
  if (row.tool_id === 'load_skill') {
    if (row.outcome_kind === 'success') {
      if (row.kind !== 'skill_loaded' || row.result_status !== 'ok') throw contextSourceCorrupt();
      if (scope) await assertSkillLoadDisclosure(client, ctx, scope, row.invocation_id);
    }
    return;
  }
  const workspace = workspaceGrantSchema.safeParse(row.frozen_context.workspaceGrant);
  if (
    scope &&
    !botScopeAllows(scope, row.tool_id, workspace.success ? workspace.data.workspace_id : undefined)
  )
    throw forbidden();
  if (row.tool_id.startsWith('workspace_')) {
    const parsed = workspace;
    const current =
      ctx.authorizationRevision === 'delegation/1'
        ? ctx.workspaceGrants?.find(
            (grant) => grant.workspace_id === (parsed.success ? parsed.data.workspace_id : ''),
          )
        : ctx.workspaceGrant;
    if (!parsed.success || !current) throw forbidden();
    const grant = parsed.data;
    if (
      grant.workspace_id !== current.workspace_id ||
      grant.owner_id !== current.owner_id ||
      grant.registration_digest !== current.registration_digest ||
      grant.root_identity !== current.root_identity ||
      !isDeepStrictEqual(grant, current)
    )
      throw forbidden();
    if (
      ctx.authorizationRevision === 'delegation/1' &&
      row.result_status === 'ok' &&
      (row.kind === 'read' || row.kind === 'list' || row.kind === 'search') &&
      (!row.source ||
        typeof row.source !== 'object' ||
        !('workspace_id' in row.source) ||
        row.source.workspace_id !== grant.workspace_id)
    )
      throw contextSourceCorrupt();
    await assertCurrentWorkspaceGrant(client, ctx.ownerId, grant);
  }
  if (row.tool_id.startsWith('mcp__')) {
    const frozenTool = findFrozenMcpTool(ctx.mcpTools, row.tool_id);
    if (!frozenTool) throw forbidden();
    // Skip live server checks only for read-only release inspection (when scope is omitted).
    if (scope && !(await isFrozenMcpToolAuthorizedInTx(client, ctx.ownerId, frozenTool))) {
      throw forbidden('managed mcp authorization revoked');
    }
  }
  if (row.tool_id === 'read_attachment_slice' && row.result_status === 'ok') {
    if (
      row.kind !== 'attachment_slice' ||
      !row.source ||
      typeof row.source !== 'object' ||
      !('attachment_id' in row.source) ||
      !('sha256' in row.source) ||
      typeof row.source.attachment_id !== 'string' ||
      typeof row.source.sha256 !== 'string'
    ) {
      throw contextSourceCorrupt();
    }
    const bound = await hasRunBoundDocumentAttachment(client, {
      ownerId: ctx.ownerId,
      conversationId: ctx.conversationId,
      runId: ctx.runId,
      attachmentId: row.source.attachment_id,
      expectedSha256: row.source.sha256,
    });
    if (!bound) throw forbidden('attachment observation authorization revoked');
  }
  if (row.tool_id === 'email_search_read' && row.outcome_kind === 'success') {
    if (
      row.kind !== 'email_search_read' ||
      row.result_status !== 'ok' ||
      !row.source ||
      typeof row.source !== 'object' ||
      !('folders' in row.source) ||
      !Array.isArray(row.source.folders) ||
      row.source.folders.length === 0
    ) {
      throw contextSourceCorrupt();
    }
    const frozenByFolder = ctx.emailReadScope
      ? new Map(ctx.emailReadScope.map((entry) => [entry.folderId.toLowerCase(), entry]))
      : null;
    for (const rawFolder of row.source.folders) {
      if (!rawFolder || typeof rawFolder !== 'object') throw contextSourceCorrupt();
      const folder = rawFolder as Record<string, unknown>;
      if (
        typeof folder.connection_id !== 'string' ||
        typeof folder.connection_grant_revision !== 'string' ||
        typeof folder.folder_id !== 'string' ||
        typeof folder.folder_grant_revision !== 'string' ||
        typeof folder.folder_name !== 'string' ||
        !Object.prototype.hasOwnProperty.call(folder, 'uid_validity') ||
        !(
          folder.uid_validity === null ||
          (typeof folder.uid_validity === 'number' &&
            Number.isInteger(folder.uid_validity) &&
            folder.uid_validity >= 0)
        )
      ) {
        throw contextSourceCorrupt();
      }
      if (frozenByFolder) {
        const frozen = frozenByFolder.get(folder.folder_id.toLowerCase());
        if (
          !frozen ||
          frozen.connectionId.toLowerCase() !== folder.connection_id.toLowerCase() ||
          frozen.connectionGrantRevision.toLowerCase() !==
            folder.connection_grant_revision.toLowerCase() ||
          frozen.folderGrantRevision.toLowerCase() !== folder.folder_grant_revision.toLowerCase() ||
          frozen.folderName !== folder.folder_name
        ) {
          throw forbidden('email observation outside frozen scope');
        }
      }
      const ok = await lockLocalEmailFolderGrant(client, ctx.ownerId, {
        connectionId: folder.connection_id,
        connectionGrantRevision: folder.connection_grant_revision,
        folderId: folder.folder_id,
        folderGrantRevision: folder.folder_grant_revision,
        folderName: folder.folder_name,
      });
      if (!ok) throw forbidden('email observation authorization revoked');
    }
  }
}

export async function authorizeSliceOrigin(
  client: PoolClient,
  ctx: ToolContext,
  row: ContextSourceMetadata,
  scope: BotScope | undefined,
  knownSources?: ReadonlyMap<string, ContextSourceMetadata>,
): Promise<void> {
  if (row.kind !== 'context_slice') return;
  if (row.tool_id !== 'read_run_observation') throw contextSourceCorrupt();
  const parsed = HarnessObservationSchema.safeParse({
    view: 'projected',
    invocation_id: row.invocation_id,
    tool_id: row.tool_id,
    outcome: 'ok',
    source: { ...(row.source as object), result_version: 1, omitted: true },
  });
  if (
    !parsed.success ||
    parsed.data.view !== 'projected' ||
    parsed.data.source.kind !== 'context_slice'
  )
    throw contextSourceCorrupt();
  const source = parsed.data.source;
  const origin =
    knownSources?.get(source.source_invocation_id) ??
    (await readContextSourceMetadata(client, ctx, [source.source_invocation_id])).get(
      source.source_invocation_id,
    );
  if (!origin || origin.state !== 'completed') throw forbidden();
  await authorizeContextSource(client, ctx, origin, scope);
  if (
    !origin.shape_valid ||
    origin.result_status !== 'ok' ||
    origin.outcome_kind !== 'success' ||
    origin.kind !== source.source_kind ||
    origin.tool_id !== source.source_tool_id ||
    origin.result_version !== source.source_result_version
  )
    throw contextSourceCorrupt();
  const original = HarnessObservationSchema.safeParse({
    view: 'projected',
    invocation_id: origin.invocation_id,
    tool_id: origin.tool_id,
    outcome: 'ok',
    source: { ...(origin.source as object), result_version: 1, omitted: true },
  });
  if (!original.success || original.data.view !== 'projected') throw contextSourceCorrupt();
  const fact = original.data.source;
  if ('workspace_id' in fact && source.workspace_id !== fact.workspace_id)
    throw contextSourceCorrupt();
  let total: number;
  if (
    fact.kind === 'read' &&
    source.field === 'content' &&
    source.unit === 'unicode_scalar' &&
    source.path === fact.path &&
    source.version === fact.version &&
    source.byte_length === fact.byte_length
  ) {
    total = fact.content_total;
  } else if (fact.kind === 'list' && source.unit === 'items' && source.field === 'entries') {
    total = fact.entries_total;
  } else if (fact.kind === 'search' && source.unit === 'items' && source.field === 'matches') {
    total = fact.matches_total;
  } else if (
    (fact.kind === 'list' || fact.kind === 'search') &&
    source.unit === 'items' &&
    source.field === 'failures'
  ) {
    total = fact.failures_total;
  } else throw contextSourceCorrupt();
  if (
    source.total !== total ||
    source.end < source.offset ||
    source.end - source.offset !== row.slice_length ||
    source.has_more !== source.end < total ||
    (source.offset < total && (source.end === source.offset || source.end > total)) ||
    (source.offset >= total && (source.end !== source.offset || source.has_more))
  )
    throw contextSourceCorrupt();
}

// Used before both initial acceptance and completed-page replay. No pool or
// locks: the caller supplies its existing transaction/Run authority boundary.
export async function assertContextSourceAuthorized(
  client: PoolClient,
  ctx: ToolContext,
  invocationId: string,
): Promise<ContextSourceMetadata> {
  if (!(await isActiveOwner(client, ctx.ownerId, { lock: 'share' })))
    throw forbidden('owner authorization revoked');
  const row = (await readContextSourceMetadata(client, ctx, [invocationId])).get(invocationId);
  if (!row || row.state !== 'completed') throw forbidden();
  // Acquire lockOwner BEFORE lockRunBotScope regardless of frozen account memory.
  await lockOwner(client, ctx.ownerId);
  await assertAccountMemoryScopeForRun(client, ctx);
  const scope = await lockRunBotScope(client, ctx);
  await readRunSkillScope(client, ctx, scope);
  await authorizeContextSource(client, ctx, row, scope);
  if (row.result_version !== 1 || !row.shape_valid) throw contextSourceCorrupt();
  await authorizeSliceOrigin(client, ctx, row, scope);
  return row;
}

/** Reauthorize already hydrated observations immediately before local disclosure.
 * The caller holds the attempt/Run or compact eligibility lock. No body reads. */
export async function assertContextSourcesAuthorized(
  client: PoolClient,
  ctx: ToolContext,
  invocationIds: readonly string[],
): Promise<void> {
  if (!(await isActiveOwner(client, ctx.ownerId, { lock: 'share' })))
    throw forbidden('owner authorization revoked');
  if (!invocationIds.length) return;
  // Acquire lockOwner BEFORE lockRunBotScope regardless of frozen account memory.
  await lockOwner(client, ctx.ownerId);
  await assertAccountMemoryScopeForRun(client, ctx);
  const scope = await lockRunBotScope(client, ctx);
  await readRunSkillScope(client, ctx, scope);
  const metadata = await readContextSourceMetadata(client, ctx, invocationIds);
  let privateContent = false;
  for (const id of invocationIds) {
    const row = metadata.get(id);
    if (!row || row.state !== 'completed') throw contextSourceCorrupt();
    await authorizeContextSource(client, ctx, row, scope);
    if (row.result_version !== 1 || !row.shape_valid) throw contextSourceCorrupt();
    await authorizeSliceOrigin(client, ctx, row, scope, metadata);
    if (row.tool_id === 'feishu_docx_read' && row.outcome_kind === 'success') {
      if (row.kind !== 'feishu_docx_read' || row.result_status !== 'ok')
        throw contextSourceCorrupt();
      if (!ctx.feishuDocx || !isDeepStrictEqual(row.frozen_context?.feishuDocx, ctx.feishuDocx))
        throw forbidden('Feishu observation authorization expired');
      privateContent = true;
    }
  }
  if (privateContent) await requireCurrentFeishuBotAuthority(client, ctx);
}

/** Successful Docx receipts have one canonical body in the v8 native units.
 * Confirm the saved observation against the accepted local receipt before
 * omitting its duplicate from start.observations. Older protocols keep it. */
export function omitRetainedDocxObservations(
  snapshot: HarnessR3Snapshot,
  observations: HarnessObservation[],
): HarnessObservation[] {
  const units = snapshot.native_state.units;
  if (units.length !== snapshot.tool_refs.length || units.length !== observations.length)
    throw contextSourceCorrupt();
  return observations.filter((observation, i) => {
    const saved = units[i]!;
    if (
      observation.invocation_id !== snapshot.tool_refs[i] ||
      saved.observation.invocation_id !== observation.invocation_id ||
      saved.observation.tool_id !== observation.tool_id
    )
      throw contextSourceCorrupt();
    if (
      observation.tool_id !== 'feishu_docx_read' ||
      observation.view !== 'full' ||
      observation.result.status !== 'ok'
    )
      return true;
    if (
      observation.result.result.kind !== 'feishu_docx_read' ||
      saved.projected ||
      !isDeepStrictEqual(saved.observation, observation)
    )
      throw contextSourceCorrupt();
    return false;
  });
}

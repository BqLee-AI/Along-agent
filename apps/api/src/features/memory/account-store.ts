import { createHash, randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import { withOwnerTransaction } from '../../db/transaction.js';
import {
  ApplicationError,
  forbidden,
  notFound,
  stateConflict,
  unauthorized,
} from '../../platform/errors.js';
import { assertWritableBot, lockPersonalBot } from '../bots/public.js';
import {
  assertFeatureEnabled,
  isBillingEnabled,
  resolveEffectiveEntitlements,
} from '../entitlements/public.js';
import {
  readAccountLearningSource,
  readOwnedChatMemorySource,
} from '../conversations/account-learning-source.js';
import { isActiveOwner, lockViewerAccess, type ViewerAuthKind } from '../identity/public.js';
import {
  lockOwner,
  resolveSelection,
  type AccountInferenceBinding,
} from '../model-providers/public.js';
import type { EvidenceRef } from '../office-connectors/public.js';
import { normalizeTriggerHints } from './recall/lexical.js';

export const accountMemoryCategory = z.enum([
  'project',
  'person',
  'goal',
  'preference',
  'responsibility',
]);
export const accountMemoryDisclosureScope = z.enum(['private_readonly', 'work_preference']);
export type AccountMemoryDisclosureScope = z.infer<typeof accountMemoryDisclosureScope>;
export const accountMemoryFields = z
  .object({
    category: accountMemoryCategory,
    title: z.string().trim().min(1).max(120),
    summary: z.string().trim().min(1).max(700),
    scope: z.string().trim().max(160),
  })
  .strict();
export type MemoryFields = z.infer<typeof accountMemoryFields>;
export type AccountMemoryRef = { id: string; revision: number };
export type MessageSource = { ownerId: string; conversationId: string; messageId: string };
export type LearningSource =
  | { kind: 'chat'; conversationId: string; messageId: string }
  | ({ kind: 'office' } & EvidenceRef);
export type ManualMemorySource =
  | { kind: 'chat'; conversationId: string; messageId: string }
  | { kind: 'webpage'; title: string; url: string };
export type MemoryEvidence =
  | (LearningSource & {
      epoch: string;
      sourceKey: string;
      observedAt: string;
      modifiedAt?: string | null;
      document?: { title: string; url: string | null };
      paragraphIds?: string[];
    })
  | {
      kind: 'webpage';
      title: string;
      url: string;
      epoch: 'manual';
      sourceKey: string;
      observedAt: string;
    };
export type MemoryRow = MemoryFields &
  AccountMemoryRef & {
    disclosure_scope: AccountMemoryDisclosureScope;
    trigger_hints: string[];
    evidence: MemoryEvidence[];
    created_at: Date;
  };
export type Settings = {
  revision: number;
  chat_epoch: string | null;
  office_epoch: string | null;
  binding: AccountInferenceBinding | null;
  binding_epoch: string | null;
  office_stamp: string | null;
  auto_managed: boolean;
};

export function sameBinding(a: AccountInferenceBinding | null, b: AccountInferenceBinding | null) {
  return (
    a?.provider_id === b?.provider_id &&
    a?.model_id === b?.model_id &&
    a?.version_id === b?.version_id
  );
}

export function destinationOf(binding: AccountInferenceBinding): AccountInferenceBinding {
  const { provider_id, model_id, version_id } = binding;
  return { provider_id, model_id, version_id };
}

/**
 * Deterministic UUIDv5-shaped epoch shared between fallback default-grant reads (when no
 * `account_memory_settings` row exists yet) and the first automatic/lazy materialization
 * for that exact binding, so standing-task authorization snapshots remain valid across
 * first materialization and rotate cleanly on any actual model change or revocation.
 */
function defaultBindingEpoch(ownerId: string, binding: AccountInferenceBinding): string {
  const hex = createHash('sha256')
    .update(
      JSON.stringify([
        'account-memory-default-binding/1',
        ownerId,
        binding.provider_id,
        binding.model_id,
        binding.version_id,
      ]),
    )
    .digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

export function effectiveBindingEpoch(
  ownerId: string,
  settings: Settings | null,
  effectiveBinding: AccountInferenceBinding | null,
): string | null {
  if (settings?.binding_epoch) return settings.binding_epoch;
  if (!effectiveBinding) return null;
  return defaultBindingEpoch(ownerId, effectiveBinding);
}

export async function readSettings(
  client: PoolClient,
  ownerId: string,
  lock: 'share' | 'update' = 'share',
): Promise<Settings | null> {
  const { rows } = await client.query<Settings>(
    `SELECT revision,chat_epoch,office_epoch,binding,binding_epoch,office_stamp,auto_managed FROM account_memory_settings
     WHERE owner_id=$1 ${lock === 'update' ? 'FOR UPDATE' : 'FOR SHARE'}`,
    [ownerId],
  );
  return rows[0] ?? null;
}

export async function resolveDefaultBinding(
  client: PoolClient,
  ownerId: string,
): Promise<{ binding: AccountInferenceBinding; providerName: string } | null> {
  try {
    const selected = await resolveSelection(client, ownerId, null);
    return { binding: destinationOf(selected), providerName: selected.provider_name };
  } catch (error) {
    if (
      error instanceof ApplicationError &&
      ['FORBIDDEN', 'NOT_FOUND', 'STATE_CONFLICT'].includes(error.errorCode)
    )
      return null;
    throw error;
  }
}

export async function readAccountInferenceGrant(client: PoolClient, ownerId: string) {
  if (!(await isActiveOwner(client, ownerId, { lock: 'share' }))) return null;
  await lockOwner(client, ownerId);
  const settings = await readSettings(client, ownerId);
  // Owners who have not explicitly restricted memory settings default to their active default model.
  if (!settings) {
    const fallback = await resolveDefaultBinding(client, ownerId);
    return fallback && { ...fallback, epoch: defaultBindingEpoch(ownerId, fallback.binding) };
  }
  if (!settings.binding_epoch) return null;
  // Auto-managed inherited grants must always match the live global default so clearing or
  // removing the default model revokes authorization immediately even before reconciliation.
  if (settings.auto_managed) {
    const liveDefault = await resolveDefaultBinding(client, ownerId);
    if (!liveDefault || !sameBinding(liveDefault.binding, settings.binding)) return null;
    return { ...liveDefault, epoch: settings.binding_epoch };
  }
  const selected = await validMemorySelection(client, ownerId, settings.binding);
  return selected && { ...selected, epoch: settings.binding_epoch };
}

async function validMemorySelection(
  client: PoolClient,
  ownerId: string,
  binding: AccountInferenceBinding | null | undefined,
) {
  if (!binding) return null;
  try {
    const selected = await resolveSelection(client, ownerId, binding);
    return sameBinding(selected, binding)
      ? { binding, providerName: selected.provider_name }
      : null;
  } catch (error) {
    if (
      error instanceof ApplicationError &&
      ['FORBIDDEN', 'NOT_FOUND', 'STATE_CONFLICT'].includes(error.errorCode)
    )
      return null;
    throw error;
  }
}

export async function readAccountMemoryBinding(client: PoolClient, ownerId: string) {
  return (await readAccountInferenceGrant(client, ownerId))?.binding ?? null;
}

export async function readMemoryBoundary(
  pool: Pool,
  ownerId: string,
): Promise<{
  binding: AccountInferenceBinding | null;
  learningEnabled: boolean;
  chat: boolean;
  office: boolean;
}> {
  return withOwnerTransaction(pool, ownerId, async (client) => {
    if (!(await isActiveOwner(client, ownerId, { lock: 'share' })))
      return { binding: null, learningEnabled: false, chat: false, office: false };
    await lockOwner(client, ownerId);
    const settings = await readSettings(client, ownerId);
    if (!settings) {
      const fallback = await resolveDefaultBinding(client, ownerId);
      if (!fallback) return { binding: null, learningEnabled: false, chat: false, office: false };
      return { binding: fallback.binding, learningEnabled: true, chat: true, office: true };
    }
    const chat = !!settings.chat_epoch;
    const office = !!settings.office_epoch;
    if (settings.auto_managed) {
      const liveDefault = await resolveDefaultBinding(client, ownerId);
      if (!liveDefault || !sameBinding(liveDefault.binding, settings.binding))
        return { binding: null, learningEnabled: false, chat: false, office: false };
      return { binding: liveDefault.binding, learningEnabled: chat || office, chat, office };
    }
    const selected = await validMemorySelection(client, ownerId, settings.binding);
    const binding = selected?.binding ?? null;
    return { binding, learningEnabled: chat || office, chat, office };
  });
}

/**
 * Reconcile an owner's auto-managed account memory grant inside an already owner-locked
 * transaction (`lockOwner(client, ownerId)` held by caller). Preserves explicit user
 * settings (`auto_managed = false`) and revokes inherited grants atomically when the
 * global default model is cleared or disabled.
 */
export async function syncDefaultAccountMemoryGrantInTx(
  client: PoolClient,
  ownerId: string,
  options?: { wakeOffice?: boolean },
): Promise<void> {
  const active = await client.query(`SELECT 1 FROM users WHERE id=$1 AND status='active'`, [
    ownerId,
  ]);
  if (active.rowCount !== 1) return;
  const fallback = await resolveDefaultBinding(client, ownerId);
  const current = await readSettings(client, ownerId, 'update');
  // Never overwrite an explicitly user-saved destination or explicit opt-out.
  if (current && !current.auto_managed) return;
  if (!fallback) {
    // Persist a revoked auto_managed row even when no row existed yet so clearing an
    // unmaterialized default grant prevents re-selecting the same model later from
    // recreating the deterministic fallback epoch and resurrecting old standing tasks.
    if (!current) {
      await client.query(
        `INSERT INTO account_memory_settings(owner_id,chat_epoch,office_epoch,binding,binding_epoch,auto_managed)
         VALUES($1,NULL,NULL,NULL,NULL,true) ON CONFLICT(owner_id) DO NOTHING`,
        [ownerId],
      );
      return;
    }
    if (!current.chat_epoch && !current.office_epoch && !current.binding) return;
    // Global default was cleared: revoke the auto-inherited grant and invalidate its epochs.
    await client.query(
      `UPDATE account_memory_settings
       SET revision=revision+1, chat_epoch=NULL, office_epoch=NULL,
           binding=NULL, binding_epoch=NULL, office_stamp=NULL
       WHERE owner_id=$1 AND auto_managed=true`,
      [ownerId],
    );
    return;
  }
  const unchanged = sameBinding(fallback.binding, current?.binding ?? null);
  const chatEpoch = current?.chat_epoch ?? randomUUID();
  const officeEpoch = current?.office_epoch ?? randomUUID();
  if (
    current &&
    unchanged &&
    chatEpoch === current.chat_epoch &&
    officeEpoch === current.office_epoch
  ) {
    if (options?.wakeOffice && current.office_epoch) {
      await client.query(
        'UPDATE account_memory_settings SET office_due_at=now() WHERE owner_id=$1',
        [ownerId],
      );
    }
    return;
  }
  const nextBindingEpoch = !current
    ? defaultBindingEpoch(ownerId, fallback.binding)
    : unchanged
      ? current.binding_epoch
      : randomUUID();
  await client.query(
    `INSERT INTO account_memory_settings(owner_id,chat_epoch,office_epoch,binding,binding_epoch,auto_managed)
     VALUES($1,$2,$3,$4,$5,true)
     ON CONFLICT(owner_id) DO UPDATE SET
       revision=account_memory_settings.revision+1,
       chat_epoch=EXCLUDED.chat_epoch,
       office_epoch=EXCLUDED.office_epoch,
       binding=EXCLUDED.binding,
       binding_epoch=EXCLUDED.binding_epoch,
       auto_managed=true,
       office_stamp=CASE WHEN account_memory_settings.office_epoch=EXCLUDED.office_epoch
                         THEN account_memory_settings.office_stamp END,
       office_due_at=now()`,
    [ownerId, chatEpoch, officeEpoch, fallback.binding, nextBindingEpoch],
  );
}

/**
 * Automatically grants/refreshes account memory learning & recall on the owner's configured
 * default model without requiring a manual consent step, while strictly preserving explicit
 * user-selected destinations and opt-outs (`auto_managed = false`), and revoking inherited
 * grants whenever the global default model is cleared.
 */
export async function syncDefaultAccountMemoryGrant(
  pool: Pool,
  ownerId: string,
  options?: { wakeOffice?: boolean },
): Promise<void> {
  await withOwnerTransaction(pool, ownerId, async (client) => {
    if (!(await isActiveOwner(client, ownerId, { lock: 'share' }))) return;
    await lockOwner(client, ownerId);
    await syncDefaultAccountMemoryGrantInTx(client, ownerId, options);
  });
}

export function settingsView(settings: Settings | null) {
  return {
    revision: settings?.revision ?? 0,
    chat: !!settings?.chat_epoch,
    office: !!settings?.office_epoch,
    binding: settings?.binding ?? null,
  };
}

export async function saveSettings(
  pool: Pool,
  ownerId: string,
  input: {
    expectedRevision: number;
    chat: boolean;
    office: boolean;
    model: { provider_id: string; model_id: string } | null;
  },
) {
  return withOwnerTransaction(pool, ownerId, async (client) => {
    if (!(await isActiveOwner(client, ownerId, { lock: 'share' }))) throw forbidden();
    // Take the same destination lock before the memory lock as inference does. A
    // missing settings row has no row lock yet, so this also serializes first grants.
    await lockOwner(client, ownerId);
    const current = await readSettings(client, ownerId);
    if ((current?.revision ?? 0) !== input.expectedRevision)
      throw stateConflict('memory settings changed');
    if (input.chat || input.office)
      await assertFeatureEnabled(client, ownerId, 'accountMemoryLearningEnabled');
    const binding = input.model
      ? destinationOf(await resolveSelection(client, ownerId, input.model))
      : null;
    if (!binding && (input.chat || input.office))
      throw stateConflict('approve a model destination before enabling learning');
    const unchanged = sameBinding(binding, current?.binding ?? null);
    const chatEpoch = input.chat ? (current?.chat_epoch ?? randomUUID()) : null;
    const officeEpoch = input.office ? (current?.office_epoch ?? randomUUID()) : null;
    if (
      current &&
      !current.auto_managed &&
      unchanged &&
      chatEpoch === current.chat_epoch &&
      officeEpoch === current.office_epoch
    )
      return settingsView(current);
    const { rows } = await client.query<Settings>(
      `INSERT INTO account_memory_settings(owner_id,chat_epoch,office_epoch,binding,binding_epoch,auto_managed) VALUES($1,$2,$3,$4,$5,false)
       ON CONFLICT(owner_id) DO UPDATE SET revision=account_memory_settings.revision+1,
          chat_epoch=EXCLUDED.chat_epoch,office_epoch=EXCLUDED.office_epoch,binding=EXCLUDED.binding,
          binding_epoch=EXCLUDED.binding_epoch,auto_managed=false,
          office_stamp=CASE WHEN account_memory_settings.office_epoch=EXCLUDED.office_epoch
                            THEN account_memory_settings.office_stamp END,
          office_due_at=now()
       RETURNING revision,chat_epoch,office_epoch,binding,binding_epoch,office_stamp,auto_managed`,
      [
        ownerId,
        chatEpoch,
        officeEpoch,
        binding,
        binding ? (unchanged ? current?.binding_epoch : randomUUID()) : null,
      ],
    );
    return settingsView(rows[0]!);
  });
}

export function sourceKey(source: LearningSource) {
  return createHash('sha256')
    .update(
      JSON.stringify(
        source.kind === 'chat'
          ? ['chat', source.messageId]
          : ['office', source.sourceId, source.version],
      ),
    )
    .digest('hex');
}

export async function qualifiedBot(client: PoolClient, ownerId: string, botId: string) {
  const bot = await lockPersonalBot(client, ownerId, botId);
  if (!bot) throw notFound('Bot not found');
  await assertWritableBot(client, ownerId, botId);
  return bot;
}

export async function readChatSource(
  client: PoolClient,
  ownerId: string,
  source: Extract<LearningSource, { kind: 'chat' }>,
) {
  const message = await readAccountLearningSource(client, { ownerId, ...source });
  await qualifiedBot(client, ownerId, message.bot_id);
  return message.content;
}

export async function enqueueLearningMessage(
  client: PoolClient,
  { ownerId, conversationId, messageId }: MessageSource,
) {
  if (!(await isActiveOwner(client, ownerId, { lock: 'share' }))) return;
  await lockOwner(client, ownerId);
  // Do not queue messages for retroactive learning when the account regains access.
  if (
    isBillingEnabled() &&
    !(await resolveEffectiveEntitlements(client, ownerId)).limits.accountMemoryLearningEnabled
  )
    return;
  let settings = await readSettings(client, ownerId);
  // Lazily materialize default memory settings when an owner has a global default model configured,
  // preserving the exact deterministic binding_epoch used by fallback reads so standing-task
  // snapshots created before first materialization remain valid.
  if (!settings) {
    const fallback = await resolveDefaultBinding(client, ownerId);
    if (!fallback) return;
    await client.query(
      `INSERT INTO account_memory_settings(owner_id,chat_epoch,office_epoch,binding,binding_epoch,auto_managed)
       VALUES($1,$2,$3,$4,$5,true) ON CONFLICT(owner_id) DO NOTHING`,
      [
        ownerId,
        randomUUID(),
        randomUUID(),
        fallback.binding,
        defaultBindingEpoch(ownerId, fallback.binding),
      ],
    );
    settings = await readSettings(client, ownerId);
  }
  if (!settings?.chat_epoch || !settings.binding) return;
  if (settings.auto_managed) {
    const liveDefault = await resolveDefaultBinding(client, ownerId);
    if (!liveDefault || !sameBinding(liveDefault.binding, settings.binding)) return;
  }
  const source = { kind: 'chat' as const, conversationId, messageId };
  try {
    if (!sameBinding(await resolveSelection(client, ownerId, settings.binding), settings.binding))
      return;
    await readChatSource(client, ownerId, source);
  } catch (error) {
    if (
      error instanceof ApplicationError &&
      ['FORBIDDEN', 'NOT_FOUND', 'STATE_CONFLICT'].includes(error.errorCode)
    )
      return;
    throw error;
  }
  await enqueueSource(client, ownerId, settings.chat_epoch, source);
}

export async function enqueueSource(
  client: PoolClient,
  ownerId: string,
  epoch: string,
  source: LearningSource,
) {
  const key = sourceKey(source);
  // A new permission or consent epoch must not rederive a previously seen
  // revision; a genuinely changed document has a different source key.
  await client.query(
    `INSERT INTO account_memory_learning_jobs(owner_id,epoch,source_key,source)
     SELECT $1,$2,$3,$4 WHERE NOT EXISTS(
       SELECT 1 FROM account_memory_suppressed_sources WHERE owner_id=$1 AND source_key=$3
     ) ON CONFLICT DO NOTHING`,
    [ownerId, epoch, key, source],
  );
}

export const revisionProjection = `m.id,r.revision,r.category,r.title,r.summary,r.scope,r.disclosure_scope,r.trigger_hints,r.evidence,r.created_at`;
export const currentRevision = `FROM account_memory_items m JOIN account_memory_revisions r
  ON (r.owner_id,r.item_id,r.revision)=(m.owner_id,m.id,m.current_revision)`;

export async function appendRevision(
  client: PoolClient,
  ownerId: string,
  id: string,
  revision: number,
  fields: MemoryFields,
  evidence: readonly MemoryEvidence[],
  disclosureScope: AccountMemoryDisclosureScope = 'private_readonly',
  triggerHints: readonly string[] = [],
) {
  const hints = normalizeTriggerHints(triggerHints);
  await client.query(
    `INSERT INTO account_memory_revisions(owner_id,item_id,revision,category,title,summary,scope,disclosure_scope,trigger_hints,evidence)
     VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
    [
      ownerId,
      id,
      revision,
      fields.category,
      fields.title,
      fields.summary,
      fields.scope,
      disclosureScope,
      hints,
      JSON.stringify(evidence),
    ],
  );
  if (revision > 1)
    await client.query(
      'UPDATE account_memory_items SET current_revision=$3 WHERE owner_id=$1 AND id=$2',
      [ownerId, id, revision],
    );
}

export interface SharedMemoryViewer {
  sessionId: string | null;
  extensionTokenId: string | null;
  authKind: ViewerAuthKind;
}

export async function createSharedMemory(
  pool: Pool,
  ownerId: string,
  requestId: string,
  fields: MemoryFields,
  options?: {
    source?: ManualMemorySource;
    viewer?: SharedMemoryViewer;
    disclosureScope?: AccountMemoryDisclosureScope;
    triggerHints?: readonly string[];
  },
) {
  const disclosureScope: AccountMemoryDisclosureScope =
    options?.disclosureScope ?? 'private_readonly';
  const triggerHints = normalizeTriggerHints(options?.triggerHints);
  return withOwnerTransaction(pool, ownerId, async (client) => {
    const viewer = options?.viewer;
    if (viewer && (viewer.authKind === 'extension_token' || viewer.extensionTokenId !== null)) {
      if (
        !(await lockViewerAccess(
          client,
          ownerId,
          viewer.sessionId,
          viewer.extensionTokenId,
          viewer.authKind,
        ))
      ) {
        throw unauthorized();
      }
    } else if (!(await isActiveOwner(client, ownerId, { lock: 'share' }))) {
      throw forbidden();
    }
    await lockOwner(client, ownerId);
    const hashPayload =
      options?.source || disclosureScope !== 'private_readonly' || triggerHints.length > 0
        ? {
            fields,
            ...(options?.source ? { source: options.source } : {}),
            ...(disclosureScope !== 'private_readonly' ? { disclosureScope } : {}),
            ...(triggerHints.length > 0 ? { triggerHints } : {}),
          }
        : fields;
    const hash = createHash('sha256').update(JSON.stringify(hashPayload)).digest('hex');
    const {
      rows: [existing],
    } = await client.query<{ item_id: string; payload_hash: string }>(
      `SELECT item_id,payload_hash FROM account_memory_manual_requests WHERE owner_id=$1 AND request_id=$2`,
      [ownerId, requestId],
    );
    if (existing) {
      if (existing.payload_hash !== hash) throw stateConflict('shared memory request changed');
      const {
        rows: [item],
      } = await client.query<AccountMemoryRef>(
        'SELECT id,current_revision AS revision FROM account_memory_items WHERE owner_id=$1 AND id=$2 AND NOT forgotten',
        [ownerId, existing.item_id],
      );
      if (!item) throw stateConflict('shared memory has been forgotten');
      return item;
    }
    const evidence: MemoryEvidence[] = [];
    if (options?.source) {
      const nowIso = (
        await client.query<{ now: Date }>('SELECT clock_timestamp() AS now')
      ).rows[0]!.now.toISOString();
      if (options.source.kind === 'chat') {
        const message = await readOwnedChatMemorySource(client, {
          ownerId,
          conversationId: options.source.conversationId,
          messageId: options.source.messageId,
        });
        await qualifiedBot(client, ownerId, message.bot_id);
        evidence.push({
          kind: 'chat',
          conversationId: options.source.conversationId,
          messageId: options.source.messageId,
          epoch: 'manual',
          sourceKey: createHash('sha256')
            .update(
              JSON.stringify([
                'manual-chat',
                options.source.conversationId,
                options.source.messageId,
              ]),
            )
            .digest('hex'),
          observedAt: nowIso,
        });
      } else {
        evidence.push({
          kind: 'webpage',
          title: options.source.title,
          url: options.source.url,
          epoch: 'manual',
          sourceKey: createHash('sha256')
            .update(JSON.stringify(['manual-webpage', options.source.url, options.source.title]))
            .digest('hex'),
          observedAt: nowIso,
        });
      }
    }
    const id = randomUUID();
    await client.query('INSERT INTO account_memory_items(id,owner_id,topic_key) VALUES($1,$2,$3)', [
      id,
      ownerId,
      `manual:${id}`,
    ]);
    await appendRevision(client, ownerId, id, 1, fields, evidence, disclosureScope, triggerHints);
    await client.query(
      'INSERT INTO account_memory_manual_requests(owner_id,request_id,item_id,payload_hash) VALUES($1,$2,$3,$4)',
      [ownerId, requestId, id, hash],
    );
    return { id, revision: 1 };
  });
}

export async function changeSharedMemory(
  pool: Pool,
  ownerId: string,
  ref: AccountMemoryRef,
  fields: MemoryFields | null,
  options?: {
    disclosureScope?: AccountMemoryDisclosureScope;
    triggerHints?: readonly string[];
  },
) {
  return withOwnerTransaction(pool, ownerId, async (client) => {
    if (!(await isActiveOwner(client, ownerId, { lock: 'share' }))) throw forbidden();
    await lockOwner(client, ownerId);
    const {
      rows: [item],
    } = await client.query<{ current_revision: number; forgotten: boolean }>(
      'SELECT current_revision,forgotten FROM account_memory_items WHERE owner_id=$1 AND id=$2 FOR UPDATE',
      [ownerId, ref.id],
    );
    if (!item) throw notFound('memory not found');
    if (item.current_revision !== ref.revision) throw stateConflict('memory revision changed');
    if (item.forgotten && fields) throw notFound('memory not found');
    if (!item.forgotten) {
      // Use every prior source, not only the current revision: a different grant
      // or slightly different model label must not cause the same material to replay.
      await client.query(
        `INSERT INTO account_memory_suppressed_sources(owner_id,source_key)
         SELECT $1,e->>'sourceKey' FROM account_memory_revisions r CROSS JOIN LATERAL jsonb_array_elements(r.evidence) e
         WHERE r.owner_id=$1 AND r.item_id=$2 ON CONFLICT DO NOTHING`,
        [ownerId, ref.id],
      );
      if (fields) {
        // Fail closed: correcting text without an explicit disclosureScope always resets
        // the new revision to `private_readonly`, preventing legacy editors from silently
        // keeping `work_preference` after the user writes newly sensitive content.
        const nextScope: AccountMemoryDisclosureScope =
          options?.disclosureScope ?? 'private_readonly';
        // Reset triggerHints when omitted on rewrite so stale cues from superseded text
        // do not keep falsely firing on the new revision.
        await appendRevision(
          client,
          ownerId,
          ref.id,
          ref.revision + 1,
          fields,
          [],
          nextScope,
          options?.triggerHints ?? [],
        );
      } else {
        await client.query(
          'UPDATE account_memory_items SET forgotten=true WHERE owner_id=$1 AND id=$2',
          [ownerId, ref.id],
        );
        await client.query(
          'DELETE FROM account_memory_revisions WHERE owner_id=$1 AND item_id=$2',
          [ownerId, ref.id],
        );
      }
    }
    return { id: ref.id, revision: fields ? ref.revision + 1 : ref.revision };
  });
}

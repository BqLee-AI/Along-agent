import type { PoolClient } from 'pg';
import { forbidden, notReady } from '../../platform/errors.js';
import type { OfficeLearning } from '../office-connectors/public.js';
import { eligibleLocalEvidence, type LocalOffice } from './account-evidence.js';
import {
  currentRows,
  memoryCandidates,
  type SharedMemoryScope,
} from './account-recall.js';
import { STANDING_MEMORY_FREEZE_LIMIT } from './budget.js';
import {
  currentRevision,
  readSettings,
  type AccountMemoryRef,
  type MemoryEvidence,
} from './account-store.js';

type Support =
  | Pick<
      Extract<MemoryEvidence, { kind: 'chat' }>,
      'kind' | 'conversationId' | 'messageId' | 'epoch'
    >
  | Pick<
      Extract<MemoryEvidence, { kind: 'office' }>,
      'kind' | 'sourceId' | 'version' | 'permissionVersion' | 'epoch'
    >
  | Pick<Extract<MemoryEvidence, { kind: 'webpage' }>, 'kind' | 'title' | 'url' | 'epoch'>;
export type StandingMemoryRef = AccountMemoryRef & { support: Support | null };

function exactSupport(ref: Support, evidence: MemoryEvidence) {
  if (ref.epoch !== evidence.epoch) return false;
  if (ref.kind === 'chat' && evidence.kind === 'chat')
    return ref.conversationId === evidence.conversationId && ref.messageId === evidence.messageId;
  if (ref.kind === 'webpage' && evidence.kind === 'webpage')
    return ref.url === evidence.url && ref.title === evidence.title;
  return (
    ref.kind === 'office' &&
    evidence.kind === 'office' &&
    ref.sourceId === evidence.sourceId &&
    ref.version === evidence.version &&
    ref.permissionVersion === evidence.permissionVersion
  );
}

function freezeSupport(evidence: MemoryEvidence): Support {
  const { kind, epoch } = evidence;
  if (kind === 'chat')
    return { kind, epoch, conversationId: evidence.conversationId, messageId: evidence.messageId };
  if (kind === 'webpage') return { kind, epoch, title: evidence.title, url: evidence.url };
  return {
    kind,
    epoch,
    sourceId: evidence.sourceId,
    version: evidence.version,
    permissionVersion: evidence.permissionVersion,
  };
}

/** A confirmation can use only these presently eligible memory revisions, not a future recall. */
export async function freezeStandingMemory(
  client: PoolClient,
  scope: SharedMemoryScope,
  office: LocalOffice,
): Promise<StandingMemoryRef[]> {
  const { rows } = await memoryCandidates(client, scope, undefined, office);
  if (!rows.length) throw forbidden('没有可用于此常事的账号记忆。');
  return rows.slice(0, STANDING_MEMORY_FREEZE_LIMIT).map(({ id, revision, evidence }) => {
    const support =
      evidence.find(({ kind }) => kind === 'chat' || kind === 'webpage') ?? evidence[0];
    return { id, revision, support: support ? freezeSupport(support) : null };
  });
}

/** Recheck the exact supporting source used even if another one could support this revision. */
export async function assertStandingMemory(
  client: PoolClient,
  ownerId: string,
  refs: readonly StandingMemoryRef[],
  office: LocalOffice,
) {
  if (!refs.length) return;
  const settings = await readSettings(client, ownerId);
  // Admission rechecks evidence metadata without reading private memory prose before quota is reserved.
  const { rows } = await client.query<AccountMemoryRef & { evidence: MemoryEvidence[] }>(
    `SELECT m.id,r.revision,r.evidence ${currentRevision}
     WHERE m.owner_id=$1 AND NOT m.forgotten AND m.id=ANY($2::uuid[]) ORDER BY m.id FOR SHARE OF m`,
    [ownerId, refs.map(({ id }) => id)],
  );
  const byId = new Map(rows.map((row) => [row.id, row]));
  const checked = refs.flatMap((ref) => {
    const row = byId.get(ref.id);
    const support = ref.support;
    if (!row || row.revision !== ref.revision || (support === null && row.evidence.length))
      throw forbidden('账号记忆版本已失效。');
    const source = support ? row.evidence.find((item) => exactSupport(support, item)) : undefined;
    if (support && !source) throw forbidden('账号记忆依据已失效。');
    return source ?? [];
  });
  const eligible = await eligibleLocalEvidence(client, ownerId, checked, settings, office);
  if (checked.some((source) => !eligible.has(source))) throw forbidden('账号记忆依据已失效。');
}

/** Caller holds the authorization locks for these exact revisions. */
export async function readStandingMemory(
  client: PoolClient,
  ownerId: string,
  refs: readonly StandingMemoryRef[],
) {
  const rows = await currentRows(client, ownerId, refs);
  return rows.map((row) => {
    if (!row) throw forbidden('账号记忆版本已失效。');
    return row;
  });
}

export async function verifyStandingMemory(
  ownerId: string,
  refs: readonly StandingMemoryRef[],
  office: Pick<OfficeLearning, 'verifyEvidence'>,
  authorize?: () => Promise<void>,
) {
  const checked = new Set<string>();
  for (const { support } of refs) {
    if (support?.kind !== 'office') continue;
    const key = JSON.stringify([support.sourceId, support.permissionVersion, support.version]);
    if (checked.has(key)) continue;
    checked.add(key);
    await authorize?.();
    const status = await office.verifyEvidence(
      ownerId,
      support,
      AbortSignal.timeout(25_000),
      authorize,
      'standing',
    );
    if (status === 'ineligible') throw forbidden('账号记忆依据已失效。');
    if (status === 'unavailable') throw notReady('暂时无法核对账号记忆依据。');
  }
}

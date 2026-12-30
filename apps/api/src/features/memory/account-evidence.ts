import type { PoolClient } from 'pg';
import {
  eligibleAccountLearningSources,
  eligibleManualChatSources,
} from '../conversations/account-learning-source.js';
import {
  eligibleLocalOfficeEvidence,
  verifyLocalOfficeEvidence,
  type EvidenceEligibility,
  type OfficeLearning,
} from '../office-connectors/public.js';
import type { MemoryEvidence, Settings } from './account-store.js';

export type LocalOffice = Pick<OfficeLearning, 'verifyLocalEvidence' | 'eligibleLocalEvidence'>;
export type RecallOffice = LocalOffice &
  Pick<OfficeLearning, 'verifyEvidence' | 'createVerificationSession'>;
export type EvidenceVerification = { sources: MemoryEvidence[]; unavailable: MemoryEvidence[] };

export const LOCAL_MEMORY_EVIDENCE_KINDS = ['chat', 'webpage'] as const;

export function isLocalMemoryEvidence(
  source: MemoryEvidence,
): source is Extract<MemoryEvidence, { kind: (typeof LOCAL_MEMORY_EVIDENCE_KINDS)[number] }> {
  const kinds: readonly MemoryEvidence['kind'][] = LOCAL_MEMORY_EVIDENCE_KINDS;
  return kinds.includes(source.kind);
}

export const localOffice: LocalOffice = {
  eligibleLocalEvidence: eligibleLocalOfficeEvidence,
  verifyLocalEvidence: verifyLocalOfficeEvidence,
};

/** Batch exact local checks; a row can qualify via any one of its current sources. */
export async function eligibleLocalEvidence(
  client: PoolClient,
  ownerId: string,
  evidence: readonly MemoryEvidence[],
  settings: Settings | null,
  office: LocalOffice,
) {
  const chat: Extract<MemoryEvidence, { kind: 'chat' }>[] = [];
  const manualChat: Extract<MemoryEvidence, { kind: 'chat' }>[] = [];
  const documents: Extract<MemoryEvidence, { kind: 'office' }>[] = [];
  const manualWebpages: Extract<MemoryEvidence, { kind: 'webpage' }>[] = [];
  for (const source of evidence) {
    if (!isLocalMemoryEvidence(source)) {
      if (source.epoch === settings?.office_epoch) documents.push(source);
    } else if (source.kind === 'chat') {
      if (source.epoch === 'manual') manualChat.push(source);
      else if (source.epoch === settings?.chat_epoch) chat.push(source);
    } else if (source.epoch === 'manual') {
      manualWebpages.push(source);
    }
  }
  const eligible = new Set<MemoryEvidence>([
    ...(chat.length ? await eligibleAccountLearningSources(client, ownerId, chat) : []),
    ...(manualChat.length ? await eligibleManualChatSources(client, ownerId, manualChat) : []),
    ...manualWebpages,
  ]);
  if (documents.length) {
    if (office.eligibleLocalEvidence) {
      for (const source of await office.eligibleLocalEvidence(client, ownerId, documents))
        eligible.add(source);
    } else {
      // Custom connectors that expose only all-of verification can still express mixed eligibility.
      if (await office.verifyLocalEvidence(client, ownerId, documents)) {
        for (const source of documents) eligible.add(source);
      } else if (documents.length > 1) {
        for (const source of documents) {
          if (await office.verifyLocalEvidence(client, ownerId, [source])) eligible.add(source);
        }
      }
    }
  }
  return eligible;
}

/** Cache only for one operation, keyed by the exact office grant and document version. */
export function evidenceVerifier(
  ownerId: string,
  office: Pick<OfficeLearning, 'verifyEvidence' | 'createVerificationSession'>,
  beforeRequest?: () => Promise<void>,
  purpose?: 'memory',
) {
  const session = office.createVerificationSession?.() ?? office;
  const cache = new Map<string, Promise<EvidenceEligibility>>();
  return async (evidence: readonly MemoryEvidence[]): Promise<EvidenceVerification> => {
    const sources: MemoryEvidence[] = [];
    const unavailable: MemoryEvidence[] = [];
    for (const source of evidence) {
      if (isLocalMemoryEvidence(source)) {
        sources.push(source);
        continue;
      }
      const key = JSON.stringify([source.sourceId, source.version, source.permissionVersion]);
      let check = cache.get(key);
      if (!check) {
        check = session.verifyEvidence(ownerId, source, undefined, beforeRequest, purpose);
        cache.set(key, check);
      }
      const eligibility = await check;
      if (eligibility === 'eligible') sources.push(source);
      else if (eligibility === 'unavailable') unavailable.push(source);
    }
    return { sources, unavailable };
  };
}

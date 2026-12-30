import { normalizeEmailAddressIdentity } from './crypto.js';
import type { EmailHeaderStatus } from './provider.js';

/**
 * Host-frozen per-message evidence produced strictly from raw IMAP headers.
 * Never reconstructed from Markdown quotes, summaries, or model parameters.
 */
export interface EmailMessageEvidence {
  connectionId: string;
  folderId: string;
  folderName: string;
  uidValidity: number | null;
  uid: number;
  emailAddressNormalized: string;
  messageId: string | null;
  inReplyTo: readonly string[];
  references: readonly string[];
  headerStatus: EmailHeaderStatus;
}

export type EmailCorrelationResolution =
  | { kind: 'ok'; namespace: string; identity: string }
  | { kind: 'blocked'; reason: 'missing_correlation_identity' | 'ambiguous_correlation_identity' };

/**
 * Derive stable natural correlation identity for replying to a single email or
 * handling an explicitly thread-scoped delegation.
 *
 * Hard rules (B5):
 * - Uses `normalizeEmailAddressIdentity(sourceEmailAddress)` (local-part case preserved,
 *   domain lowercased). Never uses connection_id, grant_revision, IMAP host, folder, or UID.
 * - `Message-ID` is case-preserved; duplicate/conflict/malformed headers are `ambiguous`.
 * - Single-email replies never downgrade to thread mode when Message-ID is missing.
 * - Thread mode requires an unambiguous verified thread root (never blindly picks `references[0]`
 *   when headers conflict).
 */
export function resolveEmailReplyCorrelation(
  evidence: EmailMessageEvidence,
  mode: 'single' | 'thread',
): EmailCorrelationResolution {
  const email = normalizeEmailAddressIdentity(evidence.emailAddressNormalized);
  if (!email || !email.includes('@')) {
    return { kind: 'blocked', reason: 'missing_correlation_identity' };
  }
  if (evidence.headerStatus === 'ambiguous') {
    return { kind: 'blocked', reason: 'ambiguous_correlation_identity' };
  }
  if (mode === 'single') {
    if (evidence.headerStatus !== 'valid' || !evidence.messageId) {
      return { kind: 'blocked', reason: 'missing_correlation_identity' };
    }
    return {
      kind: 'ok',
      namespace: `email_reply:${email}`,
      identity: evidence.messageId,
    };
  }
  // Thread mode: require a single unambiguous root across References / In-Reply-To / Message-ID.
  if (evidence.references.length > 0) {
    const root = evidence.references[0]!;
    // If In-Reply-To names an unrelated message not present in References and distinct from root, treat as ambiguous.
    if (
      evidence.inReplyTo.length > 1 ||
      (evidence.inReplyTo.length === 1 &&
        evidence.inReplyTo[0] !== root &&
        !evidence.references.includes(evidence.inReplyTo[0]!))
    ) {
      return { kind: 'blocked', reason: 'ambiguous_correlation_identity' };
    }
    return {
      kind: 'ok',
      namespace: `email_thread:${email}`,
      identity: root,
    };
  }
  if (evidence.inReplyTo.length > 1) {
    return { kind: 'blocked', reason: 'ambiguous_correlation_identity' };
  }
  if (evidence.inReplyTo.length === 1) {
    return {
      kind: 'ok',
      namespace: `email_thread:${email}`,
      identity: evidence.inReplyTo[0]!,
    };
  }
  if (evidence.headerStatus === 'valid' && evidence.messageId) {
    return {
      kind: 'ok',
      namespace: `email_thread:${email}`,
      identity: evidence.messageId,
    };
  }
  return { kind: 'blocked', reason: 'missing_correlation_identity' };
}

export interface EmailFolderGrantRow {
  folder_id: string;
  connection_id: string;
  connection_grant_revision: string;
  folder_grant_revision: string;
  folder_name: string;
}

// Both the accepted payload and its context projection must carry UID validity,
// even when the mailbox explicitly reported it as unknown.
export function isEmailObservationFolder(
  raw: unknown,
): raw is EmailFolderGrantRow & { uid_validity: number | null } {
  if (!raw || typeof raw !== 'object') return false;
  const item = raw as Record<string, unknown>;
  return (
    typeof item.connection_id === 'string' &&
    typeof item.connection_grant_revision === 'string' &&
    typeof item.folder_id === 'string' &&
    typeof item.folder_grant_revision === 'string' &&
    typeof item.folder_name === 'string' &&
    Object.prototype.hasOwnProperty.call(item, 'uid_validity') &&
    (item.uid_validity === null ||
      (typeof item.uid_validity === 'number' &&
        Number.isInteger(item.uid_validity) &&
        item.uid_validity >= 0))
  );
}

export interface AcceptedEmailFolderRef {
  connectionId: string;
  connectionGrantRevision: string;
  folderId: string;
  folderGrantRevision: string;
  folderName: string;
  uidValidity: number | null;
}

/**
 * Unwrap an `email_search_read` `tool_invocations.accepted_result` row whether stored
 * as plain JSONB or as `json-base64/1` (used whenever a payload contains `\u0000`).
 * Returns `null` on corrupt/unexpected shapes so callers fail closed (P0-03).
 */
export function extractAcceptedEmailFolderRefs(
  acceptedResult: unknown,
): AcceptedEmailFolderRef[] | null {
  if (!acceptedResult || typeof acceptedResult !== 'object') return null;
  let logical: unknown = acceptedResult;
  const envelope = acceptedResult as Record<string, unknown>;
  if ('encoding' in envelope) {
    if (envelope.encoding !== 'json-base64/1' || typeof envelope.data !== 'string') {
      return null;
    }
    try {
      const decoded = Buffer.from(envelope.data, 'base64').toString('utf8');
      logical = JSON.parse(decoded);
    } catch {
      return null;
    }
  }
  if (!logical || typeof logical !== 'object') return null;
  const record = logical as Record<string, unknown>;
  if (record.status !== 'ok' || !record.result || typeof record.result !== 'object') {
    return null;
  }
  const result = record.result as Record<string, unknown>;
  if (
    result.kind !== 'email_search_read' ||
    !Array.isArray(result.folders) ||
    result.folders.length === 0
  ) {
    return null;
  }
  const refs: AcceptedEmailFolderRef[] = [];
  for (const item of result.folders) {
    if (!isEmailObservationFolder(item)) return null;
    refs.push({
      connectionId: item.connection_id,
      connectionGrantRevision: item.connection_grant_revision,
      folderId: item.folder_id,
      folderGrantRevision: item.folder_grant_revision,
      folderName: item.folder_name,
      uidValidity: item.uid_validity,
    });
  }
  return refs;
}

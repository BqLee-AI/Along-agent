import { z } from 'zod';
import type { OfficeWritePurpose } from '@along/contracts';
import type {
  BoundUpstreamReceipt,
  ExternalActionCapability,
  ExternalActionOutcome,
  TargetWriteAuthority,
} from '../../approvals/public.js';
import { FeishuWriteError, type FeishuWriteClient } from './feishu-write.js';
import type { OfficeWriteGrantRow, OfficeWriteGrantStore, PreparedWriteToken } from './grants.js';

const NO_INVITATION_EFFECTS = new Set([
  'none',
  'no_invitation',
  'no-invitation',
  '无邀请',
  '不邀请他人',
]);

export function isUnsupportedCalendarAction(action: {
  mode: 'create' | 'update';
  participants: readonly string[];
  invitation_effect: string;
}): boolean {
  // B6: Feishu Calendar v4 PATCH lacks server-side optimistic concurrency.
  if (action.mode !== 'create') return true;
  // P1-07: Feishu Calendar v4 event create does NOT add attendees; single-permit execution
  // cannot issue a follow-up attendee call, so any participant/invitation action is rejected.
  if (action.participants.length > 0) return true;
  return !NO_INVITATION_EFFECTS.has(action.invitation_effect.trim().toLowerCase());
}

function createOfficeWriteAuthority(purpose: OfficeWritePurpose): TargetWriteAuthority {
  return {
    async lockLocal(client, row) {
      if (row.target_purpose !== purpose) return false;
      const {
        rows: [grant],
      } = await client.query<OfficeWriteGrantRow>(
        `SELECT owner_id,purpose,connection_id,grant_revision,status,access_ciphertext,refresh_ciphertext,
                refresh_expires_at > clock_timestamp() AS refresh_valid
         FROM office_write_grants
         WHERE owner_id=$1 AND purpose=$2 FOR SHARE`,
        [row.owner_id, purpose],
      );
      if (
        !grant ||
        grant.status !== 'connected' ||
        !grant.refresh_valid ||
        !grant.access_ciphertext ||
        !grant.refresh_ciphertext
      ) {
        return false;
      }
      return (
        grant.connection_id.toLowerCase() === row.target_connection_id.toLowerCase() &&
        grant.grant_revision.toLowerCase() === row.target_grant_revision.toLowerCase()
      );
    },
    async verifyOnline(row) {
      if (
        row.action_kind === 'feishu_calendar_upsert' &&
        row.frozen_action.kind === 'feishu_calendar_upsert' &&
        isUnsupportedCalendarAction(row.frozen_action)
      ) {
        throw new Error(
          'Feishu Calendar v4 only permits event creation without participants or invitations',
        );
      }
      if (row.action_kind === 'feishu_doc_write' && row.frozen_action.kind === 'feishu_doc_write') {
        // P1-08: Feishu Docx v1 block create merges concurrent revisions within <1000 via OT
        // rather than enforcing strict version equality. Fail closed before permit commit until
        // a strict server-side conditional-write precondition exists.
        throw new Error(
          'Feishu Docx v1 lacks strict version-equality precondition; document writes are disabled',
        );
      }
    },
  };
}

const calendarCreateResponseSchema = z.object({
  event: z.object({
    event_id: z.string().min(1),
  }),
});

/**
 * External action capability for `feishu_calendar_upsert`.
 * - Pre-refreshes token strictly inside `prepare()` BEFORE permit commit.
 * - Executes ONCE via `FeishuWriteClient.writeOnce` (NEVER calls `grantStore.use()`).
 * - B6 / P1-07 hard rule: rejects `mode: 'update'` (no server-side conditional check) AND
 *   rejects non-empty `participants` or invitation effects (event create API does not add attendees).
 */
export function createFeishuCalendarWriteCapability(
  store: OfficeWriteGrantStore,
  writeClient: FeishuWriteClient | null,
): ExternalActionCapability {
  return {
    authority: createOfficeWriteAuthority('calendar_write'),
    executor: {
      async prepare(row): Promise<PreparedWriteToken> {
        if (
          !writeClient ||
          row.action_kind !== 'feishu_calendar_upsert' ||
          row.frozen_action.kind !== 'feishu_calendar_upsert'
        ) {
          throw new Error('Feishu calendar write capability unavailable');
        }
        if (isUnsupportedCalendarAction(row.frozen_action)) {
          throw new Error(
            'Feishu Calendar v4 only permits event creation without participants or invitations',
          );
        }
        return store.preRefreshForExecution(
          row.owner_id,
          'calendar_write',
          row.target_connection_id,
          row.target_grant_revision,
        );
      },

      executeOnce(row, preparedRaw) {
        if (
          !writeClient ||
          row.action_kind !== 'feishu_calendar_upsert' ||
          row.frozen_action.kind !== 'feishu_calendar_upsert' ||
          isUnsupportedCalendarAction(row.frozen_action) ||
          !row.permit_id
        ) {
          return {
            outcome: Promise.resolve<ExternalActionOutcome>({ kind: 'failed' }),
            ended: Promise.resolve({ proof: 'never_started' }),
          };
        }
        const prepared = preparedRaw as PreparedWriteToken;
        const action = row.frozen_action;
        const permitId = row.permit_id;
        const startTs = String(Math.floor(Date.parse(action.start.utc) / 1000));
        const endTs = String(Math.floor(Date.parse(action.end.utc) / 1000));
        const endedDeferred = Promise.withResolvers<Record<string, unknown>>();

        const outcome = (async (): Promise<ExternalActionOutcome> => {
          try {
            const data = await writeClient.writeOnce(
              prepared.accessToken,
              'POST',
              `calendar/v4/calendars/${encodeURIComponent(action.calendar_id)}/events`,
              calendarCreateResponseSchema,
              {
                params: { idempotency_key: permitId },
                body: {
                  summary: action.title,
                  description: action.description,
                  start_time: { timestamp: startTs, timezone: action.start.timezone_id },
                  end_time: { timestamp: endTs, timezone: action.end.timezone_id },
                  need_notification: false,
                },
              },
            );
            const eventId = data.event.event_id;
            return {
              kind: 'executed',
              receipt: {
                permit_id: permitId,
                target_connection_id: row.target_connection_id,
                target_grant_revision: row.target_grant_revision,
                action_kind: 'feishu_calendar_upsert',
                presentation_hash: row.presentation_hash,
                upstream_receipt_id: eventId,
                evidence: {
                  source: 'feishu_calendar_event_id',
                  calendar_id: action.calendar_id,
                  event_id: eventId,
                },
              },
            };
          } catch (error) {
            if (error instanceof FeishuWriteError) {
              if (error.reason === 'reconnect') {
                // B6: NEVER refresh or retry after permit commit; invalidate best-effort only.
                await store.invalidateAfterDispatch(
                  row.owner_id,
                  'calendar_write',
                  row.target_grant_revision,
                  'reconnect',
                );
                return { kind: 'failed' };
              }
              if (error.reason === 'permission_denied' || error.reason === 'missing_scope') {
                await store.invalidateAfterDispatch(
                  row.owner_id,
                  'calendar_write',
                  row.target_grant_revision,
                  'permission_denied',
                );
                return { kind: 'failed' };
              }
              if (
                error.reason === 'rejected' ||
                error.reason === 'conflict' ||
                error.reason === 'not_found'
              ) {
                return { kind: 'failed' };
              }
            }
            return { kind: 'unknown' };
          } finally {
            endedDeferred.resolve({ proof: 'http_request_settled' });
          }
        })();

        return { outcome, ended: endedDeferred.promise };
      },

      verifyReceipt(row, receipt: BoundUpstreamReceipt): boolean {
        if (
          row.action_kind !== 'feishu_calendar_upsert' ||
          row.frozen_action.kind !== 'feishu_calendar_upsert'
        ) {
          return false;
        }
        const ev = receipt.evidence;
        return (
          ev?.source === 'feishu_calendar_event_id' &&
          ev.calendar_id === row.frozen_action.calendar_id &&
          typeof ev.event_id === 'string' &&
          ev.event_id.length > 0 &&
          ev.event_id === receipt.upstream_receipt_id
        );
      },
    },
  };
}

export type ParsedDocWriteTarget = {
  kind: 'children_append';
  parentBlockId: string;
  revisionId: number;
};

/**
 * P1-08: Until Feishu Docx v1 strict version-equality precondition exists, document write
 * execution is disabled before permit commit. `parseDocWriteTarget` is retained solely
 * for `verifyReceipt` contract validation.
 */
export function parseDocWriteTarget(
  position: string,
  baseVersion: string,
): ParsedDocWriteTarget | null {
  if (!/^[1-9][0-9]{0,12}$/.test(baseVersion)) return null;
  const revisionId = Number(baseVersion);
  if (!Number.isSafeInteger(revisionId) || revisionId <= 0) return null;
  const appendMatch = /^append:([A-Za-z0-9_-]{1,128})$/.exec(position);
  if (appendMatch?.[1]) {
    return { kind: 'children_append', parentBlockId: appendMatch[1], revisionId };
  }
  return null;
}

/**
 * External action capability for `feishu_doc_write`.
 * - P1-08: Feishu Docx v1 merges concurrent revisions within <1000 via OT instead of strict
 *   version equality, so `verifyOnline`, `prepare`, and `executeOnce` fail closed with zero
 *   token refreshes and zero upstream writes until a strict conditional-write API exists.
 * - Retains `document_write` local grant authority and `verifyReceipt` contract validation.
 */
export function createFeishuDocWriteCapability(
  store: OfficeWriteGrantStore,
  writeClient: FeishuWriteClient | null,
): ExternalActionCapability {
  // Retained for signature compatibility with bootstrap wiring while writes remain disabled.
  void store;
  void writeClient;
  const disabledMessage =
    'Feishu Docx v1 lacks strict version-equality precondition; document writes are disabled';
  return {
    authority: createOfficeWriteAuthority('document_write'),
    executor: {
      async prepare(): Promise<never> {
        // P1-08: fail closed BEFORE token refresh or permit commit.
        throw new Error(disabledMessage);
      },

      executeOnce() {
        // P1-08: never dispatch an unconditional / OT-merged Docx write.
        return {
          outcome: Promise.resolve<ExternalActionOutcome>({ kind: 'failed' }),
          ended: Promise.resolve({ proof: 'never_started' }),
        };
      },

      verifyReceipt(row, receipt: BoundUpstreamReceipt): boolean {
        if (
          row.action_kind !== 'feishu_doc_write' ||
          row.frozen_action.kind !== 'feishu_doc_write'
        ) {
          return false;
        }
        const target = parseDocWriteTarget(
          row.frozen_action.position,
          row.frozen_action.base_version,
        );
        if (!target) return false;
        const ev = receipt.evidence;
        const createdBlockId = ev?.created_block_id;
        return (
          ev?.source === 'feishu_docx_append' &&
          ev.document_id === row.frozen_action.document_id &&
          ev.parent_block_id === target.parentBlockId &&
          typeof createdBlockId === 'string' &&
          createdBlockId.length > 0 &&
          ev.client_token === receipt.permit_id &&
          ev.base_version === row.frozen_action.base_version &&
          ev.position === row.frozen_action.position &&
          ev.new_revision_id === target.revisionId + 1 &&
          receipt.upstream_receipt_id ===
            `${row.frozen_action.document_id}:${createdBlockId}@${target.revisionId + 1}`
        );
      },
    },
  };
}

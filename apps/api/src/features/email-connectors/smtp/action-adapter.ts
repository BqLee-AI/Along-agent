import type { Pool } from 'pg';
import { withOwnerTransaction } from '../../../db/transaction.js';
import type {
  BoundUpstreamReceipt,
  ExternalActionCapability,
  ExternalActionOutcome,
} from '../../approvals/public.js';
import { normalizeEmailAddressIdentity } from '../crypto.js';
import {
  buildFrozenRfc5322Message,
  isVerifiableSmtpQueueId,
  sendFrozenSmtpEmailOnce,
  type SmtpConnectionTarget,
} from './client.js';
import { emailCredentialKey, openEmailWriteCredential } from './crypto.js';
import type { EmailWriteGrantRow } from './service.js';
import {
  productionSmtpTransport,
  resolveAndValidateSmtpHost,
  type ResolvedSmtpDestination,
  type SmtpTransport,
} from '../transport.js';

interface PreparedSmtpDispatch {
  dest: ResolvedSmtpDestination;
  target: SmtpConnectionTarget;
}

/**
 * TargetWriteAuthority + ExternalActionExecutor for `email_send`.
 * Uses independent `email_write_grants` (never IMAP credentials or IMAP write paths).
 * Never retries, and requires a verifiable server-issued queue/acceptance ID for `executed`.
 */
export function createEmailSendActionCapability(
  pool: Pool,
  deps: { transport?: SmtpTransport } = {},
): ExternalActionCapability {
  const transport = deps.transport ?? productionSmtpTransport;

  return {
    authority: {
      async lockLocal(client, row) {
        if (row.action_kind !== 'email_send' || row.frozen_action.kind !== 'email_send') {
          return false;
        }
        const {
          rows: [grant],
        } = await client.query<EmailWriteGrantRow>(
          `SELECT * FROM email_write_grants
           WHERE owner_id = $1 AND connection_id = $2 AND purpose = 'email_send'
           FOR SHARE`,
          [row.owner_id, row.target_connection_id],
        );
        if (!grant || grant.status !== 'connected' || !grant.credential_ciphertext) return false;
        if (grant.write_grant_revision.toLowerCase() !== row.target_grant_revision.toLowerCase()) {
          return false;
        }
        return (
          normalizeEmailAddressIdentity(grant.sender_address) ===
          normalizeEmailAddressIdentity(row.frozen_action.sender)
        );
      },
      async verifyOnline(row) {
        if (row.action_kind !== 'email_send' || row.frozen_action.kind !== 'email_send') {
          throw new Error('Unsupported action kind for SMTP target');
        }
      },
    },
    executor: {
      async prepare(row): Promise<PreparedSmtpDispatch> {
        if (row.action_kind !== 'email_send' || row.frozen_action.kind !== 'email_send') {
          throw new Error('Unsupported action kind');
        }
        const action = row.frozen_action;
        const loaded = await withOwnerTransaction(pool, row.owner_id, async (client) => {
          const {
            rows: [grant],
          } = await client.query<EmailWriteGrantRow>(
            `SELECT * FROM email_write_grants
             WHERE owner_id = $1 AND connection_id = $2 AND purpose = 'email_send' AND status = 'connected'`,
            [row.owner_id, row.target_connection_id],
          );
          if (!grant || !grant.credential_ciphertext) return null;
          if (
            grant.write_grant_revision.toLowerCase() !== row.target_grant_revision.toLowerCase()
          ) {
            return null;
          }
          if (
            normalizeEmailAddressIdentity(grant.sender_address) !==
            normalizeEmailAddressIdentity(action.sender)
          ) {
            return null;
          }
          return grant;
        });
        if (!loaded || !loaded.credential_ciphertext) {
          throw new Error('SMTP write grant unavailable');
        }
        const key = emailCredentialKey();
        const password = openEmailWriteCredential(
          key,
          {
            ownerId: loaded.owner_id,
            connectionId: loaded.connection_id,
            purpose: 'email_send',
            senderAddress: loaded.sender_address,
            smtpHost: loaded.smtp_host,
            smtpPort: loaded.smtp_port,
            tlsMode: loaded.tls_mode,
          },
          loaded.credential_ciphertext,
        );
        const dest = await resolveAndValidateSmtpHost(
          loaded.smtp_host,
          loaded.smtp_port,
          transport,
        );
        // P2-03: validate RFC 5322 encoding and ASCII-only addresses before permit commit.
        buildFrozenRfc5322Message(
          {
            sender: action.sender,
            envelopeRecipients: action.envelope_recipients,
            to: action.to,
            cc: action.cc,
            bcc: action.bcc,
            subject: action.subject,
            body: action.body,
          },
          'preflight@along.local',
        );
        return {
          dest,
          target: {
            senderAddress: loaded.sender_address,
            smtpHost: loaded.smtp_host,
            smtpPort: loaded.smtp_port,
            tlsMode: loaded.tls_mode,
            password,
          },
        };
      },

      executeOnce(row, preparedRaw) {
        if (
          row.action_kind !== 'email_send' ||
          row.frozen_action.kind !== 'email_send' ||
          !row.permit_id
        ) {
          return {
            outcome: Promise.resolve<ExternalActionOutcome>({ kind: 'failed' }),
            ended: Promise.resolve({ proof: 'never_started' }),
          };
        }
        const prepared = preparedRaw as PreparedSmtpDispatch;
        const action = row.frozen_action;
        const permitId = row.permit_id;
        const dispatch = sendFrozenSmtpEmailOnce(
          prepared.dest,
          prepared.target,
          {
            sender: action.sender,
            envelopeRecipients: action.envelope_recipients,
            to: action.to,
            cc: action.cc,
            bcc: action.bcc,
            subject: action.subject,
            body: action.body,
          },
          { transport },
        );
        const outcome = dispatch.outcome.then<ExternalActionOutcome>((result) => {
          if (result.kind === 'executed') {
            return {
              kind: 'executed',
              receipt: {
                permit_id: permitId,
                target_connection_id: row.target_connection_id,
                target_grant_revision: row.target_grant_revision,
                action_kind: 'email_send',
                presentation_hash: row.presentation_hash,
                upstream_receipt_id: result.upstreamReceiptId,
                evidence: {
                  source: 'smtp_server_queue_id',
                  queue_id: result.upstreamReceiptId,
                  reply_code: result.replyCode,
                  client_message_id: result.clientMessageId,
                  envelope_count: result.envelopeCount,
                },
              },
            };
          }
          if (result.kind === 'failed') return { kind: 'failed' };
          return { kind: 'unknown' };
        });
        return { outcome, ended: dispatch.ended };
      },

      verifyReceipt(row, receipt: BoundUpstreamReceipt): boolean {
        if (row.action_kind !== 'email_send' || row.frozen_action.kind !== 'email_send') {
          return false;
        }
        const ev = receipt.evidence;
        const queueId = ev?.queue_id;
        const clientMessageId = ev?.client_message_id;
        if (ev?.source !== 'smtp_server_queue_id') return false;
        if (typeof queueId !== 'string' || !queueId || queueId !== receipt.upstream_receipt_id) {
          return false;
        }
        // Reuse the exact same queue-ID verifier for both immediate and late receipts (P1-02).
        // Require a non-empty `client_message_id` so late receipts can never bypass self-ID exclusion.
        if (typeof clientMessageId !== 'string' || !clientMessageId.trim()) return false;
        if (!isVerifiableSmtpQueueId(queueId, clientMessageId)) return false;
        return (
          ev.reply_code === 250 &&
          ev.envelope_count === row.frozen_action.envelope_recipients.length
        );
      },
    },
  };
}

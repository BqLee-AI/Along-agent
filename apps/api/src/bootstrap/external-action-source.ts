import { createHash } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import type {
  CreateExternalActionInput,
  ExternalActionRow,
  SourceAuthority,
  VerifiedProposalIdentity,
} from '../features/approvals/public.js';
import {
  extractAcceptedEmailFolderRefs,
  lockLocalEmailFolderGrant,
  normalizeEmailAddressIdentity,
  resolveEmailReplyCorrelation,
  type StandingEmailAccess,
} from '../features/email-connectors/public.js';
import { forbidden, notReady, validationError } from '../platform/errors.js';

const emailGrantRefSchema = z.strictObject({
  connection_id: z.string().uuid(),
  connection_grant_revision: z.string().uuid(),
  folder_id: z.string().uuid(),
  folder_grant_revision: z.string().uuid(),
  folder_name: z.string().min(1),
  uid_validity: z.number().int().nonnegative().nullable(),
});

const emailEvidenceFields = {
  connection_id: z.string().uuid(),
  connection_grant_revision: z.string().uuid(),
  folder_id: z.string().uuid(),
  folder_grant_revision: z.string().uuid(),
  folder_name: z.string().min(1),
  uid_validity: z.number().int().nonnegative().nullable(),
  uid: z.number().int().positive(),
  email_address_normalized: z.string().min(3),
  message_id: z.string().min(1).nullable(),
  in_reply_to: z.array(z.string()),
  references: z.array(z.string()),
  header_status: z.enum(['valid', 'missing', 'ambiguous']),
};

const conversationEmailEvidenceSchema = z.strictObject({
  source_invocation_id: z.string().uuid(),
  ...emailEvidenceFields,
});
const standingEmailEvidenceSchema = z.strictObject(emailEvidenceFields);

const conversationClaimSchema = z.strictObject({
  kind: z.literal('conversation'),
  conversation_id: z.string().uuid(),
  run_id: z.string().uuid(),
  invocation_id: z.string().uuid(),
  reply_mode: z.enum(['standalone', 'single', 'thread']).optional(),
  email_evidence: conversationEmailEvidenceSchema.nullable().optional(),
  derived_email_grants: z.array(emailGrantRefSchema).max(40).optional(),
});

const standingClaimSchema = z.strictObject({
  kind: z.literal('standing'),
  standing_task_id: z.string().uuid(),
  standing_task_revision: z.number().int().positive(),
  standing_run_id: z.string().uuid(),
  /** Ignored for authoritative correlation (P0-05); retained only for audit display. */
  matter_key: z.string().min(1).max(200).optional(),
  source_kind: z.enum(['office', 'email', 'memory']).optional(),
  source_id: z.string().min(1).max(256).optional(),
  source_quote_sha256: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .optional(),
  reply_mode: z.enum(['standalone', 'single', 'thread']).optional(),
  email_source: standingEmailEvidenceSchema.nullable().optional(),
  derived_email_grants: z.array(emailGrantRefSchema).max(40).optional(),
});

type RawEmailEvidence = z.infer<typeof standingEmailEvidenceSchema>;
type EmailGrantRef = {
  connectionId: string;
  connectionGrantRevision: string;
  folderId: string;
  folderGrantRevision: string;
  folderName: string;
  uidValidity: number | null;
};

function emailGrantRefsFromEvidence(evidence: Record<string, unknown>): EmailGrantRef[] {
  const byKey = new Map<string, EmailGrantRef>();
  const push = (raw: unknown) => {
    const parsed = emailGrantRefSchema.safeParse(raw);
    if (!parsed.success) {
      // `email_grant` may carry extra message identity fields (`uid`, `message_id`, ...).
      const g = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : null;
      if (
        !g ||
        typeof g.connection_id !== 'string' ||
        typeof g.connection_grant_revision !== 'string' ||
        typeof g.folder_id !== 'string' ||
        typeof g.folder_grant_revision !== 'string' ||
        typeof g.folder_name !== 'string'
      )
        return;
      const ref: EmailGrantRef = {
        connectionId: g.connection_id,
        connectionGrantRevision: g.connection_grant_revision,
        folderId: g.folder_id,
        folderGrantRevision: g.folder_grant_revision,
        folderName: g.folder_name,
        uidValidity: typeof g.uid_validity === 'number' ? g.uid_validity : null,
      };
      byKey.set(
        `${ref.connectionId.toLowerCase()}:${ref.folderId.toLowerCase()}:${ref.connectionGrantRevision.toLowerCase()}:${ref.folderGrantRevision.toLowerCase()}:${ref.folderName}:${ref.uidValidity ?? 'null'}`,
        ref,
      );
      return;
    }
    const d = parsed.data;
    byKey.set(
      `${d.connection_id.toLowerCase()}:${d.folder_id.toLowerCase()}:${d.connection_grant_revision.toLowerCase()}:${d.folder_grant_revision.toLowerCase()}:${d.folder_name}:${d.uid_validity ?? 'null'}`,
      {
        connectionId: d.connection_id,
        connectionGrantRevision: d.connection_grant_revision,
        folderId: d.folder_id,
        folderGrantRevision: d.folder_grant_revision,
        folderName: d.folder_name,
        uidValidity: d.uid_validity,
      },
    );
  };
  push(evidence.email_grant);
  if (Array.isArray(evidence.derived_email_grants)) {
    for (const item of evidence.derived_email_grants) push(item);
  }
  return [...byKey.values()];
}

function sha256(parts: readonly string[]): string {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

function looksLikeReplySubject(subject: string): boolean {
  return /^(?:re|回复|答复|fwd?)\s*[:：]/iu.test(subject.trim());
}

/** Shared reply correlation builder for both conversation and standing email replies. */
function resolveReplyIdentity(
  ev: RawEmailEvidence,
  replyMode: 'single' | 'thread',
): {
  emailGrant: Record<string, unknown>;
  correlationBasis: { namespace: string; identity: string };
} {
  const emailAddressNormalized = normalizeEmailAddressIdentity(ev.email_address_normalized);
  const resolved = resolveEmailReplyCorrelation(
    {
      connectionId: ev.connection_id,
      folderId: ev.folder_id,
      folderName: ev.folder_name,
      uidValidity: ev.uid_validity,
      uid: ev.uid,
      emailAddressNormalized,
      messageId: ev.message_id,
      inReplyTo: ev.in_reply_to,
      references: ev.references,
      headerStatus: ev.header_status,
    },
    replyMode,
  );
  if (resolved.kind === 'blocked') {
    throw validationError(`Email reply correlation blocked: ${resolved.reason}.`);
  }
  return {
    emailGrant: {
      connection_id: ev.connection_id,
      connection_grant_revision: ev.connection_grant_revision,
      folder_id: ev.folder_id,
      folder_grant_revision: ev.folder_grant_revision,
      folder_name: ev.folder_name,
      uid_validity: ev.uid_validity,
      uid: ev.uid,
      email_address_normalized: emailAddressNormalized,
      message_id: ev.message_id,
    },
    correlationBasis: { namespace: resolved.namespace, identity: resolved.identity },
  };
}

/**
 * Upper-layer `SourceAuthority` assembled in `bootstrap/` so `features/approvals`
 * never imports `agent/` or `standing-tasks/`.
 *
 * Hard contracts:
 * - `lockLocal` NEVER locks `run_attempts`, `agent_runs`, `tool_invocations`,
 *   `channel_deliveries`, or `channel_bindings`.
 * - `verifyOnline` ALWAYS THROWS on failure, timeout, missing evidence, grant drift,
 *   or UIDVALIDITY mismatch (never swallows errors or returns `false`).
 */
export function createHostSourceAuthority(
  _pool: Pool,
  deps: { emailStanding?: StandingEmailAccess },
): SourceAuthority {
  async function verifyCreation(
    client: PoolClient,
    ownerId: string,
    input: CreateExternalActionInput,
  ): Promise<VerifiedProposalIdentity> {
    if (input.source.kind === 'conversation') {
      const claim = conversationClaimSchema.safeParse(input.source_claim);
      if (!claim.success) throw validationError('Invalid conversation proposal source claim.');
      const data = claim.data;
      if (data.invocation_id.toLowerCase() !== input.source.invocation_id.toLowerCase()) {
        throw validationError('Proposal source invocation mismatch.');
      }
      const {
        rows: [runInfo],
      } = await client.query<{ input_message_id: string | null; input_content: string | null }>(
        `SELECT r.input_message_id, m.content AS input_content
         FROM agent_runs r
         LEFT JOIN messages m ON m.id = r.input_message_id AND m.owner_id = r.owner_id
           AND m.conversation_id = r.conversation_id
         WHERE r.owner_id = $1 AND r.conversation_id = $2 AND r.id = $3`,
        [ownerId, data.conversation_id, data.run_id],
      );
      if (!runInfo?.input_message_id) {
        throw forbidden('Missing originating user instruction for proposal.');
      }
      // Inspect accepted email reads (plain JSONB & json-base64/1) so standalone proposals
      // derived from email always freeze `derived_email_grants` and corrupt envelopes fail closed.
      const { rows: emailReadRows } = await client.query<{ accepted_result: unknown }>(
        `SELECT accepted_result FROM tool_invocations
         WHERE owner_id = $1 AND conversation_id = $2 AND run_id = $3
           AND tool_id = 'email_search_read' AND state = 'completed' AND outcome_kind = 'success'`,
        [ownerId, data.conversation_id, data.run_id],
      );
      const derivedGrants: z.infer<typeof emailGrantRefSchema>[] = [
        ...(data.derived_email_grants ?? []),
      ];
      for (const r of emailReadRows) {
        const extracted = extractAcceptedEmailFolderRefs(r.accepted_result);
        if (!extracted) {
          throw forbidden('Corrupt email read observation cannot back an external action.');
        }
        for (const p of extracted) {
          derivedGrants.push({
            connection_id: p.connectionId,
            connection_grant_revision: p.connectionGrantRevision,
            folder_id: p.folderId,
            folder_grant_revision: p.folderGrantRevision,
            folder_name: p.folderName,
            uid_validity: p.uidValidity,
          });
        }
      }
      const delegationId = `conversation:${runInfo.input_message_id}`;
      const baseEvidence = {
        kind: 'conversation' as const,
        conversation_id: data.conversation_id,
        run_id: data.run_id,
        invocation_id: data.invocation_id,
        input_message_id: runInfo.input_message_id,
        ...(derivedGrants.length > 0 ? { derived_email_grants: derivedGrants } : {}),
      };
      const replyDirective = Boolean(
        runInfo.input_content &&
        /(?:回复|回邮件|回信|答复|reply\s+to)/iu.test(runInfo.input_content),
      );
      const replyMode = data.reply_mode ?? 'standalone';
      if (
        input.action.kind === 'email_send' &&
        !data.email_evidence &&
        replyMode === 'standalone' &&
        (emailReadRows.length > 0 || replyDirective) &&
        (replyDirective || looksLikeReplySubject(input.action.subject))
      ) {
        throw validationError(
          'Reply proposal requires host-trusted email_evidence; reply_mode cannot be downgraded to standalone.',
        );
      }
      if (
        input.action.kind === 'email_send' &&
        (replyMode === 'single' || replyMode === 'thread')
      ) {
        if (!data.email_evidence) {
          throw validationError('Missing host-trusted email evidence for reply proposal.');
        }
        const { emailGrant, correlationBasis } = resolveReplyIdentity(
          data.email_evidence,
          replyMode,
        );
        return {
          delegation_id: delegationId,
          source_evidence: { ...baseEvidence, reply_mode: replyMode, email_grant: emailGrant },
          correlation_basis: correlationBasis,
        };
      }
      if (input.action.kind === 'feishu_doc_write') {
        return {
          delegation_id: delegationId,
          source_evidence: baseEvidence,
          correlation_basis: {
            namespace: `feishu_doc_write:${input.action.document_id}`,
            identity: `${input.action.document_id}:${input.action.base_version}`,
          },
        };
      }
      if (input.action.kind === 'feishu_calendar_upsert') {
        return {
          delegation_id: delegationId,
          source_evidence: baseEvidence,
          correlation_basis:
            input.action.mode === 'update' && input.action.event_id
              ? {
                  namespace: `feishu_cal_event:${input.action.calendar_id}`,
                  identity: input.action.event_id,
                }
              : {
                  namespace: `conversation_directive:${runInfo.input_message_id}`,
                  identity: `feishu_calendar_upsert:${input.action.calendar_id}`,
                },
        };
      }
      const recipients = [...input.action.to]
        .map((addr) => normalizeEmailAddressIdentity(addr))
        .sort()
        .join(',');
      return {
        delegation_id: delegationId,
        source_evidence: { ...baseEvidence, reply_mode: 'standalone' },
        correlation_basis: {
          namespace: `conversation_directive:${runInfo.input_message_id}`,
          identity: `email_send:${sha256([recipients])}`,
        },
      };
    }

    // Standing task branch.
    const claim = standingClaimSchema.safeParse(input.source_claim);
    if (!claim.success) throw validationError('Invalid standing proposal source claim.');
    const data = claim.data;
    if (data.standing_run_id.toLowerCase() !== input.source.run_id.toLowerCase()) {
      throw validationError('Standing proposal run mismatch.');
    }
    const delegationId = `standing:${data.standing_task_id}:${data.standing_task_revision}`;
    const derivedGrants = data.derived_email_grants ?? [];
    const baseEvidence = {
      kind: 'standing' as const,
      standing_task_id: data.standing_task_id,
      standing_task_revision: data.standing_task_revision,
      standing_run_id: data.standing_run_id,
      ...(data.matter_key ? { matter_key: data.matter_key } : {}),
      ...(derivedGrants.length > 0 ? { derived_email_grants: derivedGrants } : {}),
    };
    const replyMode = data.reply_mode ?? 'standalone';
    if (
      input.action.kind === 'email_send' &&
      replyMode === 'standalone' &&
      (data.source_kind === 'email' ||
        (data.email_source && looksLikeReplySubject(input.action.subject)))
    ) {
      throw validationError(
        'Standing email action derived from email requires explicit reply_mode and host-trusted email_source.',
      );
    }
    if (input.action.kind === 'email_send' && (replyMode === 'single' || replyMode === 'thread')) {
      if (!data.email_source) {
        throw validationError('Missing host-trusted email evidence for standing reply proposal.');
      }
      const { emailGrant, correlationBasis } = resolveReplyIdentity(data.email_source, replyMode);
      return {
        delegation_id: delegationId,
        source_evidence: { ...baseEvidence, reply_mode: replyMode, email_grant: emailGrant },
        correlation_basis: correlationBasis,
      };
    }
    if (input.action.kind === 'feishu_doc_write') {
      return {
        delegation_id: delegationId,
        source_evidence: baseEvidence,
        correlation_basis: {
          namespace: `feishu_doc_write:${input.action.document_id}`,
          identity: `${input.action.document_id}:${input.action.base_version}`,
        },
      };
    }
    // Derive standing correlation strictly from host-verified durable task & source identity (never model matter_key).
    const hostSourceIdentity = data.email_source?.message_id
      ? `msg:${data.email_source.email_address_normalized}:${data.email_source.message_id}`
      : data.source_kind && data.source_id
        ? `${data.source_kind}:${data.source_id}`
        : data.source_quote_sha256
          ? `quote:${data.source_quote_sha256}`
          : null;
    if (!hostSourceIdentity) {
      throw validationError('Missing host-derived source identity for standing proposal.');
    }
    const hash = sha256([
      data.standing_task_id,
      input.action.kind,
      hostSourceIdentity,
      input.action.kind === 'feishu_calendar_upsert' ? input.action.calendar_id : 'email',
    ]);
    return {
      delegation_id: delegationId,
      source_evidence: {
        ...baseEvidence,
        ...(data.source_kind ? { source_kind: data.source_kind } : {}),
        ...(data.source_id ? { source_id: data.source_id } : {}),
        ...(data.email_source
          ? {
              email_grant: {
                connection_id: data.email_source.connection_id,
                connection_grant_revision: data.email_source.connection_grant_revision,
                folder_id: data.email_source.folder_id,
                folder_grant_revision: data.email_source.folder_grant_revision,
                folder_name: data.email_source.folder_name,
                uid_validity: data.email_source.uid_validity,
              },
            }
          : {}),
      },
      correlation_basis: {
        namespace: `standing_source:${data.standing_task_id}`,
        identity: `${input.action.kind}:${hash}`,
      },
    };
  }

  async function lockLocal(client: PoolClient, row: ExternalActionRow): Promise<boolean> {
    if (row.source_kind === 'standing') {
      const taskId = row.source_evidence.standing_task_id;
      const taskRevision = row.source_evidence.standing_task_revision;
      if (typeof taskId !== 'string' || typeof taskRevision !== 'number') return false;
      const {
        rows: [task],
      } = await client.query<{
        revision: number;
        status: string;
        policy: { enabled?: boolean; allowedActions?: string[] } | null;
      }>(
        `SELECT revision, status, definition->'actionProposalPolicy' AS policy
         FROM standing_tasks WHERE owner_id = $1 AND id = $2 FOR SHARE`,
        [row.owner_id, taskId],
      );
      if (
        !task ||
        task.revision !== taskRevision ||
        task.status === 'stopped' ||
        !task.policy?.enabled ||
        !Array.isArray(task.policy.allowedActions) ||
        !task.policy.allowedActions.includes(row.action_kind)
      ) {
        return false;
      }
    }
    for (const emailRef of emailGrantRefsFromEvidence(row.source_evidence)) {
      if (!(await lockLocalEmailFolderGrant(client, row.owner_id, emailRef))) return false;
    }
    return true;
  }

  async function verifyOnline(row: ExternalActionRow): Promise<void> {
    const emailRefs = emailGrantRefsFromEvidence(row.source_evidence);
    if (emailRefs.length === 0) return;
    if (!deps.emailStanding) {
      throw notReady('个人邮箱连接器暂不可用，无法核验来源。');
    }
    for (const emailRef of emailRefs) {
      await deps.emailStanding.verifyFolderGrantOnline(row.owner_id, emailRef);
    }
  }

  return { verifyCreation, lockLocal, verifyOnline };
}

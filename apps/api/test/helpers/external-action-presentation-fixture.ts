import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { withOwnerTransaction } from '../../src/db/transaction.js';
import {
  digest,
  freezePresentation,
} from '../../src/features/approvals/external-actions/presentation.js';
import type {
  CreateExternalActionInput,
  ExternalActionRow,
} from '../../src/features/approvals/external-actions/store.js';

// Insert through the real initial-row guard rather than disabling frozen-column
// triggers. This models a producer with incorrect presentation material.
export async function insertExternalActionWithPresentation(
  pool: Pool,
  fixture: {
    ownerId: string;
    input: CreateExternalActionInput;
    delegation: string;
    matter: string;
  },
  overrides: Partial<
    Pick<ExternalActionRow, 'presentation_version' | 'presentation_hash' | 'seen_content'>
  >,
): Promise<ExternalActionRow> {
  const { ownerId, input, delegation, matter } = fixture;
  const source = input.source;
  const row = {
    id: randomUUID(),
    owner_id: ownerId,
    source_kind: source.kind,
    source_invocation_id: source.kind === 'conversation' ? source.invocation_id : null,
    standing_run_id: source.kind === 'standing' ? source.run_id : null,
    source_action_ordinal: source.kind === 'standing' ? source.ordinal : null,
    delegation_id: delegation,
    source_evidence: { fixture: true },
    correlation_basis: { namespace: 'test-mail', identity: matter },
    action_correlation_key: digest(
      'external-action-correlation/v1',
      ownerId,
      input.action.kind,
      'test-mail',
      matter,
    ),
    target_connection_id: input.target_connection_id,
    target_grant_revision: input.target_grant_revision,
    target_purpose:
      input.action.kind === 'email_send'
        ? 'email_send'
        : input.action.kind === 'feishu_calendar_upsert'
          ? 'calendar_write'
          : 'document_write',
    expires_at: input.expires_at,
    replaces_approval_id: null,
  } as const;
  const presentation = { ...freezePresentation(row, input.action), ...overrides };
  return withOwnerTransaction(pool, ownerId, async (client) => {
    const {
      rows: [stored],
    } = await client.query<ExternalActionRow>(
      `INSERT INTO external_action_approvals(id,owner_id,source_kind,source_invocation_id,standing_run_id,source_action_ordinal,delegation_id,source_evidence,correlation_basis,action_correlation_key,target_connection_id,target_purpose,target_grant_revision,action_kind,frozen_action,presentation_version,presentation_hash,seen_content,created_at,expires_at)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,clock_timestamp(),$19) RETURNING *`,
      [
        row.id,
        row.owner_id,
        row.source_kind,
        row.source_invocation_id,
        row.standing_run_id,
        row.source_action_ordinal,
        row.delegation_id,
        row.source_evidence,
        row.correlation_basis,
        row.action_correlation_key,
        row.target_connection_id,
        row.target_purpose,
        row.target_grant_revision,
        input.action.kind,
        presentation.frozen_action,
        presentation.presentation_version,
        presentation.presentation_hash,
        presentation.seen_content,
        row.expires_at,
      ],
    );
    return stored!;
  });
}

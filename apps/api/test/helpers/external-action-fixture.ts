import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import type { ExternalAction } from '@along/contracts';
import { withOwnerTransaction } from '../../src/db/transaction.js';
import type {
  ExternalActionConfig,
  CreateExternalActionInput,
} from '../../src/features/approvals/external-actions/store.js';
import { seedAdmittedSession } from '../integration/setup.js';

export const emailAction: ExternalAction = {
  kind: 'email_send',
  sender: 'me@example.test',
  envelope_recipients: ['recipient@example.test'],
  to: ['recipient@example.test'],
  cc: [],
  bcc: [],
  subject: 'Exact subject',
  body: '正文\r\n  ',
};

// Explicit test-only authority, never registered by production bootstrap.
export function fixtureAuthority() {
  let valid = true;
  const local = async () => valid;
  const online = async () => {
    if (!valid) throw new Error('revoked fixture grant');
  };
  const config: ExternalActionConfig = {
    source: {
      async verifyCreation(_client, _owner, input) {
        const claim = input.source_claim as { delegation: string; matter: string };
        return {
          delegation_id: claim.delegation,
          source_evidence: { fixture: true },
          correlation_basis: { namespace: 'test-mail', identity: claim.matter },
        };
      },
      lockLocal: local,
      verifyOnline: online,
    },
    targets: {
      email_send: {
        authority: { lockLocal: local, verifyOnline: online },
        executor: {
          async prepare() {
            return null;
          },
          executeOnce() {
            throw new Error('fixture has no transport');
          },
          verifyReceipt() {
            return false;
          },
        },
      },
    },
  };
  return {
    config,
    revoke() {
      valid = false;
    },
  };
}

export async function seedStandingTrialRun(client: PoolClient, ownerId: string, taskId: string) {
  const runId = randomUUID();
  await client.query(
    `INSERT INTO standing_task_runs(owner_id,id,standing_task_id,revision,generation,trigger_kind,slot_end,created_at) VALUES($1,$2,$3,1,1,'trial',clock_timestamp()+interval '1 hour',clock_timestamp())`,
    [ownerId, runId, taskId],
  );
  return runId;
}

export async function seedPausedStandingRun(pool: Pool, ownerId: string) {
  const taskId = randomUUID();
  return withOwnerTransaction(pool, ownerId, async (client) => {
    await client.query(
      `INSERT INTO standing_tasks(owner_id,id,status,definition,authority) VALUES($1,$2,'paused','{}','{}')`,
      [ownerId, taskId],
    );
    const runId = await seedStandingTrialRun(client, ownerId, taskId);
    return { taskId, runId };
  });
}

export async function seedExternalActionSource(
  pool: Pool,
  existing?: { ownerId: string; delegation: string; matter: string },
) {
  const session = existing ? undefined : await seedAdmittedSession(pool);
  const ownerId = existing?.ownerId ?? session!.userId;
  const { runId } = await seedPausedStandingRun(pool, ownerId);
  const delegation = existing?.delegation ?? randomUUID(),
    matter = existing?.matter ?? randomUUID();
  const input: CreateExternalActionInput = {
    source: { kind: 'standing', run_id: runId, ordinal: 0 },
    target_connection_id: randomUUID(),
    target_grant_revision: randomUUID(),
    action: emailAction,
    expires_at: new Date(Date.now() + 3600000),
    source_claim: { delegation, matter },
  };
  return { session, ownerId, runId, input, delegation, matter };
}

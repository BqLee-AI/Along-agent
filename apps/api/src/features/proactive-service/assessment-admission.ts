import type { Pool, PoolClient } from 'pg';
import { withOwnerTransaction, withSystemClient } from '../../db/transaction.js';
import { ApplicationError, forbidden } from '../../platform/errors.js';
import { isBillingEnabled, resolveEffectiveEntitlements } from '../entitlements/public.js';
import { activeOwnerIds, isActiveOwner } from '../identity/public.js';
import { lockOwner } from '../model-providers/public.js';
import {
  BackgroundPausedError,
  backgroundPauseGate,
  isBackgroundOpportunitySkipped,
} from '../oversight/public.js';
import { RejectedFeedback } from './inference.js';
import type { ServiceSettings } from './model.js';

export type AssessmentClaim = ServiceSettings & { claimed_at: string; opportunity_at: string };
export type AssessmentStage = 'scope' | 'collect' | 'infer' | 'publish';
type AssessmentOutcome = 'quiet' | 'revoked' | 'unverifiable' | 'failed' | 'skipped';

class AssessmentPlanDisabled extends Error {}

export async function claimAssessment(pool: Pool, excluded: Set<string>) {
  const ready = `enabled AND probe_at<=clock_timestamp() AND (lease_until IS NULL OR lease_until<clock_timestamp())`;
  for (;;) {
    const {
      rows: [candidate],
    } = await withSystemClient(pool, (client) =>
      client.query<{ owner_id: string }>(
        `SELECT owner_id FROM proactive_service_settings WHERE ${ready}
         AND owner_id IN (${activeOwnerIds}) AND NOT (owner_id=ANY($1::uuid[]))
         ORDER BY probe_at,owner_id LIMIT 1`,
        [[...excluded]],
      ),
    );
    if (!candidate) return;
    const { owner_id: owner } = candidate;
    excluded.add(owner);
    const claimed = await withOwnerTransaction(pool, owner, async (client) => {
      if (!(await isActiveOwner(client, owner, { lock: 'share' }))) return;
      await lockOwner(client, owner);
      if (await backgroundPauseGate.isBackgroundPaused(client, owner)) return;
      if (
        isBillingEnabled() &&
        !(await resolveEffectiveEntitlements(client, owner)).limits.proactiveServiceEnabled
      )
        return;
      const { rows } = await client.query<AssessmentClaim>(
        `UPDATE proactive_service_settings SET lease_token=gen_random_uuid(),
           lease_until=clock_timestamp()+interval '5 minutes'
         WHERE owner_id=$1 AND ${ready}
         RETURNING *,clock_timestamp() AS clock,clock_timestamp()::text AS claimed_at,
           coalesce(scan_opportunity_at,probe_at)::text AS opportunity_at`,
        [owner],
      );
      return rows[0];
    });
    if (claimed) return claimed;
  }
}

export async function assessmentPauseCheck(
  client: PoolClient,
  settings: AssessmentClaim,
  acquire = false,
) {
  const owner = settings.owner_id;
  if (acquire) {
    if (!(await isActiveOwner(client, owner, { lock: 'share' }))) throw forbidden();
    await lockOwner(client, owner);
  }
  // A pause/resume that committed entirely during an external call still ends
  // this claim; a later assessment may run, but must not replay its notification.
  if (await isBackgroundOpportunitySkipped(client, owner, settings.claimed_at))
    throw new BackgroundPausedError();
  if (
    isBillingEnabled() &&
    !(await resolveEffectiveEntitlements(client, owner)).limits.proactiveServiceEnabled
  )
    throw new AssessmentPlanDisabled();
  if (acquire) {
    const { rowCount } = await client.query(
      `SELECT 1 FROM proactive_service_settings WHERE owner_id=$1 AND lease_token=$2`,
      [owner, settings.lease_token],
    );
    if (!rowCount) throw forbidden('主动服务评估已不再有效。');
  }
}

export async function recordAssessment(
  client: PoolClient,
  settings: ServiceSettings,
  outcome: AssessmentOutcome,
) {
  await client.query(
    `INSERT INTO proactive_assessments(owner_id,id,consent_id,outcome) VALUES($1,$2,$3,$4)`,
    [settings.owner_id, settings.lease_token, settings.consent_id, outcome],
  );
}

export async function closeInterruptedAssessment(
  pool: Pool,
  settings: AssessmentClaim,
  stage: AssessmentStage,
  error: unknown,
) {
  const owner = settings.owner_id;
  const rejected = error instanceof RejectedFeedback ? error.receipt : null;
  const code = error instanceof ApplicationError ? error.errorCode : null;
  await withOwnerTransaction(pool, owner, async (client) => {
    const active = await isActiveOwner(client, owner, { lock: 'share' });
    await lockOwner(client, owner);
    const interrupted =
      error instanceof BackgroundPausedError ||
      error instanceof AssessmentPlanDisabled ||
      (await isBackgroundOpportunitySkipped(client, owner, settings.claimed_at));
    if (interrupted) {
      // Before scope admission there is no new scan to checkpoint or record.
      if (stage === 'scope') {
        await client.query(
          `UPDATE proactive_service_settings SET lease_token=NULL,lease_until=NULL
           WHERE owner_id=$1 AND lease_token=$2`,
          [owner, settings.lease_token],
        );
        return;
      }
      const pause = await backgroundPauseGate.readBackgroundPause(client, owner);
      const claimed = await client.query(
        `UPDATE proactive_service_settings SET lease_token=NULL,lease_until=NULL,
           scan_opportunity_at=coalesce(scan_opportunity_at,probe_at),
           probe_at=CASE WHEN $3 THEN LEAST(clock_timestamp()+interval '90 seconds',$4::timestamptz)
                         ELSE clock_timestamp() END
         WHERE owner_id=$1 AND lease_token=$2`,
        [owner, settings.lease_token, pause.paused, pause.until],
      );
      if (active && claimed.rowCount) await recordAssessment(client, settings, 'skipped');
      return;
    }
    console.warn('proactive assessment failed', {
      stage,
      code: rejected ? 'REPLY_REJECTED' : (code ?? 'UNKNOWN'),
    });
    const claimed = await client.query(
      `UPDATE proactive_service_settings SET lease_token=NULL,lease_until=NULL,last_failure_at=clock_timestamp(),
         scan_opportunity_at=coalesce(scan_opportunity_at,probe_at),
         probe_at=LEAST(clock_timestamp()+make_interval(secs=>$3),CASE WHEN calendar_at>$4 THEN calendar_at END)
       WHERE owner_id=$1 AND lease_token=$2`,
      [owner, settings.lease_token, code === 'BUDGET_EXCEEDED' ? 900 : 180, settings.clock],
    );
    if (!claimed.rowCount) return;
    const outcome =
      !active || code === 'FORBIDDEN' || code === 'NOT_FOUND'
        ? 'revoked'
        : rejected || code === 'BUDGET_EXCEEDED' || (stage === 'infer' && code === 'STATE_CONFLICT')
          ? 'failed'
          : 'unverifiable';
    await recordAssessment(client, settings, outcome);
    // Only the current claim may count a rejected answer. Quota failures and
    // unavailable services did not return a rejected answer.
    if (rejected)
      await client.query(
        `UPDATE proactive_feedback SET rejected_attempts=rejected_attempts+1,
           cancelled_at=CASE WHEN rejected_attempts+1>=3 THEN clock_timestamp() END
         WHERE owner_id=$1 AND matter_id=$2 AND id=$3 AND processed_at IS NULL AND cancelled_at IS NULL`,
        [owner, rejected.matter_id, rejected.id],
      );
  });
}

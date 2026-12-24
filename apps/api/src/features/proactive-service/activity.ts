import type { Pool, PoolClient } from 'pg';
import { withOwnerTransaction } from '../../db/transaction.js';
import { ApplicationError, forbidden, notReady } from '../../platform/errors.js';
import { getConversation } from '../conversations/public.js';
import { isActiveOwner } from '../identity/public.js';
import { readAccountMemoryBinding, resolveDefaultBinding } from '../memory/public.js';
import { lockOwner, type AccountInferenceBinding } from '../model-providers/public.js';
import { readActiveChannelBindingId } from '../channels/public.js';
import {
  createOfficeLearning,
  type EvidenceEligibility,
  type EvidenceRef,
} from '../office-connectors/public.js';
import type { ActivityEntry, ActivityQuery, ActivityStatus } from '../oversight/public.js';
import {
  proactiveServicePath,
  type DeliveryStatus,
  type MatterStatus,
  type ServiceSettings,
  type Snapshot,
} from './model.js';
import {
  authorization,
  requireViewer,
  sameBinding,
  type ReadBinding,
  type ServiceOffice,
} from './store.js';

export interface ProactiveBoundary {
  enabled: boolean;
  binding: AccountInferenceBinding | null;
  channel: string | null;
}

export async function readProactiveBoundary(
  pool: Pool,
  ownerId: string,
): Promise<ProactiveBoundary> {
  return withOwnerTransaction(pool, ownerId, async (client) => {
    if (!(await isActiveOwner(client, ownerId, { lock: 'share' }))) throw forbidden();
    await lockOwner(client, ownerId);
    const {
      rows: [settings],
    } = await client.query<
      Pick<ServiceSettings, 'enabled' | 'auto_managed' | 'binding' | 'policy' | 'wechat_binding_id'>
    >(
      'SELECT enabled,auto_managed,binding,policy,wechat_binding_id FROM proactive_service_settings WHERE owner_id=$1',
      [ownerId],
    );
    if (!settings || !settings.enabled) return { enabled: false, binding: null, channel: null };
    const binding = await readAccountMemoryBinding(client, ownerId);
    const globalDefault = settings.auto_managed
      ? ((await resolveDefaultBinding(client, ownerId))?.binding ?? null)
      : null;
    const bindingMatches =
      sameBinding(binding, settings.binding) &&
      (!settings.auto_managed || sameBinding(globalDefault, settings.binding));
    const configuredWechat = settings.policy.channel === 'wechat';
    const hasCurrentWechat =
      configuredWechat &&
      settings.wechat_binding_id !== null &&
      (await readActiveChannelBindingId(client, ownerId, 'wechat_ilink')) ===
        settings.wechat_binding_id;
    return {
      enabled: true,
      binding: bindingMatches ? binding : null,
      channel:
        configuredWechat && !hasCurrentWechat ? 'wechat-unavailable' : settings.policy.channel,
    };
  });
}

type Mask = 'revoked' | 'unverifiable';
type AssessmentOutcome = 'quiet' | Mask | 'failed' | 'skipped';
type Fact = {
  fact_id: string;
  kind: 'assessment' | 'matter' | 'draft' | 'delivery';
  consent_id: string;
  recorded_at: Date;
  outcome: AssessmentOutcome | DeliveryStatus | null;
  revision: number | null;
  matter_id: string | null;
  binding_id: string | null;
  current_revision: number | null;
  current_draft: number | null;
  matter_status: MatterStatus | null;
  conversation_id: string | null;
  bot_id: string | null;
  snapshot: Snapshot | null;
  title: string | null;
};
const receipts: Record<DeliveryStatus, [ActivityStatus, string]> = {
  pending: ['pending', '微信投递已登记'],
  sending: ['pending', '正在等待微信投递结果'],
  accepted: ['accepted', '微信通道已受理'],
  failed: ['failed', '微信投递失败'],
  unknown: ['unknown', '微信投递结果未知'],
  skipped: ['skipped', '未发起微信投递'],
};
const assessments: Record<AssessmentOutcome, [ActivityStatus, string]> = {
  quiet: ['checked', '后台状态已核对，未发现需要打扰的变化'],
  revoked: ['revoked', '主动核对已被当前授权拦截'],
  unverifiable: ['unverifiable', '主动核对暂不可核验'],
  failed: ['failed', '主动核对未完成'],
  skipped: ['skipped', '后台暂停，主动核对未完成'],
};

function maskFor(error: unknown): Mask {
  if (!(error instanceof ApplicationError)) throw error;
  if (['FORBIDDEN', 'NOT_FOUND', 'STATE_CONFLICT'].includes(error.errorCode)) return 'revoked';
  if (error.errorCode === 'NOT_READY') return 'unverifiable';
  throw error;
}

import type { EmailProactiveAccess } from '../email-connectors/public.js';

export async function readProactiveActivity(
  pool: Pool,
  query: ActivityQuery,
  office: ServiceOffice = createOfficeLearning(pool),
  readBinding: ReadBinding = readAccountMemoryBinding,
  email?: EmailProactiveAccess,
): Promise<ActivityEntry[]> {
  // Share one read-only verification session and exact-ref dedup cache across every matter
  // and shared-memory check in this oversight read so identical Feishu docs are never
  // re-verified dozens of times in one page load or live-monitor poll.
  const readOnlySession = office.createVerificationSession
    ? office.createVerificationSession({ readOnly: true })
    : {
        verifyEvidence: (ownerId: string, ref: EvidenceRef, signal?: AbortSignal) =>
          office.verifyEvidenceReadOnly?.(ownerId, ref, signal) ??
          Promise.resolve<EvidenceEligibility>('unavailable'),
      };
  const refCache = new Map<string, Promise<EvidenceEligibility>>();
  const auth = authorization(
    pool,
    {
      ...office,
      createVerificationSession: undefined,
      verifyEvidence(ownerId, ref, signal) {
        // Reading an activity never refreshes OAuth tokens or starts a scan.
        const key = JSON.stringify([ownerId, ref.sourceId, ref.version, ref.permissionVersion]);
        let inflight = refCache.get(key);
        if (!inflight) {
          inflight = readOnlySession.verifyEvidence(ownerId, ref, signal);
          refCache.set(key, inflight);
        }
        return inflight;
      },
    },
    readBinding,
    email,
  );
  // Quiet checks are sampled hourly for one week. Keep the raw ledger and
  // restrict the fold to the recent range covered by the activity index.
  const facts = await withOwnerTransaction(pool, query.ownerId, async (client) => {
    await requireViewer(client, query);
    const { rows } = await client.query<Fact>(
      `WITH quiet AS (
         SELECT DISTINCT ON (consent_id,date_trunc('hour',recorded_at,'UTC'))
           id,consent_id,recorded_at,outcome FROM proactive_assessments
         WHERE owner_id=$1 AND outcome='quiet'
           AND recorded_at >= statement_timestamp() - interval '7 days'
         ORDER BY consent_id,date_trunc('hour',recorded_at,'UTC'),recorded_at DESC,id
       ), facts AS (
         SELECT concat('assessment:',id) AS fact_id,'assessment' AS kind,consent_id,recorded_at,
           outcome,NULL::uuid AS matter_id,NULL::int AS revision,NULL::uuid AS binding_id FROM quiet
         UNION ALL
         SELECT concat('assessment:',id),'assessment',consent_id,recorded_at,outcome,NULL,NULL,NULL
           FROM proactive_assessments WHERE owner_id=$1 AND outcome<>'quiet'
         UNION ALL
         SELECT concat('matter:',id,':',revision),'matter',consent_id,changed_at,NULL,id,revision,NULL
           FROM proactive_matters WHERE owner_id=$1
         UNION ALL
         SELECT concat('draft:',d.matter_id,':',d.revision),'draft',m.consent_id,d.recorded_at,NULL,d.matter_id,d.revision,NULL
           FROM proactive_drafts d JOIN proactive_matters m ON (m.owner_id,m.id)=(d.owner_id,d.matter_id)
           WHERE d.owner_id=$1 AND d.recorded_at IS NOT NULL
         UNION ALL
         SELECT concat('delivery:',d.matter_id,':',d.revision),'delivery',m.consent_id,d.recorded_at,
                CASE
                  WHEN d.status = 'pending' AND (
                    m.status = 'stopped'
                    OR d.revision <= m.delivery_cancelled_revision
                    OR EXISTS (
                      SELECT 1 FROM proactive_feedback f
                       WHERE f.owner_id = m.owner_id
                         AND f.matter_id = m.id
                         AND f.command <> 'continue'
                         AND f.processed_at IS NULL
                         AND f.cancelled_at IS NULL
                    )
                  ) THEN 'skipped'
                  ELSE d.status
                END,
                d.matter_id,d.revision,d.binding_id
           FROM (
             SELECT DISTINCT ON (owner_id, matter_id, revision)
                    owner_id, matter_id, revision, binding_id, status, recorded_at
               FROM (
                 SELECT cd.owner_id,
                        CASE
                          WHEN cd.source_kind = 'proactive'
                           AND cd.source_id ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}:[0-9]+$'
                          THEN split_part(cd.source_id, ':', 1)::uuid
                        END AS matter_id,
                        CASE
                          WHEN cd.source_kind = 'proactive'
                           AND cd.source_id ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}:[0-9]+$'
                          THEN split_part(cd.source_id, ':', 2)::int
                        END AS revision,
                        cd.binding_id,
                        cd.status,
                        cd.updated_at AS recorded_at,
                        1 AS priority
                   FROM channel_deliveries cd
                  WHERE cd.owner_id = $1
                    AND cd.channel_kind = 'wechat_ilink'
                    AND cd.source_kind = 'proactive'
                    AND cd.source_id ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}:[0-9]+$'
                 UNION ALL
                 SELECT pd.owner_id,
                        pd.matter_id,
                        pd.revision,
                        pd.binding_id,
                        pd.status,
                        pd.recorded_at,
                        0 AS priority
                   FROM proactive_deliveries pd
                  WHERE pd.owner_id = $1 AND pd.recorded_at IS NOT NULL
               ) combined
              ORDER BY owner_id, matter_id, revision, priority DESC, recorded_at DESC
           ) d
           JOIN proactive_matters m ON (m.owner_id,m.id)=(d.owner_id,d.matter_id)
           WHERE d.owner_id=$1 AND d.recorded_at IS NOT NULL
       ) SELECT f.*,m.revision AS current_revision,m.draft_revision AS current_draft,
           m.status AS matter_status,m.conversation_id,m.bot_id,
           m.result->'snapshot' AS snapshot,m.result->>'title' AS title
         FROM (SELECT * FROM facts ORDER BY recorded_at DESC,fact_id LIMIT $2) f
         LEFT JOIN proactive_matters m ON m.owner_id=$1 AND m.id=f.matter_id
         ORDER BY f.recorded_at DESC,f.fact_id`,
      [query.ownerId, query.limit],
    );
    return rows;
  });
  const owner = query.ownerId;
  const verified = new Map<string, Promise<Mask | null>>();
  async function scope(client: PoolClient, row: Fact) {
    const settings = await auth.local(client, owner, row.consent_id, row.snapshot!);
    await auth.localSources(client, owner, row.snapshot!);
    return settings;
  }
  const visibility = await Promise.all(
    facts.map(async (row): Promise<Mask | null> => {
      if (row.kind === 'assessment') return null;
      if (row.matter_status === 'stopped') return 'revoked';
      if (!row.snapshot || !row.matter_id) return 'unverifiable';
      const current = row.kind === 'draft' ? row.current_draft : row.current_revision;
      // Historic deliveries/drafts may depend on a different snapshot. Never
      // attach current protected content to a receipt about that old revision.
      if (row.revision !== current) return 'unverifiable';
      let check = verified.get(row.matter_id);
      if (!check) {
        check = (async () => {
          try {
            await withOwnerTransaction(pool, query.ownerId, async (client) => {
              await requireViewer(client, query);
              await scope(client, row);
            });
            await auth.live(owner, row.snapshot!);
            return null;
          } catch (error) {
            return maskFor(error);
          }
        })();
        verified.set(row.matter_id, check);
      }
      return check;
    }),
  );
  return withOwnerTransaction(pool, query.ownerId, async (client) => {
    await requireViewer(client, query);
    await lockOwner(client, owner);
    const {
      rows: [current],
    } = await client.query<Pick<ServiceSettings, 'enabled' | 'consent_id'>>(
      'SELECT enabled,consent_id FROM proactive_service_settings WHERE owner_id=$1',
      [owner],
    );
    const entries: ActivityEntry[] = [];
    const currentMatters = new Map<string, ServiceSettings>();
    let activeWechatId: string | null | undefined;
    for (const [index, row] of facts.entries()) {
      const base = { id: `proactive:${row.fact_id}`, recordedAt: row.recorded_at.toISOString() };
      const allowed = current?.enabled && current.consent_id === row.consent_id;
      if (row.kind === 'assessment') {
        const outcome = row.outcome as AssessmentOutcome;
        // Assessment rows contain no source detail. A later grant change
        // cannot change the outcome that was recorded at the time.
        const [status, label] = assessments[outcome];
        entries.push({
          ...base,
          category: outcome === 'quiet' ? 'quiet' : 'proactive',
          status,
          label,
        });
        continue;
      }
      let mask = !allowed ? 'revoked' : visibility[index];
      if (!mask) {
        try {
          const matterId = row.matter_id!;
          let settings = currentMatters.get(matterId);
          if (!settings) {
            settings = await scope(client, row);
            const { rowCount } = await client.query(
              `SELECT 1 FROM proactive_matters WHERE owner_id=$1 AND id=$2 AND revision=$3 AND status<>'stopped' FOR SHARE`,
              [owner, matterId, row.current_revision],
            );
            if (!rowCount) throw forbidden();
            if (row.conversation_id) {
              const conversation = await getConversation(client, row.conversation_id);
              if (
                !conversation ||
                conversation.owner_id !== owner ||
                conversation.bot_id !== row.bot_id ||
                conversation.read_only
              )
                throw notReady('主动事项会话暂不可核验。');
            }
            currentMatters.set(matterId, settings);
          }
          if (row.kind === 'draft' && !settings.policy.draft) throw forbidden();
          if (row.kind === 'delivery') {
            if (activeWechatId === undefined)
              activeWechatId = await readActiveChannelBindingId(client, owner, 'wechat_ilink');
            if (
              settings.policy.channel !== 'wechat' ||
              settings.wechat_binding_id !== row.binding_id ||
              activeWechatId !== row.binding_id
            )
              throw forbidden();
          }
        } catch (error) {
          mask = maskFor(error);
        }
      }
      if (row.kind === 'delivery') {
        const [status, label] = receipts[row.outcome as DeliveryStatus];
        // The actual channel outcome remains a safe fact even if the source
        // and conversation can no longer be disclosed.
        entries.push({
          ...base,
          category: 'delivery',
          status,
          label,
          ...(!mask ? visibleMatter(row) : {}),
        });
      } else {
        entries.push({
          ...base,
          category: 'proactive',
          status: mask ?? (row.kind === 'draft' ? 'draft' : 'recorded'),
          label: mask
            ? assessments[mask][1]
            : row.kind === 'draft'
              ? '私人草稿已保存'
              : '主动事项已在 Along 记录',
          ...(!mask ? visibleMatter(row) : {}),
        });
      }
    }
    return entries;
  });
}

function visibleMatter(row: Fact): Pick<ActivityEntry, 'detail' | 'href'> {
  const href =
    row.conversation_id && row.bot_id
      ? `/conversations?${new URLSearchParams({ bot_id: row.bot_id, conversation_id: row.conversation_id })}`
      : row.kind === 'draft'
        ? `${proactiveServicePath}/matters/${row.matter_id}/drafts/${row.revision}`
        : null;
  return {
    ...(row.title ? { detail: row.title } : {}),
    ...(href ? { href } : {}),
  };
}

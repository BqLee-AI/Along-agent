import type { Pool, PoolClient } from 'pg';
import { createHash } from 'node:crypto';
import { withOwnerRead, withOwnerTransaction } from '../../db/transaction.js';
import { ApplicationError, forbidden, notFound, stateConflict } from '../../platform/errors.js';
import { readAccountMemoryBinding } from '../memory/public.js';
import { lockOwner, requestAccountInference } from '../model-providers/public.js';
import {
  createOfficeLearning,
  type EvidenceEligibility,
  type EvidenceRef,
} from '../office-connectors/public.js';
import type { EmailProactiveAccess } from '../email-connectors/public.js';
import type {
  ChannelDeliveryCandidate,
  PrePermitResult,
  SourceFenceResult,
} from '../channels/public.js';
import { readObjectBytes } from '../storage/public.js';
import { loadTimeContext, type TimeContext } from '../time/public.js';
import { prepareProactiveWechatDelivery, verifyProactiveWechatDeliverySource } from './delivery.js';
import type {
  Citation,
  DeliveryStatus,
  Feedback,
  Matter,
  MatterStatus,
  ServiceSettings,
  SettingsUpdate,
} from './model.js';
import {
  authorization,
  currentSettingsSql,
  localDayStart,
  nextBrief,
  requireViewer,
  settingsView,
  syncDefaultProactiveService,
  syncDefaultProactiveServiceInTx,
  type ReadBinding,
  type ServiceActor,
  type ServiceOffice,
  type SettingsView,
} from './store.js';
import { runAssessmentTick } from './tick.js';

export {
  readProactiveActivity,
  readProactiveBoundary,
  type ProactiveBoundary,
} from './activity.js';
export { syncDefaultProactiveService, syncDefaultProactiveServiceInTx };

type ReplyView = {
  id: string;
  text: string;
  state: 'pending' | 'processed' | 'cancelled';
  sentAt: string;
};
type MatterHeader = {
  id: string;
  conversationId: string;
  status: MatterStatus;
  replies: ReplyView[];
};
export type MatterView = MatterHeader &
  (
    | {
        availability: 'available';
        title: string;
        summary: string;
        whyNow: string;
        citations: Citation[];
        waitingFor: string | null;
        draftRevision: number | null;
        deadline: string | null;
        delivery: DeliveryStatus | null;
      }
    | { availability: 'unavailable' }
  );
export type BriefMatter = {
  id: string;
  botId: string;
  conversationId: string;
  title: string;
  summary: string;
  waitingFor: string | null;
  status: MatterStatus;
  availableAt: string;
};
export type ProactiveServiceOptions = {
  readBinding?: ReadBinding;
  infer?: typeof requestAccountInference;
  time?: TimeContext;
  email?: EmailProactiveAccess;
};
export interface ProactiveService {
  tick(): Promise<void>;
  prepareWechatDelivery(candidate: ChannelDeliveryCandidate): Promise<PrePermitResult>;
  verifyWechatDelivery(
    client: PoolClient,
    candidate: ChannelDeliveryCandidate,
  ): Promise<SourceFenceResult>;
  readSettings(actor: ServiceActor): Promise<SettingsView>;
  saveSettings(actor: ServiceActor, update: SettingsUpdate): Promise<SettingsView>;
  isMatterConversation(ownerId: string, conversationId: string): Promise<boolean>;
  readConversation(actor: ServiceActor, conversationId: string): Promise<MatterView | null>;
  listBrief(actor: ServiceActor, options?: { live?: boolean }): Promise<BriefMatter[]>;
  download(actor: ServiceActor, matterId: string, revision: number): Promise<string>;
  feedback(actor: ServiceActor, conversationId: string, input: Feedback): Promise<void>;
}
const unavailable = (error: unknown) =>
  error instanceof ApplicationError &&
  ['FORBIDDEN', 'NOT_FOUND', 'STATE_CONFLICT', 'NOT_READY', 'TZDB_UNAVAILABLE'].includes(
    error.errorCode,
  );

// Routing needs only the persisted owner/conversation relationship, even when
// the separate matter view cannot verify live sources or render content.
export async function isMatterConversation(
  pool: Pool,
  ownerId: string,
  conversationId: string,
): Promise<boolean> {
  const { rowCount } = await withOwnerRead(pool, ownerId, (client) =>
    client.query('SELECT 1 FROM proactive_matters WHERE owner_id=$1 AND conversation_id=$2', [
      ownerId,
      conversationId,
    ]),
  );
  return rowCount === 1;
}

export function createProactiveService(
  pool: Pool,
  office: ServiceOffice = createOfficeLearning(pool),
  options: ProactiveServiceOptions = {},
): ProactiveService {
  const {
    readBinding = readAccountMemoryBinding,
    infer = requestAccountInference,
    time = loadTimeContext(process.env.TZDB_VERSION),
    email,
  } = options;
  const auth = authorization(pool, office, readBinding, email);

  async function readBase(actor: ServiceActor, conversationId: string) {
    return withOwnerTransaction(pool, actor.ownerId, async (client) => {
      await requireViewer(client, actor);
      const {
        rows: [matter],
      } = await client.query<Matter>(
        'SELECT * FROM proactive_matters WHERE owner_id=$1 AND conversation_id=$2',
        [actor.ownerId, conversationId],
      );
      if (!matter) return null;
      const { rows } = await client.query<{
        id: string;
        text: string;
        created_at: Date;
        processed_at: Date | null;
        cancelled_at: Date | null;
      }>(
        `SELECT id,text,created_at,processed_at,cancelled_at FROM proactive_feedback WHERE owner_id=$1 AND matter_id=$2 AND command='reply' ORDER BY created_at DESC,id DESC LIMIT 24`,
        [actor.ownerId, matter.id],
      );
      const replies: ReplyView[] = rows
        .reverse()
        .map(({ id, text, created_at, processed_at, cancelled_at }) => ({
          id,
          text,
          state: processed_at ? 'processed' : cancelled_at ? 'cancelled' : 'pending',
          sentAt: created_at.toISOString(),
        }));
      return { matter, head: { id: matter.id, conversationId, status: matter.status, replies } };
    });
  }

  async function authorizeRead<T>(
    actor: ServiceActor,
    matter: Matter,
    read: (client: PoolClient, settings: ServiceSettings) => Promise<T>,
    authOverride = auth,
  ): Promise<T> {
    const scope = async (client: PoolClient) => {
      await requireViewer(client, actor);
      const settings = await authOverride.local(
        client,
        actor.ownerId,
        matter.consent_id,
        matter.result.snapshot,
      );
      await authOverride.localSources(client, actor.ownerId, matter.result.snapshot);
      return settings;
    };
    await withOwnerTransaction(pool, actor.ownerId, scope);
    await authOverride.live(actor.ownerId, matter.result.snapshot);
    return withOwnerTransaction(pool, actor.ownerId, async (client) => {
      const settings = await scope(client);
      const { rowCount } = await client.query(
        `SELECT 1 FROM proactive_matters WHERE owner_id=$1 AND id=$2 AND revision=$3 AND status<>'stopped' FOR SHARE`,
        [actor.ownerId, matter.id, matter.revision],
      );
      if (!rowCount) throw notFound('主动事项版本已变更。');
      return read(client, settings);
    });
  }

  return {
    async tick() {
      await runAssessmentTick({ pool, office, auth, infer, time, email });
    },
    prepareWechatDelivery: (candidate) => prepareProactiveWechatDelivery(pool, auth, candidate),
    verifyWechatDelivery: (client, candidate) =>
      verifyProactiveWechatDeliverySource(client, auth, candidate),
    readSettings: (actor) => settingsView(pool, actor, readBinding),
    saveSettings: (actor, update) => settingsView(pool, actor, readBinding, update),
    isMatterConversation: (ownerId, conversationId) =>
      isMatterConversation(pool, ownerId, conversationId),
    async readConversation(actor, conversationId) {
      const base = await readBase(actor, conversationId);
      if (!base) return null;
      const { matter, head } = base;
      if (matter.status === 'stopped') return { ...head, availability: 'unavailable' };
      try {
        return await authorizeRead(actor, matter, async (client, settings) => {
          // A5: Read delivery status and cancellation watermark from the SAME DB snapshot
          // so pending deliveries immediately project as skipped after feedback commits,
          // while already-sending/terminal rows reflect their actual state honestly.
          const {
            rows: [delivery],
          } = await client.query<{ status: DeliveryStatus }>(
            `WITH latest AS (
               SELECT cd.status,
                      CASE
                        WHEN cd.source_kind = 'proactive'
                         AND cd.source_id ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}:[0-9]+$'
                        THEN split_part(cd.source_id, ':', 2)::int
                      END AS revision,
                      cd.updated_at AS sort_at,
                      1 AS priority
                 FROM channel_deliveries cd
                WHERE cd.owner_id = $1
                  AND cd.channel_kind = 'wechat_ilink'
                  AND cd.source_kind = 'proactive'
                  AND cd.source_id ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}:[0-9]+$'
                  AND split_part(cd.source_id, ':', 1) = $2::uuid::text
               UNION ALL
               SELECT d.status,
                      d.revision,
                      COALESCE(d.recorded_at, d.eligible_at) AS sort_at,
                      0 AS priority
                 FROM proactive_deliveries d
                WHERE d.owner_id = $1
                  AND d.matter_id = $2::uuid
             ),
             picked AS (
               SELECT status, revision
                 FROM latest
                ORDER BY revision DESC, priority DESC, sort_at DESC
                LIMIT 1
             )
             SELECT CASE
                      WHEN p.status = 'pending' AND (
                        m.status = 'stopped'
                        OR p.revision <= m.delivery_cancelled_revision
                        OR EXISTS (
                          SELECT 1 FROM proactive_feedback f
                           WHERE f.owner_id = m.owner_id
                             AND f.matter_id = m.id
                             AND f.command <> 'continue'
                             AND f.processed_at IS NULL
                             AND f.cancelled_at IS NULL
                        )
                      ) THEN 'skipped'
                      ELSE p.status
                    END AS status
               FROM picked p
               JOIN proactive_matters m ON m.owner_id = $1 AND m.id = $2::uuid`,
            [actor.ownerId, matter.id],
          );
          const { title, summary, whyNow, citations, waitingFor } = matter.result;
          return {
            ...head,
            availability: 'available',
            title,
            summary,
            whyNow,
            citations,
            waitingFor,
            draftRevision: settings.policy.draft ? matter.draft_revision : null,
            deadline: matter.deadline_at?.toISOString() ?? null,
            delivery: delivery?.status ?? null,
          };
        });
      } catch (error) {
        if (!unavailable(error)) throw error;
        return { ...head, availability: 'unavailable' };
      }
    },
    async listBrief(actor, options) {
      const live = Boolean(options?.live);
      const limit = 12;
      const briefs: BriefMatter[] = [];
      let cursor: { at: string; id: string } | null = null;
      // Share one verification session and exact-ref dedup cache across every candidate
      // matter in this brief read so overlapping Feishu docs are never re-verified per item.
      const verifySession = office.createVerificationSession
        ? office.createVerificationSession()
        : office;
      const refCache = new Map<string, Promise<EvidenceEligibility>>();
      const briefAuth = authorization(
        pool,
        {
          ...office,
          createVerificationSession: undefined,
          verifyEvidence(ownerId, ref: EvidenceRef, signal, beforeRequest, purpose) {
            const key = JSON.stringify([
              ownerId,
              ref.sourceId,
              ref.version,
              ref.permissionVersion,
              purpose ?? null,
            ]);
            let inflight = refCache.get(key);
            if (!inflight) {
              inflight = verifySession.verifyEvidence(ownerId, ref, signal, beforeRequest, purpose);
              refCache.set(key, inflight);
            }
            return inflight;
          },
        },
        readBinding,
        email,
      );
      // In live Overview mode, show today's active timely/brief matters immediately within
      // the owner's account-local calendar day while preserving explicitly carried-over
      // `todo` items and active upcoming-deadline matters.
      const availabilityExpr = live ? 'm.changed_at' : 'coalesce(m.brief_at,m.changed_at)';
      const dayStart = live
        ? await withOwnerTransaction(pool, actor.ownerId, async (client) => {
            await requireViewer(client, actor);
            return localDayStart(client, actor.ownerId, time);
          })
        : null;
      const visibilityFilter = live
        ? `AND (m.status='todo' OR (m.visibility IN ('timely','brief') AND (m.changed_at>=$5::timestamptz OR (m.deadline_at IS NOT NULL AND m.deadline_at>clock_timestamp()))))`
        : `AND (m.status='todo' OR (m.visibility='brief' AND m.brief_at<=clock_timestamp()))`;
      // Authorization can remove entries from any page. Limit the visible list,
      // and keep the database's full timestamp precision in the scan cursor.
      while (briefs.length < limit) {
        const pageSize = limit - briefs.length;
        const candidates = await withOwnerTransaction(pool, actor.ownerId, async (client) => {
          await requireViewer(client, actor);
          const params = live
            ? [actor.ownerId, cursor?.at ?? null, cursor?.id ?? null, pageSize, dayStart]
            : [actor.ownerId, cursor?.at ?? null, cursor?.id ?? null, pageSize];
          return (
            await client.query<Matter & { available_cursor: string }>(
              `SELECT m.*,${availabilityExpr}::text AS available_cursor
              FROM proactive_matters m JOIN proactive_service_settings s USING (owner_id)
              WHERE m.owner_id=$1 AND s.enabled AND m.consent_id=s.consent_id AND m.conversation_id IS NOT NULL
              AND (m.snooze_until IS NULL OR m.snooze_until<=clock_timestamp())
              AND m.status IN ('open','waiting','todo')
              ${visibilityFilter}
              AND (m.status='todo' OR m.deadline_at IS NULL OR m.deadline_at>clock_timestamp())
              AND ($2::timestamptz IS NULL OR ${availabilityExpr}<$2
                OR (${availabilityExpr}=$2 AND m.id>$3::uuid))
              ORDER BY ${availabilityExpr} DESC,m.id LIMIT $4`,
              params,
            )
          ).rows;
        });
        const visible = await Promise.all(
          candidates.map(async (matter): Promise<BriefMatter | null> => {
            try {
              return await authorizeRead(
                actor,
                matter,
                async () => ({
                  id: matter.id,
                  botId: matter.bot_id,
                  conversationId: matter.conversation_id!,
                  title: matter.result.title,
                  summary: matter.result.summary,
                  waitingFor: matter.result.waitingFor,
                  status: matter.status,
                  availableAt: (live
                    ? matter.changed_at
                    : (matter.brief_at ?? matter.changed_at)
                  ).toISOString(),
                }),
                briefAuth,
              );
            } catch (error) {
              if (!unavailable(error)) throw error;
              return null;
            }
          }),
        );
        for (const matter of visible) if (matter) briefs.push(matter);
        const last = candidates.at(-1);
        if (!last || candidates.length < pageSize) break;
        cursor = { at: last.available_cursor, id: last.id };
      }
      return briefs;
    },
    async download(actor, matterId, revision) {
      // Only the current revision is downloadable: do not silently serve a stale
      // version under the authorization of a newer, unrelated draft.
      const matter = await withOwnerTransaction(pool, actor.ownerId, async (client) => {
        await requireViewer(client, actor);
        return (
          await client.query<Matter>(
            `SELECT * FROM proactive_matters WHERE owner_id=$1 AND id=$2 AND draft_revision=$3 AND status<>'stopped'`,
            [actor.ownerId, matterId, revision],
          )
        ).rows[0];
      });
      if (!matter) throw notFound('未找到当前私人草稿。');
      return authorizeRead(actor, matter, async (client, settings) => {
        if (!settings.policy.draft) throw forbidden('私人草稿授权已撤回。');
        const {
          rows: [row],
        } = await client.query<{
          content: Buffer | null;
          digest: Buffer;
          object_id: string | null;
        }>(
          `SELECT content,digest,object_id FROM proactive_drafts WHERE owner_id=$1 AND matter_id=$2 AND revision=$3`,
          [actor.ownerId, matterId, revision],
        );
        if (!row) throw notFound('私人草稿无法校验。');
        if (row.object_id)
          return (
            await readObjectBytes(client, actor.ownerId, row.object_id, row.digest.toString('hex'))
          ).toString('utf8');
        if (!row.content || !createHash('sha256').update(row.content).digest().equals(row.digest))
          throw notFound('私人草稿无法校验。');
        return row.content.toString('utf8');
      });
    },
    async feedback(actor, conversationId, input) {
      await withOwnerTransaction(pool, actor.ownerId, async (client) => {
        await requireViewer(client, actor);
        await lockOwner(client, actor.ownerId);
        const {
          rows: [settings],
        } = await client.query<ServiceSettings>(`${currentSettingsSql} FOR UPDATE`, [
          actor.ownerId,
        ]);
        if (!settings) throw notFound('主动服务未配置。');
        const {
          rows: [matter],
        } = await client.query<Matter>(
          `SELECT * FROM proactive_matters WHERE owner_id=$1 AND conversation_id=$2 FOR UPDATE`,
          [actor.ownerId, conversationId],
        );
        if (!matter) throw notFound('主动事项不存在。');
        const text = input.command === 'reply' ? input.text : null;
        const {
          rows: [prior],
        } = await client.query<{ command: string; text: string | null }>(
          `SELECT command,text FROM proactive_feedback WHERE owner_id=$1 AND matter_id=$2 AND id=$3`,
          [actor.ownerId, matter.id, input.id],
        );
        if (prior) {
          if (prior.command !== input.command || prior.text !== text)
            throw stateConflict('事项反馈编号已被使用。');
          return;
        }
        // Stop must work even after the user disabled the feature or the office
        // connector lost access. Other commands cannot operate across a consent change.
        if (matter.status === 'stopped') {
          if (input.command === 'stop') return;
          throw stateConflict('此事项已停止跟进。');
        }
        if (
          input.command !== 'stop' &&
          (!settings.enabled || settings.consent_id !== matter.consent_id)
        )
          throw forbidden('主动服务授权已变化。');
        await client.query(
          `INSERT INTO proactive_feedback(owner_id,matter_id,id,command,text,consent_id,processed_at)
          VALUES($1,$2,$3,$4,$5,$6,CASE WHEN $4='reply' THEN NULL ELSE clock_timestamp() END)`,
          [actor.ownerId, matter.id, input.id, input.command, text, settings.consent_id],
        );
        if (input.command === 'stop') {
          await client.query(
            `UPDATE proactive_matters SET status='stopped',visibility='silent',review_at=NULL,brief_at=NULL,revision=revision+1 WHERE owner_id=$1 AND id=$2`,
            [actor.ownerId, matter.id],
          );
          await client.query(
            `UPDATE proactive_feedback SET cancelled_at=clock_timestamp() WHERE owner_id=$1 AND matter_id=$2 AND processed_at IS NULL AND cancelled_at IS NULL`,
            [actor.ownerId, matter.id],
          );
        } else if (input.command === 'brief') {
          const briefAt = await nextBrief(client, actor.ownerId, settings.clock, 'evening', time);
          await client.query(
            `UPDATE proactive_matters SET visibility='brief',brief_at=$3,result=jsonb_set(result,'{ordinaryChoice}','"evening"'),revision=revision+1 WHERE owner_id=$1 AND id=$2`,
            [actor.ownerId, matter.id, briefAt],
          );
        } else if (input.command === 'later') {
          await client.query(
            `UPDATE proactive_matters SET status='waiting',review_at=clock_timestamp()+interval '6 hours',snooze_until=clock_timestamp()+interval '6 hours',revision=revision+1 WHERE owner_id=$1 AND id=$2`,
            [actor.ownerId, matter.id],
          );
        } else if (input.command === 'todo' || input.command === 'continue') {
          await client.query(
            `UPDATE proactive_matters SET status=$3,review_at=clock_timestamp(),snooze_until=NULL,revision=revision+1 WHERE owner_id=$1 AND id=$2`,
            [actor.ownerId, matter.id, input.command === 'todo' ? 'todo' : 'open'],
          );
        }
        if (input.command !== 'continue') {
          // A5: Record monotonic cancellation watermark on proactive_matters without
          // mutating channel_deliveries under along_app. Covers reply (which does not
          // increment matter.revision) so later processing never revives old deliveries.
          await client.query(
            `UPDATE proactive_matters
                SET delivery_cancelled_revision = GREATEST(delivery_cancelled_revision, revision)
              WHERE owner_id=$1 AND id=$2`,
            [actor.ownerId, matter.id],
          );
        }
        // A new reply can change the draft or cancel a notification while an older
        // assessment is in flight. Consuming its lease makes that result unpublishable.
        await client.query(
          `UPDATE proactive_service_settings SET probe_at=clock_timestamp(),lease_token=NULL,lease_until=NULL WHERE owner_id=$1`,
          [actor.ownerId],
        );
      });
    },
  };
}

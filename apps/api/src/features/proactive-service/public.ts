import type { Pool, PoolClient } from 'pg';
import { createHash } from 'node:crypto';
import { withTransaction } from '../../db/transaction.js';
import { ApplicationError, forbidden, notFound, stateConflict } from '../../platform/errors.js';
import { readAccountMemoryBinding } from '../memory/public.js';
import { requestAccountInference } from '../model-providers/public.js';
import { createOfficeLearning } from '../office-connectors/public.js';
import { sendWechat } from '../news-briefings/public.js';
import { loadTimeContext, type TimeContext } from '../time/public.js';
import { runDeliveryTick } from './delivery.js';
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
  nextBrief,
  requireViewer,
  settingsView,
  type ReadBinding,
  type ServiceActor,
  type ServiceOffice,
  type SettingsView,
} from './store.js';
import { runAssessmentTick } from './worker.js';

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
  send?: typeof sendWechat;
  time?: TimeContext;
};
export interface ProactiveService {
  tick(): Promise<void>;
  readSettings(actor: ServiceActor): Promise<SettingsView>;
  saveSettings(actor: ServiceActor, update: SettingsUpdate): Promise<SettingsView>;
  isMatterConversation(ownerId: string, conversationId: string): Promise<boolean>;
  readConversation(actor: ServiceActor, conversationId: string): Promise<MatterView | null>;
  listBrief(actor: ServiceActor): Promise<BriefMatter[]>;
  download(actor: ServiceActor, matterId: string, revision: number): Promise<string>;
  feedback(actor: ServiceActor, conversationId: string, input: Feedback): Promise<void>;
}
const unavailable = (error: unknown) =>
  error instanceof ApplicationError &&
  ['FORBIDDEN', 'NOT_FOUND', 'STATE_CONFLICT', 'NOT_READY', 'TZDB_UNAVAILABLE'].includes(
    error.errorCode,
  );

export function createProactiveService(
  pool: Pool,
  office: ServiceOffice = createOfficeLearning(pool),
  options: ProactiveServiceOptions = {},
): ProactiveService {
  const {
    readBinding = readAccountMemoryBinding,
    infer = requestAccountInference,
    send = sendWechat,
    time = loadTimeContext(process.env.TZDB_VERSION),
  } = options;
  const auth = authorization(pool, office, readBinding);

  async function readBase(actor: ServiceActor, conversationId: string) {
    return withTransaction(pool, async (client) => {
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
  ): Promise<T> {
    const scope = async (client: PoolClient) => {
      await requireViewer(client, actor);
      const settings = await auth.local(
        client,
        actor.ownerId,
        matter.consent_id,
        matter.result.snapshot,
      );
      await auth.localSources(client, actor.ownerId, matter.result.snapshot);
      return settings;
    };
    await withTransaction(pool, scope);
    await auth.live(actor.ownerId, matter.result.snapshot);
    return withTransaction(pool, async (client) => {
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
      await runAssessmentTick({ pool, office, auth, infer, time });
      await runDeliveryTick(pool, auth, send);
    },
    readSettings: (actor) => settingsView(pool, actor, readBinding),
    saveSettings: (actor, update) => settingsView(pool, actor, readBinding, update),
    async isMatterConversation(ownerId, conversationId) {
      const { rowCount } = await pool.query(
        'SELECT 1 FROM proactive_matters WHERE owner_id=$1 AND conversation_id=$2',
        [ownerId, conversationId],
      );
      return rowCount === 1;
    },
    async readConversation(actor, conversationId) {
      const base = await readBase(actor, conversationId);
      if (!base) return null;
      const { matter, head } = base;
      if (matter.status === 'stopped') return { ...head, availability: 'unavailable' };
      try {
        return await authorizeRead(actor, matter, async (client, settings) => {
          const {
            rows: [delivery],
          } = await client.query<{ status: DeliveryStatus }>(
            `SELECT status FROM proactive_deliveries WHERE owner_id=$1 AND matter_id=$2 ORDER BY revision DESC LIMIT 1`,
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
    async listBrief(actor) {
      const candidates = await withTransaction(pool, async (client) => {
        await requireViewer(client, actor);
        return (
          await client.query<Matter>(
            `SELECT * FROM proactive_matters WHERE owner_id=$1 AND conversation_id IS NOT NULL
          AND status IN ('open','waiting','todo') AND (status='todo' OR (visibility='brief' AND brief_at<=clock_timestamp()))
          AND (status='todo' OR deadline_at IS NULL OR deadline_at>clock_timestamp()) ORDER BY brief_at DESC NULLS LAST,id LIMIT 12`,
            [actor.ownerId],
          )
        ).rows;
      });
      const briefs = await Promise.all(
        candidates.map(async (matter): Promise<BriefMatter | null> => {
          try {
            return await authorizeRead(actor, matter, async () => ({
              id: matter.id,
              botId: matter.bot_id,
              conversationId: matter.conversation_id!,
              title: matter.result.title,
              summary: matter.result.summary,
              waitingFor: matter.result.waitingFor,
              status: matter.status,
              availableAt: (matter.brief_at ?? matter.changed_at).toISOString(),
            }));
          } catch (error) {
            if (!unavailable(error)) throw error;
            return null;
          }
        }),
      );
      return briefs.filter((row) => row !== null);
    },
    async download(actor, matterId, revision) {
      // Only the current revision is downloadable: do not silently serve a stale
      // version under the authorization of a newer, unrelated draft.
      const matter = await withTransaction(pool, async (client) => {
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
        } = await client.query<{ content: Buffer; digest: Buffer }>(
          `SELECT content,digest FROM proactive_drafts WHERE owner_id=$1 AND matter_id=$2 AND revision=$3`,
          [actor.ownerId, matterId, revision],
        );
        if (!row || !createHash('sha256').update(row.content).digest().equals(row.digest))
          throw notFound('私人草稿无法校验。');
        return row.content.toString('utf8');
      });
    },
    async feedback(actor, conversationId, input) {
      await withTransaction(pool, async (client) => {
        await requireViewer(client, actor);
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
        if (input.command !== 'continue')
          await client.query(
            `UPDATE proactive_deliveries SET status='skipped' WHERE owner_id=$1 AND matter_id=$2 AND status='pending'`,
            [actor.ownerId, matter.id],
          );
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

import { createHash, randomBytes } from 'node:crypto';
import {
  EXTENSION_PREFILL_REF_PATTERN,
  type ExtensionStandingPrefillCreateInput,
  type ExtensionStandingPrefillCreated,
} from '@along/contracts';
import { withOwnerTransaction } from '../../db/transaction.js';
import { notFound, stateConflict, unauthorized, validationError } from '../../platform/errors.js';
import { assertWritableBot, listPersonalBots, lockPersonalBot } from '../bots/public.js';
import { readStandingPrefillSource } from '../conversations/public.js';
import { assertFeatureEnabled, assertFeatureAndResourceQuota } from '../entitlements/public.js';
import { lockViewerAccess, readUserPreferences, type ViewerAuthKind } from '../identity/public.js';
import type { ModelTransportFactory } from '../model-providers/public.js';
import { createOfficeLearning } from '../office-connectors/public.js';
import {
  createEmailConnectorService,
  type StandingEmailAccess,
} from '../email-connectors/public.js';
import { loadTimeContext, type TimeContext } from '../time/public.js';
import type { Pool } from 'pg';
import {
  createStandingAuthority,
  type StandingAuthorityOptions,
  type StandingOffice,
} from './authority.js';
import {
  downloadDraft,
  prepareStandingWechatDelivery,
  runStandingDeliveryTick,
  verifyStandingWechatDeliverySource,
} from './delivery.js';
import type {
  ChannelDeliveryCandidate,
  PrePermitResult,
  SourceFenceResult,
} from '../channels/public.js';
import type { PoolClient } from 'pg';
import {
  requireAuthority,
  requireBackground,
  StandingBlock,
  standingPauseGate,
  type BackgroundPauseGate,
} from './guard.js';
import { listEveningDrafts, listOwnerRuns, type StandingRunProjection } from './projection.js';
import { calculateSlot } from './schedule.js';
import {
  countStandingTasks,
  databaseClock,
  finishRun,
  insertRun,
  listTasks,
  receipt,
  saveDefinition,
  setStatus,
  taskById,
  viewTask,
  viewer,
  type Actor,
  type Clock,
  type Definition,
  type TaskView,
} from './store.js';
import { admitStandingSlots, runStandingTasksTick } from './worker.js';

import type { ExternalActionConfig } from '../approvals/public.js';

export type StandingTasksDeps = {
  time?: TimeContext;
  office?: StandingOffice;
  email?: StandingEmailAccess;
  pauseGate?: BackgroundPauseGate;
  clock?: Clock;
  modelTransport?: ModelTransportFactory;
  origin?: string;
  externalActionConfig?: ExternalActionConfig;
};
export type StandingAction = 'pause' | 'resume' | 'stop' | 'trial';

type StandingOptions = {
  timezone: string | null;
  timezones: string[];
  bots: { id: string; name: string }[];
} & StandingAuthorityOptions;

export interface StandingTasksService {
  list(actor: Actor): Promise<TaskView[]>;
  get(actor: Actor, id: string): Promise<TaskView>;
  options(actor: Actor): Promise<StandingOptions>;
  prefill(
    actor: Actor,
    conversationId: string,
    messageId: string,
  ): Promise<{ botId: string; scope: string; output: string; sources: Definition['sources'] }>;
  createExtensionPrefill(
    actor: {
      ownerId: string;
      sessionId: string | null;
      extensionTokenId: string | null;
      authKind: ViewerAuthKind;
    },
    input: ExtensionStandingPrefillCreateInput,
  ): Promise<ExtensionStandingPrefillCreated>;
  readExtensionPrefill(
    actor: Actor,
    ref: string,
  ): Promise<{ botId: string; scope: string; output: string; sources: Definition['sources'] }>;
  save(
    actor: Actor,
    requestId: string,
    definition: Definition,
    edit?: { id: string; revision: number },
  ): Promise<TaskView>;
  act(
    actor: Actor,
    id: string,
    action: StandingAction,
    requestId: string,
  ): Promise<TaskView | { runId: string }>;
  runs(actor: Actor, id: string, focusRunId?: string): Promise<StandingRunProjection[]>;
  brief(
    actor: Actor,
  ): Promise<{ taskId: string; runId: string; title: string; availableAt: string }[]>;
  draft(actor: Actor, id: string, runId: string): Promise<string>;
  tickSchedule(): Promise<void>;
  tick(): Promise<void>;
  tickDelivery(): Promise<void>;
  prepareWechatDelivery(candidate: ChannelDeliveryCandidate): Promise<PrePermitResult>;
  verifyWechatDelivery(
    client: PoolClient,
    candidate: ChannelDeliveryCandidate,
  ): Promise<SourceFenceResult>;
}

export function createStandingTasksService(
  pool: Pool,
  deps: StandingTasksDeps = {},
): StandingTasksService {
  const time = deps.time ?? loadTimeContext(process.env.TZDB_VERSION);
  const gate = deps.pauseGate ?? standingPauseGate;
  const clock = deps.clock ?? databaseClock;
  const authority = createStandingAuthority(
    pool,
    deps.office ?? createOfficeLearning(pool),
    deps.email ?? createEmailConnectorService(pool).standing,
  );
  const workerDeps = {
    pool,
    time,
    gate,
    clock,
    authority,
    ...(deps.modelTransport ? { modelTransport: deps.modelTransport } : {}),
    ...(deps.externalActionConfig ? { externalActionConfig: deps.externalActionConfig } : {}),
  };
  const origin = new URL(deps.origin ?? process.env.APP_ORIGIN ?? 'http://localhost:3000').origin;
  return {
    list: (actor) =>
      withOwnerTransaction(pool, actor.ownerId, async (client) => {
        await viewer(client, actor);
        return listTasks(client, actor.ownerId);
      }),
    get: (actor, id) =>
      withOwnerTransaction(pool, actor.ownerId, async (client) => {
        await viewer(client, actor);
        return viewTask(await taskById(client, actor.ownerId, id));
      }),
    async options(actor) {
      const data = await withOwnerTransaction(pool, actor.ownerId, async (client) => {
        await viewer(client, actor, true);
        const { timezone_id: timezone } = await readUserPreferences(client, actor.ownerId);
        return { timezone, ...(await authority.options(client, actor.ownerId)) };
      });
      const { items } = await listPersonalBots(pool, actor.ownerId);
      return {
        ...data,
        timezones: time.available ? Object.keys(time.ruleset.zones) : [],
        bots: items.flatMap((bot) =>
          bot.read_only ? [] : [{ id: bot.id, name: bot.config.name }],
        ),
      };
    },
    prefill: (actor, conversationId, messageId) =>
      withOwnerTransaction(pool, actor.ownerId, async (client) => {
        await viewer(client, actor, true);
        const source = await readStandingPrefillSource(
          client,
          actor.ownerId,
          conversationId,
          messageId,
        );
        if (!source) throw notFound('找不到这条 Bot 回复。');
        const { sources } = await authority.options(client, actor.ownerId);
        const matches = sources.filter(
          (item) =>
            item.url &&
            (item.url === source.documentUrl ||
              item.url === source.pageUrl ||
              source.input?.includes(item.url)),
        );
        // Use only an exact, currently selectable source and the accepted turn's own user input.
        const selected = matches.length === 1 ? matches[0] : undefined;
        const fallbackScope =
          source.pageTitle || source.pageUrl
            ? [source.pageTitle, source.pageUrl].filter(Boolean).join(' · ').slice(0, 2000)
            : '';
        return {
          botId: source.botId,
          scope: selected?.label ?? fallbackScope,
          output: source.input && source.input.length <= 2000 ? source.input : '',
          sources: selected ? [{ kind: selected.kind, id: selected.id }] : [],
        };
      }),
    createExtensionPrefill: (actor, input) =>
      withOwnerTransaction(pool, actor.ownerId, async (client) => {
        if (
          !(await lockViewerAccess(
            client,
            actor.ownerId,
            actor.sessionId,
            actor.extensionTokenId,
            actor.authKind,
          ))
        ) {
          throw unauthorized();
        }
        const bot = await lockPersonalBot(client, actor.ownerId, input.botId);
        if (!bot) throw notFound('找不到所选个人 Bot。');
        await assertWritableBot(client, actor.ownerId, input.botId);
        // Opportunistically purge expired drafts for this owner so stale private metadata is removed.
        await client.query(
          'DELETE FROM extension_standing_prefills WHERE owner_id = $1 AND expires_at <= clock_timestamp()',
          [actor.ownerId],
        );
        const ref = `along_prefill_${randomBytes(24).toString('base64url')}`;
        const tokenHash = createHash('sha256').update(ref, 'utf8').digest('hex');
        const { rows } = await client.query<{ expires_at: Date }>(
          `INSERT INTO extension_standing_prefills (owner_id, bot_id, token_hash, title, url, output, expires_at)
           VALUES ($1, $2, $3, $4, $5, $6, clock_timestamp() + interval '15 minutes')
           RETURNING expires_at`,
          [actor.ownerId, input.botId, tokenHash, input.title, input.url, input.output],
        );
        return { ref, expiresAt: new Date(rows[0]!.expires_at).toISOString() };
      }),
    readExtensionPrefill: (actor, ref) =>
      withOwnerTransaction(pool, actor.ownerId, async (client) => {
        await viewer(client, actor, true);
        if (!EXTENSION_PREFILL_REF_PATTERN.test(ref)) {
          throw notFound('找不到该预填草稿，可能已过期或不属于当前账号。');
        }
        const tokenHash = createHash('sha256').update(ref, 'utf8').digest('hex');
        const { rows } = await client.query<{
          bot_id: string;
          title: string;
          url: string;
          output: string;
        }>(
          `SELECT bot_id, title, url, output
             FROM extension_standing_prefills
            WHERE token_hash = $1
              AND owner_id = $2
              AND expires_at > clock_timestamp()
            LIMIT 1`,
          [tokenHash, actor.ownerId],
        );
        const row = rows[0];
        if (!row) {
          throw notFound('找不到该预填草稿，可能已过期或不属于当前账号。');
        }
        // Re-verify that the referenced Bot still belongs to this owner and remains writable.
        const bot = await lockPersonalBot(client, actor.ownerId, row.bot_id);
        if (!bot) throw notFound('该预填草稿对应的个人 Bot 已不可用。');
        try {
          await assertWritableBot(client, actor.ownerId, row.bot_id);
        } catch {
          throw notFound('该预填草稿对应的个人 Bot 已不可用。');
        }
        const { sources } = await authority.options(client, actor.ownerId);
        const matches = sources.filter((item) => item.url && item.url === row.url);
        const selected = matches.length === 1 ? matches[0] : undefined;
        const fallbackScope = [row.title, row.url].filter(Boolean).join(' · ').slice(0, 2000);
        return {
          botId: row.bot_id,
          scope: selected?.label ?? fallbackScope,
          output: row.output.slice(0, 2000),
          sources: selected ? [{ kind: selected.kind, id: selected.id }] : [],
        };
      }),
    save: (actor, requestId, definition, edit) =>
      withOwnerTransaction(pool, actor.ownerId, async (client) => {
        await viewer(client, actor, true);
        return receipt(client, actor.ownerId, requestId, { definition, edit }, async () => {
          const task = edit ? await taskById(client, actor.ownerId, edit.id, true) : undefined;
          if (task && (task.status === 'stopped' || task.revision !== edit?.revision))
            throw stateConflict('常事已停用或已修改，请刷新后再确认。');
          if (!task) {
            await assertFeatureAndResourceQuota(
              client,
              actor.ownerId,
              'standingTasksEnabled',
              'maxStandingTasks',
              countStandingTasks,
            );
          }
          if (!definition.timezone.trim()) throw validationError('请选择时区。');
          const slot = calculateSlot(
            time,
            await clock(client),
            definition.cadence,
            definition.timezone,
            definition.fold,
          );
          const frozen = await authority.freeze(client, actor.ownerId, definition);
          return saveDefinition(
            client,
            actor.ownerId,
            definition,
            frozen,
            task?.status === 'paused' ? null : slot,
            task,
          );
        });
      }),
    act: (actor, id, action, requestId) =>
      withOwnerTransaction(pool, actor.ownerId, async (client) => {
        await viewer(client, actor, true);
        return receipt<TaskView | { runId: string }>(
          client,
          actor.ownerId,
          requestId,
          { id, action },
          async () => {
            const task = await taskById(client, actor.ownerId, id, true);
            if (action === 'stop') return setStatus(client, task, 'stopped', null);
            if (task.status === 'stopped') throw stateConflict('这条常事已停用。');
            if (action === 'pause') return setStatus(client, task, 'paused', null);
            if (action === 'resume') {
              if (task.status === 'active' && !task.schedule_error) return viewTask(task);
              if (task.status === 'paused')
                await assertFeatureAndResourceQuota(
                  client,
                  actor.ownerId,
                  'standingTasksEnabled',
                  'maxStandingTasks',
                  countStandingTasks,
                );
              else await assertFeatureEnabled(client, actor.ownerId, 'standingTasksEnabled');
              const slot = calculateSlot(
                time,
                await clock(client),
                task.definition.cadence,
                task.definition.timezone,
                task.definition.fold,
              );
              await authority.assertLocal(client, actor.ownerId, task.authority);
              return setStatus(client, task, 'active', slot);
            }
            await assertFeatureEnabled(client, actor.ownerId, 'standingTasksEnabled');
            const now = await clock(client);
            const run = await insertRun(client, task, null, new Date(now.getTime() + 60_000), now);
            if (!run) throw new Error('trial insert returned no run');
            try {
              await requireBackground(client, task, true, gate);
              await requireAuthority(client, task, authority);
            } catch (error) {
              if (!(error instanceof StandingBlock)) throw error;
              await finishRun(client, run, 'blocked', error.reason, now);
            }
            return { runId: run.id };
          },
        );
      }),
    runs: (actor, id, focusRunId) => listOwnerRuns(pool, authority, actor, id, focusRunId),
    brief: (actor) => listEveningDrafts(pool, authority, actor),
    draft: (actor, id, runId) => downloadDraft(workerDeps, actor, id, runId),
    tickSchedule: () => admitStandingSlots(workerDeps),
    tick: () => runStandingTasksTick(workerDeps),
    tickDelivery: () => runStandingDeliveryTick({ ...workerDeps, origin }),
    prepareWechatDelivery: (candidate) =>
      prepareStandingWechatDelivery({ authority, gate }, pool, candidate),
    verifyWechatDelivery: (client, candidate) =>
      verifyStandingWechatDeliverySource({ authority, gate, origin }, client, candidate),
  };
}

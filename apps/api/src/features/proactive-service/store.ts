import { createHash } from 'node:crypto';
import { normalize, utcToLocal } from '@along/time-core';
import type { Pool, PoolClient } from 'pg';
import { withOwnerTransaction } from '../../db/transaction.js';
import { forbidden, notReady, stateConflict } from '../../platform/errors.js';
import { lockPersonalBot } from '../bots/public.js';
import {
  assertFeatureEnabled,
  isBillingEnabled,
  resolveEffectiveEntitlements,
} from '../entitlements/public.js';
import { isActiveOwner, readUserPreferences, lockViewerAccess } from '../identity/public.js';
import {
  assertSharedMemory,
  readAccountMemoryBinding,
  resolveDefaultBinding,
  verifySharedMemory,
} from '../memory/public.js';
import { lockOwner, type AccountInferenceBinding } from '../model-providers/public.js';
import { readConnectedOfficePurposes, type OfficeLearning } from '../office-connectors/public.js';
import type { EmailProactiveAccess } from '../email-connectors/public.js';
import { lockActiveChannelBinding, readActiveChannelBindingId } from '../channels/public.js';
import { utcSecondIso, type TimeContext } from '../time/public.js';
import {
  defaultPolicy,
  type Policy,
  type ServiceSettings,
  type SettingsUpdate,
  type Snapshot,
} from './model.js';

export type ServiceOffice = Pick<
  OfficeLearning,
  | 'readSourceStamp'
  | 'verifyLocalSourceStamps'
  | 'listEvidence'
  | 'verifyEvidence'
  | 'verifyEvidenceReadOnly'
  | 'verifyLocalEvidence'
  | 'eligibleLocalEvidence'
  | 'createVerificationSession'
>;
export type ServiceActor = { ownerId: string; sessionId: string };
export type ReadBinding = typeof readAccountMemoryBinding;
export type SettingsView = {
  policy: Policy;
  destination: AccountInferenceBinding | null;
  availableDestination: AccountInferenceBinding | null;
  wechatAvailable: boolean;
  status: 'off' | 'waiting' | 'ready' | 'reapprove' | 'retrying';
};
export const digest = (value: string) => createHash('sha256').update(value).digest('hex');
export const sameBinding = (a: AccountInferenceBinding | null, b: AccountInferenceBinding | null) =>
  Boolean(
    a &&
    b &&
    a.provider_id === b.provider_id &&
    a.model_id === b.model_id &&
    a.version_id === b.version_id,
  );
export const currentSettingsSql = `SELECT *,clock_timestamp() AS clock FROM proactive_service_settings WHERE owner_id=$1`;

export async function requireViewer(client: PoolClient, actor: ServiceActor) {
  if (!(await lockViewerAccess(client, actor.ownerId, actor.sessionId))) throw forbidden();
}

const defaultEnabledPolicy = (options?: {
  enableDocument?: boolean;
  enableCalendar?: boolean;
}): Policy => ({
  enabled: true,
  document: Boolean(options?.enableDocument),
  calendar: Boolean(options?.enableCalendar),
  email: false,
  memory: true,
  draft: true,
  channel: 'along',
  ordinary: 'evening',
});

/**
 * Reconciles an owner's auto-managed proactive service grant inside an already owner-locked
 * transaction (`lockOwner(client, ownerId)` held by caller). Automatic enablement requires
 * an active global default model that also matches the effective memory authorization; an
 * explicitly configured memory destination alone never authorizes or retains an inherited
 * proactive grant when the global default is absent. Explicit proactive settings
 * (`auto_managed = false`) are always preserved.
 */
export async function syncDefaultProactiveServiceInTx(
  client: PoolClient,
  ownerId: string,
  readBinding: ReadBinding = readAccountMemoryBinding,
  options?: { enableDocument?: boolean; enableCalendar?: boolean },
): Promise<void> {
  const active = await client.query(`SELECT 1 FROM users WHERE id=$1 AND status='active'`, [
    ownerId,
  ]);
  if (active.rowCount !== 1) return;
  const globalDefault = (await resolveDefaultBinding(client, ownerId))?.binding ?? null;
  const memoryBinding = await readBinding(client, ownerId);
  const binding = globalDefault && sameBinding(globalDefault, memoryBinding) ? globalDefault : null;
  const {
    rows: [previous],
  } = await client.query<ServiceSettings>(`${currentSettingsSql} FOR UPDATE`, [ownerId]);
  // Never overwrite explicit user-configured policy, destination, or source opt-outs.
  if (previous && !previous.auto_managed) return;
  if (!binding) {
    if (!previous || !previous.enabled) return;
    await client.query(
      `UPDATE proactive_service_settings
       SET enabled=false,
           binding=NULL,
           policy=$2,
           revision=revision+1,
           changed_at=clock_timestamp(),
           consent_id=gen_random_uuid(),
           source_stamp=NULL,
           scan_stamp=NULL,
           scan_offset=0,
           scan_opportunity_at=NULL,
           calendar_at=NULL,
           last_failure_at=NULL,
           lease_token=NULL,
           lease_until=NULL
       WHERE owner_id=$1 AND auto_managed=true`,
      [ownerId, { ...previous.policy, enabled: false }],
    );
    return;
  }
  // A downgrade is not a revocation of the owner's existing consent, but it
  // cannot authorize a new automatic grant. Model removal above still revokes
  // the inherited authorization as it did before billing.
  if (
    isBillingEnabled() &&
    !(await resolveEffectiveEntitlements(client, ownerId)).limits.proactiveServiceEnabled
  )
    return;
  // Reconcile against already-connected Feishu sources so setup order (Feishu-first vs
  // default-model-first) produces identical auto-managed proactive source coverage.
  const connectedPurposes = await readConnectedOfficePurposes(client, ownerId);
  const enableDocument = Boolean(options?.enableDocument) || connectedPurposes.has('documents');
  const enableCalendar = Boolean(options?.enableCalendar) || connectedPurposes.has('calendar');
  if (!previous) {
    await client.query(
      `INSERT INTO proactive_service_settings(owner_id,enabled,policy,binding,wechat_binding_id,auto_managed)
       VALUES($1,true,$2,$3,NULL,true) ON CONFLICT(owner_id) DO NOTHING`,
      [ownerId, defaultEnabledPolicy({ enableDocument, enableCalendar }), binding],
    );
    return;
  }
  const nextPolicy: Policy = {
    ...previous.policy,
    enabled: true,
    document: previous.policy.document || enableDocument,
    calendar: previous.policy.calendar || enableCalendar,
  };
  const policyChanged =
    !previous.enabled ||
    nextPolicy.document !== previous.policy.document ||
    nextPolicy.calendar !== previous.policy.calendar;
  if (sameBinding(previous.binding, binding) && !policyChanged) return;
  await client.query(
    `UPDATE proactive_service_settings
     SET enabled=true,
         binding=$2,
         policy=$3,
         revision=revision+1,
         changed_at=clock_timestamp(),
         probe_at=clock_timestamp(),
         consent_id=gen_random_uuid(),
         source_stamp=NULL,
         scan_stamp=NULL,
         scan_offset=0,
         scan_opportunity_at=NULL,
         calendar_at=NULL,
         last_failure_at=NULL,
         lease_token=NULL,
         lease_until=NULL
     WHERE owner_id=$1 AND auto_managed=true`,
    [ownerId, binding, nextPolicy],
  );
}

/**
 * Automatically enables/refreshes proactive service on the owner's active default model
 * whenever a global default model is configured or rotated, while strictly preserving
 * explicit user choices/source opt-outs (`auto_managed = false`), and disabling inherited
 * proactive service when the global default is cleared.
 */
export async function syncDefaultProactiveService(
  pool: Pool,
  ownerId: string,
  readBinding: ReadBinding = readAccountMemoryBinding,
  options?: { enableDocument?: boolean; enableCalendar?: boolean },
): Promise<void> {
  await withOwnerTransaction(pool, ownerId, async (client) => {
    if (!(await isActiveOwner(client, ownerId, { lock: 'share' }))) return;
    await lockOwner(client, ownerId);
    await syncDefaultProactiveServiceInTx(client, ownerId, readBinding, options);
  });
}

export async function settingsView(
  pool: Pool,
  actor: ServiceActor,
  readBinding: ReadBinding,
  update?: SettingsUpdate,
): Promise<SettingsView> {
  return withOwnerTransaction(pool, actor.ownerId, async (client) => {
    await requireViewer(client, actor);
    await lockOwner(client, actor.ownerId);
    const current = await readBinding(client, actor.ownerId);
    const wechat = await readActiveChannelBindingId(client, actor.ownerId, 'wechat_ilink');
    const {
      rows: [previous],
    } = await client.query<ServiceSettings>(
      `${currentSettingsSql} ${update ? 'FOR UPDATE' : 'FOR SHARE'}`,
      [actor.ownerId],
    );
    if (update) {
      const { policy: next, destination } = update;
      if (next.enabled)
        await assertFeatureEnabled(client, actor.ownerId, 'proactiveServiceEnabled');
      if (
        next.enabled &&
        (!current ||
          ![next.document, next.calendar, Boolean(next.email), next.memory].some(Boolean))
      )
        throw stateConflict('请先批准主动服务的数据来源并在账号记忆设置中确认模型目的地。');
      if (next.enabled && !sameBinding(current, destination))
        throw stateConflict('模型目的地已变更，请重新加载设置并确认当前模型。');
      const wechatBinding = next.enabled && next.channel === 'wechat' ? wechat : null;
      if (
        next.enabled &&
        next.channel === 'wechat' &&
        (!wechatBinding ||
          !(await lockActiveChannelBinding(client, actor.ownerId, 'wechat_ilink', wechatBinding)))
      )
        throw stateConflict('请先绑定本人的微信。');
      // Channel or briefing changes invalidate a queued permit, but do not make an
      // already-authorized draft inaccessible. Source, sink and model changes do.
      const newConsent =
        !previous ||
        previous.enabled !== next.enabled ||
        (next.enabled && !sameBinding(current, previous.binding)) ||
        (['document', 'calendar', 'memory', 'draft'] as const).some(
          (k) => next[k] !== previous.policy[k],
        ) ||
        Boolean(next.email) !== Boolean(previous.policy.email);
      const binding = next.enabled ? current : null;
      const {
        rows: [saved],
      } = await client.query<ServiceSettings>(
        `INSERT INTO proactive_service_settings(owner_id,enabled,policy,binding,wechat_binding_id,auto_managed)
         VALUES($1,$2,$3,$4,$5,false) ON CONFLICT(owner_id) DO UPDATE SET
           enabled=excluded.enabled,policy=excluded.policy,binding=excluded.binding,wechat_binding_id=excluded.wechat_binding_id,
           auto_managed=false,
           revision=proactive_service_settings.revision+1,changed_at=clock_timestamp(),probe_at=clock_timestamp(),
           consent_id=CASE WHEN $6 THEN gen_random_uuid() ELSE proactive_service_settings.consent_id END,
           source_stamp=CASE WHEN $6 THEN NULL ELSE proactive_service_settings.source_stamp END,
           scan_stamp=CASE WHEN $6 THEN NULL ELSE proactive_service_settings.scan_stamp END,
           scan_offset=CASE WHEN $6 THEN 0 ELSE proactive_service_settings.scan_offset END,
           scan_opportunity_at=CASE WHEN $6 THEN NULL ELSE proactive_service_settings.scan_opportunity_at END,
           calendar_at=CASE WHEN $6 THEN NULL ELSE proactive_service_settings.calendar_at END,last_failure_at=NULL,
           lease_token=NULL,lease_until=NULL
         RETURNING *`,
        [actor.ownerId, next.enabled, next, binding, wechatBinding, newConsent],
      );
      return {
        policy: next,
        destination: binding,
        availableDestination: current,
        wechatAvailable: wechat !== null,
        status: !next.enabled ? 'off' : saved?.source_stamp ? 'ready' : 'waiting',
      };
    }
    const globalDefault = previous?.auto_managed
      ? ((await resolveDefaultBinding(client, actor.ownerId))?.binding ?? null)
      : null;
    const bindingValid =
      sameBinding(current, previous?.binding ?? null) &&
      (!previous?.auto_managed || sameBinding(globalDefault, previous.binding));
    return {
      policy: previous?.policy ?? defaultPolicy,
      destination: previous?.binding ?? null,
      availableDestination: current,
      wechatAvailable: wechat !== null,
      status: !previous?.enabled
        ? 'off'
        : !bindingValid
          ? 'reapprove'
          : previous.last_failure_at
            ? 'retrying'
            : previous.source_stamp
              ? 'ready'
              : 'waiting',
    };
  });
}

export interface Authorization {
  memoryOffice: ServiceOffice;
  live(ownerId: string, snapshot: Snapshot, guard?: () => Promise<void>): Promise<void>;
  local(
    client: PoolClient,
    ownerId: string,
    consentId: string,
    snapshot: Snapshot,
    expected?: { revision: number; token: string },
    gate?: () => Promise<void>,
  ): Promise<ServiceSettings>;
  localSources(
    client: PoolClient,
    ownerId: string,
    snapshot: Snapshot,
    checkStamp?: boolean,
  ): Promise<void>;
}
/** Both auth phases use the exact source/grant/model revisions; never perform remote I/O under locks. */
export function authorization(
  pool: Pool,
  office: ServiceOffice,
  readBinding: ReadBinding,
  email?: EmailProactiveAccess,
): Authorization {
  return {
    memoryOffice: office,
    async live(ownerId: string, snapshot: Snapshot, guard?: () => Promise<void>) {
      if (guard) {
        for (const ref of snapshot.refs) {
          await guard();
          const eligible = await office.verifyEvidence(ownerId, ref, undefined, guard);
          if (eligible === 'unavailable') throw notReady('资料暂时无法核验。');
          if (eligible === 'ineligible') throw forbidden('当前资料权限或版本已变更。');
        }
        for (const emailRef of snapshot.emailRefs ?? []) {
          await guard();
          if (!email) throw forbidden('个人邮箱连接器暂不可用。');
          const eligible = await email.verifyEvidence(ownerId, emailRef, guard);
          if (eligible === 'unavailable') throw notReady('邮箱来源暂时无法核验。');
          if (eligible === 'ineligible') throw forbidden('当前邮箱权限或版本已变更。');
        }
      } else if (snapshot.refs.length || snapshot.emailRefs?.length) {
        // Read-only oversight/matter views verify unique snapshot refs with bounded
        // concurrency (2) so they stay inside Feishu's per-app QPS window.
        const allTasks: Array<() => Promise<void>> = [
          ...snapshot.refs.map((ref) => async () => {
            const eligible = await office.verifyEvidence(ownerId, ref);
            if (eligible === 'unavailable') throw notReady('资料暂时无法核验。');
            if (eligible === 'ineligible') throw forbidden('当前资料权限或版本已变更。');
          }),
          ...(snapshot.emailRefs ?? []).map((emailRef) => async () => {
            if (!email) throw forbidden('个人邮箱连接器暂不可用。');
            const eligible = await email.verifyEvidence(ownerId, emailRef);
            if (eligible === 'unavailable') throw notReady('邮箱来源暂时无法核验。');
            if (eligible === 'ineligible') throw forbidden('当前邮箱权限或版本已变更。');
          }),
        ];
        const concurrency = Math.min(2, allTasks.length);
        let cursor = 0;
        let firstError: unknown;
        const worker = async () => {
          while (firstError === undefined && cursor < allTasks.length) {
            const task = allTasks[cursor++]!;
            try {
              await task();
            } catch (error) {
              if (firstError === undefined) firstError = error;
              return;
            }
          }
        };
        await Promise.all(Array.from({ length: concurrency }, worker));
        if (firstError !== undefined) throw firstError;
      }
      if (snapshot.memory)
        await verifySharedMemory(
          pool,
          { ownerId, binding: snapshot.binding, ...snapshot.memory },
          guard
            ? {
                ...office,
                async verifyEvidence(owner, ref, signal) {
                  await guard();
                  return office.verifyEvidence(owner, ref, signal, guard);
                },
              }
            : office,
        );
    },
    async local(
      client: PoolClient,
      ownerId: string,
      consentId: string,
      snapshot: Snapshot,
      expected?: { revision: number; token: string },
      gate?: () => Promise<void>,
    ) {
      if (!(await isActiveOwner(client, ownerId, { lock: 'share' }))) throw forbidden();
      await lockOwner(client, ownerId);
      await gate?.();
      const binding = await readBinding(client, ownerId);
      const {
        rows: [row],
      } = await client.query<ServiceSettings>(`${currentSettingsSql} FOR SHARE`, [ownerId]);
      const globalDefault = row?.auto_managed
        ? ((await resolveDefaultBinding(client, ownerId))?.binding ?? null)
        : null;
      if (
        !row?.enabled ||
        row.consent_id !== consentId ||
        !sameBinding(binding, snapshot.binding) ||
        !sameBinding(row.binding, snapshot.binding) ||
        (row.auto_managed && !sameBinding(globalDefault, snapshot.binding)) ||
        (expected && (row.revision !== expected.revision || row.lease_token !== expected.token)) ||
        snapshot.refs.some((ref) => !row.policy[ref.kind]) ||
        (Boolean(snapshot.emailRefs?.length) && !row.policy.email) ||
        (snapshot.memory && !row.policy.memory)
      )
        throw forbidden('主动服务授权已变更。');
      return row;
    },
    async localSources(
      client: PoolClient,
      ownerId: string,
      snapshot: Snapshot,
      checkStamp = false,
    ) {
      // Bot edits acquire the account's model lock before locking any Bot row.
      if (snapshot.memory)
        await assertSharedMemory(
          client,
          { ownerId, binding: snapshot.binding, ...snapshot.memory },
          office,
        );
      for (const expected of snapshot.botRevisions) {
        const bot = await lockPersonalBot(client, ownerId, expected.id);
        if (!bot || bot.read_only || bot.revision !== expected.revision)
          throw forbidden('参与判断的 Bot 设置已变更。');
      }
      if (
        snapshot.refs.length &&
        !(await office.verifyLocalEvidence(client, ownerId, snapshot.refs))
      )
        throw forbidden('来源权限已变更。');
      if (snapshot.emailRefs?.length) {
        if (!email || !(await email.verifyLocalEvidence(client, ownerId, snapshot.emailRefs)))
          throw forbidden('邮箱来源权限已变更。');
      }
      if (
        checkStamp &&
        !(await office.verifyLocalSourceStamps(client, ownerId, snapshot.officeStamps))
      )
        throw stateConflict('主动服务资料快照已变更。');
      if (checkStamp && snapshot.emailStamp !== undefined) {
        if (!email || !(await email.verifyLocalSourceStamp(client, ownerId, snapshot.emailStamp)))
          throw stateConflict('主动服务邮箱快照已变更。');
      }
    },
  };
}

function localDayAt(now: Date, timezone: string, time: TimeContext | undefined) {
  const utc = utcSecondIso(now);
  if (timezone === 'UTC') return utc.slice(0, 10);
  if (!time?.available) return null;
  const local = utcToLocal(utc, timezone, time.ruleset);
  return local.kind === 'ok' ? local.wall_time.slice(0, 10) : null;
}

/**
 * Resolve the UTC start of the owner's current account-local calendar day (00:00:00 in
 * the confirmed timezone via `@along/time-core`, falling back to UTC midnight when no
 * timezone is configured or ruleset is unavailable) so live Overview briefs apply a true
 * current-day boundary without surfacing stale historical open/waiting matters.
 */
export async function localDayStart(
  client: PoolClient,
  ownerId: string,
  time?: TimeContext,
): Promise<Date> {
  const {
    rows: [clockRow],
  } = await client.query<{ now: Date }>('SELECT clock_timestamp() AS now');
  const now = clockRow?.now ?? new Date();
  const zone = (await readUserPreferences(client, ownerId)).timezone_id;
  if (zone) {
    const day = localDayAt(now, zone, time);
    if (day) {
      if (zone === 'UTC') return new Date(`${day}T00:00:00Z`);
      if (time?.available) {
        const parsed = normalize(`${day}T00:00:00`, zone, 'first', time.ruleset);
        if (parsed.kind === 'ok') return new Date(parsed.fire_at_utc);
      }
    }
  }
  return new Date(`${utcSecondIso(now).slice(0, 10)}T00:00:00Z`);
}

export async function nextBrief(
  client: PoolClient,
  ownerId: string,
  now: Date,
  slot: 'morning' | 'evening',
  time?: TimeContext,
) {
  const zone = (await readUserPreferences(client, ownerId)).timezone_id;
  if (!zone) throw notReady('请先设置本人时区，再安排简报。');
  const day = localDayAt(now, zone, time);
  if (!day) throw notReady('简报排期需要可用的本人时区规则。');
  const hour = slot === 'morning' ? '08' : '18';
  for (let dayOffset = 0; dayOffset < 2; dayOffset++) {
    const date = new Date(Date.parse(`${day}T00:00:00Z`) + dayOffset * 86_400_000)
      .toISOString()
      .slice(0, 10);
    const wall = `${date}T${hour}:00:00`;
    let fire: Date | null = null;
    if (zone === 'UTC') fire = new Date(`${wall}Z`);
    else if (time?.available) {
      const parsed = normalize(wall, zone, 'first', time.ruleset);
      if (parsed.kind === 'ok') fire = new Date(parsed.fire_at_utc);
    }
    if (fire && fire > now) return fire;
  }
  throw notReady('暂时无法确定简报时间。');
}

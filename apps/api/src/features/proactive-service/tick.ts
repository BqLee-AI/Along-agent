import type { Pool, PoolClient } from 'pg';
import { withOwnerRead, withOwnerTransaction } from '../../db/transaction.js';
import { ApplicationError, notReady, stateConflict } from '../../platform/errors.js';
import { resolveWorkerConcurrencyBudget, runBounded } from '../../platform/scheduling/fairness.js';
import { listPersonalBots } from '../bots/public.js';
import { readSharedMemory, readSharedMemoryOverview } from '../memory/public.js';
import type { requestAccountInference } from '../model-providers/public.js';
import { BackgroundPausedError, isBackgroundOpportunitySkipped } from '../oversight/public.js';
import type { OfficeEvidence } from '../office-connectors/public.js';
import type { EmailProactiveAccess, ProactiveEmailRef } from '../email-connectors/public.js';
import { readObjectBytes } from '../storage/public.js';
import type { TimeContext } from '../time/public.js';
import type { Intent, Matter, PendingReply, ServiceSettings, Snapshot } from './model.js';
import { digest, type Authorization, type ServiceOffice } from './store.js';
import {
  calendarCheckpoints,
  discoveryBatch,
  evidenceBatch,
  hour,
  packSources,
} from './evidence.js';
import { inferDecisions } from './inference.js';
import { publishDecisions, publishReplyPatch, type DecisionAudit } from './publish.js';
import {
  assessmentPauseCheck,
  claimAssessment,
  closeInterruptedAssessment,
  recordAssessment,
  type AssessmentClaim,
  type AssessmentStage,
} from './assessment-admission.js';

export type WorkerDeps = {
  pool: Pool;
  office: ServiceOffice;
  auth: Authorization;
  infer: typeof requestAccountInference;
  time?: TimeContext;
  email?: EmailProactiveAccess;
};

const pollSeconds = 90;
const matterLimit = 48;
const liveStatuses = `('watching','open','waiting','todo')`;

async function complete(
  client: Pick<PoolClient, 'query'>,
  settings: ServiceSettings,
  stamp: string | null,
  calendar: Date | null,
  partial?: { stamp: string; offset: number },
  replying = false,
  deferredBrief = false,
) {
  return client.query(
    `UPDATE proactive_service_settings SET source_stamp=$3,calendar_at=$4,last_failure_at=NULL,lease_token=NULL,lease_until=NULL,
       scan_stamp=$6,scan_offset=$7,
       scan_opportunity_at=CASE WHEN $8 OR $6::text IS NOT NULL THEN coalesce(scan_opportunity_at,probe_at) END,
       probe_at=CASE WHEN $8 THEN clock_timestamp()+interval '15 seconds' ELSE
         LEAST(clock_timestamp()+make_interval(secs=>$5),coalesce($4,'infinity'::timestamptz),
           coalesce((SELECT min(review_at) FROM proactive_matters WHERE owner_id=$1 AND status IN ${liveStatuses} AND review_at>clock_timestamp()),'infinity'::timestamptz)) END
       WHERE owner_id=$1 AND lease_token=$2`,
    [
      settings.owner_id,
      settings.lease_token,
      stamp,
      calendar,
      deferredBrief ? 180 : partial ? 15 : pollSeconds,
      partial?.stamp ?? null,
      partial?.offset ?? 0,
      replying,
    ],
  );
}

type Prior = {
  matter: Matter;
  previous: {
    title: string;
    summary: string;
    waitingFor: string | null;
    draft: string | null;
  } | null;
};
async function priorMaterial(
  deps: WorkerDeps,
  settings: ServiceSettings,
  matters: Matter[],
  evidence: OfficeEvidence[],
  activeReply: string | undefined,
  sourcesChanged: boolean,
  guard: () => Promise<void>,
  concurrency: number,
): Promise<Prior[]> {
  const versions = new Set(
    evidence.map(({ sourceId, version, permissionVersion }) =>
      JSON.stringify([sourceId, version, permissionVersion]),
    ),
  );
  // New versions can resolve a matter without reusing the old (now unauthorized)
  // summary. The user can still address that item's stable ID and current sources.
  const results = await runBounded(matters, concurrency, async (matter) => {
    if (matter.status === 'stopped' || matter.consent_id !== settings.consent_id)
      return { matter, previous: null };
    const { refs, emailRefs, memory } = matter.result.snapshot;
    if (
      refs.some(
        ({ sourceId, version, permissionVersion }) =>
          !versions.has(JSON.stringify([sourceId, version, permissionVersion])),
      ) ||
      (emailRefs ?? []).some(
        ({ sourceId, version, permissionVersion }) =>
          !versions.has(JSON.stringify([sourceId, version, permissionVersion])),
      )
    )
      return { matter, previous: null };
    if (memory) {
      try {
        await deps.auth.live(settings.owner_id, { ...matter.result.snapshot, refs: [] }, guard);
      } catch (error) {
        if (error instanceof BackgroundPausedError) throw error;
        if (
          !(error instanceof ApplicationError) ||
          !['FORBIDDEN', 'NOT_FOUND', 'NOT_READY', 'STATE_CONFLICT'].includes(error.errorCode)
        )
          throw error;
        return { matter, previous: null };
      }
    }
    const { title, summary, waitingFor } = matter.result;
    // A new source can answer a pending question after the owner's last reply was processed.
    const draft =
      settings.policy.draft &&
      matter.draft_revision !== null &&
      (matter.id === activeReply || (sourcesChanged && matter.status === 'waiting'))
        ? await withOwnerRead(deps.pool, matter.owner_id, async (client) => {
            const {
              rows: [row],
            } = await client.query<{
              content: Buffer | null;
              object_id: string | null;
              digest: Buffer;
            }>(
              'SELECT content,object_id,digest FROM proactive_drafts WHERE owner_id=$1 AND matter_id=$2 AND revision=$3',
              [matter.owner_id, matter.id, matter.draft_revision],
            );
            if (!row) return null;
            const content = row.object_id
              ? await readObjectBytes(
                  client,
                  matter.owner_id,
                  row.object_id,
                  row.digest.toString('hex'),
                )
              : row.content!;
            return content.toString('utf8').slice(0, 5000);
          })
        : null;
    return { matter, previous: { title, summary, waitingFor, draft } };
  });
  return results.map((result) => {
    if (result.status === 'rejected') throw result.reason;
    return result.value;
  });
}

async function assess(
  deps: WorkerDeps,
  settings: AssessmentClaim,
  progress: { stage: AssessmentStage },
  materialConcurrency: number,
) {
  const { pool, office, auth } = deps;
  const owner = settings.owner_id;
  const expected = { revision: settings.revision, token: settings.lease_token };
  const emptySnapshot: Snapshot = {
    refs: [],
    memory: null,
    binding: settings.binding,
    botRevisions: [],
    officeStamps: {},
  };
  const guard = () =>
    withOwnerTransaction(pool, owner, (client) => assessmentPauseCheck(client, settings, true));
  await withOwnerTransaction(pool, owner, (client) =>
    auth.local(client, owner, settings.consent_id, emptySnapshot, expected, () =>
      assessmentPauseCheck(client, settings),
    ),
  );
  progress.stage = 'collect';
  const { items } = await listPersonalBots(pool, owner);
  const bots = items.filter((item) => !item.read_only).slice(0, 20);
  if (!bots.length) {
    await withOwnerTransaction(pool, owner, async (client) => {
      await assessmentPauseCheck(client, settings, true);
      await complete(client, settings, null, null);
    });
    return;
  }
  const scope = { ownerId: owner, botId: bots[0]!.id, binding: settings.binding };
  const memoryOffice: ServiceOffice = {
    ...auth.memoryOffice,
    async verifyEvidence(ownerId, ref, signal) {
      await guard();
      return auth.memoryOffice.verifyEvidence(ownerId, ref, signal, guard);
    },
  };
  if (settings.policy.memory) await guard();
  const overview = settings.policy.memory
    ? await readSharedMemoryOverview(pool, scope, memoryOffice)
    : null;
  // An independent office source can support discovery during a memory outage.
  // Keep the partial overview out of the prompt and its authorization snapshot.
  const memoryUnavailable = overview?.status === 'partial';
  const memoryOverview = memoryUnavailable ? null : overview;
  await guard();
  const [document, calendarStamp, emailStamp, emailGrantStamp] = await Promise.all([
    settings.policy.document ? office.readSourceStamp(owner, 'document') : undefined,
    settings.policy.calendar ? office.readSourceStamp(owner, 'calendar') : undefined,
    settings.policy.email && deps.email ? deps.email.readSourceStamp(owner, guard) : undefined,
    settings.policy.email && deps.email ? deps.email.readGrantStamp(owner) : undefined,
  ]);
  if (document === 'unconfigured' || calendarStamp === 'unconfigured')
    throw notReady('主动服务的飞书来源未配置。');
  if (settings.policy.email && !deps.email) throw notReady('主动服务的个人邮箱来源未配置。');
  const officeStamps = {
    ...(document !== undefined ? { document } : {}),
    ...(calendarStamp !== undefined ? { calendar: calendarStamp } : {}),
  };
  const stamp = digest(
    JSON.stringify([
      officeStamps,
      ...(emailStamp !== undefined ? [emailStamp] : []),
      bots.map(({ id, revision }) => [id, revision]),
      memoryUnavailable
        ? 'partial'
        : memoryOverview?.topics.map(({ id, revision }) => `${id}:${revision}`).sort(),
    ]),
  );
  const trigger: Intent[] = [];
  if (!settings.source_stamp) trigger.push('initial');
  else if (settings.source_stamp !== stamp) trigger.push('changed');
  if (settings.calendar_at && settings.calendar_at <= settings.clock) trigger.push('approaching');
  // Let discovery and in-progress source scans advance even if a reply fails.
  const discover =
    trigger.length > 0 && (settings.last_failure_at || settings.scan_stamp === stamp);
  const {
    rows: [receipt],
  } = discover
    ? { rows: [] as PendingReply[] }
    : await withOwnerRead(pool, owner, (client) =>
        client.query<PendingReply>(
          `SELECT f.id,f.matter_id,f.text FROM proactive_feedback f JOIN proactive_matters m ON (m.owner_id,m.id)=(f.owner_id,f.matter_id)
        WHERE f.owner_id=$1 AND f.processed_at IS NULL AND f.cancelled_at IS NULL AND f.command='reply' AND m.status<>'stopped' AND f.consent_id=m.consent_id AND m.consent_id=$2
        ORDER BY f.created_at,f.id LIMIT 1`,
          [owner, settings.consent_id],
        ),
      );
  const { rows: matters } = await withOwnerRead(pool, owner, (client) =>
    client.query<Matter & { review_opportunity_at: string | null }>(
      `SELECT m.*,m.review_at::text AS review_opportunity_at FROM proactive_matters m WHERE m.owner_id=$1 ORDER BY
         (m.id=$2) DESC,(m.review_at<=clock_timestamp()) DESC NULLS LAST,
         (m.status IN ${liveStatuses}) DESC,m.changed_at DESC,m.id LIMIT ${matterLimit}`,
      [owner, receipt?.matter_id ?? null],
    ),
  );
  const target = receipt && matters[0]?.id === receipt.matter_id ? matters[0] : undefined;
  if (receipt && !target) throw stateConflict('本人回复对应的事项已变更。');
  const reply = receipt && target ? { receipt, target } : undefined;
  if (
    reply ||
    matters.some(
      (row) =>
        row.review_at &&
        row.review_at <= settings.clock &&
        ['watching', 'open', 'waiting', 'todo'].includes(row.status),
    )
  )
    trigger.push('unresolved');
  if (!trigger.length) {
    if (memoryUnavailable) throw notReady('共享记忆暂时无法完整核验。');
    const snapshot: Snapshot = {
      ...emptySnapshot,
      officeStamps,
      ...(emailGrantStamp !== undefined ? { emailStamp: emailGrantStamp } : {}),
      botRevisions: bots.map(({ id, revision }) => ({ id, revision })),
      memory: overview?.topics.length
        ? {
            botId: scope.botId,
            refs: overview.topics.map(({ id, revision }) => ({ id, revision })),
          }
        : null,
    };
    await withOwnerTransaction(pool, owner, async (client) => {
      await auth.local(client, owner, settings.consent_id, snapshot, expected, () =>
        assessmentPauseCheck(client, settings),
      );
      await auth.localSources(client, owner, snapshot, true);
      await complete(client, settings, stamp, settings.calendar_at);
      await recordAssessment(client, settings, 'quiet');
    });
    return;
  }
  const { rows: acceptedReplies } = await withOwnerRead(pool, owner, (client) =>
    client.query<PendingReply>(
      `SELECT f.id,f.matter_id,left(f.text,300) AS text FROM proactive_feedback f
       JOIN proactive_matters m ON (m.owner_id,m.id)=(f.owner_id,f.matter_id)
       WHERE f.owner_id=$1 AND f.command='reply' AND f.processed_at IS NOT NULL AND f.consent_id=$2
         AND m.status IN ${liveStatuses} AND m.consent_id=$2 AND m.id=ANY($3::uuid[])
       ORDER BY f.created_at DESC,f.id DESC LIMIT 6`,
      [owner, settings.consent_id, reply ? [reply.target.id] : matters.map(({ id }) => id)],
    ),
  );
  await guard();
  const [documents, calendar, emailBatch] = await Promise.all([
    settings.policy.document ? office.listEvidence(owner, 'document', guard) : [],
    settings.policy.calendar ? office.listEvidence(owner, 'calendar', guard) : [],
    settings.policy.email && deps.email ? deps.email.listEvidence(owner, guard) : null,
  ]);
  const emailRefBySource = new Map<string, ProactiveEmailRef>();
  const emailAsOffice: OfficeEvidence[] = (emailBatch?.evidence ?? []).map((item) => {
    emailRefBySource.set(item.sourceId, item.ref);
    return {
      sourceId: item.sourceId,
      version: item.version,
      permissionVersion: item.permissionVersion,
      // Keep OfficeEvidence.kind compatible with packSources; snapshot segregates emailRefs separately.
      kind: 'document' as const,
      title: item.title,
      url: null,
      event: undefined,
      observedAt: item.observedAt,
      modifiedAt: item.modifiedAt,
      paragraphs: item.paragraphs,
    };
  });
  const evidence = [...documents, ...calendar, ...emailAsOffice].sort((a, b) =>
    a.sourceId.localeCompare(b.sourceId),
  );
  const related = new Set<string>();
  function includeMatter(row: Matter) {
    related.add(row.anchor_source_id);
    for (const ref of row.result.citations) related.add(ref.sourceId);
  }
  if (reply) includeMatter(reply.target);
  for (const event of calendar) {
    if (!event.event) continue;
    const until = Date.parse(event.event.startsAt) - +settings.clock;
    if (until > 0 && until <= 48 * hour) related.add(event.sourceId);
  }
  for (const row of matters)
    if (row.review_at && row.review_at <= settings.clock) includeMatter(row);
  const offset = settings.scan_stamp === stamp ? settings.scan_offset : 0;
  const selectedEvidence = evidenceBatch(evidence, offset, related);
  if (memoryUnavailable && (reply || !selectedEvidence.length))
    throw notReady('共享记忆暂时无法完整核验。');
  // Commit the cursor with the batch. An incomplete model scan never consumes
  // the source stamp, and any newer source generation restarts the walk.
  const partial =
    trigger.some((reason) => reason === 'initial' || reason === 'changed') &&
    offset + discoveryBatch < evidence.length
      ? { stamp, offset: offset + discoveryBatch }
      : undefined;
  const { next: calendarAt, due: calendarDue } = calendarCheckpoints(
    calendar,
    settings.clock,
    settings.calendar_at,
  );
  // Arm the clock before inference. A due checkpoint is acknowledged only when
  // publication commits, so a failed assessment can still see `approaching`.
  if (
    !reply &&
    !trigger.includes('approaching') &&
    calendarAt?.getTime() !== settings.calendar_at?.getTime()
  ) {
    const armed = await withOwnerTransaction(pool, owner, async (client) => {
      await assessmentPauseCheck(client, settings, true);
      return client.query(
        `UPDATE proactive_service_settings SET calendar_at=$3
         WHERE owner_id=$1 AND lease_token=$2`,
        [owner, settings.lease_token, calendarAt],
      );
    });
    if (!armed.rowCount) return;
  }
  const query = [
    reply?.receipt.text ?? '',
    ...selectedEvidence.map((row) => row.title),
    ...bots.map((row) => row.config.role),
  ]
    .join(' ')
    .slice(0, 1200);
  if (memoryOverview?.topics.length) await guard();
  const memory = memoryOverview?.topics.length
    ? await readSharedMemory(pool, { ...scope, query }, memoryOffice)
    : null;
  if (memory?.status === 'partial') throw notReady('共享记忆暂时无法完整核验。');
  const packed = packSources(selectedEvidence);
  const packedIds = new Set(packed.map(({ ref }) => ref.sourceId));
  const relatedMatters = new Set(
    matters.filter(
      (row) =>
        packedIds.has(row.anchor_source_id) ||
        row.result.citations.some(({ sourceId }) => packedIds.has(sourceId)),
    ),
  );
  const contextMatters = reply
    ? [reply.target]
    : matters
        .filter(
          (row) =>
            (row.review_at && row.review_at <= settings.clock) ||
            (trigger.includes('changed') && row.status === 'waiting') ||
            relatedMatters.has(row),
        )
        .slice(0, 12);
  const materialRows = await priorMaterial(
    deps,
    settings,
    contextMatters,
    evidence,
    reply?.target.id,
    trigger.includes('changed'),
    guard,
    materialConcurrency,
  );
  const sourcesChanged = trigger.includes('changed');
  const byId = new Map(materialRows.map((row) => [row.matter.id, row.previous]));
  const prior = (reply ? [reply.target] : matters).map((matter, priorIndex) => {
    const previous = byId.get(matter.id);
    return {
      ...(reply ? {} : { priorIndex, key: matter.matter_key }),
      anchor: packed.findIndex(({ ref }) => ref.sourceId === matter.anchor_source_id),
      sources: packed.flatMap(({ ref }, index) =>
        matter.result.citations.some(({ sourceId }) => sourceId === ref.sourceId) ? [index] : [],
      ),
      ...(sourcesChanged && !reply
        ? {
            newSources: packed.flatMap(({ ref }, index) =>
              matter.result.snapshot.refs.some(
                (old) =>
                  old.sourceId === ref.sourceId &&
                  old.version === ref.version &&
                  old.permissionVersion === ref.permissionVersion,
              )
                ? []
                : [index],
            ),
            hasConversation: matter.conversation_id !== null,
          }
        : {}),
      status: matter.status,
      deadline: matter.deadline_at,
      ...(previous
        ? {
            title: previous.title.slice(0, 80),
            summary: previous.summary.slice(0, 180),
            waitingFor: previous.waitingFor?.slice(0, 160),
            draft: previous.draft,
          }
        : {}),
    };
  });
  const uniqueRefs = new Map<string, Snapshot['refs'][number]>();
  const uniqueEmailRefs = new Map<string, ProactiveEmailRef>();
  function addRefs(refs: Snapshot['refs']) {
    for (const ref of refs)
      uniqueRefs.set(JSON.stringify([ref.sourceId, ref.version, ref.permissionVersion]), ref);
  }
  function addEmailRefs(refs: readonly ProactiveEmailRef[] | undefined) {
    for (const ref of refs ?? [])
      uniqueEmailRefs.set(JSON.stringify([ref.sourceId, ref.version, ref.permissionVersion]), ref);
  }
  addRefs(
    packed
      .filter(({ ref }) => !emailRefBySource.has(ref.sourceId))
      .map(({ ref: { sourceId, version, permissionVersion, kind } }) => ({
        sourceId,
        version,
        permissionVersion,
        kind,
      })),
  );
  addEmailRefs(
    packed
      .map(({ ref }) => emailRefBySource.get(ref.sourceId))
      .filter((ref): ref is ProactiveEmailRef => ref !== undefined),
  );
  const memoryRefs = new Map<string, { id: string; revision: number }>();
  for (const { id, revision } of [...(memoryOverview?.topics ?? []), ...(memory?.entries ?? [])])
    memoryRefs.set(id, { id, revision });
  for (const { matter, previous } of materialRows) {
    if (!previous) continue;
    addRefs(matter.result.snapshot.refs);
    addEmailRefs(matter.result.snapshot.emailRefs);
    for (const ref of matter.result.snapshot.memory?.refs ?? []) {
      const current = memoryRefs.get(ref.id);
      if (current && current.revision !== ref.revision)
        throw stateConflict('共享记忆在判断期间已变更。');
      memoryRefs.set(ref.id, ref);
    }
  }
  const snapshot: Snapshot = {
    refs: [...uniqueRefs.values()],
    ...(uniqueEmailRefs.size ? { emailRefs: [...uniqueEmailRefs.values()] } : {}),
    ...(emailGrantStamp !== undefined ? { emailStamp: emailGrantStamp } : {}),
    officeStamps,
    memory: memoryRefs.size ? { botId: scope.botId, refs: [...memoryRefs.values()] } : null,
    binding: settings.binding,
    botRevisions: bots.map(({ id, revision }) => ({ id, revision })),
  };
  async function authorize(client: PoolClient) {
    await auth.local(client, owner, settings.consent_id, snapshot, expected, () =>
      assessmentPauseCheck(client, settings),
    );
    // Feedback writes invalidate this lease before they commit; the same lock
    // above guards the pending and accepted reply texts throughout publication.
    await auth.localSources(client, owner, snapshot, true);
  }
  progress.stage = 'infer';
  const { decisions, patch, ordinary, interruptWhen } = await inferDecisions({
    pool,
    settings,
    async infer(pool, input, factory) {
      await guard();
      return deps.infer(pool, input, factory);
    },
    verify: () => auth.live(owner, snapshot, guard),
    authorize,
    packed,
    reply,
    snapshot,
    trigger,
    acceptedReplies,
    hasRelatedMatters: Boolean(relatedMatters.size),
    bots,
    prior,
    matters,
    memoryOverview,
    memory,
  });
  // Live office or shared-memory changes between inference and publication win.
  progress.stage = 'publish';
  await guard();
  await auth.live(owner, snapshot, guard);
  const audit: DecisionAudit[] | undefined = sourcesChanged && !reply ? [] : undefined;
  const discovery = sourcesChanged || trigger.includes('initial');
  const memoryRevisionTimes = [
    ...(memoryOverview?.revisionTimes ?? []),
    ...(memory?.revisionTimes ?? []),
  ];
  await withOwnerTransaction(pool, owner, async (client) => {
    await authorize(client);
    let published: Awaited<ReturnType<typeof publishDecisions>> | undefined;
    if (reply && patch) await publishReplyPatch(client, settings, reply, patch);
    else
      published = await publishDecisions(deps.time, pool, client, settings, {
        decisions,
        ordinary,
        interruptWhen,
        snapshot,
        reply,
        audit,
        notificationMissed: reply
          ? undefined
          : ({ anchor, citations }, previous) => {
              const opportunities: (Date | string)[] = [];
              const currentMatter = previous?.consent_id === settings.consent_id ? previous : null;
              const calendarAnchor = currentMatter?.anchor_source_id ?? anchor;
              const anchorDue = calendarDue.get(calendarAnchor);
              if (anchorDue) opportunities.push(anchorDue);
              for (const { sourceId } of citations) {
                if (sourceId === calendarAnchor) continue;
                const due = calendarDue.get(sourceId);
                if (due) opportunities.push(due);
              }
              if (
                currentMatter?.review_at &&
                currentMatter.review_at <= settings.clock &&
                ['watching', 'open', 'waiting', 'todo'].includes(currentMatter.status)
              ) {
                const exact = matters.find(
                  ({ id }) => id === currentMatter.id,
                )?.review_opportunity_at;
                opportunities.push(exact ?? currentMatter.review_at);
              }
              // A different decision in the same batch may be catching up on an
              // old clock trigger. Only this decision's grounded evidence can
              // establish a fresh discovery opportunity.
              if (discovery || !opportunities.length) {
                if (citations.length) {
                  for (const { observedAt } of citations) opportunities.push(observedAt);
                } else {
                  for (const revisedAt of memoryRevisionTimes) opportunities.push(revisedAt);
                }
              }
              return isBackgroundOpportunitySkipped(
                client,
                owner,
                opportunities.length ? opportunities : settings.opportunity_at,
              );
            },
      });
    // This pass only judged the reply. Leave the scan and calendar checkpoints
    // for discovery even if the evidence changed while the reply was pending.
    if (reply) {
      await complete(
        client,
        settings,
        settings.source_stamp,
        settings.calendar_at,
        settings.scan_stamp
          ? { stamp: settings.scan_stamp, offset: settings.scan_offset }
          : undefined,
        true,
      );
      return;
    }
    const unhandledDue = matters
      .filter(
        (row) =>
          row.review_at &&
          row.review_at <= settings.clock &&
          !published?.seen.has(row.id) &&
          ['watching', 'open', 'waiting', 'todo'].includes(row.status),
      )
      .map(({ id }) => id);
    if (unhandledDue.length)
      await client.query(
        `UPDATE proactive_matters SET review_at=clock_timestamp()+interval '6 hours' WHERE owner_id=$1 AND id=ANY($2::uuid[])`,
        [owner, unhandledDue],
      );
    const deferredBrief = published?.deferredBrief ?? false;
    const incompleteEmail = Boolean(emailBatch?.truncated);
    if (deferredBrief || memoryUnavailable || incompleteEmail)
      await recordAssessment(client, settings, 'unverifiable');
    else if (
      !partial &&
      !published?.recorded &&
      (selectedEvidence.length || memoryOverview?.topics.length)
    )
      await recordAssessment(client, settings, 'quiet');
    await complete(
      client,
      settings,
      partial || deferredBrief || incompleteEmail ? settings.source_stamp : stamp,
      calendarAt,
      deferredBrief ? { stamp, offset } : partial,
      false,
      deferredBrief,
    );
  });
  if (audit)
    console.info('proactive changed scan committed', {
      sources: packed.length,
      paragraphs: packed.reduce((count, source) => count + source.text.paragraphs.length, 0),
      prior: prior.length,
      currentPrior: materialRows.filter(({ previous }) => previous).length,
      acceptedReplies: acceptedReplies.length,
      results: audit,
    });
}

export async function runAssessmentTick(deps: WorkerDeps): Promise<void> {
  const budget = resolveWorkerConcurrencyBudget(deps.pool.options.max);
  const concurrency = Math.min(2, budget);
  const excluded = new Set<string>();
  const rows: AssessmentClaim[] = [];
  while (rows.length < concurrency) {
    const row = await claimAssessment(deps.pool, excluded);
    if (!row) break;
    rows.push(row);
  }
  if (!rows.length) return;
  // A single owner's material verification also fans out. Share the budget
  // across the claimed owners rather than making each one consume it again.
  const materialConcurrency = Math.min(4, Math.floor(budget / rows.length));
  const results = await runBounded(rows, concurrency, async (row) => {
    const progress: { stage: AssessmentStage } = { stage: 'scope' };
    try {
      await assess(deps, row, progress, materialConcurrency);
    } catch (error) {
      await closeInterruptedAssessment(deps.pool, row, progress.stage, error);
    }
  });
  const failure = results.find((result) => result.status === 'rejected');
  if (failure) throw failure.reason;
}

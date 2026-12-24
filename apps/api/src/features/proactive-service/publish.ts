import { randomUUID, createHash } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { ApplicationError, stateConflict } from '../../platform/errors.js';
import { buildDeliveryIdempotencyKey, enqueueChannelDelivery } from '../channels/public.js';
import { insertMessage, insertProactiveConversation } from '../conversations/public.js';
import { commitStoredBytes, reserveStoredBytes, storageEnabled } from '../storage/public.js';
import type { TimeContext } from '../time/public.js';
import { dateLeads, hour } from './evidence.js';
import type { BoundDecision, ReplyWork } from './grounding.js';
import type {
  Judgement,
  Matter,
  MatterStatus,
  ReplyPatch,
  Result,
  ServiceSettings,
  Snapshot,
  Visibility,
} from './model.js';
import { digest, nextBrief } from './store.js';

const reviewHours = 6;
const minute = 60_000;

function deadlineAndReview(
  decision: Judgement['decisions'][number],
  now: Date,
  status: MatterStatus,
) {
  const date = decision.deadline ? new Date(decision.deadline) : null;
  if (!['watching', 'open', 'waiting', 'todo'].includes(status))
    return { deadline: date, review: null };
  const requested = decision.reviewAt ? Date.parse(decision.reviewAt) : Infinity;
  const deadline = date
    ? Math.min(...dateLeads.map((lead) => +date - lead).filter((at) => at > +now))
    : Infinity;
  const when = Math.min(requested, deadline, +now + reviewHours * hour);
  // Bad or overly optimistic timestamps cannot make an unresolved issue spin every tick.
  return { deadline: date, review: new Date(Math.max(+now + 10 * minute, when)) };
}

function choice(
  ordinary: ServiceSettings['policy']['ordinary'],
  interruptWhen: string | undefined,
  decision: Judgement['decisions'][number],
  previous: Matter | undefined,
): { visibility: Visibility; slot: 'morning' | 'evening' | null } {
  if (decision.delivery === 'silent' || decision.action === 'watch')
    return { visibility: 'silent', slot: null };
  const override = previous?.result.ordinaryChoice;
  if (
    decision.delivery === 'timely' &&
    (interruptWhen ? decision.meetsInterruptionPolicy === true : decision.affectsDeadline)
  )
    return { visibility: 'timely', slot: null };
  if (override) return { visibility: 'brief', slot: override };
  if (ordinary === 'silent') return { visibility: 'silent', slot: null };
  if (!interruptWhen && decision.delivery === 'timely' && ordinary === 'timely')
    return { visibility: 'timely', slot: null };
  return { visibility: 'brief', slot: ordinary === 'morning' ? 'morning' : 'evening' };
}

export type DecisionAudit = {
  action: string;
  delivery: Visibility;
  outcome: string;
  citedSources: number;
};

export async function publishDecisions(
  time: TimeContext | undefined,
  pool: Pool,
  client: PoolClient,
  settings: ServiceSettings,
  input: {
    decisions: BoundDecision[];
    ordinary: ServiceSettings['policy']['ordinary'];
    interruptWhen: string | undefined;
    snapshot: Snapshot;
    reply?: ReplyWork;
    audit?: DecisionAudit[];
    notificationMissed?: (
      decision: BoundDecision,
      previous: Matter | undefined,
    ) => Promise<boolean>;
  },
) {
  const { decisions, ordinary, interruptWhen, snapshot, reply } = input;
  const owner = settings.owner_id;
  const now = settings.clock;
  const seen = new Set<string>();
  const draftObjects: string[] = [];
  let deferredBrief = false;
  const identities = new Set<string>();
  let handled = false;
  let recorded = false;
  const policyChanged =
    ordinary !== settings.policy.ordinary || interruptWhen !== settings.policy.interruptWhen;
  if (!reply && decisions.length && decisions.every(({ decision }) => decision.action === 'stop'))
    throw stateConflict('停止需要本人回复。');
  for (const bound of decisions) {
    const { decision, citations, anchor, key, botId: selectedBotId, target } = bound;
    const audit = input.audit && {
      action: decision.action,
      delivery: decision.delivery,
      outcome: 'skipped',
      citedSources: new Set(citations.map(({ sourceId }) => sourceId)).size,
    };
    if (audit) input.audit?.push(audit);
    // Only owner feedback can stop a matter. Discard a discovery stop before
    // deduplication so it cannot suppress a valid update for the same thread.
    if (!reply && decision.action === 'stop') {
      if (audit) audit.outcome = 'owner_reply_required';
      continue;
    }
    let previous = target;
    if (!previous) {
      // Also locks old stopped rows beyond the prompt window against resurrection.
      previous = (
        await client.query<Matter>(
          `SELECT * FROM proactive_matters WHERE owner_id=$1 AND anchor_source_id=$2
           AND (matter_key=$3 OR ($4 AND matter_key='event-preparation'))
           ORDER BY (matter_key=$3) DESC LIMIT 1 FOR UPDATE`,
          [owner, anchor, key, key.startsWith('event-preparation-')],
        )
      ).rows[0];
    }
    if (previous?.status === 'stopped') continue;
    const identity = JSON.stringify([
      previous?.anchor_source_id ?? anchor,
      previous?.matter_key ?? key,
    ]);
    if (identities.has(identity)) continue;
    identities.add(identity);
    if (previous) seen.add(previous.id);
    const addressed = reply?.receipt;
    if (addressed && decision.action === 'stop') {
      await client.query(
        `UPDATE proactive_feedback SET cancelled_at=clock_timestamp() WHERE owner_id=$1 AND matter_id=$2 AND processed_at IS NULL AND cancelled_at IS NULL AND id<>$3`,
        [owner, addressed.matter_id, addressed.id],
      );
    }
    if (
      previous?.snooze_until &&
      previous.snooze_until > now &&
      !addressed &&
      !['resolve', 'stop'].includes(decision.action)
    )
      continue;
    if (!previous && ['keep', 'resolve'].includes(decision.action)) continue;
    if (decision.action === 'keep') {
      if (audit) audit.outcome = 'kept';
      if (previous && ['watching', 'open', 'waiting', 'todo'].includes(previous.status)) {
        const { review } = deadlineAndReview(decision, now, previous.status);
        await client.query(
          'UPDATE proactive_matters SET review_at=$3 WHERE owner_id=$1 AND id=$2',
          [owner, previous.id, review],
        );
      }
      handled = Boolean(addressed);
      continue;
    }
    if (
      decision.action !== 'stop' &&
      !citations.length &&
      !snapshot.memory?.refs.length &&
      !addressed
    )
      throw stateConflict('缺少可核验的主动事项依据。');
    if (
      decision.action === 'prepare' &&
      !addressed &&
      decision.deadline &&
      Date.parse(decision.deadline) <= +now
    ) {
      if (audit) audit.outcome = 'past_deadline';
      if (previous)
        await client.query(
          'UPDATE proactive_matters SET review_at=$3 WHERE owner_id=$1 AND id=$2',
          [owner, previous.id, new Date(+now + reviewHours * hour)],
        );
      continue;
    }
    let status: MatterStatus =
      decision.action === 'stop'
        ? 'stopped'
        : decision.action === 'resolve'
          ? 'resolved'
          : decision.action === 'watch'
            ? 'watching'
            : previous?.status === 'todo'
              ? 'todo'
              : decision.waitingFor
                ? 'waiting'
                : 'open';
    if (
      previous?.status === 'resolved' &&
      status !== 'resolved' &&
      !decision.material &&
      !addressed
    )
      status = 'resolved';
    const { deadline, review } = deadlineAndReview(decision, now, status);
    const draft =
      settings.policy.draft && decision.action === 'prepare' && status !== 'resolved'
        ? decision.draft
        : null;
    const fingerprint = digest(
      JSON.stringify([
        decision.title,
        decision.summary,
        decision.waitingFor,
        deadline,
        draft,
        status,
      ]),
    );
    // Source revisions, deadline and follow-up state determine whether an
    // effect is new. Rephrasing the same finding cannot buy another notification.
    const facts = [
      ...new Set(citations.map(({ sourceId, version }) => JSON.stringify([sourceId, version]))),
    ].sort();
    const effectBasis = digest(
      JSON.stringify([
        facts,
        deadline,
        status,
        snapshot.memory?.refs,
        addressed ? [addressed.id] : [],
      ]),
    );
    const material =
      !previous ||
      Boolean(addressed) ||
      (decision.material && previous.result.effectBasis !== effectBasis);
    const selected =
      status === 'stopped' || status === 'resolved'
        ? { visibility: 'silent' as const, slot: null }
        : choice(ordinary, interruptWhen, decision, previous);
    // A catch-up can still save private findings. Remember which effect was
    // missed so another pass over the same evidence cannot notify for it.
    const missed =
      selected.visibility !== 'silent' &&
      (previous?.result.missedBasis === effectBasis ||
        (await input.notificationMissed?.(bound, previous)) === true);
    if (missed) {
      selected.visibility =
        previous?.result.effectBasis === effectBasis ? previous.visibility : 'silent';
      selected.slot = null;
    }
    let briefAt: Date | null =
      missed && selected.visibility === 'brief' ? (previous?.brief_at ?? null) : null;
    if (selected.slot) {
      // Refreshing an already published item must not hide it until tomorrow.
      const previousBrief = previous?.visibility === 'brief' ? previous.brief_at : null;
      if (previousBrief && (previousBrief <= now || !material)) {
        briefAt = previousBrief;
      } else {
        try {
          briefAt = await nextBrief(client, owner, now, selected.slot, time);
        } catch (error) {
          if (reply || !(error instanceof ApplicationError) || error.errorCode !== 'NOT_READY')
            throw error;
          // Preserve the discovery checkpoint for retry while committing independent
          // timely decisions. Their existing effect keys prevent a second delivery.
          deferredBrief = true;
          if (audit) audit.outcome = 'brief_time_unavailable';
          continue;
        }
      }
    }
    // A routine recheck can cite different evidence for the same outstanding deadline.
    // Keep the existing timely reminder if a brief would arrive too late, without resending it.
    const retainTimely =
      selected.visibility === 'brief' &&
      previous?.visibility === 'timely' &&
      previous.consent_id === settings.consent_id &&
      !addressed &&
      !previous.result.ordinaryChoice &&
      deadline &&
      previous.deadline_at?.getTime() === deadline.getTime() &&
      (previous.result.effectBasis === effectBasis || (briefAt && briefAt >= deadline));
    if (retainTimely) {
      selected.visibility = 'timely';
      briefAt = null;
    } else if (!previous && briefAt && deadline && briefAt >= deadline && deadline > now) {
      // Make the item available in Along before its deadline, without granting
      // the separate permission to interrupt or send it through WeChat.
      briefAt = now;
    }
    const newTimely =
      selected.visibility === 'timely' &&
      !retainTimely &&
      previous?.result.timelyBasis !== effectBasis;
    const notify =
      !missed &&
      decision.action === 'prepare' &&
      (selected.visibility === 'timely'
        ? newTimely && (material || !previous?.result.timelyBasis)
        : selected.visibility === 'brief' && material);
    const result: Result = {
      title: decision.title,
      summary: decision.summary,
      whyNow: decision.whyNow,
      citations,
      waitingFor: decision.waitingFor,
      snapshot,
      fingerprint,
      effectBasis,
      timelyBasis:
        notify && selected.visibility === 'timely'
          ? effectBasis
          : (previous?.result.timelyBasis ?? null),
      ...(missed || previous?.result.missedBasis === effectBasis
        ? { missedBasis: effectBasis }
        : {}),
      ordinaryChoice: previous?.result.ordinaryChoice ?? null,
    };
    if (audit) audit.outcome = briefAt ? 'brief_scheduled' : selected.visibility;
    // A thread keeps the original Bot; a later model can recommend another Bot only
    // before any real thread has been created. This keeps replies on the same matter.
    const botId = previous?.conversation_id ? previous.bot_id : selectedBotId;
    let conversationId = previous?.conversation_id ?? null;
    if (!conversationId && (notify || (selected.visibility === 'brief' && status !== 'watching')))
      conversationId = await insertProactiveConversation(client, { ownerId: owner, botId });
    const id = previous?.id ?? randomUUID();
    const revision = (previous?.revision ?? 0) + 1;
    const nextDraftRevision = draft
      ? revision
      : !['stopped', 'watching'].includes(status) &&
          previous?.consent_id === settings.consent_id &&
          previous.result.fingerprint === fingerprint
        ? previous.draft_revision
        : null;
    if (previous) {
      await client.query(
        `UPDATE proactive_matters SET bot_id=$3,conversation_id=$4,status=$5,consent_id=$6,visibility=$7,brief_at=$8,review_at=$9,deadline_at=$10,
           revision=$11,draft_revision=$12,result=$13,changed_at=clock_timestamp() WHERE owner_id=$1 AND id=$2`,
        [
          owner,
          id,
          botId,
          conversationId,
          status,
          settings.consent_id,
          selected.visibility,
          briefAt,
          review,
          deadline,
          revision,
          nextDraftRevision,
          result,
        ],
      );
    } else {
      await client.query(
        `INSERT INTO proactive_matters(owner_id,id,bot_id,conversation_id,status,consent_id,visibility,brief_at,review_at,deadline_at,revision,draft_revision,result,anchor_source_id,matter_key)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)`,
        [
          owner,
          id,
          botId,
          conversationId,
          status,
          settings.consent_id,
          selected.visibility,
          briefAt,
          review,
          deadline,
          revision,
          nextDraftRevision,
          result,
          anchor,
          key,
        ],
      );
    }
    if (draft) {
      const bytes = Buffer.from(
        `# ${decision.title}\n\n${draft}\n\n## 核对依据\n\n${citations.map((ref) => `- ${ref.title} · 版本 ${ref.version} · 段落 ${ref.paragraph}：${ref.quote}`).join('\n')}\n`,
        'utf8',
      );
      if (bytes.length > 65536) throw stateConflict('私人草稿超出文件大小限制。');
      const stored = storageEnabled()
        ? await reserveStoredBytes(
            pool,
            client,
            owner,
            'proactive_draft',
            bytes,
            'text/markdown; charset=utf-8',
          )
        : null;
      if (stored) draftObjects.push(stored.id);
      await client.query(
        'INSERT INTO proactive_drafts(owner_id,matter_id,revision,content,digest,object_id) VALUES($1,$2,$3,$4,$5,$6)',
        [
          owner,
          id,
          revision,
          stored ? null : bytes,
          stored ? Buffer.from(stored.sha256, 'hex') : createHash('sha256').update(bytes).digest(),
          stored?.id,
        ],
      );
    }
    recorded = true;
    handled = Boolean(addressed);
    if (conversationId && (addressed || (notify && selected.visibility === 'timely'))) {
      // Do not cache protected source facts in general-purpose chat history. The
      // matter panel re-authorizes source details and drafts at the time of reading.
      await insertMessage(client, {
        ownerId: owner,
        conversationId,
        role: 'assistant',
        requestId: null,
        content: addressed
          ? '我已处理你对此事项的回复。可以在事项面板查看进展。'
          : '我发现了一件值得现在查看的事项。依据和当前产物在本会话的事项面板。',
      });
    }
    if (
      notify &&
      selected.visibility === 'timely' &&
      settings.policy.channel === 'wechat' &&
      settings.wechat_binding_id
    ) {
      const {
        rows: [clockRow],
      } = await client.query<{ now: string }>('SELECT clock_timestamp()::text AS now');
      await enqueueChannelDelivery(client, {
        ownerId: owner,
        channelKind: 'wechat_ilink',
        bindingId: settings.wechat_binding_id,
        sourceKind: 'proactive',
        sourceId: `${id}:${revision}`,
        idempotencyKey: buildDeliveryIdempotencyKey({
          sourceKind: 'proactive',
          matterId: id,
          revision,
          channelKind: 'wechat_ilink',
        }),
        payloadText: '',
        metadata: {
          matter_id: id,
          revision,
          settings_revision: settings.revision + Number(policyChanged),
          eligible_at: clockRow!.now,
        },
      });
    }
  }
  if (reply && handled)
    await client.query(
      'UPDATE proactive_feedback SET processed_at=clock_timestamp() WHERE owner_id=$1 AND matter_id=$2 AND id=$3 AND processed_at IS NULL AND cancelled_at IS NULL',
      [owner, reply.target.id, reply.receipt.id],
    );
  if (handled && policyChanged) {
    await client.query(
      `UPDATE proactive_service_settings SET policy=$2,revision=revision+1,changed_at=clock_timestamp() WHERE owner_id=$1`,
      [owner, { ...settings.policy, ordinary, interruptWhen }],
    );
  }
  // Commit the batch after every independent reservation has finished, otherwise
  // the next reservation would wait on this transaction's own usage-row lock.
  await commitStoredBytes(client, owner, draftObjects);
  return { seen, deferredBrief, recorded };
}

export async function publishReplyPatch(
  client: PoolClient,
  settings: ServiceSettings,
  reply: ReplyWork,
  patch: Extract<ReplyPatch, { mode: 'patch' }>,
) {
  const owner = settings.owner_id;
  const { target, receipt } = reply;
  if (patch.waitingFor !== undefined || patch.close) {
    const status =
      patch.close ?? (target.status === 'todo' ? 'todo' : patch.waitingFor ? 'waiting' : 'open');
    await client.query(
      `UPDATE proactive_matters SET status=$3,
       result=jsonb_set(result,'{waitingFor}',$4::jsonb),
       visibility=CASE WHEN $5 THEN 'silent' ELSE visibility END,
       review_at=CASE WHEN $5 THEN NULL ELSE COALESCE(review_at,clock_timestamp()+interval '6 hours') END,
       brief_at=CASE WHEN $5 THEN NULL ELSE brief_at END,
       revision=revision+1,changed_at=clock_timestamp() WHERE owner_id=$1 AND id=$2`,
      [owner, target.id, status, JSON.stringify(patch.waitingFor ?? null), Boolean(patch.close)],
    );
  }
  if (patch.close === 'stopped')
    await client.query(
      `UPDATE proactive_feedback SET cancelled_at=clock_timestamp() WHERE owner_id=$1 AND matter_id=$2 AND processed_at IS NULL AND cancelled_at IS NULL AND id<>$3`,
      [owner, target.id, receipt.id],
    );
  await client.query(
    `UPDATE proactive_feedback SET processed_at=clock_timestamp() WHERE owner_id=$1 AND matter_id=$2 AND id=$3 AND processed_at IS NULL AND cancelled_at IS NULL`,
    [owner, target.id, receipt.id],
  );
  if (patch.ordinaryPreference || patch.interruptionPreference)
    await client.query(
      `UPDATE proactive_service_settings SET policy=$2,revision=revision+1,changed_at=clock_timestamp() WHERE owner_id=$1`,
      [
        owner,
        {
          ...settings.policy,
          ordinary: patch.ordinaryPreference ?? settings.policy.ordinary,
          interruptWhen: patch.interruptionPreference ?? settings.policy.interruptWhen,
        },
      ],
    );
}

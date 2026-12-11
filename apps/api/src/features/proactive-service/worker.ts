import { randomUUID, createHash } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { withTransaction } from '../../db/transaction.js';
import { ApplicationError, notReady, stateConflict } from '../../platform/errors.js';
import { listPersonalBots, type PersonalBot } from '../bots/public.js';
import { insertMessage, insertProactiveConversation } from '../conversations/public.js';
import { readSharedMemory, readSharedMemoryOverview } from '../memory/public.js';
import { requestAccountInference } from '../model-providers/public.js';
import type { OfficeEvidence } from '../office-connectors/public.js';
import type { TimeContext } from '../time/public.js';
import { calendarNotices, noticePrompt } from './calendar-notices.js';
import {
  calendarJudgementPrompt,
  draftReviewPrompt,
  parseDraftReview,
  parseJudgement,
  parseReplyPatch,
  judgementPrompt,
  replyDraftPrompt,
  replyPatchPrompt,
  type Citation,
  type Intent,
  type Judgement,
  type Matter,
  type ReplyPatch,
  type MatterStatus,
  type PendingReply,
  type Result,
  type ServiceSettings,
  type Snapshot,
  type SourceInput,
  type Visibility,
} from './model.js';
import { digest, nextBrief, type Authorization, type ServiceOffice } from './store.js';

export type WorkerDeps = {
  pool: Pool;
  office: ServiceOffice;
  auth: Authorization;
  infer: typeof requestAccountInference;
  time?: TimeContext;
};
const hour = 3_600_000;
const dateLeads = [48 * hour, 6 * hour, hour, 0];
const minute = 60_000;
const reviewHours = 6;
const pollSeconds = 90;
const verificationBudget = 30_000;
const matterLimit = 48;
const discoveryBatch = 16;
const liveStatuses = `('watching','open','waiting','todo')`;

async function claim(pool: Pool) {
  const { rows } = await pool.query<ServiceSettings>(
    `WITH ready AS (
       SELECT owner_id FROM proactive_service_settings
       WHERE enabled AND probe_at<=clock_timestamp() AND (lease_until IS NULL OR lease_until<clock_timestamp())
       ORDER BY probe_at,owner_id LIMIT 2 FOR UPDATE SKIP LOCKED
     ) UPDATE proactive_service_settings s SET lease_token=gen_random_uuid(),lease_until=clock_timestamp()+interval '3 minutes'
       FROM ready WHERE s.owner_id=ready.owner_id RETURNING s.*,clock_timestamp() AS clock`,
  );
  return rows;
}

async function complete(
  client: Pick<PoolClient, 'query'>,
  settings: ServiceSettings,
  stamp: string | null,
  calendar: Date | null,
  partial?: { stamp: string; offset: number },
  replying = false,
) {
  await client.query(
    `UPDATE proactive_service_settings SET source_stamp=$3,calendar_at=$4,last_failure_at=NULL,lease_token=NULL,lease_until=NULL,
       scan_stamp=$6,scan_offset=$7,
       probe_at=CASE WHEN $8 THEN clock_timestamp()+interval '15 seconds' ELSE
         LEAST(clock_timestamp()+make_interval(secs=>$5),coalesce($4,'infinity'::timestamptz),
           coalesce((SELECT min(review_at) FROM proactive_matters WHERE owner_id=$1 AND status IN ${liveStatuses} AND review_at>clock_timestamp()),'infinity'::timestamptz)) END
       WHERE owner_id=$1 AND lease_token=$2`,
    [
      settings.owner_id,
      settings.lease_token,
      stamp,
      calendar,
      partial ? 15 : pollSeconds,
      partial?.stamp ?? null,
      partial?.offset ?? 0,
      replying,
    ],
  );
}

function futureCalendarAt(evidence: OfficeEvidence[], at: Date) {
  const now = +at;
  let next = Infinity;
  for (const row of evidence) {
    if (!row.event) continue;
    const start = Date.parse(row.event.startsAt);
    for (const lead of dateLeads) {
      const at = start - lead;
      if (at > now && at < next) next = at;
    }
  }
  return Number.isFinite(next) ? new Date(next) : null;
}

function evidenceBatch(evidence: OfficeEvidence[], offset: number, related: ReadonlySet<string>) {
  if (evidence.length <= discoveryBatch) return evidence;
  const primary = evidence.slice(offset, offset + discoveryBatch);
  const primaryIds = new Set(primary.map(({ sourceId }) => sourceId));
  const terms = new Set(
    primary.flatMap((row) => row.title.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []),
  );
  const neighbours = evidence.flatMap((row) => {
    if (primaryIds.has(row.sourceId)) return [];
    const title = row.title.toLowerCase();
    let score = related.has(row.sourceId) ? 10 : row.kind === 'calendar' ? 1 : 0;
    for (const term of terms) if (term.length >= 2 && title.includes(term)) score++;
    return score > 0 ? [{ row, score }] : [];
  });
  neighbours.sort((a, b) => b.score - a.score);
  return [...primary, ...neighbours.slice(0, 6).map(({ row }) => row)];
}

// Keep the model's selected source indexes bound to exact visible blocks. Distribute
// a UTF-8 budget across sources rather than let one very long original crowd the rest out.
function packSources(evidence: OfficeEvidence[]) {
  const out: Array<{ ref: OfficeEvidence; text: SourceInput }> = [];
  let remaining = verificationBudget;
  for (const ref of evidence) {
    const metadata = {
      kind: ref.kind,
      title: ref.title.slice(0, 180),
      event: ref.event,
      observedAt: ref.observedAt,
      modifiedAt: ref.modifiedAt,
    };
    const base = Buffer.byteLength(JSON.stringify(metadata)) + 32;
    const share = Math.min(4600, Math.max(350, Math.floor(verificationBudget / evidence.length)));
    if (remaining < base + 80) break;
    const paragraphs: SourceInput['paragraphs'] = [];
    let left = Math.max(80, Math.min(share, remaining) - base);
    for (const block of ref.paragraphs) {
      const id = block.id;
      if (id.length > 360) continue;
      let text = block.text.slice(0, Math.min(2600, left));
      if (!text.trim()) continue;
      let size = Buffer.byteLength(JSON.stringify({ id, text })) + 1;
      if (size > left) {
        text = text.slice(0, Math.max(0, Math.floor((text.length * (left - 25)) / size))).trimEnd();
        size = Buffer.byteLength(JSON.stringify({ id, text })) + 1;
      }
      if (!text || size > left) break;
      paragraphs.push({ id, text });
      left -= size;
      remaining -= size;
      if (left < 80) break;
    }
    remaining -= base;
    out.push({ ref, text: { ...metadata, paragraphs } });
  }
  return out;
}

type Packed = ReturnType<typeof packSources>;
function citationsFor(decision: Judgement['decisions'][number], packed: Packed): Citation[] {
  return decision.citations.map(({ source, paragraph }) => {
    const selected = packed[source];
    const block = selected?.text.paragraphs[paragraph];
    if (!selected || !block) throw stateConflict('主动事项的引文无法在当前来源定位。');
    const { sourceId, version, observedAt, modifiedAt, title, url } = selected.ref;
    // Persist only the authorized excerpt actually shown to the model.
    return {
      sourceId,
      version,
      observedAt,
      modifiedAt,
      title,
      url,
      paragraph: block.id,
      quote: block.text,
    };
  });
}

type ReplyWork = { receipt: PendingReply; target: Matter };
type BoundDecision = {
  decision: Judgement['decisions'][number];
  anchor: string;
  key: string;
  botId: string;
  citations: Citation[];
  target: Matter | undefined;
};

function bindDecisions(
  assessment: Judgement,
  settings: ServiceSettings,
  packed: Packed,
  bots: PersonalBot[],
  matters: Matter[],
  reply: ReplyWork | undefined,
): BoundDecision[] {
  return assessment.decisions.map((decision) => {
    const citations = citationsFor(decision, packed);
    if (reply) {
      return {
        decision,
        citations,
        anchor: reply.target.anchor_source_id,
        key: reply.target.matter_key,
        botId: reply.target.bot_id,
        target: reply.target,
      };
    }
    const { anchor: anchorIndex, key, botId } = decision;
    if (anchorIndex === undefined || !key || !botId || !bots.some((bot) => bot.id === botId))
      throw stateConflict('主动事项选择了未知资料或 Bot。');
    const citedCalendar = decision.citations
      .map(({ source }) => packed[source]?.ref)
      .find((row) => row?.kind === 'calendar');
    const anchor =
      citedCalendar?.sourceId ??
      (anchorIndex === null
        ? (citations[0]?.sourceId ?? 'account-memory')
        : packed[anchorIndex]?.ref.sourceId);
    if (!anchor) throw stateConflict('主动事项选择了未知资料。');
    const bound = { decision, anchor, key, botId, citations };
    if (decision.priorIndex !== undefined) {
      const target = matters[decision.priorIndex];
      if (!target) throw stateConflict('主动事项引用了未知事项。');
      return { ...bound, target };
    }
    const exact = matters.find((row) => row.anchor_source_id === anchor && row.matter_key === key);
    if (exact) return { ...bound, target: exact };

    // A batch snapshot can include unrelated documents. Use the paragraphs the
    // decisions actually cited, and require corroboration before reusing an item.
    const points = new Set(
      citations.map(({ sourceId, paragraph }) => JSON.stringify([sourceId, paragraph])),
    );
    const grounded = points.size
      ? matters.filter((row) => {
          if (row.consent_id !== settings.consent_id) return false;
          const sameKey = row.matter_key === key;
          const sameTitle = row.result.title === decision.title;
          if (!sameKey && (!sameTitle || row.result.summary !== decision.summary)) return false;
          const oldPoints = row.result.citations.map(({ sourceId, paragraph }) =>
            JSON.stringify([sourceId, paragraph]),
          );
          // A revised obligation can retain its key and one cited paragraph while
          // the new notice replaces its title, anchor, deadline and other citations.
          if (sameKey) return oldPoints.some((point) => points.has(point));
          if (
            new Set(oldPoints).size !== points.size ||
            !oldPoints.every((point) => points.has(point))
          )
            return false;
          return (
            (row.deadline_at?.getTime() ?? null) ===
            (decision.deadline ? Date.parse(decision.deadline) : null)
          );
        })
      : [];
    if (grounded.length > 1) throw stateConflict('主动事项需要明确选择原事项。');
    return { ...bound, target: grounded[0] };
  });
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
): Promise<Prior[]> {
  const versions = new Set(
    evidence.map(({ sourceId, version, permissionVersion }) =>
      JSON.stringify([sourceId, version, permissionVersion]),
    ),
  );
  // New versions can resolve a matter without reusing the old (now unauthorized)
  // summary. The user can still address that item's stable ID and current sources.
  return Promise.all(
    matters.map(async (matter) => {
      if (matter.status === 'stopped' || matter.consent_id !== settings.consent_id)
        return { matter, previous: null };
      const { refs, memory } = matter.result.snapshot;
      if (
        refs.some(
          ({ sourceId, version, permissionVersion }) =>
            !versions.has(JSON.stringify([sourceId, version, permissionVersion])),
        )
      )
        return { matter, previous: null };
      if (memory) {
        try {
          await deps.auth.live(settings.owner_id, { ...matter.result.snapshot, refs: [] });
        } catch (error) {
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
          ? ((
              await deps.pool.query<{ content: Buffer }>(
                'SELECT content FROM proactive_drafts WHERE owner_id=$1 AND matter_id=$2 AND revision=$3',
                [matter.owner_id, matter.id, matter.draft_revision],
              )
            ).rows[0]?.content
              .toString('utf8')
              .slice(0, 5000) ?? null)
          : null;
      return { matter, previous: { title, summary, waitingFor, draft } };
    }),
  );
}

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

type DecisionAudit = {
  action: string;
  delivery: Visibility;
  outcome: string;
  citedSources: number;
};

async function publishDecisions(
  deps: WorkerDeps,
  client: PoolClient,
  settings: ServiceSettings,
  input: {
    decisions: BoundDecision[];
    ordinary: ServiceSettings['policy']['ordinary'];
    interruptWhen: string | undefined;
    snapshot: Snapshot;
    reply?: ReplyWork;
    audit?: DecisionAudit[];
  },
) {
  const { decisions, ordinary, interruptWhen, snapshot, reply } = input;
  const owner = settings.owner_id;
  const now = new Date();
  const seen = new Set<string>();
  const identities = new Set<string>();
  let handled = false;
  const policyChanged =
    ordinary !== settings.policy.ordinary || interruptWhen !== settings.policy.interruptWhen;
  if (!reply && decisions.length && decisions.every(({ decision }) => decision.action === 'stop'))
    throw stateConflict('停止需要本人回复。');
  for (const { decision, citations, anchor, key, botId: selectedBotId, target } of decisions) {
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
          'SELECT * FROM proactive_matters WHERE owner_id=$1 AND anchor_source_id=$2 AND matter_key=$3 FOR UPDATE',
          [owner, anchor, key],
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
    let briefAt = selected.slot
      ? !material && previous?.brief_at
        ? previous.brief_at
        : await nextBrief(client, owner, now, selected.slot, deps.time)
      : null;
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
    }
    const newTimely =
      selected.visibility === 'timely' &&
      !retainTimely &&
      previous?.result.timelyBasis !== effectBasis;
    const notify =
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
      await client.query(
        'INSERT INTO proactive_drafts(owner_id,matter_id,revision,content,digest) VALUES($1,$2,$3,$4,$5)',
        [owner, id, revision, bytes, createHash('sha256').update(bytes).digest()],
      );
    }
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
    )
      await client.query(
        'INSERT INTO proactive_deliveries(owner_id,matter_id,revision,binding_id,settings_revision) VALUES($1,$2,$3,$4,$5)',
        [
          owner,
          id,
          revision,
          settings.wechat_binding_id,
          settings.revision + Number(policyChanged),
        ],
      );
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
  return seen;
}

async function publishReplyPatch(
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

async function assess(deps: WorkerDeps, settings: ServiceSettings) {
  const { pool, office, auth } = deps;
  const owner = settings.owner_id;
  const expected = { revision: settings.revision, token: settings.lease_token };
  await withTransaction(pool, (client) =>
    auth.local(
      client,
      owner,
      settings.consent_id,
      {
        refs: [],
        memory: null,
        binding: settings.binding,
        botRevisions: [],
        officeStamps: {},
      },
      expected,
    ),
  );
  const { items } = await listPersonalBots(pool, owner);
  const bots = items.filter((item) => !item.read_only).slice(0, 20);
  if (!bots.length) {
    await complete(pool, settings, null, null);
    return;
  }
  const scope = { ownerId: owner, botId: bots[0]!.id, binding: settings.binding };
  const overview = settings.policy.memory
    ? await readSharedMemoryOverview(pool, scope, auth.memoryOffice)
    : null;
  // An independent office source can support discovery during a memory outage.
  // Keep the partial overview out of the prompt and its authorization snapshot.
  const memoryUnavailable = overview?.status === 'partial';
  const memoryOverview = memoryUnavailable ? null : overview;
  const [document, calendarStamp] = await Promise.all([
    settings.policy.document ? office.readSourceStamp(owner, 'document') : undefined,
    settings.policy.calendar ? office.readSourceStamp(owner, 'calendar') : undefined,
  ]);
  if (document === 'unconfigured' || calendarStamp === 'unconfigured')
    throw notReady('主动服务的飞书来源未配置。');
  const officeStamps = {
    ...(document !== undefined ? { document } : {}),
    ...(calendarStamp !== undefined ? { calendar: calendarStamp } : {}),
  };
  const stamp = digest(
    JSON.stringify([
      officeStamps,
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
    : await pool.query<PendingReply>(
        `SELECT f.id,f.matter_id,f.text FROM proactive_feedback f JOIN proactive_matters m ON (m.owner_id,m.id)=(f.owner_id,f.matter_id)
      WHERE f.owner_id=$1 AND f.processed_at IS NULL AND f.cancelled_at IS NULL AND f.command='reply' AND m.status<>'stopped' AND f.consent_id=m.consent_id AND m.consent_id=$2
      ORDER BY f.created_at,f.id LIMIT 1`,
        [owner, settings.consent_id],
      );
  const { rows: matters } = await pool.query<Matter>(
    `SELECT m.* FROM proactive_matters m WHERE m.owner_id=$1 ORDER BY
       (m.id=$2) DESC,(m.review_at<=clock_timestamp()) DESC NULLS LAST,
       (m.status IN ${liveStatuses}) DESC,m.changed_at DESC,m.id LIMIT ${matterLimit}`,
    [owner, receipt?.matter_id ?? null],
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
    await complete(pool, settings, stamp, settings.calendar_at);
    return;
  }
  const { rows: acceptedReplies } = await pool.query<PendingReply>(
    `SELECT f.id,f.matter_id,left(f.text,300) AS text FROM proactive_feedback f
     JOIN proactive_matters m ON (m.owner_id,m.id)=(f.owner_id,f.matter_id)
     WHERE f.owner_id=$1 AND f.command='reply' AND f.processed_at IS NOT NULL AND f.consent_id=$2
       AND m.status IN ${liveStatuses} AND m.consent_id=$2 AND m.id=ANY($3::uuid[])
     ORDER BY f.created_at DESC,f.id DESC LIMIT 6`,
    [owner, settings.consent_id, reply ? [reply.target.id] : matters.map(({ id }) => id)],
  );
  const [documents, calendar] = await Promise.all([
    settings.policy.document ? office.listEvidence(owner, 'document') : [],
    settings.policy.calendar ? office.listEvidence(owner, 'calendar') : [],
  ]);
  const evidence = [...documents, ...calendar].sort((a, b) => a.sourceId.localeCompare(b.sourceId));
  const related = new Set<string>();
  for (const row of matters)
    if ((row.review_at && row.review_at <= settings.clock) || reply?.target.id === row.id) {
      related.add(row.anchor_source_id);
      for (const ref of row.result.citations) related.add(ref.sourceId);
    }
  for (const event of calendar) {
    if (!event.event) continue;
    const until = Date.parse(event.event.startsAt) - +settings.clock;
    if (until > 0 && until <= 48 * hour) related.add(event.sourceId);
  }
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
  const calendarAt = futureCalendarAt(calendar, settings.clock);
  // Arm the clock before inference. A due checkpoint is acknowledged only when
  // publication commits, so a failed assessment can still see `approaching`.
  if (
    !reply &&
    !trigger.includes('approaching') &&
    calendarAt?.getTime() !== settings.calendar_at?.getTime()
  ) {
    const armed = await pool.query(
      `UPDATE proactive_service_settings SET calendar_at=$3
       WHERE owner_id=$1 AND lease_token=$2`,
      [owner, settings.lease_token, calendarAt],
    );
    if (!armed.rowCount) return;
  }
  const query = [
    reply?.receipt.text ?? '',
    ...selectedEvidence.map((row) => row.title),
    ...bots.map((row) => row.config.role),
  ]
    .join(' ')
    .slice(0, 1200);
  const memory = memoryOverview?.topics.length
    ? await readSharedMemory(pool, { ...scope, query }, auth.memoryOffice)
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
  function addRefs(refs: Snapshot['refs']) {
    for (const ref of refs)
      uniqueRefs.set(JSON.stringify([ref.sourceId, ref.version, ref.permissionVersion]), ref);
  }
  addRefs(
    packed.map(({ ref: { sourceId, version, permissionVersion, kind } }) => ({
      sourceId,
      version,
      permissionVersion,
      kind,
    })),
  );
  const memoryRefs = new Map<string, { id: string; revision: number }>();
  for (const { id, revision } of [...(memoryOverview?.topics ?? []), ...(memory?.entries ?? [])])
    memoryRefs.set(id, { id, revision });
  for (const { matter, previous } of materialRows) {
    if (!previous) continue;
    addRefs(matter.result.snapshot.refs);
    for (const ref of matter.result.snapshot.memory?.refs ?? []) {
      const current = memoryRefs.get(ref.id);
      if (current && current.revision !== ref.revision)
        throw stateConflict('共享记忆在判断期间已变更。');
      memoryRefs.set(ref.id, ref);
    }
  }
  const snapshot: Snapshot = {
    refs: [...uniqueRefs.values()],
    officeStamps,
    memory: memoryRefs.size ? { botId: scope.botId, refs: [...memoryRefs.values()] } : null,
    binding: settings.binding,
    botRevisions: bots.map(({ id, revision }) => ({ id, revision })),
  };
  async function authorize(client: PoolClient) {
    await auth.local(client, owner, settings.consent_id, snapshot, expected);
    // Feedback writes invalidate this lease before they commit; the same lock
    // above guards the pending and accepted reply texts throughout publication.
    await auth.localSources(client, owner, snapshot, true);
  }
  const activeMaterial = packed.length || snapshot.memory || reply;
  let assessment: Judgement = { decisions: [] };
  let decisions: BoundDecision[] = [];
  let patch: Extract<ReplyPatch, { mode: 'patch' }> | undefined;
  let ordinary = settings.policy.ordinary;
  let interruptWhen = settings.policy.interruptWhen;
  if (activeMaterial) {
    await auth.live(owner, snapshot);
    const calendarOnly =
      settings.policy.calendar &&
      !settings.policy.document &&
      !settings.policy.memory &&
      !settings.policy.draft;
    const firstNotice =
      calendarOnly &&
      trigger.includes('approaching') &&
      !reply &&
      !acceptedReplies.length &&
      !relatedMatters.size;
    if (firstNotice) {
      const raw = await deps.infer(pool, {
        ownerId: owner,
        binding: settings.binding,
        purpose: 'service',
        system: noticePrompt,
        shortOutput: true,
        material: JSON.stringify({
          now: settings.clock,
          ordinary: settings.policy.ordinary,
          interruptWhen: settings.policy.interruptWhen,
          bots: bots.map(({ config }) => [
            config.name,
            config.role.slice(0, 140),
            config.instructions.slice(0, 90),
          ]),
          events: packed.map(({ text }) => ({
            title: text.title,
            start: text.event?.startsAt,
            minutesToStart: text.event
              ? (Date.parse(text.event.startsAt) - settings.clock.getTime()) / minute
              : null,
            paragraphs: text.paragraphs.map((p) => p.text),
          })),
        }),
        authorize,
      });
      assessment = calendarNotices(raw, packed, bots);
    } else {
      if (reply) {
        const rawPatch = await deps.infer(pool, {
          ownerId: owner,
          binding: settings.binding,
          purpose: 'service',
          system: replyPatchPrompt,
          shortOutput: true,
          material: JSON.stringify({
            target: { status: reply.target.status, waitingFor: prior[0]?.waitingFor },
            privateDraftAllowed: settings.policy.draft,
            reply: reply.receipt.text,
          }),
          authorize,
        });
        const parsed = parseReplyPatch(rawPatch);
        if (!parsed.ok) {
          console.warn('proactive reply patch rejected', parsed.diagnostic);
          throw stateConflict('模型未返回可复核的本人回复更新。');
        }
        const update = parsed.value;
        if (update.mode === 'unhandled') throw stateConflict('模型未能处理本人对此事项的回复。');
        if (
          update.interruptionPreference &&
          !reply.receipt.text.includes(update.interruptionPreference)
        )
          throw stateConflict('提醒偏好必须来自本次本人的原话。');
        ordinary = update.ordinaryPreference ?? ordinary;
        interruptWhen = update.interruptionPreference ?? interruptWhen;
        if (update.mode === 'patch') patch = update;
        else if (!settings.policy.draft) throw stateConflict('本人未开启私人草稿。');
      }
      if (!patch) {
        const material = JSON.stringify({
          triggers: trigger,
          now: settings.clock.toISOString(),
          privateDraftAllowed: settings.policy.draft,
          ordinary: settings.policy.ordinary,
          interruptWhen: settings.policy.interruptWhen,
          bots: bots.map(({ id, config: { name, role, introduction, instructions } }) => ({
            id,
            name: name.slice(0, 60),
            role: role.slice(0, 140),
            introduction: introduction.slice(0, 60),
            instructions: instructions.slice(0, 90),
          })),
          sources: packed.map(({ text }, source) => ({
            ...text,
            source,
            paragraphs: text.paragraphs.map((block, paragraph) => ({
              paragraph,
              text: block.text,
            })),
          })),
          memoryTopics: memoryOverview?.topics ?? [],
          relevantMemory: memory?.entries ?? [],
          ...(reply
            ? {
                target: prior[0],
                reply: reply.receipt.text,
                acceptedReplies: acceptedReplies.map(({ text }) => text),
              }
            : {
                prior,
                acceptedReplies: acceptedReplies.map(({ matter_id, text }) => ({
                  priorIndex: matters.findIndex(({ id }) => id === matter_id),
                  text,
                })),
              }),
        });
        const raw = await deps.infer(pool, {
          ownerId: owner,
          binding: settings.binding,
          purpose: 'service',
          system: reply
            ? replyDraftPrompt
            : calendarOnly
              ? calendarJudgementPrompt
              : judgementPrompt,
          shortOutput: calendarOnly && !reply,
          material,
          authorize,
        });
        const parsed = parseJudgement(raw);
        if (!parsed.ok) {
          console.warn('proactive judgement rejected', parsed.diagnostic);
          throw stateConflict('模型未返回可复核的主动事项判定。');
        }
        assessment = parsed.value;
      }
    }
    if (
      reply &&
      !patch &&
      (assessment.decisions.length !== 1 ||
        assessment.decisions[0]?.action !== 'prepare' ||
        !assessment.decisions[0].draft)
    )
      throw stateConflict('模型未能准备本人回复要求的私人草稿。');
    if (assessment.ordinaryPreference || assessment.interruptionPreference)
      throw stateConflict('提醒偏好只能来自本人回复更新。');
    decisions = bindDecisions(assessment, settings, packed, bots, matters, reply);
    const drafts = settings.policy.draft
      ? decisions.flatMap(({ decision, citations, target }, index) => {
          if (!decision.draft || decision.action !== 'prepare') return [];
          return [
            {
              index,
              title: decision.title,
              draft: decision.draft,
              waitingFor: decision.waitingFor,
              citations,
              replies: [
                ...(reply ? [reply.receipt.text] : []),
                ...acceptedReplies
                  .filter((entry) => entry.matter_id === target?.id)
                  .map(({ text }) => text),
              ],
            },
          ];
        })
      : [];
    if (drafts.length) {
      await auth.live(owner, snapshot);
      const rawReview = await deps.infer(pool, {
        ownerId: owner,
        binding: settings.binding,
        purpose: 'service',
        system: draftReviewPrompt,
        material: JSON.stringify({ drafts, relevantMemory: memory?.entries ?? [] }),
        authorize,
      });
      const review = parseDraftReview(
        rawReview,
        drafts.map(({ index }) => index),
      );
      if (!review.ok) {
        console.warn('proactive draft review rejected', review.diagnostic);
        throw stateConflict('私人草稿未通过核对，未发布。');
      }
    }
  }
  // Live office or shared-memory changes between inference and publication win.
  await auth.live(owner, snapshot);
  const audit: DecisionAudit[] | undefined = sourcesChanged && !reply ? [] : undefined;
  await withTransaction(pool, async (client) => {
    await authorize(client);
    let seen: Set<string> | undefined;
    if (reply && patch) await publishReplyPatch(client, settings, reply, patch);
    else
      seen = await publishDecisions(deps, client, settings, {
        decisions,
        ordinary,
        interruptWhen,
        snapshot,
        reply,
        audit,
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
          !seen?.has(row.id) &&
          ['watching', 'open', 'waiting', 'todo'].includes(row.status),
      )
      .map(({ id }) => id);
    if (unhandledDue.length)
      await client.query(
        `UPDATE proactive_matters SET review_at=clock_timestamp()+interval '6 hours' WHERE owner_id=$1 AND id=ANY($2::uuid[])`,
        [owner, unhandledDue],
      );
    await complete(client, settings, partial ? settings.source_stamp : stamp, calendarAt, partial);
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
  const rows = await claim(deps.pool);
  await Promise.all(
    rows.map(async (row) => {
      try {
        await assess(deps, row);
      } catch (error) {
        // Use the local call site to distinguish failures without logging private model output.
        const site = error instanceof Error && error.stack?.match(/worker\.ts:(\d+):\d+/);
        console.warn('proactive assessment failed', {
          code: error instanceof ApplicationError ? error.errorCode : 'UNKNOWN',
          workerLine: site ? Number(site[1]) : null,
        });
        // Failed live checks, quota exhaustion and invalid model answers do not consume
        // the source stamp, process any feedback, or mark existing matters resolved.
        const delay =
          error instanceof ApplicationError && error.errorCode === 'BUDGET_EXCEEDED' ? 900 : 180;
        await deps.pool.query(
          `UPDATE proactive_service_settings SET lease_token=NULL,lease_until=NULL,last_failure_at=clock_timestamp(),
          probe_at=LEAST(clock_timestamp()+make_interval(secs=>$3),
                         CASE WHEN calendar_at>$4 THEN calendar_at END)
          WHERE owner_id=$1 AND lease_token=$2`,
          [row.owner_id, row.lease_token, delay, row.clock],
        );
      }
    }),
  );
}

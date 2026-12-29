import { createHash } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { withOwnerRead, withOwnerTransaction, withSystemClient } from '../../db/transaction.js';
import { notFound, notReady } from '../../platform/errors.js';
import {
  ownerRankSql,
  resolveWorkerConcurrencyBudget,
  runBounded,
} from '../../platform/scheduling/fairness.js';
import {
  buildDeliveryIdempotencyKey,
  enqueueChannelDelivery,
  type ChannelDeliveryCandidate,
  type PrePermitResult,
  type SourceFenceResult,
} from '../channels/public.js';
import { insertMessage, insertProactiveConversation } from '../conversations/public.js';
import { BackgroundPausedError } from '../oversight/public.js';
import { readObjectBytes, storageEnabled, storeBytes } from '../storage/public.js';
import type { TimeContext } from '../time/public.js';
import type { AuthorityProof, AuthoritySnapshot, StandingAuthority } from './authority.js';
import {
  isAuthorityDenied,
  reportFailure,
  requireBackground,
  StandingBlock,
  type BackgroundPauseGate,
} from './guard.js';
import { calculateSlot } from './schedule.js';
import {
  taskById,
  viewer,
  workerOwner,
  type Actor,
  type Clock,
  type Run,
  type Task,
} from './store.js';

type DraftDeps = { pool: Pool; authority: StandingAuthority };
type DeliveryDeps = DraftDeps & {
  clock: Clock;
  gate: BackgroundPauseGate;
  origin: string;
};
type Candidate = Run & {
  authority: AuthoritySnapshot;
  proof: AuthorityProof;
  channel: 'conversation' | 'brief';
  due_at: Date;
};

type WechatContext = {
  run: Run;
  authority: AuthoritySnapshot;
  proof: AuthorityProof;
  dueAt: Date;
};

export function taskLink(taskId: string, runId: string) {
  return `/tasks?${new URLSearchParams({ tab: 'standing', taskId, runId })}`;
}

export async function saveDraft(
  pool: Pool,
  client: PoolClient,
  task: Task,
  run: Run,
  proof: AuthorityProof,
  draft: string,
  time: TimeContext,
  now: Date,
) {
  const content = Buffer.from(draft, 'utf8');
  const dueAt =
    task.definition.delivery === 'brief'
      ? new Date(
          calculateSlot(
            time,
            now,
            { frequency: 'daily', time: '18:00' },
            task.definition.timezone,
            'none',
          ).fireAt,
        )
      : now;
  const stored = storageEnabled()
    ? await storeBytes(
        pool,
        client,
        task.owner_id,
        'standing_draft',
        content,
        'text/markdown; charset=utf-8',
      )
    : null;
  await client.query(
    `UPDATE standing_task_runs
     SET draft_content=$3,draft_digest=$4,draft_authority=$5,draft_proof=$6,draft_object_id=$7
     WHERE owner_id=$1 AND id=$2`,
    [
      task.owner_id,
      run.id,
      stored ? null : content,
      stored ? Buffer.from(stored.sha256, 'hex') : createHash('sha256').update(content).digest(),
      task.authority,
      proof,
      stored?.id,
    ],
  );
  if (task.definition.delivery === 'wechat') {
    if (!task.authority.wechatBindingId) {
      throw new Error('standing task wechat delivery missing frozen wechatBindingId');
    }
    await enqueueChannelDelivery(client, {
      ownerId: task.owner_id,
      channelKind: 'wechat_ilink',
      bindingId: task.authority.wechatBindingId,
      sourceKind: 'standing',
      sourceId: run.id,
      idempotencyKey: buildDeliveryIdempotencyKey({
        sourceKind: 'standing',
        runId: run.id,
        channelKind: 'wechat_ilink',
      }),
      payloadText: '',
      eligibleAt: dueAt,
      metadata: {
        standing_task_id: task.id,
        due_at: dueAt.toISOString(),
      },
    });
    return;
  }
  await client.query(
    `UPDATE standing_task_runs
     SET delivery_channel=$3,delivery_status='pending',delivery_due_at=$4,delivery_recorded_at=$5
     WHERE owner_id=$1 AND id=$2`,
    [task.owner_id, run.id, task.definition.delivery, dueAt, now],
  );
}

async function disclosurePermit(
  deps: Pick<DeliveryDeps, 'authority' | 'gate'>,
  client: PoolClient,
  item: {
    owner_id: string;
    standing_task_id: string;
    authority: AuthoritySnapshot;
    proof: AuthorityProof;
    due_at: Date;
    generation: number;
    slot_at: Date | null;
    created_at: Date;
  },
) {
  const owner = item.owner_id;
  const active = await workerOwner(client, owner);
  const task = await taskById(client, owner, item.standing_task_id, true);
  await requireBackground(client, task, active, deps.gate, item as unknown as Run, item.due_at);
  await deps.authority.verifyLocal(client, owner, item.authority, item.proof);
  return task;
}

async function loadWechatContext(
  client: PoolClient,
  ownerId: string,
  runId: string,
  fallbackDueAt?: string,
): Promise<WechatContext | null> {
  const {
    rows: [row],
  } = await client.query<Run & { authority: AuthoritySnapshot; proof: AuthorityProof }>(
    `SELECT r.*, r.draft_authority AS authority, r.draft_proof AS proof
       FROM standing_task_runs r
      WHERE r.owner_id = $1 AND r.id = $2 AND r.draft_digest IS NOT NULL`,
    [ownerId, runId],
  );
  if (!row) return null;
  const parsedDue = fallbackDueAt ? new Date(fallbackDueAt) : row.created_at;
  const dueAt = Number.isNaN(parsedDue.getTime()) ? row.created_at : parsedDue;
  return { run: row, authority: row.authority, proof: row.proof, dueAt };
}

function classifyStandingError(error: unknown): string | null {
  if (error instanceof StandingBlock) return error.reason;
  if (error instanceof BackgroundPausedError) return 'background_paused';
  if (isAuthorityDenied(error)) return 'authority_changed';
  return null;
}

/**
 * Out-of-transaction pre-permit verification for standing WeChat deliveries.
 * Checks local authority in a short transaction, releases locks, then runs live remote verification.
 */
export async function prepareStandingWechatDelivery(
  deps: Pick<DeliveryDeps, 'authority' | 'gate'>,
  pool: Pool,
  candidate: ChannelDeliveryCandidate,
): Promise<PrePermitResult> {
  const owner = candidate.owner_id;
  const metaDue =
    typeof candidate.metadata_json?.due_at === 'string'
      ? candidate.metadata_json.due_at
      : undefined;
  const checkLocal = async () =>
    withOwnerTransaction(pool, owner, async (client) => {
      const ctx = await loadWechatContext(client, owner, candidate.source_id, metaDue);
      if (!ctx) throw new StandingBlock('draft_missing');
      await disclosurePermit(deps, client, {
        ...ctx.run,
        authority: ctx.authority,
        proof: ctx.proof,
        due_at: ctx.dueAt,
      });
      return ctx;
    });
  try {
    const ctx = await checkLocal();
    await deps.authority.verifyLive(
      owner,
      ctx.authority,
      ctx.proof,
      async () => {
        await checkLocal();
      },
      'disclosure',
    );
    return { ok: true };
  } catch (error) {
    const blocked = classifyStandingError(error);
    if (blocked) return { ok: false, failureCode: blocked };
    reportFailure('delivery_verify', error);
    return { ok: 'defer', retryAfterSeconds: 90, failureCode: 'verify_unavailable' };
  }
}

/**
 * Layer-1 fence for unified channel_deliveries(source_kind='standing').
 * Lock order: users(FOR SHARE) -> lockOwner -> standing_tasks(FOR UPDATE) ->
 * authority.verifyLocal -> (caller locks channel_deliveries -> channel_bindings FOR SHARE).
 */
export async function verifyStandingWechatDeliverySource(
  deps: Pick<DeliveryDeps, 'authority' | 'gate' | 'origin'>,
  client: PoolClient,
  candidate: ChannelDeliveryCandidate,
): Promise<SourceFenceResult> {
  const owner = candidate.owner_id;
  const metaDue =
    typeof candidate.metadata_json?.due_at === 'string'
      ? candidate.metadata_json.due_at
      : undefined;
  try {
    const ctx = await loadWechatContext(client, owner, candidate.source_id, metaDue);
    if (!ctx) return { ok: false, failureCode: 'draft_missing' };
    if (ctx.authority.wechatBindingId !== candidate.binding_id) {
      return { ok: false, failureCode: 'wechat_binding_changed' };
    }
    await disclosurePermit(deps, client, {
      ...ctx.run,
      authority: ctx.authority,
      proof: ctx.proof,
      due_at: ctx.dueAt,
    });
    const link = new URL(taskLink(ctx.run.standing_task_id, ctx.run.id), deps.origin).href;
    return {
      ok: true,
      payloadText: `Along 已保存一份常事私人草稿。请进入 Along 核对：${link}`,
    };
  } catch (error) {
    const blocked = classifyStandingError(error);
    if (blocked) return { ok: false, failureCode: blocked };
    throw error;
  }
}

async function recordStandingConversation(client: PoolClient, task: Task, run: Run) {
  const ownerId = task.owner_id;
  const conversationId =
    task.conversation_id ??
    (await insertProactiveConversation(client, { ownerId, botId: task.definition.botId }));
  if (!task.conversation_id) {
    await client.query('UPDATE standing_tasks SET conversation_id=$3 WHERE owner_id=$1 AND id=$2', [
      ownerId,
      task.id,
      conversationId,
    ]);
    await insertMessage(client, {
      ownerId,
      conversationId,
      role: 'user',
      content: '常事 · 私人草稿',
      requestId: null,
    });
  }
  // Publish only a pointer. The draft route checks live source authority on every read,
  // including after a disclosure has already appeared in the target conversation.
  await insertMessage(client, {
    ownerId,
    conversationId,
    role: 'assistant',
    requestId: null,
    content: `已保存一份私人核对草稿。[查看本次运行](${taskLink(task.id, run.id)})`,
  });
  return conversationId;
}

async function deliverLocal(deps: DeliveryDeps, item: Candidate) {
  const { pool, authority, clock } = deps;
  const owner = item.owner_id;
  const keys = [owner, item.id];
  let blocked: string | null = null;
  try {
    await withOwnerTransaction(pool, owner, (client) => disclosurePermit(deps, client, item));
    await authority.verifyLive(
      owner,
      item.authority,
      item.proof,
      async () => {
        await withOwnerTransaction(pool, owner, (client) => disclosurePermit(deps, client, item));
      },
      'disclosure',
    );
  } catch (error) {
    blocked = classifyStandingError(error);
    if (!blocked) {
      reportFailure('delivery_verify', error);
      // Retrying eligibility must leave the original pause opportunity intact.
      const now = await withOwnerRead(pool, owner, clock);
      await withOwnerTransaction(pool, owner, (client) =>
        client.query(
          `UPDATE standing_task_runs SET delivery_retry_at=$3
           WHERE owner_id=$1 AND id=$2 AND delivery_status='pending'
             AND coalesce(delivery_retry_at,delivery_due_at)<=$4`,
          [...keys, new Date(now.getTime() + 90_000), now],
        ),
      );
      return;
    }
  }
  await withOwnerTransaction(pool, owner, async (client) => {
    let task: Task | undefined;
    if (blocked) await workerOwner(client, owner);
    else {
      try {
        task = await disclosurePermit(deps, client, item);
      } catch (error) {
        blocked = classifyStandingError(error);
        if (!blocked) throw error;
      }
    }
    const now = await clock(client);
    const claim = await client.query(
      `SELECT 1 FROM standing_task_runs WHERE owner_id=$1 AND id=$2
       AND delivery_channel IN ('conversation','brief') AND delivery_status='pending'
       AND coalesce(delivery_retry_at,delivery_due_at)<=$3
       FOR UPDATE SKIP LOCKED`,
      [...keys, now],
    );
    // A locked row is undecided. In particular a competing transaction may roll back.
    if (!claim.rowCount) return;
    if (blocked) {
      await client.query(
        `UPDATE standing_task_runs SET delivery_status='skipped',delivery_reason=$3,delivery_recorded_at=$4 WHERE owner_id=$1 AND id=$2`,
        [...keys, blocked, now],
      );
      return;
    }
    if (!task) throw new Error('delivery missing authority');
    const conversation =
      item.channel === 'conversation' ? await recordStandingConversation(client, task, item) : null;
    await client.query(
      `UPDATE standing_task_runs SET delivery_status='recorded',delivery_conversation_id=$3,delivery_recorded_at=$4 WHERE owner_id=$1 AND id=$2`,
      [...keys, conversation, now],
    );
  });
}

/** Local-only standing delivery tick (conversation and brief); WeChat runs via features/channels. */
export async function runStandingDeliveryTick(deps: DeliveryDeps) {
  const { pool, clock } = deps;
  const now = await withSystemClient(pool, clock);
  const { rows } = await withSystemClient(pool, (client) =>
    client.query<Candidate>(
      `SELECT r.*,r.draft_authority AS authority,r.draft_proof AS proof,
              r.delivery_channel AS channel,r.delivery_due_at AS due_at
       FROM standing_task_runs r
       WHERE r.draft_digest IS NOT NULL
         AND r.delivery_channel IN ('conversation','brief')
         AND r.delivery_status='pending'
         AND coalesce(r.delivery_retry_at,r.delivery_due_at)<=$1
       ORDER BY ${ownerRankSql('r.owner_id', 'coalesce(r.delivery_retry_at,r.delivery_due_at),r.id')},
                coalesce(r.delivery_retry_at,r.delivery_due_at),r.id LIMIT 16`,
      [now],
    ),
  );
  const settled = await runBounded(
    rows,
    Math.min(4, resolveWorkerConcurrencyBudget(pool.options.max)),
    (item) => deliverLocal(deps, item),
  );
  const failures = settled.flatMap((result) =>
    result.status === 'rejected' ? [result.reason] : [],
  );
  if (failures.length) throw new AggregateError(failures, 'standing task delivery failed');
}

type DraftKey = { authority: AuthoritySnapshot; proof: AuthorityProof };
export async function canReadDraft(deps: DraftDeps, actor: Actor, draft: DraftKey) {
  const { pool, authority } = deps;
  const verify = async () =>
    withOwnerTransaction(pool, actor.ownerId, async (client) => {
      await viewer(client, actor, true);
      await authority.verifyLocal(client, actor.ownerId, draft.authority, draft.proof);
    });
  try {
    await verify();
    await authority.verifyLive(actor.ownerId, draft.authority, draft.proof, verify, 'disclosure');
    await verify();
    return true;
  } catch (error) {
    if (isAuthorityDenied(error)) return false;
    if (error instanceof BackgroundPausedError) {
      throw notReady('账号后台已暂停，当前暂不发起外部来源在线核验。');
    }
    throw error;
  }
}

export async function downloadDraft(deps: DraftDeps, actor: Actor, taskId: string, runId: string) {
  const { pool, authority } = deps;
  const key = [actor.ownerId, taskId, runId];
  const sql = `FROM standing_task_runs r
    WHERE r.owner_id=$1 AND r.standing_task_id=$2 AND r.id=$3 AND r.draft_digest IS NOT NULL`;
  const draft = await withOwnerTransaction(pool, actor.ownerId, async (client) => {
    await viewer(client, actor);
    return (
      await client.query<DraftKey>(
        `SELECT r.draft_authority AS authority,r.draft_proof AS proof ${sql}`,
        key,
      )
    ).rows[0];
  });
  if (!draft || !(await canReadDraft(deps, actor, draft))) throw notFound('私人草稿不可访问。');
  return withOwnerTransaction(pool, actor.ownerId, async (client) => {
    await viewer(client, actor, true);
    await authority.verifyLocal(client, actor.ownerId, draft.authority, draft.proof);
    const {
      rows: [row],
    } = await client.query<{ content: Buffer | null; digest: Buffer; object_id: string | null }>(
      `SELECT r.draft_content AS content,r.draft_digest AS digest,r.draft_object_id AS object_id ${sql}`,
      key,
    );
    if (row?.object_id)
      return (
        await readObjectBytes(client, actor.ownerId, row.object_id, row.digest.toString('hex'))
      ).toString('utf8');
    if (!row?.content || !createHash('sha256').update(row.content).digest().equals(row.digest)) {
      reportFailure('draft_integrity', new Error('standing draft digest mismatch'));
      throw notFound('私人草稿不可访问。');
    }
    return row.content.toString('utf8');
  });
}

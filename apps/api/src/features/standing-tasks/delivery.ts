import { createHash } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { withOwnerRead, withOwnerTransaction, withSystemClient } from '../../db/transaction.js';
import { notFound, notReady } from '../../platform/errors.js';
import {
  ownerRankSql,
  resolveWorkerConcurrencyBudget,
  runBounded,
} from '../../platform/scheduling/fairness.js';
import { insertMessage, insertProactiveConversation } from '../conversations/public.js';
import type { sendWechat } from '../news-briefings/public.js';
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
  send: typeof sendWechat;
  origin: string;
};
type Candidate = Run & {
  authority: AuthoritySnapshot;
  proof: AuthorityProof;
  channel: 'conversation' | 'brief' | 'wechat';
  due_at: Date;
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
  const due =
    task.definition.delivery === 'brief'
      ? calculateSlot(
          time,
          now,
          { frequency: 'daily', time: '18:00' },
          task.definition.timezone,
          'none',
        ).fireAt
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
    'INSERT INTO standing_task_drafts(owner_id,run_id,content,digest,authority,proof,object_id) VALUES($1,$2,$3,$4,$5,$6,$7)',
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
  await client.query(
    'INSERT INTO standing_task_deliveries(owner_id,run_id,channel,due_at,recorded_at) VALUES($1,$2,$3,$4,$5)',
    [task.owner_id, run.id, task.definition.delivery, due, now],
  );
}

async function disclosurePermit(deps: DeliveryDeps, client: PoolClient, item: Candidate) {
  const owner = item.owner_id;
  const active = await workerOwner(client, owner);
  const task = await taskById(client, owner, item.standing_task_id, true);
  await requireBackground(client, task, active, deps.gate, item, item.due_at);
  await deps.authority.verifyLocal(client, owner, item.authority, item.proof);
  return task;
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

async function deliver(deps: DeliveryDeps, item: Candidate) {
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
    if (error instanceof StandingBlock) blocked = error.reason;
    else if (error instanceof BackgroundPausedError) blocked = 'background_paused';
    else if (isAuthorityDenied(error)) blocked = 'authority_changed';
    else {
      reportFailure('delivery_verify', error);
      // Retrying eligibility must leave the original pause opportunity intact.
      const now = await withOwnerRead(pool, owner, clock);
      await withOwnerTransaction(pool, owner, (client) =>
        client.query(
          `UPDATE standing_task_deliveries SET retry_at=$3
           WHERE owner_id=$1 AND run_id=$2 AND status='pending' AND coalesce(retry_at,due_at)<=$4`,
          [...keys, new Date(now.getTime() + 90_000), now],
        ),
      );
      return;
    }
  }
  const permit = await withOwnerTransaction(pool, owner, async (client) => {
    let task: Task | undefined;
    let binding: { credential_ciphertext: string; platform_user_id: string } | null = null;
    if (blocked) await workerOwner(client, owner);
    else {
      try {
        task = await disclosurePermit(deps, client, item);
        if (item.channel === 'wechat') {
          binding = await authority.assertWechat(client, owner, item.authority);
          if (!binding) blocked = 'wechat_binding_changed';
        }
      } catch (error) {
        if (error instanceof StandingBlock) blocked = error.reason;
        else if (isAuthorityDenied(error)) blocked = 'authority_changed';
        else throw error;
      }
    }
    const now = await clock(client);
    const claim = await client.query(
      `SELECT 1 FROM standing_task_deliveries WHERE owner_id=$1 AND run_id=$2
       AND status='pending' AND coalesce(retry_at,due_at)<=$3
       FOR UPDATE SKIP LOCKED`,
      [...keys, now],
    );
    // A locked row is undecided. In particular a competing transaction may roll back.
    if (!claim.rowCount) return null;
    if (blocked) {
      await client.query(
        `UPDATE standing_task_deliveries SET status='skipped',reason=$3,recorded_at=$4 WHERE owner_id=$1 AND run_id=$2`,
        [...keys, blocked, now],
      );
      return null;
    }
    if (binding && item.authority.wechatBindingId) {
      const link = new URL(taskLink(item.standing_task_id, item.id), deps.origin).href;
      await client.query(
        `UPDATE standing_task_deliveries SET status='sending',permitted_at=$3,recorded_at=$3 WHERE owner_id=$1 AND run_id=$2`,
        [...keys, now],
      );
      return { binding, link, bindingId: item.authority.wechatBindingId };
    }
    if (!task) throw new Error('delivery missing authority');
    const conversation =
      item.channel === 'conversation' ? await recordStandingConversation(client, task, item) : null;
    await client.query(
      `UPDATE standing_task_deliveries SET status='recorded',conversation_id=$3,recorded_at=$4 WHERE owner_id=$1 AND run_id=$2`,
      [...keys, conversation, now],
    );
    return null;
  });
  if (!permit) return;
  let status: 'accepted' | 'failed' | 'unknown';
  try {
    ({ status } = await deps.send(
      permit.binding.credential_ciphertext,
      owner,
      permit.bindingId,
      permit.binding.platform_user_id,
      `Along 已保存一份常事私人草稿。请进入 Along 核对：${permit.link}`,
    ));
  } catch (error) {
    reportFailure('wechat_receipt', error);
    status = 'unknown';
  }
  await withOwnerTransaction(pool, owner, async (client) =>
    client.query(
      `UPDATE standing_task_deliveries SET status=$3,recorded_at=$4
       WHERE owner_id=$1 AND run_id=$2 AND status='sending'`,
      [...keys, status, await clock(client)],
    ),
  );
}

export async function runStandingDeliveryTick(deps: DeliveryDeps) {
  const { pool, clock } = deps;
  const now = await withSystemClient(pool, clock);
  await withSystemClient(pool, (client) =>
    client.query(
      `UPDATE standing_task_deliveries SET status='unknown',recorded_at=$2
       WHERE status='sending' AND permitted_at<$1`,
      [new Date(now.getTime() - 300_000), now],
    ),
  );
  const { rows } = await withSystemClient(pool, (client) =>
    client.query<Candidate>(
      `SELECT r.*,d.authority,d.proof,q.channel,q.due_at FROM standing_task_deliveries q
       JOIN standing_task_drafts d USING(owner_id,run_id)
       JOIN standing_task_runs r ON (r.owner_id,r.id)=(d.owner_id,d.run_id)
       WHERE q.status='pending' AND coalesce(q.retry_at,q.due_at)<=$1
       ORDER BY ${ownerRankSql('q.owner_id', 'coalesce(q.retry_at,q.due_at),q.run_id')},
                coalesce(q.retry_at,q.due_at),q.run_id LIMIT 16`,
      [now],
    ),
  );
  const settled = await runBounded(
    rows,
    Math.min(4, resolveWorkerConcurrencyBudget(pool.options.max)),
    (item) => deliver(deps, item),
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
  const sql = `FROM standing_task_drafts d JOIN standing_task_runs r ON (r.owner_id,r.id)=(d.owner_id,d.run_id)
    WHERE r.owner_id=$1 AND r.standing_task_id=$2 AND r.id=$3`;
  const draft = await withOwnerTransaction(pool, actor.ownerId, async (client) => {
    await viewer(client, actor);
    return (await client.query<DraftKey>(`SELECT d.authority,d.proof ${sql}`, key)).rows[0];
  });
  if (!draft || !(await canReadDraft(deps, actor, draft))) throw notFound('私人草稿不可访问。');
  return withOwnerTransaction(pool, actor.ownerId, async (client) => {
    await viewer(client, actor, true);
    await authority.verifyLocal(client, actor.ownerId, draft.authority, draft.proof);
    const {
      rows: [row],
    } = await client.query<{ content: Buffer | null; digest: Buffer; object_id: string | null }>(
      `SELECT d.content,d.digest,d.object_id ${sql}`,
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

import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import type { ConversationDeps } from '../agent/execution/contracts.js';
import { cancelConversationRun, startConversationRun } from '../agent/run/public.js';
import { withOwnerRead, withOwnerTransaction } from '../db/transaction.js';
import { lockPersonalBot, type PersonalBot } from '../features/bots/public.js';
import {
  IM_CHAT_RATE_LIMIT_POLICY,
  IM_COMMAND_RATE_LIMIT_POLICY,
  InboundDeadlineExpiredError,
  StaleInboundClaimError,
  chargeInboundRateLimit,
  claimInboundCursorLease,
  claimNextInboundMessage,
  commitInboundPollBatch,
  enqueueInboundCmdReply,
  expireInboundMessageByClaim,
  expireStaleInboundMessages,
  isAmbiguousApprovalAck,
  isExplicitApprovalPhrase,
  listActiveInboundPollTargets,
  listBindingsWithPendingInboundMessages,
  lockActiveInboundAuthorization,
  lockClaimedInboundMessage,
  markInboundCommandHandledInTx,
  markInboundMessageAdmittedInTx,
  openInboundPayload,
  parseInboundCommand,
  pullWechatIlinkUpdates,
  rejectInboundMessage,
  sanitizeInboundText,
  syncAcceptedInboundReplies,
  updateInboundAuthRouteInTx,
  type InboundAuthLockMode,
  type InboundMessageClaim,
  type LockedInboundAuthorization,
  type WechatIlinkUpdatesResult,
} from '../features/channels/public.js';
import { insertImConversation } from '../features/conversations/public.js';
import { isActiveOwner } from '../features/identity/public.js';
import { BackgroundPausedError } from '../features/oversight/public.js';
import { ApplicationError, stateConflict } from '../platform/errors.js';
import {
  consumeApiRateLimitWithClient,
  resolveEffectiveApiRateLimitPolicy,
} from '../platform/rate-limit/api-rate-limit.js';

export const DEFAULT_INBOUND_POLL_CONCURRENCY = 4;
export const DEFAULT_INBOUND_POLL_INTERVAL_MS = 2_000;
export const DEFAULT_INBOUND_CONSUME_INTERVAL_MS = 1_000;

const APPROVAL_GUIDANCE_TEXT =
  '微信消息无法用于确认或批准待处理操作。请打开网页端「待确认 / 审批」页面核对完整内容后再点击确认。';
const UNSUPPORTED_MESSAGE_TEXT = '当前微信双向对话仅支持文字消息，暂不支持语音、图片或文件附件。';
const RATE_LIMITED_CHAT_TEXT = '发送消息过于频繁，请稍后再试。如要停止运行中的任务，可发送 /stop。';
const RATE_LIMITED_CMD_TEXT = '指令过于频繁，请稍后再试。';
const DEFAULT_ADMIT_ERR = '这条消息暂无法处理，请换一种说法或发送 /new 开启新对话后重试。';
const ADMISSION_REJECTIONS: Record<string, [string, string]> = {
  STATE_CONFLICT: ['conversation_busy', '当前对话仍有进行中的任务，请等待完成或先发送 /stop。'],
  BUDGET_EXCEEDED: ['capacity_exceeded', '同时运行的对话已达上限，请稍后再试。'],
  VALIDATION_ERROR: ['admission_validation_error', DEFAULT_ADMIT_ERR],
  HARNESS_CONTEXT_LIMIT: ['admission_harness_context_limit', DEFAULT_ADMIT_ERR],
  UNSUPPORTED_MODALITY: ['admission_unsupported_modality', DEFAULT_ADMIT_ERR],
  FORBIDDEN: ['admission_forbidden', DEFAULT_ADMIT_ERR],
};

const markHandled = (
  client: PoolClient,
  claim: InboundMessageClaim,
  auth: LockedInboundAuthorization,
  replyText: string,
  conversationId?: string | null,
) =>
  markInboundCommandHandledInTx(client, {
    ownerId: claim.ownerId,
    channelKind: claim.channelKind,
    bindingId: claim.bindingId,
    inboundMessageId: claim.id,
    authEnabledAtUtc: auth.enabled_at_utc,
    replyText,
    conversationId,
  });

async function readActiveRoute(client: PoolClient, claim: InboundMessageClaim) {
  const {
    rows: [auth],
  } = await client.query<{
    default_bot_id: string;
    active_conversation_id: string | null;
    enabled_at_utc: string;
  }>(
    `SELECT a.default_bot_id, a.active_conversation_id,
            to_char(a.enabled_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS enabled_at_utc
       FROM channel_bindings b
       JOIN channel_inbound_authorizations a
         ON (a.owner_id, a.channel_kind, a.binding_id) = (b.owner_id, b.channel_kind, b.id)
      WHERE b.owner_id = $1 AND b.channel_kind = $2 AND b.id = $3
        AND b.revoked_at IS NULL AND b.status = 'active' AND a.enabled = true AND a.revoked_at IS NULL`,
    [claim.ownerId, claim.channelKind, claim.bindingId],
  );
  return auth && claim.receivedAtUtc >= auth.enabled_at_utc ? auth : null;
}

class ImRouteChangedError extends Error {
  constructor() {
    super('IM inbound route or default Bot changed during admission');
  }
}

class ImAuthRevokedError extends Error {
  constructor() {
    super('IM inbound authorization revoked');
  }
}

export interface ChannelInboundDeps {
  pool: Pool;
  conversationDeps?: ConversationDeps;
  workerId?: string;
  concurrency?: number;
  pollTimeoutMs?: number;
  pullUpdates?: (
    ciphertext: string,
    ownerId: string,
    bindingId: string,
    expectedRecipient: string,
    cursor: string,
    options?: { timeoutMs?: number },
  ) => Promise<WechatIlinkUpdatesResult>;
  rateLimitKey?: string | Buffer;
  rateLimitEnabled?: boolean;
  onError?: (phase: string, error: unknown) => void;
}

/** Bounded-concurrency /ilink/bot/getupdates poll pass (HTTP strictly outside DB tx). */
export async function runChannelInboundPollTick(
  deps: ChannelInboundDeps,
): Promise<{ polled: number; accepted: number; dropped: number; sessionExpired: number }> {
  const workerId = deps.workerId ?? `worker-${randomUUID()}`;
  const concurrency = Math.max(1, deps.concurrency ?? DEFAULT_INBOUND_POLL_CONCURRENCY);
  const pull = deps.pullUpdates ?? pullWechatIlinkUpdates;
  const targets = await listActiveInboundPollTargets(deps.pool, concurrency * 4);
  if (targets.length === 0) return { polled: 0, accepted: 0, dropped: 0, sessionExpired: 0 };

  let polled = 0;
  let accepted = 0;
  let dropped = 0;
  let sessionExpired = 0;
  let index = 0;
  await Promise.all(
    Array.from({ length: Math.min(concurrency, targets.length) }, async () => {
      for (;;) {
        const target = targets[index++];
        if (!target) break;
        try {
          const claim = await claimInboundCursorLease(deps.pool, target, workerId);
          if (!claim) continue;
          polled++;
          const outcome = await pull(
            claim.credentialCiphertext,
            claim.ownerId,
            claim.bindingId,
            claim.platformUserId,
            claim.cursorToken,
            deps.pollTimeoutMs !== undefined ? { timeoutMs: deps.pollTimeoutMs } : undefined,
          );
          const res = await commitInboundPollBatch(deps.pool, claim, outcome);
          accepted += res.accepted;
          dropped += res.dropped;
          if (res.sessionExpired) sessionExpired++;
        } catch (error) {
          deps.onError?.('channel-inbound-poll', error);
        }
      }
    }),
  );
  return { polled, accepted, dropped, sessionExpired };
}

async function chargeCommandRateLimitInTx(
  client: PoolClient,
  ownerId: string,
  deps: ChannelInboundDeps,
): Promise<boolean> {
  const effective = resolveEffectiveApiRateLimitPolicy(
    IM_COMMAND_RATE_LIMIT_POLICY,
    process.env,
    deps.rateLimitEnabled,
  );
  if (!effective.enabled) return true;
  const key = deps.rateLimitKey ?? process.env.BETTER_AUTH_SECRET;
  if (!key?.length) throw stateConflict('API rate limit unavailable');
  return (
    (await consumeApiRateLimitWithClient(
      client,
      {
        scope: effective.scope,
        dimension: effective.dimension,
        limit: effective.limit,
        windowSeconds: effective.windowSeconds,
        subject: ownerId,
      },
      key,
    )) === 0
  );
}

/**
 * Shared L2 -> L3 fence helper preserving strict lock order and post-lock DB deadline check.
 * Callers MUST already hold any required L0/L1 locks before invoking this.
 */
async function lockAndVerifyInboundFence(
  client: PoolClient,
  claim: InboundMessageClaim,
  lockMode: InboundAuthLockMode,
  opts: { expectedEnabledAtUtc?: string; allowHandledReplay?: boolean } = {},
) {
  const lockedMsg = await lockClaimedInboundMessage(
    client,
    claim.ownerId,
    claim.id,
    claim.fencingToken,
  );
  if (!lockedMsg) throw new StaleInboundClaimError();
  const auth = await lockActiveInboundAuthorization(
    client,
    claim.ownerId,
    claim.channelKind,
    claim.bindingId,
    lockMode,
  );
  if (
    !auth ||
    lockedMsg.received_at_utc < auth.enabled_at_utc ||
    (opts.expectedEnabledAtUtc && auth.enabled_at_utc !== opts.expectedEnabledAtUtc)
  ) {
    throw new ImAuthRevokedError();
  }
  if (opts.allowHandledReplay && lockedMsg.status === 'handled') {
    return { lockedMsg, auth, alreadyHandled: true };
  }
  if (lockedMsg.status !== 'processing') throw new StaleInboundClaimError();
  const {
    rows: [deadline],
  } = await client.query<{ ok: boolean }>(`SELECT ($1::timestamptz > clock_timestamp()) AS ok`, [
    lockedMsg.admit_deadline_at_utc,
  ]);
  if (!deadline?.ok) throw new InboundDeadlineExpiredError();
  return { lockedMsg, auth, alreadyHandled: false };
}

/**
 * Shared command transaction wrapper: users (S) -> optional rate-limit -> optional L1 Bot/conv ->
 * L2 inbound message (U) -> L3 binding/auth (upfront strength) -> post-lock deadline -> commit.
 */
async function runInboundCommandTx<T>(
  deps: ChannelInboundDeps,
  claim: InboundMessageClaim,
  opts: {
    chargeLimit: boolean;
    prepare?: (
      client: PoolClient,
      allowed: boolean,
    ) => Promise<{ data: T; mode: InboundAuthLockMode }>;
    execute: (client: PoolClient, auth: LockedInboundAuthorization, data: T) => Promise<void>;
  },
): Promise<void> {
  await withOwnerTransaction(deps.pool, claim.ownerId, async (client) => {
    if (!(await isActiveOwner(client, claim.ownerId, { lock: 'share' }))) {
      throw new ImAuthRevokedError();
    }
    const allowed = opts.chargeLimit
      ? await chargeCommandRateLimitInTx(client, claim.ownerId, deps)
      : true;
    const prepared = opts.prepare
      ? await opts.prepare(client, allowed)
      : { data: undefined as T, mode: 'share' as InboundAuthLockMode };
    const { auth } = await lockAndVerifyInboundFence(client, claim, prepared.mode);
    if (!allowed) {
      const reply = await enqueueInboundCmdReply(client, {
        ownerId: claim.ownerId,
        channelKind: claim.channelKind,
        bindingId: claim.bindingId,
        inboundMessageId: claim.id,
        authEnabledAtUtc: auth.enabled_at_utc,
        text: RATE_LIMITED_CMD_TEXT,
      });
      await client.query(
        `UPDATE channel_inbound_messages
            SET status = 'rejected', failure_reason = 'rate_limited', reply_delivery_id = $2,
                payload_ciphertext = NULL, processing_lease_owner = NULL,
                processing_lease_expires_at = NULL, updated_at = clock_timestamp()
          WHERE id = $1`,
        [claim.id, reply.id],
      );
      return;
    }
    await opts.execute(client, auth, prepared.data);
  });
}

const replySimple = (
  deps: ChannelInboundDeps,
  claim: InboundMessageClaim,
  replyText: string,
  chargeLimit: boolean,
) =>
  runInboundCommandTx(deps, claim, {
    chargeLimit,
    execute: async (client, auth) => {
      await markHandled(client, claim, auth, replyText);
    },
  });

const handleNewCommand = (deps: ChannelInboundDeps, claim: InboundMessageClaim) =>
  runInboundCommandTx(deps, claim, {
    chargeLimit: true,
    prepare: async (client, allowed) => {
      const {
        rows: [snap],
      } = await client.query<{ default_bot_id: string | null }>(
        `SELECT default_bot_id FROM channel_inbound_authorizations
          WHERE owner_id = $1 AND channel_kind = $2 AND binding_id = $3
            AND enabled = true AND revoked_at IS NULL`,
        [claim.ownerId, claim.channelKind, claim.bindingId],
      );
      const bot =
        allowed && snap?.default_bot_id
          ? await lockPersonalBot(client, claim.ownerId, snap.default_bot_id)
          : null;
      const newConversationId =
        allowed && bot && !bot.read_only
          ? await insertImConversation(client, { ownerId: claim.ownerId, botId: bot.id })
          : null;
      return {
        data: { bot, newConversationId },
        mode: newConversationId ? 'route_write' : 'share',
      };
    },
    execute: async (client, auth, { bot, newConversationId }) => {
      if (!bot || bot.read_only || auth.default_bot_id !== bot.id || !newConversationId) {
        throw new ImRouteChangedError();
      }
      await updateInboundAuthRouteInTx(client, {
        ownerId: claim.ownerId,
        channelKind: claim.channelKind,
        bindingId: claim.bindingId,
        activeConversationId: newConversationId,
      });
      await markHandled(
        client,
        claim,
        auth,
        `已开启新对话（当前助手：${bot.config.name}）。`,
        newConversationId,
      );
    },
  });

const handleBotCommand = (
  deps: ChannelInboundDeps,
  claim: InboundMessageClaim,
  target: string | null,
) =>
  runInboundCommandTx(deps, claim, {
    chargeLimit: true,
    prepare: async (client, allowed) => {
      const bots: PersonalBot[] = allowed
        ? (
            await client.query<PersonalBot>(
              `SELECT b.id, b.revision, b.config - 'avatar' AS config
                 FROM personal_bots b
                 LEFT JOIN legacy_history_bots h ON (h.owner_id, h.bot_id) = (b.owner_id, b.id)
                WHERE b.owner_id = $1 AND h.bot_id IS NULL ORDER BY b.id ASC`,
              [claim.ownerId],
            )
          ).rows
        : [];
      let resolved: PersonalBot | null = null;
      let errorReply: string | null = null;
      if (allowed && target !== null) {
        const needle = target.trim().toLowerCase();
        const byId = bots.find((b) => b.id.toLowerCase() === needle);
        const byName = byId
          ? []
          : bots.filter((b) => b.config.name.trim().toLowerCase() === needle);
        resolved = byId ?? (byName.length === 1 ? byName[0]! : null);
        if (!resolved) {
          errorReply =
            byName.length > 1
              ? '存在多个同名助手，请使用 /bot <ID> 指定。'
              : '未找到可用的助手，请发送 /bot 查看可选列表。';
        } else {
          const locked = await lockPersonalBot(client, claim.ownerId, resolved.id);
          if (!locked || locked.read_only) {
            resolved = null;
            errorReply = '所选助手不可用，请发送 /bot 查看可选列表。';
          }
        }
      }
      return {
        data: { bots, resolved, errorReply },
        mode: allowed && target !== null && resolved ? 'route_write' : 'share',
      };
    },
    execute: async (client, auth, { bots, resolved, errorReply }) => {
      if (target === null) {
        const lines =
          bots.length === 0
            ? ['当前没有可用的助手。']
            : bots.map(
                (b) =>
                  `- ${b.config.name}${b.id === auth.default_bot_id ? '（当前默认）' : ''} · ${b.id}`,
              );
        await markHandled(
          client,
          claim,
          auth,
          `可用助手：\n${lines.join('\n')}\n发送 /bot <名称或ID> 可切换。`,
        );
        return;
      }
      if (!resolved) {
        await markHandled(client, claim, auth, errorReply ?? '未找到可用的助手。');
        return;
      }
      await updateInboundAuthRouteInTx(client, {
        ownerId: claim.ownerId,
        channelKind: claim.channelKind,
        bindingId: claim.bindingId,
        defaultBotId: resolved.id,
        activeConversationId: null,
      });
      await markHandled(
        client,
        claim,
        auth,
        `已切换默认助手为「${resolved.config.name}」，下一条消息将开启新对话。`,
      );
    },
  });

/** /stop bypasses rate limits and acquires business locks before L2/L3 fencing. */
async function handleStopCommand(
  deps: ChannelInboundDeps,
  claim: InboundMessageClaim,
): Promise<void> {
  const located = await withOwnerRead(deps.pool, claim.ownerId, async (client) => {
    const auth = await readActiveRoute(client, claim);
    if (!auth) return { state: 'revoked' as const };
    if (!auth.active_conversation_id) return { state: 'no_run' as const };
    const {
      rows: [run],
    } = await client.query<{ id: string; is_im: boolean; has_browser: boolean }>(
      `SELECT id,
              (frozen_context->'channelOrigin'->>'authKind' = 'channel_im'
                AND frozen_context->'channelOrigin'->>'channelKind' = $3
                AND frozen_context->'channelOrigin'->>'bindingId' = $4
                AND frozen_context->'channelOrigin'->>'authEnabledAt' = $5) AS is_im,
              (frozen_context ? 'browserUse') AS has_browser
         FROM agent_runs
        WHERE owner_id = $1 AND conversation_id = $2
          AND status IN ('running', 'suspended_approval', 'paused')
        ORDER BY created_at DESC, id DESC LIMIT 1`,
      [
        claim.ownerId,
        auth.active_conversation_id,
        claim.channelKind,
        claim.bindingId,
        auth.enabled_at_utc,
      ],
    );
    if (!run) return { state: 'no_run' as const };
    if (!run.is_im || run.has_browser) return { state: 'out_of_scope' as const };
    return {
      state: 'found' as const,
      conversationId: auth.active_conversation_id,
      runId: run.id,
      authEnabledAtUtc: auth.enabled_at_utc,
    };
  });

  if (located.state === 'revoked') throw new ImAuthRevokedError();
  if (located.state === 'no_run') {
    await replySimple(deps, claim, '当前没有运行中的微信任务。', false);
    return;
  }
  if (located.state === 'out_of_scope') {
    await replySimple(
      deps,
      claim,
      '当前会话存在网页端或受限任务，微信 /stop 仅能停止当前微信会话发起的任务，请前往网页端操作。',
      false,
    );
    return;
  }
  if (!deps.conversationDeps) {
    throw stateConflict('conversation dependencies unavailable for /stop');
  }

  await cancelConversationRun(
    deps.conversationDeps,
    claim.ownerId,
    located.conversationId,
    located.runId,
    claim.id,
    { idempotency_key: claim.id, reason: 'im_stop_command' },
    undefined,
    null,
    null,
    undefined,
    {
      channelKind: 'wechat_ilink',
      bindingId: claim.bindingId,
      authEnabledAt: located.authEnabledAtUtc,
      verifyAndMark: async (client, facts) => {
        const { auth, alreadyHandled } = await lockAndVerifyInboundFence(client, claim, 'share', {
          expectedEnabledAtUtc: located.authEnabledAtUtc,
          allowHandledReplay: true,
        });
        if (alreadyHandled) return 'no_action';
        if (auth.active_conversation_id !== facts.conversationId) {
          await markHandled(client, claim, auth, '当前活动对话已切换，未停止旧任务。');
          return 'no_action';
        }
        const wasActive =
          facts.statusBefore === 'running' ||
          facts.statusBefore === 'suspended_approval' ||
          facts.statusBefore === 'paused';
        await markHandled(
          client,
          claim,
          auth,
          wasActive || facts.duplicate
            ? '已停止当前微信任务（已完成的操作不会撤回）。'
            : '该任务已结束，无需停止。',
          facts.conversationId,
        );
        return wasActive && !facts.duplicate ? 'cancel' : 'no_action';
      },
    },
  );
}

async function handleTextMessage(
  deps: ChannelInboundDeps,
  claim: InboundMessageClaim,
  rawText: string,
): Promise<void> {
  const sanitized = sanitizeInboundText(rawText);
  if (!sanitized.ok) {
    await rejectInboundMessage(deps.pool, claim, `invalid_${sanitized.reason}`, {
      text:
        sanitized.reason === 'too_long'
          ? '消息内容过长，请精简后重试。'
          : '消息内容无效，请发送纯文字内容。',
    });
    return;
  }
  const text = sanitized.text;

  if (isExplicitApprovalPhrase(text)) {
    await replySimple(deps, claim, APPROVAL_GUIDANCE_TEXT, true);
    return;
  }
  if (isAmbiguousApprovalAck(text)) {
    const hasPending = await withOwnerRead(deps.pool, claim.ownerId, async (client) => {
      const {
        rows: [r],
      } = await client.query<{ ok: boolean }>(
        `SELECT (
           EXISTS (SELECT 1 FROM approvals WHERE owner_id = $1 AND state = 'pending' AND expires_at > clock_timestamp())
           OR EXISTS (SELECT 1 FROM document_approvals WHERE owner_id = $1 AND state = 'pending')
           OR EXISTS (SELECT 1 FROM external_action_approvals WHERE owner_id = $1 AND state = 'pending' AND expires_at > clock_timestamp())
         ) AS ok`,
        [claim.ownerId],
      );
      return Boolean(r?.ok);
    });
    if (hasPending) {
      await replySimple(deps, claim, APPROVAL_GUIDANCE_TEXT, true);
      return;
    }
  }

  const charged = await chargeInboundRateLimit(deps.pool, claim, {
    policy: IM_CHAT_RATE_LIMIT_POLICY,
    replyOnLimit: RATE_LIMITED_CHAT_TEXT,
    rateLimitKey: deps.rateLimitKey,
    enabledOverride: deps.rateLimitEnabled,
  });
  if (!charged.ok) return;

  const convDeps = deps.conversationDeps;
  if (!convDeps?.runDriver) {
    throw stateConflict('IM inbound requires server-owned Run driver');
  }

  const candidateNewConversationId = randomUUID();
  for (let attempt = 0; attempt < 2; attempt++) {
    const route = await withOwnerRead(deps.pool, claim.ownerId, async (client) => {
      const auth = await readActiveRoute(client, claim);
      if (!auth) return null;
      let clarificationOfRunId: string | undefined;
      if (auth.active_conversation_id) {
        // Inspect ONLY the single latest Run so a consumed clarification is never re-attached.
        const {
          rows: [latest],
        } = await client.query<{ id: string; eligible: boolean }>(
          `SELECT r.id,
                  (r.status = 'done' AND r.execution = 'harness'
                    AND r.frozen_context->'channelOrigin'->>'authKind' = 'channel_im'
                    AND r.frozen_context->'channelOrigin'->>'channelKind' = $3
                    AND r.frozen_context->'channelOrigin'->>'bindingId' = $4
                    AND r.frozen_context->'channelOrigin'->>'authEnabledAt' = $5
                    AND r.goal_result->>'status' IN ('blocked', 'partial')
                    AND r.goal_result->'clarification' IS NOT NULL
                    AND r.goal_result->'clarification' <> 'null'::jsonb
                    AND r.ended_at > clock_timestamp() - interval '24 hours'
                    AND NOT EXISTS (SELECT 1 FROM feishu_pending_disclosures p WHERE p.run_id = r.id)
                    AND NOT EXISTS (SELECT 1 FROM run_artifacts ra WHERE ra.owner_id = r.owner_id AND ra.conversation_id = r.conversation_id AND ra.run_id = r.id)
                    AND NOT EXISTS (SELECT 1 FROM messages restricted WHERE restricted.owner_id = r.owner_id AND restricted.conversation_id = r.conversation_id AND restricted.source_run_id = r.id)
                  ) AS eligible
             FROM agent_runs r
            WHERE r.owner_id = $1 AND r.conversation_id = $2
            ORDER BY r.created_at DESC, r.id DESC LIMIT 1`,
          [
            claim.ownerId,
            auth.active_conversation_id,
            claim.channelKind,
            claim.bindingId,
            auth.enabled_at_utc,
          ],
        );
        if (latest?.eligible) clarificationOfRunId = latest.id;
      }
      return { ...auth, clarificationOfRunId };
    });
    if (!route) throw new ImAuthRevokedError();

    const conversationId = route.active_conversation_id ?? candidateNewConversationId;
    try {
      await startConversationRun(
        convDeps,
        claim.ownerId,
        claim.id,
        {
          conversation_id: conversationId,
          raw_text: text,
          ...(route.clarificationOfRunId
            ? { clarification_of_run_id: route.clarificationOfRunId }
            : {}),
        },
        claim.id,
        null,
        undefined,
        {
          channelOrigin: {
            authKind: 'channel_im',
            channelKind: 'wechat_ilink',
            bindingId: claim.bindingId,
            authEnabledAt: route.enabled_at_utc,
            inboundMessageId: claim.id,
          },
          channelSource: {
            channelKind: 'wechat_ilink',
            bindingId: claim.bindingId,
            authEnabledAt: route.enabled_at_utc,
            inboundMessageId: claim.id,
            expectedBotId: route.default_bot_id,
            createConversationIfMissing: route.active_conversation_id === null,
            finalize: async (client, facts) => {
              if (facts.branch === 'replay' || facts.branch === 'conflict_recovery') {
                const lockedMsg = await lockClaimedInboundMessage(
                  client,
                  claim.ownerId,
                  claim.id,
                  claim.fencingToken,
                );
                if (!lockedMsg) throw new StaleInboundClaimError();
                if (
                  lockedMsg.status === 'admitted' &&
                  lockedMsg.admitted_run_id &&
                  lockedMsg.admitted_run_id !== facts.runId
                ) {
                  throw stateConflict('inbound message already admitted to another Run');
                }
                const auth = await lockActiveInboundAuthorization(
                  client,
                  claim.ownerId,
                  claim.channelKind,
                  claim.bindingId,
                  'share',
                );
                if (!auth || auth.enabled_at_utc !== route.enabled_at_utc) {
                  throw new ImAuthRevokedError();
                }
              } else {
                const { auth } = await lockAndVerifyInboundFence(
                  client,
                  claim,
                  facts.createdConversation ? 'route_write' : 'share',
                  { expectedEnabledAtUtc: route.enabled_at_utc },
                );
                if (auth.default_bot_id !== facts.botId) throw new ImRouteChangedError();
                if (facts.createdConversation) {
                  const ok = await updateInboundAuthRouteInTx(client, {
                    ownerId: claim.ownerId,
                    channelKind: claim.channelKind,
                    bindingId: claim.bindingId,
                    activeConversationId: facts.conversationId,
                    onlyIfConversationNull: true,
                  });
                  if (!ok) throw new ImRouteChangedError();
                } else if (auth.active_conversation_id !== facts.conversationId) {
                  throw new ImRouteChangedError();
                }
              }
              await markInboundMessageAdmittedInTx(client, {
                ownerId: claim.ownerId,
                inboundMessageId: claim.id,
                runId: facts.runId,
                conversationId: facts.conversationId,
                replyDeliveryId: facts.replyDeliveryId,
              });
            },
          },
        },
      );
      return;
    } catch (error) {
      if (error instanceof ImRouteChangedError && attempt === 0) continue;
      if (error instanceof BackgroundPausedError) {
        await rejectInboundMessage(deps.pool, claim, 'background_paused', {
          text: '账号后台已暂停，暂不执行新任务；如需停止进行中的任务，可发送 /stop。',
          authEnabledAtUtc: route.enabled_at_utc,
        });
        return;
      }
      const mapped =
        error instanceof ApplicationError ? ADMISSION_REJECTIONS[error.errorCode] : undefined;
      if (mapped) {
        await rejectInboundMessage(deps.pool, claim, mapped[0], {
          text: mapped[1],
          authEnabledAtUtc: route.enabled_at_utc,
        });
        return;
      }
      throw error;
    }
  }
  await rejectInboundMessage(deps.pool, claim, 'route_changed');
}

/** Consume at most one earliest unfinished message per binding (DB head-of-line mutex). */
export async function runChannelInboundConsumeTick(
  deps: ChannelInboundDeps,
): Promise<{ expired: number; consumed: number; replied: number }> {
  const workerId = deps.workerId ?? `worker-${randomUUID()}`;
  const expired = await expireStaleInboundMessages(deps.pool);
  const bindings = await listBindingsWithPendingInboundMessages(deps.pool);
  let consumed = 0;

  for (const target of bindings) {
    const claim = await claimNextInboundMessage(
      deps.pool,
      target.owner_id,
      target.binding_id,
      workerId,
    );
    if (!claim) continue;
    consumed++;
    try {
      if (claim.messageKind === 'unsupported') {
        await replySimple(deps, claim, UNSUPPORTED_MESSAGE_TEXT, true);
        continue;
      }
      if (!claim.payloadCiphertext) {
        await rejectInboundMessage(deps.pool, claim, 'missing_payload');
        continue;
      }
      let plaintext: string;
      try {
        plaintext = openInboundPayload(claim.ownerId, claim.id, claim.payloadCiphertext);
      } catch {
        await rejectInboundMessage(deps.pool, claim, 'payload_decrypt_failed');
        continue;
      }
      const command = parseInboundCommand(plaintext);
      if (command) {
        if (command.kind === 'new') await handleNewCommand(deps, claim);
        else if (command.kind === 'bot_list') await handleBotCommand(deps, claim, null);
        else if (command.kind === 'bot_switch') await handleBotCommand(deps, claim, command.target);
        else if (command.kind === 'stop') await handleStopCommand(deps, claim);
        else {
          await replySimple(
            deps,
            claim,
            `暂不支持指令「${command.command}」。可用指令：/new、/bot、/stop`,
            true,
          );
        }
        continue;
      }
      await handleTextMessage(deps, claim, plaintext);
    } catch (error) {
      if (error instanceof StaleInboundClaimError) continue;
      if (error instanceof InboundDeadlineExpiredError) {
        await expireInboundMessageByClaim(deps.pool, claim);
        continue;
      }
      if (error instanceof ImAuthRevokedError) {
        await rejectInboundMessage(deps.pool, claim, 'inbound_auth_revoked');
        continue;
      }
      if (error instanceof ImRouteChangedError) {
        await rejectInboundMessage(deps.pool, claim, 'route_changed');
        continue;
      }
      deps.onError?.('channel-inbound-consume', error);
    }
  }

  return { expired, consumed, replied: await syncAcceptedInboundReplies(deps.pool) };
}

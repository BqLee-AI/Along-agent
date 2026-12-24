import {
  BrowserUsePayloadSchema,
  BrowserUseUrlSchema,
  type BrowserUseAction,
  type LocalBrowserCommandAction,
} from '@along/contracts';
import type { Pool, PoolClient } from 'pg';
import { currentSkillAllows } from './skill-scope.js';
import { permitsNewInvocation } from './run-policy.js';
import {
  type BrowserActionClaim,
  type BrowserRunnerCommand,
  type BrowserRunnerResult,
  callBrowserRunner,
  claimBrowserAction,
  claimBrowserRelease,
  dispatchBrowserRelease,
  insertBrowserArtifact,
  lockToolRunBinding,
  saveBrowserApproval,
} from '../../features/conversations/public.js';
import {
  awaitLocalBrowserCommandResult,
  enqueueLocalBrowserCommand,
  takeEphemeralLocalBrowserScreenshot,
  type LocalBrowserCommandAwaitOutcome,
} from '../../features/local-browser/public.js';
import { isActiveOwner } from '../../features/identity/public.js';
import { ApplicationError, stateConflict } from '../../platform/errors.js';
import { browserRunnerConfigured } from '../../platform/browser-runner-client.js';
import { withRunTransaction } from '../execution/driver/ownership.js';
import type { InvocationInput, ToolContext, ToolOutcome, ToolResult } from './contracts.js';
import { executeReadOnlyInvocation } from './invocations/invocations.js';
import { TOOL_INPUT_SCHEMAS } from './schemas.js';

const toolId = 'browser_use';
const MAX_EPHEMERAL_BROWSER_IMAGE_BYTES = 800 * 1024;
const PNG_BASE64_RE = /^iVBORw0KGgo[A-Za-z0-9+/]+={0,2}$/u;
const JPEG_BASE64_RE = /^\/9j\/[A-Za-z0-9+/]+={0,2}$/u;

type EphemeralBrowserImage = {
  invocationId: string;
  mediaType: 'image/png' | 'image/jpeg';
  data: string;
  redacted: boolean;
  som: boolean;
};

/**
 * Strips raw screenshot bytes from a runner snapshot before PG/snapshot persistence so
 * `tool_invocations.accepted_result` and `snapshot v4` store zero base64 while handing
 * validated bytes to the single-turn multimodal channel in memory.
 */
export function stripBrowserSnapshotImage(
  rawResult: unknown,
  invocationId: string,
): { sanitizedResult: unknown; ephemeralImage: EphemeralBrowserImage | null } {
  if (!rawResult || typeof rawResult !== 'object' || Array.isArray(rawResult)) {
    return { sanitizedResult: rawResult, ephemeralImage: null };
  }
  const obj = rawResult as Record<string, unknown>;
  if (obj.kind !== 'snapshot') return { sanitizedResult: rawResult, ephemeralImage: null };
  const { screenshot, screenshot_media_type, ...rest } = obj;
  if (typeof screenshot !== 'string' || screenshot.length === 0) {
    return { sanitizedResult: rest, ephemeralImage: null };
  }
  const mediaType: 'image/png' | 'image/jpeg' | null =
    screenshot_media_type === 'image/jpeg' && JPEG_BASE64_RE.test(screenshot)
      ? 'image/jpeg'
      : (screenshot_media_type === undefined || screenshot_media_type === 'image/png') &&
          PNG_BASE64_RE.test(screenshot)
        ? 'image/png'
        : null;
  if (!mediaType || Buffer.byteLength(screenshot, 'base64') > MAX_EPHEMERAL_BROWSER_IMAGE_BYTES) {
    return { sanitizedResult: rest, ephemeralImage: null };
  }
  return {
    sanitizedResult: {
      ...rest,
      screenshot_captured: true,
    },
    ephemeralImage: {
      invocationId,
      mediaType,
      data: screenshot,
      redacted: obj.screenshot_redacted === true,
      som: obj.screenshot_som === true,
    },
  };
}

const denied: ToolResult = {
  status: 'denied',
  error: { code: 'TOOL_FORBIDDEN', message: '本轮没有通用浏览器操作权限。' },
};
const unknown = {
  status: 'unknown',
  error: { code: 'TOOL_EFFECT_UNKNOWN', message: '无法核实浏览器动作结果，未重试。' },
} as const;

const LOCAL_SINGLE_TAB_UNSUPPORTED_MESSAGE =
  '当前为本机单标签页受控模式，仅支持在已授权的当前标签页内操作';

class LocalBrowserEffectUnknownError extends Error {
  constructor(reason: string) {
    super(`local browser effect unknown: ${reason}`);
    this.name = 'LocalBrowserEffectUnknownError';
  }
}

export interface LocalBrowserBridge {
  enqueueCommand: typeof enqueueLocalBrowserCommand;
  awaitCommandResult: typeof awaitLocalBrowserCommandResult;
  takeScreenshot: typeof takeEphemeralLocalBrowserScreenshot;
}

const defaultLocalBrowserBridge: LocalBrowserBridge = {
  enqueueCommand: enqueueLocalBrowserCommand,
  awaitCommandResult: awaitLocalBrowserCommandResult,
  takeScreenshot: takeEphemeralLocalBrowserScreenshot,
};

/**
 * Translates a unified Phase 1 `browser_use` action into a single-tab local CDP command.
 * Multi-tab and cloud-only takeover primitives are rejected cleanly so the model stays
 * within the authorized single tab.
 */
export function translateToLocalBrowserAction(
  action: BrowserUseAction,
  browserApproval?: ToolContext['browserApproval'],
): { ok: true; action: LocalBrowserCommandAction } | { ok: false; result: ToolResult } {
  switch (action.type) {
    case 'start':
      return {
        ok: true,
        action: { type: 'observe', mode: 'interactive', screenshot: true },
      };
    case 'release':
      if (browserApproval?.status !== 'approved') {
        return { ok: false, result: denied };
      }
      return {
        ok: true,
        action: {
          type: 'release',
          approval_id: browserApproval.approval_id,
          digest: browserApproval.presentation_hash,
        },
      };
    case 'tabs':
    case 'new_tab':
    case 'switch_tab':
    case 'close_tab':
    case 'wait_for_user':
      return {
        ok: false,
        result: {
          status: 'failed',
          error: {
            code: 'BROWSER_ACTION_UNSUPPORTED',
            message: LOCAL_SINGLE_TAB_UNSUPPORTED_MESSAGE,
          },
        },
      };
    default:
      return { ok: true, action };
  }
}

export type NormalizedLocalBrowserOutcome =
  | { kind: 'result'; result: ToolResult; ephemeralImage: EphemeralBrowserImage | null }
  | { kind: 'unknown'; reason: string };

/**
 * Normalizes a local-browser command await outcome into a strict `BrowserUsePayload` or
 * `browser_approval` result while pulling any redacted screenshot strictly from the
 * in-memory ephemeral slot (zero base64 in PG or `snapshot v4`).
 */
export function normalizeLocalBrowserOutcome(
  awaited: LocalBrowserCommandAwaitOutcome,
  action: BrowserUseAction,
  invocationId: string,
  browserApproval: ToolContext['browserApproval'] | undefined,
  takeScreenshot: typeof takeEphemeralLocalBrowserScreenshot = takeEphemeralLocalBrowserScreenshot,
): NormalizedLocalBrowserOutcome {
  if (awaited.outcome === 'unknown') {
    return { kind: 'unknown', reason: awaited.reason };
  }
  if (awaited.outcome === 'cancelled') {
    return {
      kind: 'result',
      result: {
        status: 'failed',
        error: { code: 'BROWSER_ACTION_FAILED', message: awaited.errorCode },
      },
      ephemeralImage: null,
    };
  }
  if (awaited.outcome === 'failed') {
    if (awaited.errorCode === 'STALE_ELEMENT' || awaited.errorCode === 'ELEMENT_NOT_FOUND') {
      return {
        kind: 'result',
        result: { status: 'ok', result: { kind: toolId, result: { kind: 'stale' } } },
        ephemeralImage: null,
      };
    }
    return {
      kind: 'result',
      result: {
        status: 'failed',
        error: {
          code: 'BROWSER_ACTION_FAILED',
          message: awaited.message ? `${awaited.errorCode}: ${awaited.message}` : awaited.errorCode,
        },
      },
      ephemeralImage: null,
    };
  }

  // Pending high-impact / every-action approval takes precedence (covers both
  // top-level `pending_action` and `batch` stopping on `pending_action`).
  if (awaited.pendingApprovalId && awaited.pendingAction) {
    return {
      kind: 'result',
      result: {
        status: 'ok',
        result: {
          kind: 'browser_approval',
          approval: {
            approval_id: awaited.pendingApprovalId,
            presentation_hash: awaited.pendingAction.digest,
          },
        },
      },
      ephemeralImage: null,
    };
  }

  const rawResult = awaited.result;
  const rawKind = typeof rawResult.kind === 'string' ? rawResult.kind : 'action';

  if (action.type === 'release') {
    if (!browserApproval) {
      return { kind: 'result', result: denied, ephemeralImage: null };
    }
    if (rawKind === 'action' && rawResult.matched !== false) {
      const payload = BrowserUsePayloadSchema.parse({
        kind: toolId,
        result: { kind: 'released', status: 200 },
        released_approval_id: browserApproval.approval_id,
      });
      return { kind: 'result', result: { status: 'ok', result: payload }, ephemeralImage: null };
    }
    if (rawKind === 'origin_changed') {
      return {
        kind: 'result',
        result: {
          status: 'failed',
          error: { code: 'BROWSER_ACTION_FAILED', message: 'origin_changed_before_release' },
        },
        ephemeralImage: null,
      };
    }
    return {
      kind: 'result',
      result: {
        status: 'failed',
        error: { code: 'BROWSER_ACTION_FAILED', message: 'release_not_applied' },
      },
      ephemeralImage: null,
    };
  }

  if (rawKind === 'snapshot') {
    // Strip any accidental raw screenshot fields defensively; real bytes arrive strictly
    // through the read-once-and-burn ephemeral memory slot.
    const rest: Record<string, unknown> = { ...rawResult };
    delete rest.screenshot;
    delete rest.screenshot_media_type;
    const rawUrl = rest.url;
    delete rest.url;
    const sanitized = {
      ...rest,
      kind: 'snapshot' as const,
      url: typeof rawUrl === 'string' ? rawUrl.slice(0, 2048) : '',
    };
    const payload = BrowserUsePayloadSchema.parse({ kind: toolId, result: sanitized });
    let ephemeralImage: EphemeralBrowserImage | null = null;
    if (payload.result.kind === 'snapshot' && payload.result.screenshot_captured === true) {
      const stored = takeScreenshot(invocationId);
      if (stored) {
        ephemeralImage = { invocationId, ...stored };
      }
    }
    return { kind: 'result', result: { status: 'ok', result: payload }, ephemeralImage };
  }

  if (rawKind === 'extract') {
    const { url, ...rest } = rawResult;
    const payload = BrowserUsePayloadSchema.parse({
      kind: toolId,
      result: {
        ...rest,
        kind: 'extract' as const,
        url: typeof url === 'string' ? url.slice(0, 2048) : '',
      },
    });
    return { kind: 'result', result: { status: 'ok', result: payload }, ephemeralImage: null };
  }

  if (rawKind === 'action') {
    const payload = BrowserUsePayloadSchema.parse({
      kind: toolId,
      result: {
        kind: 'action' as const,
        ...(typeof rawResult.matched === 'boolean' ? { matched: rawResult.matched } : {}),
        ...(rawResult.dialog !== undefined ? { dialog: rawResult.dialog } : {}),
      },
    });
    return { kind: 'result', result: { status: 'ok', result: payload }, ephemeralImage: null };
  }

  if (rawKind === 'batch') {
    const rawStopped =
      typeof rawResult.stopped_reason === 'string' ? rawResult.stopped_reason : undefined;
    const mappedStopped =
      rawStopped === 'origin_changed'
        ? 'blocked_origin'
        : rawStopped === 'pending_action'
          ? 'pending'
          : rawStopped;
    const originChanged =
      rawResult.origin_changed &&
      typeof rawResult.origin_changed === 'object' &&
      !Array.isArray(rawResult.origin_changed) &&
      typeof (rawResult.origin_changed as { origin?: unknown }).origin === 'string'
        ? (rawResult.origin_changed as { origin: string }).origin
        : undefined;
    const payload = BrowserUsePayloadSchema.parse({
      kind: toolId,
      result: {
        kind: 'batch' as const,
        completed: rawResult.completed,
        total: rawResult.total,
        ...(mappedStopped ? { stopped_reason: mappedStopped } : {}),
        ...(rawResult.dialog !== undefined ? { dialog: rawResult.dialog } : {}),
      },
      ...(originChanged ? { blocked_origin: originChanged } : {}),
    });
    return { kind: 'result', result: { status: 'ok', result: payload }, ephemeralImage: null };
  }

  if (rawKind === 'origin_changed') {
    const origin = typeof rawResult.origin === 'string' ? rawResult.origin : '';
    const url = typeof rawResult.url === 'string' ? rawResult.url : '';
    const title = typeof rawResult.title === 'string' ? rawResult.title : undefined;
    const payload = BrowserUsePayloadSchema.parse({
      kind: toolId,
      result: {
        kind: 'origin_changed' as const,
        origin,
        url,
        ...(title !== undefined ? { title } : {}),
      },
      ...(origin ? { blocked_origin: origin } : {}),
    });
    return { kind: 'result', result: { status: 'ok', result: payload }, ephemeralImage: null };
  }

  if (rawKind === 'stale') {
    const payload = BrowserUsePayloadSchema.parse({
      kind: toolId,
      result: { kind: 'stale' as const },
    });
    return { kind: 'result', result: { status: 'ok', result: payload }, ephemeralImage: null };
  }

  return {
    kind: 'result',
    result: {
      status: 'failed',
      error: { code: 'BROWSER_ACTION_FAILED', message: `unsupported_local_result:${rawKind}` },
    },
    ephemeralImage: null,
  };
}

async function invokeLocalBrowserUse(
  pool: Pool,
  ctx: ToolContext,
  input: InvocationInput,
  bridge: LocalBrowserBridge,
): Promise<ToolOutcome> {
  const leaseId = ctx.localBrowserLeaseId!;
  const action = TOOL_INPUT_SCHEMAS.browser_use.safeParse(input.args);
  let translated: ReturnType<typeof translateToLocalBrowserAction> | undefined;
  let dispatched = false;
  let effectUnknown = false;
  let capturedImage: EphemeralBrowserImage | null = null;

  // Local single-tab lease runs do NOT depend on `browserRunnerConfigured()`: users can drive
  // their own Chrome/Edge tab even when no cloud browser-runner container is deployed.
  async function authorized(client: PoolClient) {
    return (
      !!ctx.localBrowserLeaseId &&
      !!ctx.ownership &&
      !ctx.ownership.signal.aborted &&
      !ctx.signal?.aborted &&
      ctx.authorizationRevision === 'delegation/1' &&
      ctx.allowlist.length === 1 &&
      ctx.allowlist.includes(toolId) &&
      (await lockToolRunBinding(client, ctx)).canExecute &&
      (await isActiveOwner(client, ctx.ownerId, { lock: 'share' })) &&
      (await permitsNewInvocation(client, ctx, toolId, input.invocationId)) &&
      (await currentSkillAllows(client, ctx, toolId))
    );
  }

  const outcome = await executeReadOnlyInvocation(
    pool,
    ctx,
    input,
    async () => {
      if (!action.success) {
        return {
          status: 'denied',
          error: { code: 'TOOL_INPUT_INVALID', message: '无效的浏览器动作。' },
        };
      }
      if (!translated) return denied;
      if (!translated.ok) return translated.result;

      const stillAuthorized = await withRunTransaction(pool, ctx.ownership, authorized);
      if (!stillAuthorized) return denied;

      let enqueued: Awaited<ReturnType<LocalBrowserBridge['enqueueCommand']>>;
      try {
        enqueued = await bridge.enqueueCommand(pool, {
          ownerId: ctx.ownerId,
          leaseId,
          runId: ctx.runId,
          invocationId: input.invocationId,
          action: translated.action,
        });
      } catch (error) {
        if (error instanceof ApplicationError) {
          return {
            status: 'failed',
            error: { code: 'BROWSER_ACTION_FAILED', message: error.message },
          };
        }
        throw error;
      }
      dispatched = true;

      const signal = AbortSignal.any([
        AbortSignal.timeout(28_000),
        ctx.ownership!.signal,
        ...(ctx.signal ? [ctx.signal] : []),
      ]);
      const awaited = await bridge.awaitCommandResult(pool, {
        ownerId: ctx.ownerId,
        leaseId,
        commandId: enqueued.id,
        timeoutMs: 28_000,
        signal,
      });
      const normalized = normalizeLocalBrowserOutcome(
        awaited,
        action.data,
        input.invocationId,
        ctx.browserApproval,
        bridge.takeScreenshot,
      );
      if (normalized.kind === 'unknown') {
        effectUnknown = true;
        throw new LocalBrowserEffectUnknownError(normalized.reason);
      }
      capturedImage = normalized.ephemeralImage;
      return normalized.result;
    },
    async (client) => {
      // Never accept `failed` when an already-claimed local command timed out or aborted.
      if (effectUnknown) throw new LocalBrowserEffectUnknownError('effect_unknown');
      if (!(await authorized(client))) return denied;
      // Local browser approvals already live durably on `local_browser_commands`; no cloud
      // `saveBrowserApproval` write is needed.
    },
    authorized,
    async (client) => {
      if (!action.success || !(await authorized(client))) return;
      translated = translateToLocalBrowserAction(action.data, ctx.browserApproval);
    },
  ).catch((error: unknown) => {
    if (effectUnknown || error instanceof LocalBrowserEffectUnknownError || dispatched) {
      return { ...unknown, invocationId: input.invocationId, replayed: false };
    }
    throw error;
  });

  if (effectUnknown && outcome.status !== 'unknown') {
    return { ...unknown, invocationId: input.invocationId, replayed: false };
  }

  if (
    capturedImage &&
    outcome.status === 'ok' &&
    !outcome.replayed &&
    outcome.result.kind === toolId &&
    outcome.result.result.kind === 'snapshot' &&
    outcome.result.result.screenshot_captured === true
  ) {
    ctx.onEphemeralBrowserImage?.(capturedImage);
  }
  return outcome;
}

export async function invokeBrowserUse(
  pool: Pool,
  ctx: ToolContext,
  input: InvocationInput,
  localBridge: LocalBrowserBridge = defaultLocalBrowserBridge,
): Promise<ToolOutcome> {
  if (ctx.localBrowserLeaseId) {
    return invokeLocalBrowserUse(pool, ctx, input, localBridge);
  }
  const action = TOOL_INPUT_SCHEMAS.browser_use.safeParse(input.args);
  const binding = { ...ctx, invocationId: input.invocationId };
  let reply: Exclude<BrowserRunnerResult, { error: string }> | undefined;
  let command: BrowserRunnerCommand | undefined;
  let permit: BrowserActionClaim | undefined;
  let capturedImage: EphemeralBrowserImage | null = null;
  async function authorized(client: PoolClient) {
    return (
      browserRunnerConfigured() &&
      !!ctx.ownership &&
      !ctx.ownership.signal.aborted &&
      !ctx.signal?.aborted &&
      ctx.authorizationRevision === 'delegation/1' &&
      ctx.allowlist.length === 1 &&
      ctx.allowlist.includes(toolId) &&
      (await lockToolRunBinding(client, ctx)).canExecute &&
      (await isActiveOwner(client, ctx.ownerId, { lock: 'share' })) &&
      (await permitsNewInvocation(client, ctx, toolId, input.invocationId)) &&
      (await currentSkillAllows(client, ctx, toolId))
    );
  }
  const outcome = await executeReadOnlyInvocation(
    pool,
    ctx,
    input,
    async () => {
      if (!action.success)
        return {
          status: 'denied',
          error: { code: 'TOOL_INPUT_INVALID', message: '无效的浏览器动作。' },
        };
      if (permit === 'busy')
        return {
          status: 'failed',
          error: { code: 'BROWSER_ACTION_FAILED', message: 'browser_owner_busy' },
        };
      if (!command || permit !== 'claimed') return denied;
      const signal = AbortSignal.any([
        AbortSignal.timeout(action.data.type === 'wait_for_user' ? 300_000 : 28_000),
        ctx.ownership!.signal,
        ...(ctx.signal ? [ctx.signal] : []),
      ]);
      // Start the socket request under the final live authority check. Wait for the
      // page without holding PG locks; cancellation can invalidate in-flight work.
      const dispatch = await withRunTransaction(pool, ctx.ownership, async (client) => {
        if (!(await authorized(client)) || signal.aborted) return null;
        if (command?.op === 'release') return dispatchBrowserRelease(client, ctx, command, signal);
        return { response: callBrowserRunner(ctx, command!, signal) };
      });
      if (!dispatch) return denied;
      const observed = await dispatch.response;
      if ('error' in observed) {
        if (command.op === 'act' && observed.error === 'private_view_active')
          return { status: 'ok', result: { kind: toolId, result: { kind: 'private_document' } } };
        if (command.op === 'act' && observed.error === 'human_control_active') {
          // The owner took control between model steps. The rejected action
          // did not run. Wait outside PG locks and require a fresh observation;
          // never replay the old click after the private document changes.
          const waiting = await withRunTransaction(pool, ctx.ownership, async (client) => {
            if (!(await authorized(client))) return null;
            const waitSignal = AbortSignal.any([
              AbortSignal.timeout(300_000),
              ctx.ownership!.signal,
              ...(ctx.signal ? [ctx.signal] : []),
            ]);
            return {
              response: callBrowserRunner(
                ctx,
                { op: 'act', action: { type: 'wait_for_user' } },
                waitSignal,
              ),
            };
          });
          if (!waiting) return denied;
          const returned = await waiting.response;
          if (!('error' in returned) && returned.state === 'model')
            return { status: 'ok', result: { kind: toolId, result: { kind: 'stale' } } };
          return {
            status: 'failed',
            error: { code: 'BROWSER_ACTION_FAILED', message: 'private handback unavailable' },
          };
        }
        if (observed.error === 'stale_element' || observed.error === 'tab_not_found')
          return { status: 'ok', result: { kind: toolId, result: { kind: 'stale' } } };
        if (action.data.type === 'release')
          throw stateConflict('browser release outcome unavailable');
        return {
          status: 'failed',
          error: { code: 'BROWSER_ACTION_FAILED', message: observed.error },
        };
      }
      if (observed.state !== 'model') return denied;
      reply = observed;
      if (reply.pending)
        return {
          status: 'ok',
          result: {
            kind: 'browser_approval',
            approval: {
              approval_id: reply.pending.requestId,
              presentation_hash: reply.pending.digest,
            },
          },
        };
      const { sanitizedResult, ephemeralImage } = stripBrowserSnapshotImage(
        reply.result ?? { kind: 'action' },
        input.invocationId,
      );
      capturedImage = ephemeralImage;
      const result = BrowserUsePayloadSchema.parse({
        kind: toolId,
        result: sanitizedResult,
        ...(reply.blockedOrigin ? { blocked_origin: reply.blockedOrigin } : {}),
      });
      if (action.data.type === 'release') {
        if (result.result.kind !== 'released' || !ctx.browserApproval)
          throw stateConflict('original browser release has no bound receipt');
        result.released_approval_id = ctx.browserApproval.approval_id;
      }
      return { status: 'ok', result };
    },
    async (client, observed) => {
      if (!(await authorized(client))) return denied;
      if (observed.status !== 'ok') return;
      if (observed.result.kind === 'browser_approval') {
        if (!reply?.pending) throw stateConflict('held browser request missing');
        await saveBrowserApproval(client, binding, reply.pending);
      } else if (observed.result.kind === toolId && reply?.artifact) {
        const file = await insertBrowserArtifact(pool, client, binding, reply.artifact);
        return {
          status: 'ok',
          result: BrowserUsePayloadSchema.parse({ ...observed.result, file }),
        };
      }
    },
    authorized,
    async (client) => {
      if (!action.success || !(await authorized(client))) return;
      const { data } = action;
      if (data.type === 'start') {
        const source = await client.query<{ url: unknown }>(
          `SELECT frozen_context->'browserUse'->>'url' AS url FROM agent_runs
            WHERE id=$1 AND owner_id=$2 AND conversation_id=$3 AND input_message_id IS NOT NULL`,
          [ctx.runId, ctx.ownerId, ctx.conversationId],
        );
        const url = BrowserUseUrlSchema.safeParse(source.rows[0]?.url);
        if (!url.success) return;
        command = { op: 'start', url: url.data };
      } else if (data.type === 'release') {
        if (ctx.browserApproval?.status !== 'approved') return;
        const release = await claimBrowserRelease(client, binding, ctx.browserApproval.approval_id);
        if (!release) return;
        command = { op: 'release', ...release };
      } else {
        command = { op: 'act', action: data };
      }
      permit = await claimBrowserAction(client, binding, data.type === 'start');
      if (permit === 'unknown') return 'unknown';
    },
  ).catch((error: unknown) => {
    // Acceptance or COMMIT may fail after an upstream effect. Its durable
    // permit prevents another dispatch even if no receipt was accepted.
    if (permit !== 'claimed') throw error;
    return { ...unknown, invocationId: input.invocationId, replayed: false };
  });
  if (
    capturedImage &&
    outcome.status === 'ok' &&
    !outcome.replayed &&
    outcome.result.kind === toolId &&
    outcome.result.result.kind === 'snapshot' &&
    outcome.result.result.screenshot_captured === true
  ) {
    ctx.onEphemeralBrowserImage?.(capturedImage);
  }
  return outcome;
}

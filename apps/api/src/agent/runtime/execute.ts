import { httpStatusForError } from '@along/contracts';
import { DELEGATION_THREAD_PROTOCOL_VERSION } from '@along/stream-protocol';
import { withOwnerRead, withOwnerTransaction } from '../../db/transaction.js';
import {
  appendEvent,
  callBrowserRunner,
  listRunEvents,
  lockRun,
  PrivateDisclosureUnavailable,
  requirePool,
} from '../../features/conversations/public.js';
import { endDesktopRunSession } from '../../features/desktop/public.js';
import { ApplicationError } from '../../platform/errors.js';
import { executeRuntimeLoop, isDirectAnswerEligible } from './runtime-loop.js';
import { RuntimeState } from './runtime-state.js';
import { captureRuntimeReply } from './runtime-model.js';
import { commitTerminal } from '../execution/result/commit.js';
import { createHarnessSession } from './session.js';
import type { ViewerAuthKind } from '../../features/identity/public.js';
import type { ConversationDeps, EventWriter, RunContext } from '../execution/contracts.js';
import { unavailable } from './context.js';
import { activeExecutions, withRunTransaction } from '../execution/driver/ownership.js';

export async function executeAttempt(
  deps: ConversationDeps,
  context: RunContext,
  write: EventWriter,
  {
    signal,
    interruption,
    onDisconnect,
    viewerSessionId,
    viewerAuthKind,
  }: {
    signal?: AbortSignal;
    interruption?: AbortSignal;
    onDisconnect?: () => Promise<unknown>;
    viewerSessionId?: string | null;
    viewerAuthKind?: ViewerAuthKind;
  } = {},
): Promise<void> {
  const pool = requirePool(deps);
  if (!deps.harness) throw unavailable();
  const controller = new AbortController();
  const ownershipLost = () => controller.abort();
  context.ownership?.signal.addEventListener('abort', ownershipLost, { once: true });
  interruption?.addEventListener('abort', ownershipLost, { once: true });
  if (context.ownership?.signal.aborted || interruption?.aborted) controller.abort();
  activeExecutions.set(context.runId, controller);
  let cancellation: Promise<unknown> | undefined;
  let cancellationFailure: { error: unknown } | undefined;
  let cancellationProjected = false;
  let closeSession: (() => Promise<void>) | undefined;
  let closeBrowser = false;
  let running: Promise<void> | undefined;
  const disconnected = () => {
    cancellation ??= onDisconnect?.().catch((error: unknown) => {
      cancellationFailure = { error };
    });
  };
  async function beforeOperation() {
    await cancellation;
    if (cancellationFailure) throw cancellationFailure.error;
    controller.signal.throwIfAborted();
  }
  signal?.addEventListener('abort', disconnected, { once: true });
  try {
    if (signal?.aborted) {
      disconnected();
      await cancellation;
      return;
    }
    const sessionWrite: EventWriter = async (event, authority) => {
      if (
        event.type === 'thread.completed' ||
        event.type === 'thread.failed' ||
        event.type === 'thread.cancelled'
      )
        closeBrowser = true;
      const open = await write(event, authority);
      if (open && event.type === 'thread.cancelled') cancellationProjected = true;
      if (!open) {
        disconnected();
        // The private publication transaction must release the Run before cancellation can lock it.
        if (authority !== 'held') await cancellation;
      }
      return open;
    };
    if (write.ready) sessionWrite.ready = write.ready;
    const session = await createHarnessSession(
      deps,
      context,
      sessionWrite,
      controller.signal,
      context.ownership ? 'subscription' : 'inline',
      beforeOperation,
      viewerSessionId,
      viewerAuthKind,
    );
    closeSession = session.close;
    if (session.start.snapshot === null) {
      const event = await withRunTransaction(pool, context.ownership, async (client) => {
        await lockRun(client, context);
        return appendEvent(client, context, 'thread.started', {
          conversation_id: context.conversationId,
          run_id: context.runId,
          stream_protocol_version: DELEGATION_THREAD_PROTOCOL_VERSION,
          ruleset_id: context.timeContext.ruleset_id,
          tzdb_version: context.timeContext.tzdb_version,
        });
      });
      if (!(await write(event))) {
        disconnected();
        await cancellation;
        return;
      }
    }
    const run = (async () => {
      const start = await captureRuntimeReply<typeof session.start>(session.guardStart);
      await beforeOperation();
      if (deps.runHarness) await deps.runHarness({ start, signal: controller.signal });
      else {
        const directAnswerEligible = isDirectAnswerEligible(start, {
          browserDownloadBlock: Boolean(context.browserDownloadBlock),
          followup: Boolean(context.followup),
        });
        await executeRuntimeLoop(
          new RuntimeState(start, { directAnswerEligible }),
          start,
          session.operations,
          { directAnswerEligible, toolPolicyContext: context },
        );
      }
    })();
    if (context.ownership) {
      running = run;
      const { promise: stopped, resolve } = Promise.withResolvers<void>();
      const detach = () => resolve();
      if (controller.signal.aborted) detach();
      else controller.signal.addEventListener('abort', detach, { once: true });
      try {
        await Promise.race([run, stopped]);
      } finally {
        controller.signal.removeEventListener('abort', detach);
      }
    } else await run;
    // Account for external revocation while ownership is held, even if the
    // runtime stopped without throwing. A committed cancellation still wins.
    if (interruption?.aborted) throw new Error('server-owned execution interrupted');
  } catch (error) {
    console.error('[run-execute] attempt caught error', {
      runId: context.runId,
      name: error instanceof Error ? error.name : typeof error,
      code: error instanceof ApplicationError ? error.errorCode : undefined,
      message: error instanceof Error ? error.message.slice(0, 240) : String(error),
    });
    closeBrowser = true;
    await cancellation;
    try {
      const failed = await withRunTransaction(pool, context.ownership, async (client) => {
        // Revocation rejects execution, but may not prevent recording its failure.
        await lockRun(client, context, true, false);
        const code = error instanceof ApplicationError ? error.errorCode : 'INTERNAL_ERROR';
        return commitTerminal(client, context, 'failed', {
          conversation_id: context.conversationId,
          run_id: context.runId,
          error: {
            code,
            message: error instanceof ApplicationError ? error.message : '原生执行失败。',
            http_status: error instanceof ApplicationError ? httpStatusForError(error.code) : 500,
          },
        });
      });
      // Don't advance this stream past a private event whose verification can be retried.
      if (!(error instanceof PrivateDisclosureUnavailable)) {
        // Durable accounting does not authorize disclosure to the old connection.
        // Reuse the ordinary owner/Run read gate after the terminal commit.
        await withOwnerTransaction(pool, context.ownerId, (client) =>
          lockRun(client, context, false),
        );
        await write(failed);
      }
    } catch {
      // Stale/terminal authority wins; revoked readers receive no failure content.
    }
  } finally {
    try {
      // Approval suspension is not terminal: the replacement attempt must see
      // the same context and held request. Losing ownership is not suspension.
      if (context.allowlist.includes('browser_use') && (closeBrowser || controller.signal.aborted))
        await callBrowserRunner(context, { op: 'close' }, AbortSignal.timeout(2_000)).catch(
          () => undefined,
        );
      if (context.allowlist.includes('desktop_use') && (closeBrowser || controller.signal.aborted))
        await endDesktopRunSession(pool, {
          ownerId: context.ownerId,
          runId: context.runId,
          reason: controller.signal.aborted ? 'cancelled' : 'completed',
          hub: deps.desktopHub,
        }).catch(() => undefined);
      await closeSession?.();
      signal?.removeEventListener('abort', disconnected);
      context.ownership?.signal.removeEventListener('abort', ownershipLost);
      interruption?.removeEventListener('abort', ownershipLost);
      if (activeExecutions.get(context.runId) === controller)
        activeExecutions.delete(context.runId);
      // Project the committed stop before waiting for already-dispatched effects.
      if (controller.signal.aborted && !signal?.aborted && !cancellationProjected) {
        const events = await withOwnerRead(pool, context.ownerId, (client) =>
          listRunEvents(client, context.ownerId, context.runId),
        );
        const cancelled = events.find((event) => event.type === 'thread.cancelled');
        if (cancelled) await write(cancelled);
      }
    } finally {
      // Keep the execution slot and control pool alive through late accounting.
      if (running) await Promise.allSettled([running]);
    }
  }
}

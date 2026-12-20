import type { ThreadEvent } from '@along/stream-protocol';
import { getSignalHub, type SignalHub } from '../../db/signal-hub.js';
import { withOwnerRead, withOwnerTransaction } from '../../db/transaction.js';
import { unauthorized } from '../../platform/errors.js';
import { lockViewerAccess, type Actor } from '../identity/public.js';
import type { ConversationDeps, StartResult } from '../../agent/execution/contracts.js';
import { getRunView, executeRun } from '../../agent/run/public.js';
import { listConversationEvents } from './run/checkpoints.js';
import { writeAuthorizedBatch } from './run/stream-authorization.js';
import { getConversation } from './run/messages.js';

const MAX_DELIVERY_BATCH_EVENTS = 16;
const MAX_DELIVERY_BATCH_BYTES = 64 * 1024;
const CONNECTED_FALLBACK_POLL_MS = 30_000;
const DISCONNECTED_FALLBACK_POLL_MS = 2_000;

export type RunEventSink = {
  signal: AbortSignal;
  write: (event: ThreadEvent) => boolean;
  /**
   * Synchronously enqueue a bounded SSE chunk for multiple events under one
   * `highWaterMark: 0` pull demand. Never attempts multiple writes per demand.
   */
  writeBatch?: (events: readonly ThreadEvent[]) => boolean;
  ready: () => Promise<boolean>;
};

export interface SubscribeRunOptions {
  signalHub?: SignalHub;
  disconnectedFallbackMs?: number;
}

function encodeEventsChunk(encoder: TextEncoder, events: readonly ThreadEvent[]): Uint8Array {
  let frame = '';
  for (const event of events) frame += `data: ${JSON.stringify(event)}\n\n`;
  return encoder.encode(frame);
}

function isStandaloneBoundaryEvent(type: ThreadEvent['type']): boolean {
  return (
    type === 'thread.started' ||
    type === 'thread.completed' ||
    type === 'thread.failed' ||
    type === 'thread.cancelled'
  );
}

function sliceDeliveryBatches(events: readonly ThreadEvent[]): ThreadEvent[][] {
  const batches: ThreadEvent[][] = [];
  let current: ThreadEvent[] = [];
  let currentBytes = 0;
  for (const event of events) {
    if (isStandaloneBoundaryEvent(event.type)) {
      if (current.length > 0) {
        batches.push(current);
        current = [];
        currentBytes = 0;
      }
      batches.push([event]);
      continue;
    }
    const size = Buffer.byteLength(JSON.stringify(event), 'utf8') + 8;
    if (
      current.length > 0 &&
      (current.length >= MAX_DELIVERY_BATCH_EVENTS ||
        currentBytes + size > MAX_DELIVERY_BATCH_BYTES ||
        current[0]!.payload.run_id !== event.payload.run_id)
    ) {
      batches.push(current);
      current = [];
      currentBytes = 0;
    }
    current.push(event);
    currentBytes += size;
  }
  if (current.length > 0) batches.push(current);
  return batches;
}

function eventStreamResponse(
  requestId: string,
  conversationId: string,
  runId: string,
  produce: (sink: RunEventSink) => Promise<void>,
  extraHeaders?: Record<string, string>,
): Response {
  const abort = new AbortController();
  const encoder = new TextEncoder();
  let wake: (() => void) | undefined;
  let demand = false;
  let closed = false;
  const source = {
    start(controller: ReadableStreamDefaultController<Uint8Array>) {
      const sink: RunEventSink = {
        signal: abort.signal,
        write(event) {
          // A pull grants one handoff; never buffer a disclosure for a future read.
          if (closed || !demand) return false;
          demand = false;
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
          return true;
        },
        writeBatch(events) {
          if (events.length === 0) return !closed;
          // Consume this single pull demand with one bounded encoded SSE block.
          if (closed || !demand) return false;
          demand = false;
          controller.enqueue(encodeEventsChunk(encoder, events));
          return true;
        },
        async ready() {
          if (closed || demand) return !closed;
          const { promise, resolve } = Promise.withResolvers<void>();
          wake = resolve;
          await promise;
          return !closed;
        },
      };
      void produce(sink)
        .catch(() => {})
        .finally(() => {
          if (!closed) {
            closed = true;
            controller.close();
          }
          wake?.();
          wake = undefined;
        });
    },
    pull() {
      demand = true;
      wake?.();
      wake = undefined;
    },
    cancel() {
      closed = true;
      abort.abort();
      wake?.();
      wake = undefined;
    },
  };
  const body = new ReadableStream(source, { highWaterMark: 0 });
  return new Response(body, {
    status: 200,
    headers: {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-request-id': requestId,
      'x-conversation-id': conversationId,
      'x-run-id': runId,
      ...extraHeaders,
    },
  });
}

// A socket can pause a subscriber, but never while an authorization transaction is held.
export async function subscribeRun(
  deps: ConversationDeps,
  actor: Actor,
  conversationId: string,
  runId: string,
  requestId: string,
  afterSeq: number | null,
  extraHeaders?: Record<string, string>,
  options?: SubscribeRunOptions,
): Promise<Response> {
  if (!deps.pool) throw new Error('database unavailable');
  await getRunView(
    deps,
    actor.ownerId,
    conversationId,
    runId,
    false,
    actor.sessionId,
    actor.extensionTokenId,
    actor.authKind,
  );
  return eventStreamResponse(
    requestId,
    conversationId,
    runId,
    (sink) => produceRunEvents(deps, actor, conversationId, runId, afterSeq, sink, options),
    extraHeaders,
  );
}

export async function produceRunEvents(
  deps: ConversationDeps,
  actor: Actor,
  conversationId: string,
  runId: string,
  afterSeq: number | null,
  sink: RunEventSink,
  options?: SubscribeRunOptions,
): Promise<void> {
  if (!deps.pool) throw new Error('database unavailable');
  const pool = deps.pool;
  const hub = options?.signalHub ?? getSignalHub(pool);
  const disconnectedFallbackMs = options?.disconnectedFallbackMs ?? DISCONNECTED_FALLBACK_POLL_MS;
  const conversation = await withOwnerRead(pool, actor.ownerId, (client) =>
    getConversation(client, conversationId),
  );
  const readOnly = conversation?.owner_id === actor.ownerId && conversation.read_only;

  // Register wakeup & revocation handles BEFORE the first DB read so commits racing
  // with the initial catch-up are coalesced into the handle's dirty flag instead of lost.
  const runSub = hub.subscribeRun(runId);

  let needsAuthRecheck = false;
  // Track the single in-flight `sink.ready()` call with ONE completion callback so
  // repeated reconnects or disconnected fallback ticks never stack `.then()` handlers.
  let readyState: 'idle' | 'pending' | 'ready' | 'closed' = 'idle';
  let readyWaiter: (() => void) | null = null;
  const wakeReadyWaiter = () => {
    const fn = readyWaiter;
    readyWaiter = null;
    fn?.();
  };

  const unsubRevoke = hub.subscribeViewerRevocation(
    {
      ownerId: actor.ownerId,
      sessionId: actor.sessionId,
      extensionTokenId: actor.extensionTokenId,
    },
    () => {
      needsAuthRecheck = true;
      runSub.wake();
      wakeReadyWaiter();
    },
  );

  const handoffBatch = async (batch: readonly ThreadEvent[]): Promise<boolean> => {
    if (sink.writeBatch) return sink.writeBatch(batch);
    for (const item of batch) {
      if (!sink.write(item)) return false;
    }
    return true;
  };

  async function assertViewerStillAuthorized(): Promise<void> {
    await withOwnerTransaction(pool, actor.ownerId, async (client) => {
      if (
        !(await lockViewerAccess(
          client,
          actor.ownerId,
          actor.sessionId,
          actor.extensionTokenId,
          actor.authKind,
        ))
      )
        throw unauthorized();
    });
  }

  function ensureReadyStarted(): void {
    if (readyState !== 'idle') return;
    readyState = 'pending';
    void sink.ready().then(
      (open) => {
        readyState = open ? 'ready' : 'closed';
        wakeReadyWaiter();
      },
      () => {
        readyState = 'closed';
        wakeReadyWaiter();
      },
    );
  }

  // Wait for client pull demand while reacting immediately to revocation signals,
  // LISTEN drops/reconnects, and bounded disconnected fallback auth rechecks without
  // holding any database locks across waits.
  async function waitUntilReadyOrRevoked(): Promise<boolean> {
    while (!sink.signal.aborted) {
      if (needsAuthRecheck) {
        needsAuthRecheck = false;
        await assertViewerStillAuthorized();
      }
      ensureReadyStarted();
      if (readyState === 'ready') {
        readyState = 'idle';
        if (needsAuthRecheck) {
          needsAuthRecheck = false;
          await assertViewerStillAuthorized();
        }
        return true;
      }
      if (readyState === 'closed') return false;

      const timeoutMs = hub.isConnected() ? CONNECTED_FALLBACK_POLL_MS : disconnectedFallbackMs;
      await new Promise<void>((resolve) => {
        const finish = () => {
          if (readyWaiter === finish) readyWaiter = null;
          clearTimeout(timer);
          sink.signal.removeEventListener('abort', finish);
          resolve();
        };
        const timer = setTimeout(() => {
          // Periodic auth check when LISTEN is disconnected (2s) or connected expiry sweep (30s).
          needsAuthRecheck = true;
          finish();
        }, timeoutMs);
        timer.unref?.();
        readyWaiter = finish;
        sink.signal.addEventListener('abort', finish, { once: true });
        if (readyState !== 'pending' || needsAuthRecheck || sink.signal.aborted) {
          finish();
        }
      });
    }
    return false;
  }

  try {
    let finalDrain = false;
    while (!sink.signal.aborted) {
      const events = await withOwnerRead(pool, actor.ownerId, (client) =>
        listConversationEvents(client, {
          ownerId: actor.ownerId,
          conversationId,
          runId,
          limit: 200,
          afterSeq,
          includePendingDisclosures: !readOnly && actor.sessionId !== null,
        }),
      );

      const batches = sink.writeBatch ? sliceDeliveryBatches(events) : events.map((e) => [e]);
      for (const batch of batches) {
        if (!(await waitUntilReadyOrRevoked())) return;
        const delivered = await writeAuthorizedBatch(
          pool,
          actor.ownerId,
          handoffBatch,
          batch,
          actor.sessionId,
          actor.extensionTokenId,
          actor.authKind,
        );
        if (!delivered) return;
        afterSeq = batch[batch.length - 1]!.seq;
      }

      if (events.length === 200) continue;
      if (readOnly || finalDrain) return;

      const view = await getRunView(
        deps,
        actor.ownerId,
        conversationId,
        runId,
        false,
        actor.sessionId,
        actor.extensionTokenId,
        actor.authKind,
      );
      if (view.status !== 'running') {
        finalDrain = true;
        continue;
      }

      if (needsAuthRecheck || !hub.isConnected()) {
        needsAuthRecheck = false;
        await assertViewerStillAuthorized();
      }

      const fallbackMs = hub.isConnected() ? CONNECTED_FALLBACK_POLL_MS : disconnectedFallbackMs;
      const waitOutcome = await runSub.wait(sink.signal, fallbackMs);
      if (sink.signal.aborted) return;
      if (needsAuthRecheck || waitOutcome === 'timeout') {
        // Verify revocation signals, reconnect reconciliation, or natural session expiry (`expires_at`).
        needsAuthRecheck = false;
        await assertViewerStillAuthorized();
      }
    }
  } finally {
    unsubRevoke();
    runSub.close();
  }
}

export async function streamRun(
  deps: ConversationDeps,
  started: StartResult,
  actor: Actor,
  requestId: string,
  extraHeaders?: Record<string, string>,
  options?: SubscribeRunOptions,
): Promise<Response> {
  if ('serverOwned' in started && started.serverOwned === true) {
    const afterSeq =
      'afterSeq' in started && typeof started.afterSeq === 'number' ? started.afterSeq : null;
    return subscribeRun(
      deps,
      actor,
      started.conversationId,
      started.runId,
      requestId,
      afterSeq,
      extraHeaders,
      options,
    );
  }
  return eventStreamResponse(
    requestId,
    started.conversationId,
    started.runId,
    async (sink) => {
      if (started.replay) {
        if (!deps.pool) throw new Error('database unavailable');
        const batches = sink.writeBatch
          ? sliceDeliveryBatches(started.replay)
          : started.replay.map((e) => [e]);
        const handoffBatch = async (batch: readonly ThreadEvent[]): Promise<boolean> => {
          if (sink.writeBatch) return sink.writeBatch(batch);
          for (const item of batch) {
            if (!sink.write(item)) return false;
          }
          return true;
        };
        for (const batch of batches) {
          // Wait outside the transaction; authorize again at each handoff.
          if (!(await sink.ready())) return;
          const delivered = await writeAuthorizedBatch(
            deps.pool,
            actor.ownerId,
            handoffBatch,
            batch,
            actor.sessionId,
            actor.extensionTokenId,
            actor.authKind,
          );
          if (!delivered) return;
        }
        return;
      }
      if (!started.context) throw new Error('run context missing');
      const write = Object.assign(async (event: ThreadEvent) => sink.write(event), {
        ready: sink.ready,
      });
      await executeRun(
        deps,
        started.context,
        write,
        sink.signal,
        actor.sessionId,
        actor.extensionTokenId,
        actor.authKind,
      );
    },
    extraHeaders,
  );
}

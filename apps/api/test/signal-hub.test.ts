import { describe, expect, test } from 'bun:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { Notification, Pool, PoolClient } from 'pg';
import { SIGNAL_CHANNEL, SignalHub, type ListenClient } from '../src/db/signal-hub.js';
import {
  commitTransaction,
  discardAfterCommit,
  flushAfterCommit,
  onAfterCommit,
} from '../src/db/transaction.js';

function fakePool(): Pool {
  return {
    options: { host: '127.0.0.1', port: 1 },
  } as unknown as Pool;
}

describe('SignalHub and transaction after-commit hooks', () => {
  test('coalesces wakeup signals arriving before wait() so read-DB -> wait handoff never loses events', async () => {
    const hub = new SignalHub(fakePool(), { isolateLocalBus: true });
    const sub = hub.subscribeRun('run-1');
    const controller = new AbortController();
    try {
      // Signal arrives while subscriber is still catching up from PostgreSQL.
      hub.dispatch({ k: 'run', id: 'run-1' });
      hub.dispatch({ k: 'run', id: 'run-1' });

      const outcome = await sub.wait(controller.signal, 5_000);
      expect(outcome).toBe('woken');

      // After consuming the coalesced dirty flag, subsequent wait blocks until timeout or next signal.
      const nextOutcome = await sub.wait(controller.signal, 25);
      expect(nextOutcome).toBe('timeout');
    } finally {
      sub.close();
      expect(hub.activeListenerCount).toBe(0);
      await hub.close();
    }
  });

  test('routes revocation signals precisely and preserves keepSessionId on bulk session revocation', async () => {
    const hub = new SignalHub(fakePool(), { isolateLocalBus: true });
    let keptHits = 0;
    let otherWebHits = 0;
    let otherOwnerHits = 0;

    const u1 = hub.subscribeViewerRevocation(
      { ownerId: 'owner-a', sessionId: 'sess-keep' },
      () => keptHits++,
    );
    const u2 = hub.subscribeViewerRevocation(
      { ownerId: 'owner-a', sessionId: 'sess-other' },
      () => otherWebHits++,
    );
    const u3 = hub.subscribeViewerRevocation(
      { ownerId: 'owner-b', sessionId: 'sess-b' },
      () => otherOwnerHits++,
    );

    try {
      // Revoking other sessions while keeping sess-keep must spare sess-keep and owner-b.
      hub.dispatch({ k: 'revoke', owner: 'owner-a', keepSession: 'sess-keep' });
      expect(keptHits).toBe(0);
      expect(otherWebHits).toBe(1);
      expect(otherOwnerHits).toBe(0);

      // Single session revocation hits only that session.
      hub.dispatch({ k: 'revoke', owner: 'owner-a', session: 'sess-other' });
      expect(keptHits).toBe(0);
      expect(otherWebHits).toBe(2);
      expect(otherOwnerHits).toBe(0);

      // Account-wide deactivation hits every viewer of owner-a, never owner-b.
      hub.dispatch({ k: 'revoke', owner: 'owner-a' });
      expect(keptHits).toBe(1);
      expect(otherWebHits).toBe(3);
      expect(otherOwnerHits).toBe(0);
    } finally {
      u1();
      u2();
      u3();
      expect(hub.activeListenerCount).toBe(0);
      await hub.close();
    }
  });

  test('normalizes UUID casing across subscribe and dispatch and wakes parked subscribers on disconnect', async () => {
    const hub = new SignalHub(fakePool(), { isolateLocalBus: true });
    const runSub = hub.subscribeRun('AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE');
    let revoked = 0;
    const unsubRevoke = hub.subscribeViewerRevocation(
      {
        ownerId: '11111111-2222-3333-4444-555555555555',
        sessionId: 'AAAAAAAA-1111-2222-3333-444444444444',
      },
      () => revoked++,
    );
    const controller = new AbortController();
    try {
      hub.dispatch({ k: 'run', id: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee' });
      expect(await runSub.wait(controller.signal, 5_000)).toBe('woken');

      hub.dispatch({
        k: 'revoke',
        owner: '11111111-2222-3333-4444-555555555555',
        session: 'aaaaaaaa-1111-2222-3333-444444444444',
      });
      expect(revoked).toBe(1);

      // Parked 30s waiter must wake immediately when LISTEN drops so it switches to 2s fallback.
      const parked = runSub.wait(controller.signal, 30_000);
      hub.simulateDisconnect();
      expect(await parked).toBe('woken');
    } finally {
      unsubRevoke();
      runSub.close();
      expect(hub.activeListenerCount).toBe(0);
      await hub.close();
    }
  });

  test('after-commit hooks fire strictly on actual COMMIT and discard when PG returns ROLLBACK', async () => {
    const client = {} as PoolClient;
    let calls = 0;
    onAfterCommit(client, () => {
      calls++;
    });
    discardAfterCommit(client);
    flushAfterCommit(client);
    expect(calls).toBe(0);

    onAfterCommit(client, () => {
      calls++;
    });
    flushAfterCommit(client);
    expect(calls).toBe(1);
    // Second flush is a no-op.
    flushAfterCommit(client);
    expect(calls).toBe(1);

    // Simulated PostgreSQL aborted transaction where COMMIT resolves with command='ROLLBACK'.
    const abortedClient = {
      query: async () => ({ command: 'ROLLBACK', rows: [] }),
    } as unknown as PoolClient;
    let abortedCalls = 0;
    onAfterCommit(abortedClient, () => {
      abortedCalls++;
    });
    await expect(commitTransaction(abortedClient)).rejects.toThrow('aborted before commit');
    expect(abortedCalls).toBe(0);
    // Confirm hooks were discarded, not left dangling.
    flushAfterCommit(abortedClient);
    expect(abortedCalls).toBe(0);
  });

  test('auto-recovers LISTEN when a new subscriber registers while a previous connect attempt is closing', async () => {
    const firstEndGate = Promise.withResolvers<void>();
    const firstConnectStarted = Promise.withResolvers<void>();
    let clientAttempts = 0;
    let notifySecond: ((msg: Notification) => void) | null = null;

    const createClient = (): ListenClient => {
      const attempt = ++clientAttempts;
      let onNotification: ((msg: Notification) => void) | null = null;
      return {
        async connect() {
          if (attempt === 1) {
            firstConnectStarted.resolve();
            throw new Error('simulated transient connect failure');
          }
        },
        async query() {
          return { rows: [] };
        },
        async end() {
          if (attempt === 1) await firstEndGate.promise;
        },
        on(event, listener) {
          if (event === 'notification') {
            onNotification = listener as (msg: Notification) => void;
            if (attempt === 2) notifySecond = onNotification;
          }
          return this;
        },
        removeAllListeners() {
          onNotification = null;
          return this;
        },
      };
    };

    const hub = new SignalHub(fakePool(), { isolateLocalBus: true, createClient });
    const controller = new AbortController();
    const subA = hub.subscribeRun('run-a');
    let subB: ReturnType<SignalHub['subscribeRun']> | null = null;
    try {
      await firstConnectStarted.promise;
      // Subscriber A leaves while attempt #1 is closing its failed client.
      subA.close();
      // Subscriber B registers BEFORE attempt #1 finishes `client.end()`.
      subB = hub.subscribeRun('run-b');
      firstEndGate.resolve();

      // Without registering any third subscriber, hub must auto-reconnect on attempt #2.
      const deadline = Date.now() + 2_000;
      while (!hub.isConnected() && Date.now() < deadline) {
        await delay(20);
      }
      expect(hub.isConnected()).toBe(true);
      expect(clientAttempts).toBe(2);
      expect(notifySecond).not.toBeNull();

      // Drain initial connect reconciliation wakeup, then prove live notification wakes subB.
      expect(await subB.wait(controller.signal, 500)).toBe('woken');
      const waiting = subB.wait(controller.signal, 5_000);
      notifySecond!({
        processId: 1,
        channel: SIGNAL_CHANNEL,
        payload: JSON.stringify({ k: 'run', id: 'run-b' }),
      });
      expect(await waiting).toBe('woken');
    } finally {
      subB?.close();
      expect(hub.activeListenerCount).toBe(0);
      await hub.close();
    }
  });

  test('routes channel_deliveries and channel_inbound wake topics independently', async () => {
    const hub = new SignalHub(fakePool(), { isolateLocalBus: true });
    let deliveryWakes = 0;
    let inboundWakes = 0;
    const unsubDelivery = hub.subscribeWakeTopic('channel_deliveries', () => deliveryWakes++);
    const unsubInbound = hub.subscribeWakeTopic('channel_inbound', () => inboundWakes++);
    try {
      hub.dispatch({ k: 'wake', topic: 'channel_deliveries' });
      expect(deliveryWakes).toBe(1);
      expect(inboundWakes).toBe(0);

      hub.dispatch({ k: 'wake', topic: 'channel_inbound' });
      expect(deliveryWakes).toBe(1);
      expect(inboundWakes).toBe(1);
    } finally {
      unsubDelivery();
      unsubInbound();
      expect(hub.activeListenerCount).toBe(0);
      await hub.close();
    }
  });
});

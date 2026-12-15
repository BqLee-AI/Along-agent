import { describe, expect, test } from 'bun:test';
import type { Pool, PoolClient } from 'pg';
import { SignalHub } from '../src/db/signal-hub.js';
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
    let extTokenHits = 0;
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
      { ownerId: 'owner-a', extensionTokenId: 'tok-1' },
      () => extTokenHits++,
    );
    const u4 = hub.subscribeViewerRevocation(
      { ownerId: 'owner-b', sessionId: 'sess-b' },
      () => otherOwnerHits++,
    );

    try {
      // Revoking other sessions while keeping sess-keep must spare sess-keep and owner-b.
      hub.dispatch({ k: 'revoke', owner: 'owner-a', keepSession: 'sess-keep' });
      expect(keptHits).toBe(0);
      expect(otherWebHits).toBe(1);
      expect(extTokenHits).toBe(1);
      expect(otherOwnerHits).toBe(0);

      // Single extension token revocation hits only that token.
      hub.dispatch({ k: 'revoke', owner: 'owner-a', token: 'tok-1' });
      expect(keptHits).toBe(0);
      expect(otherWebHits).toBe(1);
      expect(extTokenHits).toBe(2);

      // Account-wide deactivation hits every viewer of owner-a, never owner-b.
      hub.dispatch({ k: 'revoke', owner: 'owner-a' });
      expect(keptHits).toBe(1);
      expect(otherWebHits).toBe(2);
      expect(extTokenHits).toBe(3);
      expect(otherOwnerHits).toBe(0);
    } finally {
      u1();
      u2();
      u3();
      u4();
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
});

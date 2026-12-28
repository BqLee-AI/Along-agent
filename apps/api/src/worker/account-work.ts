import { createPollerGroup } from './wakeable-poller.js';

interface AccountWork {
  name: string;
  run: () => Promise<unknown>;
}

/** Source collection can take seconds; never put it on the reminder scheduler's serial clock. */
export function startAccountWork(
  phases: readonly AccountWork[],
  intervalMs = 15_000,
  report = (name: string, error: unknown) =>
    console.error(`[worker] account work failed: ${name}`, {
      kind: error instanceof Error ? error.name : 'UNKNOWN',
    }),
) {
  const group = createPollerGroup();
  for (const phase of phases) {
    // A slow upstream must not starve independent accounts' due decisions. Each
    // phase runs on its own serial poller and still owns durable per-item claims.
    group.addPoller({
      name: `account-work:${phase.name}`,
      run: async () => {
        await phase.run();
      },
      fallbackMs: intervalMs,
      errorRetryMs: intervalMs,
      keepAlive: true,
      onError: (error) => report(phase.name, error),
    });
  }
  return () => group.stop();
}

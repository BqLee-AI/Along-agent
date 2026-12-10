interface AccountWork {
  name: string;
  run: () => Promise<unknown>;
}

/** Source collection can take seconds; never put it on the reminder scheduler's serial clock. */
export function startAccountWork(
  phases: readonly AccountWork[],
  intervalMs = 15_000,
  report = (name: string) => console.error(`[worker] account work failed: ${name}`),
) {
  const active = new Map<AccountWork, Promise<void>>();
  let stopped = false;
  function tick() {
    if (stopped) return;
    for (const phase of phases) {
      if (active.has(phase)) continue;
      // A slow upstream must not starve independent accounts' due decisions. Each
      // phase still owns durable per-item claims across workers and process restarts.
      const task = Promise.resolve()
        .then(phase.run)
        .then(
          () => undefined,
          () => report(phase.name),
        )
        .finally(() => {
          active.delete(phase);
        });
      active.set(phase, task);
    }
  }
  const timer = setInterval(tick, intervalMs);
  tick();
  return async () => {
    stopped = true;
    clearInterval(timer);
    await Promise.all(active.values());
  };
}

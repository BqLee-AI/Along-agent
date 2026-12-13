import { expect, test } from 'bun:test';
import { startAccountWork } from '../src/worker/account-work.js';

test('a blocked source does not duplicate a scan or starve other work; shutdown drains the claim', async () => {
  const hold = Promise.withResolvers<void>();
  const secondDecision = Promise.withResolvers<void>();
  let scans = 0;
  let decisions = 0;
  const stop = startAccountWork(
    [
      {
        name: 'scan',
        run: async () => {
          scans++;
          await hold.promise;
        },
      },
      {
        name: 'decide',
        run: async () => {
          if (++decisions === 2) secondDecision.resolve();
        },
      },
    ],
    5,
  );
  try {
    await secondDecision.promise;
    expect(scans).toBe(1);
    let drained = false;
    const stopping = stop().then(() => {
      drained = true;
    });
    await Promise.resolve();
    expect(drained).toBe(false);
    hold.resolve();
    await stopping;
    expect(drained).toBe(true);
    expect(scans).toBe(1);
  } finally {
    hold.resolve();
    await stop();
  }
});

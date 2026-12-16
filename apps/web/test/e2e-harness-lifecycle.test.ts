import { describe, expect, it } from 'bun:test';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { readFirstLineWithTimeout, stopChildProcess } from './helpers/child-process-lifecycle';

function spawnInlineBun(code: string) {
  return spawn(process.execPath, ['--no-env-file', '-e', code], {
    stdio: ['pipe', 'pipe', 'pipe'],
  });
}

describe('Web E2E harness child-process shutdown and handshake propagation', () => {
  it('resolves cleanly when child exits with code 0 after stdin EOF', async () => {
    const child = spawnInlineBun(
      `process.stdin.resume(); process.stdin.once('end', () => process.exit(0));`,
    );
    await stopChildProcess(child, 'clean-host', 3_000);
    expect(child.exitCode).toBe(0);
  });

  it('rejects when child reports cleanup failure (exit 1) after stdin EOF', async () => {
    const child = spawnInlineBun(
      `process.stdin.resume(); process.stdin.once('end', () => process.exit(1));`,
    );
    await expect(stopChildProcess(child, 'failing-cleanup-host', 3_000)).rejects.toThrow(
      'failing-cleanup-host exited abnormally (code=1, signal=null)',
    );
  });

  it('rejects when child exited abnormally before shutdown was invoked', async () => {
    const child = spawnInlineBun(`process.exit(2);`);
    await new Promise<void>((resolveExit) => {
      if (child.exitCode !== null) resolveExit();
      else child.once('exit', () => resolveExit());
    });
    await expect(stopChildProcess(child, 'crashed-host', 3_000)).rejects.toThrow(
      'crashed-host exited abnormally (code=2, signal=null)',
    );
  });

  it('rejects with forced-termination error when child ignores stdin EOF past grace period', async () => {
    const child = spawnInlineBun(`process.stdin.resume(); setInterval(() => {}, 1000);`);
    await expect(stopChildProcess(child, 'hung-host', 150)).rejects.toThrow(
      'hung-host did not exit cleanly within 150ms and required forced termination',
    );
    expect(child.exitCode !== null || child.signalCode !== null).toBe(true);
  });

  it('fails bounded handshake read on timeout so startup errors trigger teardown', async () => {
    const child = spawnInlineBun(`process.stdin.resume(); setInterval(() => {}, 1000);`);
    const reader = createInterface({ input: child.stdout });
    try {
      await expect(readFirstLineWithTimeout(reader, 'stalled-host', 120)).rejects.toThrow(
        'stalled-host timed out after 120ms waiting for handshake',
      );
    } finally {
      reader.close();
      await stopChildProcess(child, 'stalled-host', 100).catch(() => undefined);
    }
  });
});

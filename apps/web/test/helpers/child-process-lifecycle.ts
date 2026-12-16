import type { ChildProcessByStdio } from 'node:child_process';
import type { Interface as ReadlineInterface } from 'node:readline';
import type { Readable, Writable } from 'node:stream';

/**
 * Gracefully closes a stdio child process via stdin EOF, escalating to SIGTERM/SIGKILL,
 * awaits actual exit, and fails closed whenever the child exits non-zero, terminates by
 * signal, exited abnormally before shutdown, or required forced termination.
 */
export async function stopChildProcess(
  proc: ChildProcessByStdio<Writable, Readable, Readable | null>,
  label = 'child process',
  graceMs = 12_000,
): Promise<void> {
  const verifyExit = (
    code: number | null,
    signal: NodeJS.Signals | null,
    forced: boolean,
  ): void => {
    if (forced) {
      throw new Error(
        `${label} did not exit cleanly within ${graceMs}ms and required forced termination (code=${code}, signal=${signal})`,
      );
    }
    if (code !== 0 || signal !== null) {
      throw new Error(`${label} exited abnormally (code=${code}, signal=${signal})`);
    }
  };

  if (proc.exitCode !== null || proc.signalCode !== null) {
    verifyExit(proc.exitCode, proc.signalCode, false);
    return;
  }
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
    (resolveExit) => {
      proc.once('exit', (code, signal) => resolveExit({ code, signal }));
    },
  );
  const waitForExit = async (
    timeoutMs: number,
  ): Promise<
    | { timedOut: false; code: number | null; signal: NodeJS.Signals | null }
    | { timedOut: true; code: null; signal: null }
  > => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        exited.then((outcome) => ({ timedOut: false as const, ...outcome })),
        new Promise<{ timedOut: true; code: null; signal: null }>((resolveTimeout) => {
          timer = setTimeout(
            () => resolveTimeout({ timedOut: true, code: null, signal: null }),
            timeoutMs,
          );
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  };

  try {
    proc.stdin.end();
  } catch {}
  const cleanOutcome = await waitForExit(graceMs);
  if (!cleanOutcome.timedOut) {
    verifyExit(cleanOutcome.code, cleanOutcome.signal, false);
    return;
  }
  try {
    proc.kill('SIGTERM');
  } catch {}
  const termOutcome = await waitForExit(3_000);
  if (!termOutcome.timedOut) {
    verifyExit(termOutcome.code, termOutcome.signal, true);
    return;
  }
  try {
    proc.kill('SIGKILL');
  } catch {}
  const killedOutcome = await exited;
  verifyExit(killedOutcome.code, killedOutcome.signal, true);
}

/** Reads the first line from a readline interface with a bounded timeout so hung handshakes enter teardown. */
export async function readFirstLineWithTimeout(
  reader: ReadlineInterface,
  label: string,
  timeoutMs = 90_000,
): Promise<string> {
  const iterator = reader[Symbol.asyncIterator]();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const result = await Promise.race([
      iterator.next(),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`${label} timed out after ${timeoutMs}ms waiting for handshake`));
        }, timeoutMs);
      }),
    ]);
    if (result.done || !result.value) {
      throw new Error(`${label} exited before reporting its handshake endpoint`);
    }
    return result.value;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

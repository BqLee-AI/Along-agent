import { randomUUID } from 'node:crypto';
import { readFile, readlink } from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';
import type { ChildProcess } from 'node:child_process';

export interface ExecutorIdentity {
  instanceId: string;
  processIdentity: Record<string, unknown>;
}

async function linuxVisibility() {
  const [boot, pidNamespace, userNamespace, selfStat] = await Promise.all([
    readFile('/proc/sys/kernel/random/boot_id', 'utf8'),
    readlink('/proc/self/ns/pid'),
    readlink('/proc/self/ns/user'),
    readFile('/proc/self/stat', 'utf8'),
  ]);
  if (Number(selfStat.slice(0, selfStat.indexOf(' '))) !== process.pid)
    throw new Error('procfs PID namespace mismatch');
  return {
    boot_id: boot.trim(),
    pid_namespace: pidNamespace,
    user_namespace: userNamespace,
    uid: process.getuid!(),
    euid: process.geteuid!(),
  };
}
async function linuxStat(pid: number) {
  const raw = await readFile(`/proc/${pid}/stat`, 'utf8');
  // comm may contain spaces and parentheses; field 3 follows its final ')'.
  const fields = raw.slice(raw.lastIndexOf(')') + 2).split(' ');
  if (!fields[19] || !/^\d+$/.test(fields[19])) throw new Error('Invalid process start tick');
  return { start_tick: fields[19], state: fields[0] };
}

/** One immutable identity per worker launch. Unsupported visibility fails
 * closed: only an actual supervising child handle can then prove exit. */
export async function createExecutorIdentity(): Promise<ExecutorIdentity> {
  const instanceId = randomUUID();
  const base = { instance_id: instanceId, platform: process.platform, pid: process.pid };
  if (process.platform === 'linux') {
    try {
      const [visibility, stat] = await Promise.all([linuxVisibility(), linuxStat(process.pid)]);
      return {
        instanceId,
        processIdentity: { ...base, ...visibility, start_tick: stat.start_tick },
      };
    } catch {
      /* No process-visibility claim can be made. */
    }
  }
  return { instanceId, processIdentity: base };
}

// The observation is an in-memory capability bound before exit to the actual
// trusted child handle and the identity reported by that worker's private IPC.
// It cannot be reconstructed from a pid, serialized evidence, or an HTTP body.
export interface ExecutorChildObservation {
  readonly kind: 'executor_child_observation';
}
const observations = new WeakMap<
  ExecutorChildObservation,
  { identity: ExecutorIdentity; child: ChildProcess }
>();
export function observeExecutorChild(
  child: ChildProcess,
  identity: ExecutorIdentity,
): ExecutorChildObservation {
  if (
    !child.pid ||
    child.pid !== identity.processIdentity.pid ||
    identity.instanceId !== identity.processIdentity.instance_id ||
    child.exitCode !== null ||
    child.signalCode !== null
  )
    throw new Error('Cannot bind executor child identity');
  const observation = { kind: 'executor_child_observation' } as const;
  observations.set(observation, { child, identity: structuredClone(identity) });
  return observation;
}

/** Positive process-exit evidence only. Reboot, namespace mismatch, invisible
 * procfs, permission failure, or missing descriptor never prove termination. */
export async function verifyExecutorExit(
  identity: ExecutorIdentity,
  stored: Record<string, unknown>,
  observation?: ExecutorChildObservation,
): Promise<Record<string, unknown> | null> {
  if (
    identity.instanceId !== stored.instance_id ||
    !isDeepStrictEqual(identity.processIdentity, stored)
  )
    return null;
  const supervised = observation && observations.get(observation);
  if (supervised && isDeepStrictEqual(supervised.identity, identity)) {
    const { child } = supervised;
    if (child.exitCode !== null || child.signalCode !== null)
      return {
        proof: 'supervised_child_exit',
        instance_id: identity.instanceId,
        exit_code: child.exitCode,
        signal: child.signalCode,
      };
  }
  const pid = stored.pid;
  if (
    process.platform !== 'linux' ||
    stored.platform !== 'linux' ||
    typeof pid !== 'number' ||
    !Number.isSafeInteger(pid) ||
    pid <= 0 ||
    typeof stored.start_tick !== 'string'
  )
    return null;
  try {
    const visibility = await linuxVisibility();
    if (Object.entries(visibility).some(([key, value]) => stored[key] !== value)) return null;
    // Positive identity mismatch (PID reuse) or an exited zombie is sufficient.
    // A missing /proc entry alone is not: independently ask the kernel in the
    // exact same PID/user namespace and visibility domain.
    try {
      const stat = await linuxStat(pid);
      if (stat.start_tick !== stored.start_tick)
        return {
          proof: 'process_identity_replaced',
          instance_id: identity.instanceId,
          observed_start_tick: stat.start_tick,
        };
      if (stat.state === 'Z' || stat.state === 'X')
        return { proof: 'process_exited', instance_id: identity.instanceId, state: stat.state };
      return null;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return null;
      try {
        process.kill(pid, 0);
      } catch (signalError) {
        if ((signalError as NodeJS.ErrnoException).code === 'ESRCH')
          return { proof: 'kernel_process_absent', instance_id: identity.instanceId };
      }
    }
  } catch {
    /* Visibility failure is not an exit fact. */
  }
  return null;
}

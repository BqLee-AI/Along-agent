// Non-transactional `sandbox_run` handler (#399 Phase 2).
// Enforces: owner advisory-lock slot (dedicated bounded pool) BEFORE dispatch permit,
// cross-instance in-flight Bot revocation via SignalHub + bounded disconnected fallback,
// strong artifact magic verification, out-of-tx pending staging, sorted FOR UPDATE batch commit,
// and explicit pending cleanup on definite rollback / rejection.
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import type { Pool, PoolClient } from 'pg';
import {
  SANDBOX_DEFAULT_TIMEOUT_SECONDS,
  SANDBOX_MAX_CALLS_PER_RUN,
  SANDBOX_MAX_INPUT_BYTES,
  SANDBOX_MAX_OUTPUT_BYTES,
  SANDBOX_MAX_OUTPUT_FILES,
  SANDBOX_MAX_STREAM_BYTES,
  SANDBOX_SLOT_WAIT_TIMEOUT_MS,
  SandboxRunInputSchema,
  type SandboxRunPayload,
} from '@along/contracts';
import { createPool } from '../../db/pool.js';
import { getSignalHub } from '../../db/signal-hub.js';
import {
  insertRunArtifacts,
  loadRunAttachmentBytes,
  toRunArtifactView,
  validateSandboxArtifact,
  type ValidatedSandboxArtifact,
} from '../../features/conversations/public.js';
import {
  commitStoredBytes,
  releasePendingObjects,
  stagePendingBytes,
  storageEnabled,
} from '../../features/storage/public.js';
import {
  findCloudFile,
  isCloudGrant,
  readWorkspaceBytes,
  verifiedCloudBytes,
  WorkspaceDeniedError,
} from '../../features/workspaces/public.js';
import {
  codeRunnerConfigured,
  CodeRunnerRejectedError,
  executeSandboxJob,
  killSandboxJob,
  type CodeRunnerExecuteResponse,
  type CodeRunnerInputFile,
} from '../../platform/code-runner-client.js';
import { ApplicationError, stateConflict } from '../../platform/errors.js';
import { withRunTransaction } from '../execution/driver/ownership.js';
import { withOwnerRead } from '../../db/transaction.js';
import type { ToolContext, ToolOutcome } from './contracts.js';
import {
  executeNonTransactionalInvocation,
  lockToolRunBinding,
  type EffectEvidence,
} from './invocations/invocations.js';
import { liveBotAllows, workspaceAuthorized, type Invocation } from './invocations/binding.js';
import { permitsNewInvocation } from './run-policy.js';

const DISCONNECTED_AUTH_RECHECK_MS = 250;
const SLOT_POLL_INTERVAL_MS = 100;
const SLOT_UNLOCK_TIMEOUT_MS = 500;
const slotPools = new WeakMap<Pool, Pool>();

const DEFAULT_MAX_CONCURRENT_SLOTS = 4;
const MAX_CONCURRENT_SLOTS_CAP = 32;

function resolveSandboxSlotMax(): number {
  const raw = process.env.SANDBOX_MAX_CONCURRENT_SLOTS?.trim();
  if (!raw) return DEFAULT_MAX_CONCURRENT_SLOTS;
  const value = Number(raw);
  return Number.isInteger(value) && value >= 1
    ? Math.min(MAX_CONCURRENT_SLOTS_CAP, value)
    : DEFAULT_MAX_CONCURRENT_SLOTS;
}

function sandboxSlotPool(pool: Pool): Pool {
  const existing = slotPools.get(pool);
  if (existing) return existing;
  if (pool.ending) throw new ApplicationError(503, 'NOT_READY', 'sandbox slot pool closing');
  const max = resolveSandboxSlotMax();
  const dedicated = createPool({
    ...pool.options,
    password: pool.options.password,
    // Keep connect timeout aligned with the slot queue deadline instead of inheriting the 3s business pool default.
    connectionTimeoutMillis: SANDBOX_SLOT_WAIT_TIMEOUT_MS,
    max,
  })!;
  slotPools.set(pool, dedicated);
  // Drain business clients before closing the dedicated advisory-lock slot pool.
  const endParent = pool.end.bind(pool);
  function end(): Promise<void>;
  function end(callback: () => void): void;
  function end(callback?: (error?: unknown) => void) {
    const closed = endParent().then(() => dedicated.end());
    if (callback) void closed.then(() => callback(), callback);
    else return closed;
  }
  pool.end = end;
  return dedicated;
}

/** Hash owner identity in application code (never passing NUL bytes to PostgreSQL text params). */
export function ownerSandboxLockKeys(ownerId: string): readonly [number, number] {
  const digest = createHash('sha256')
    .update('along/sandbox-owner/v1:')
    .update(ownerId.toLowerCase())
    .digest();
  return [digest.readInt32BE(0), digest.readInt32BE(4)] as const;
}

function connectWithTimeout(
  pool: Pool,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<PoolClient> {
  return new Promise<PoolClient>((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason ?? stateConflict('sandbox slot wait cancelled'));
      return;
    }
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(signal.reason ?? stateConflict('sandbox slot wait cancelled'));
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', onAbort);
      reject(new ApplicationError(429, 'BUDGET', '沙箱并发槽排队超时，未消耗执行许可。'));
    }, timeoutMs);
    timer.unref?.();
    signal.addEventListener('abort', onAbort, { once: true });
    pool.connect().then(
      (client) => {
        if (settled) {
          client.release();
          return;
        }
        settled = true;
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        resolve(client);
      },
      (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}

function sleepInterruptible(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason ?? stateConflict('sandbox slot wait cancelled'));
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason ?? stateConflict('sandbox slot wait cancelled'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function queryWithDeadline<T>(
  promise: Promise<T>,
  timeoutMs: number,
  signal: AbortSignal,
  onTimeoutOrAbort: () => void,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    if (signal.aborted) {
      onTimeoutOrAbort();
      reject(signal.reason ?? stateConflict('sandbox slot wait cancelled'));
      return;
    }
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      onTimeoutOrAbort();
      reject(signal.reason ?? stateConflict('sandbox slot wait cancelled'));
    };
    const timer = setTimeout(
      () => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        onTimeoutOrAbort();
        reject(new ApplicationError(429, 'BUDGET', '当前账号已有运行中的沙箱任务，请稍后重试。'));
      },
      Math.max(1, timeoutMs),
    );
    timer.unref?.();
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}

export async function acquireOwnerSandboxSlot(
  pool: Pool,
  ownerId: string,
  signal: AbortSignal,
  timeoutMs = SANDBOX_SLOT_WAIT_TIMEOUT_MS,
) {
  const keys = ownerSandboxLockKeys(ownerId);
  const deadline = Date.now() + timeoutMs;
  const dedicated = sandboxSlotPool(pool);
  const remainingConnect = deadline - Date.now();
  if (remainingConnect <= 0) {
    throw new ApplicationError(429, 'BUDGET', '沙箱并发槽排队超时，未消耗执行许可。');
  }
  const client = await connectWithTimeout(dedicated, remainingConnect, signal);
  const lossController = new AbortController();
  let lost = false;
  let released = false;
  let acquired = false;
  const onLoss = () => {
    if (!lost) {
      lost = true;
      lossController.abort(new Error('sandbox concurrency slot connection lost'));
    }
  };
  client.on('error', onLoss);
  client.on('end', onLoss);

  const cleanup = async (options?: { forceDestroy?: boolean }) => {
    if (released) return;
    released = true;
    try {
      if (options?.forceDestroy) {
        lost = true;
      } else if (acquired && !lost) {
        // Bound unlock wait so cancellation/expiry never hangs behind a stalled PG session.
        let timer: ReturnType<typeof setTimeout> | undefined;
        const unlocked = await Promise.race([
          client
            .query<{ unlocked: boolean }>(
              'SELECT pg_advisory_unlock($1::int, $2::int) AS unlocked',
              [keys[0], keys[1]],
            )
            .then((result) => result.rows[0]?.unlocked === true),
          new Promise<false>((resolve) => {
            timer = setTimeout(() => resolve(false), SLOT_UNLOCK_TIMEOUT_MS);
            timer.unref?.();
          }),
        ]).finally(() => {
          if (timer) clearTimeout(timer);
        });
        if (!unlocked) lost = true;
      }
    } catch {
      lost = true;
    } finally {
      client.removeListener('error', onLoss);
      client.removeListener('end', onLoss);
      client.release(lost);
    }
  };

  try {
    for (;;) {
      signal.throwIfAborted();
      if (lost) throw stateConflict('sandbox slot connection lost');
      const remainingBeforeQuery = deadline - Date.now();
      if (remainingBeforeQuery <= 0) {
        throw new ApplicationError(429, 'BUDGET', '当前账号已有运行中的沙箱任务，请稍后重试。');
      }
      const { rows } = await queryWithDeadline(
        client.query<{ acquired: boolean }>(
          'SELECT pg_try_advisory_lock($1::int, $2::int) AS acquired',
          [keys[0], keys[1]],
        ),
        remainingBeforeQuery,
        signal,
        () => {
          // A timed-out or aborted in-flight advisory lock query leaves session lock state uncertain.
          lost = true;
        },
      );
      if (rows[0]?.acquired) {
        acquired = true;
        // Re-check deadline and abort AFTER acquiring so late grants never enter dispatch.
        signal.throwIfAborted();
        if (Date.now() > deadline) {
          throw new ApplicationError(429, 'BUDGET', '当前账号已有运行中的沙箱任务，请稍后重试。');
        }
        return {
          signal: lossController.signal,
          isLost: () => lost,
          release: cleanup,
        };
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new ApplicationError(429, 'BUDGET', '当前账号已有运行中的沙箱任务，请稍后重试。');
      }
      await sleepInterruptible(Math.min(SLOT_POLL_INTERVAL_MS, remaining), signal);
    }
  } catch (error) {
    // On deadline expiry or cancellation, destroy the session directly so PG drops
    // the advisory lock promptly without blocking past the 10s wait deadline.
    await cleanup({ forceDestroy: signal.aborted || Date.now() >= deadline });
    throw error;
  }
}

function truncateUtf8(text: string, maxBytes: number): { value: string; truncated: boolean } {
  const safe = text.toWellFormed();
  if (Buffer.byteLength(safe, 'utf8') <= maxBytes) return { value: safe, truncated: false };
  let end = safe.length;
  while (end > 0 && Buffer.byteLength(safe.slice(0, end), 'utf8') > maxBytes) {
    end -= 1;
  }
  return { value: safe.slice(0, end), truncated: true };
}

function defaultMountName(raw: string, fallback: string): string {
  const base = path.posix
    .basename(raw.replace(/\\/gu, '/'))
    .replace(/[\r\n\0\\/"<>|:*?]/gu, '_')
    .trim();
  return base && base !== '.' && base !== '..' ? base.slice(0, 128) : fallback;
}

async function resolveSandboxInputs(
  pool: Pool,
  ctx: ToolContext,
  row: Invocation,
): Promise<CodeRunnerInputFile[]> {
  const mounts = row.frozen_context.sandboxMounts ?? [];
  const inputs: CodeRunnerInputFile[] = [];
  const seen = new Set<string>();
  let totalBytes = 0;

  for (let i = 0; i < mounts.length; i++) {
    const mount = mounts[i]!;
    let name: string;
    let bytes: Buffer;
    let sha256: string;
    if (mount.source === 'attachment') {
      const loaded = await loadRunAttachmentBytes(pool, {
        ownerId: ctx.ownerId,
        conversationId: ctx.conversationId,
        runId: ctx.runId,
        attachmentId: mount.attachment_id,
        maxBytes: SANDBOX_MAX_INPUT_BYTES - totalBytes,
      });
      if (!loaded) throw new ApplicationError(403, 'FORBIDDEN', '无法读取本轮冻结附件输入。');
      name = mount.mount_name ?? defaultMountName(loaded.filename, `attachment_${i}`);
      bytes = loaded.bytes;
      sha256 = loaded.sha256;
    } else {
      const grant = mount.workspace_grant;
      if (isCloudGrant(grant)) {
        const loaded = await withOwnerRead(pool, ctx.ownerId, async (client) => {
          const file = await findCloudFile(client, ctx.ownerId, grant, mount.relative_path);
          if (!file || Number(file.byte_size) > SANDBOX_MAX_INPUT_BYTES - totalBytes) return null;
          const content = await verifiedCloudBytes(client, ctx.ownerId, file);
          return { bytes: content, sha256: file.version_sha256 };
        });
        if (!loaded) throw new ApplicationError(403, 'FORBIDDEN', '无法读取工作区输入文件。');
        bytes = loaded.bytes;
        sha256 = loaded.sha256;
      } else {
        try {
          const file = await readWorkspaceBytes(
            ctx.ownerId,
            grant,
            mount.relative_path,
            false,
            [],
            SANDBOX_MAX_INPUT_BYTES - totalBytes,
          );
          bytes = file.bytes;
          sha256 = createHash('sha256').update(bytes).digest('hex');
        } catch (error) {
          if (error instanceof WorkspaceDeniedError) {
            throw new ApplicationError(403, 'FORBIDDEN', '工作区输入文件不可读或超出上限。');
          }
          throw error;
        }
      }
      name = mount.mount_name ?? defaultMountName(mount.relative_path, `workspace_${i}`);
    }
    const lower = name.toLowerCase();
    if (seen.has(lower)) {
      throw new ApplicationError(400, 'VALIDATION_ERROR', '沙箱输入挂载文件名重复。');
    }
    seen.add(lower);
    totalBytes += bytes.length;
    if (totalBytes > SANDBOX_MAX_INPUT_BYTES) {
      throw new ApplicationError(422, 'VALIDATION_ERROR', '沙箱输入总大小超过 32 MiB 上限。');
    }
    inputs.push({ name, sha256, content_base64: bytes.toString('base64') });
  }
  return inputs;
}

const RUNNER_ERROR_CODES: Record<Exclude<CodeRunnerExecuteResponse['status'], 'ok'>, string> = {
  timeout: 'SANDBOX_TIMEOUT',
  oom: 'SANDBOX_OOM',
  runtime_error: 'SANDBOX_RUNTIME_ERROR',
  output_limit_exceeded: 'SANDBOX_OUTPUT_LIMIT',
};

export async function invokeSandboxRun(
  pool: Pool,
  ctx: ToolContext,
  input: { invocationId: string; toolId: string; args: unknown },
): Promise<ToolOutcome> {
  // Never return an unrecorded `failed` outcome bypassing the invocation ledger;
  // fail closed before consuming the reserved->unknown dispatch permit.
  if (!codeRunnerConfigured()) {
    throw new ApplicationError(503, 'NOT_READY', '代码沙箱服务未启用，拒绝在宿主机执行。');
  }
  if (!storageEnabled()) {
    throw new ApplicationError(503, 'NOT_READY', '对象存储未配置，无法安全保存沙箱产物。');
  }
  const parsedArgs = SandboxRunInputSchema.safeParse(input.args);
  if (!parsedArgs.success) {
    throw new ApplicationError(400, 'VALIDATION_ERROR', '沙箱调用参数不合法。');
  }
  const args = parsedArgs.data;
  const timeoutMs = (args.timeout_seconds ?? SANDBOX_DEFAULT_TIMEOUT_SECONDS) * 1000;
  let preparedInputs: CodeRunnerInputFile[] | undefined;
  let stagedArtifacts: Array<{
    meta: ValidatedSandboxArtifact;
    bytes: Buffer;
    sha256: string;
  }> = [];
  let rejectedOutputs: SandboxRunPayload['rejected_outputs'] = [];
  let runnerResponse: CodeRunnerExecuteResponse | undefined;

  return executeNonTransactionalInvocation(pool, ctx, input, {
    acceptanceMode: 'require_live_authority',
    acquireSlot: (signal) => acquireOwnerSandboxSlot(pool, ctx.ownerId, signal),
    validateDispatch: async (client: PoolClient, _frozen: ToolContext, binding) => {
      // Enforce persistent per-Run call quota across pause/compact/resume boundaries.
      const { rows } = await client.query<{ count: number }>(
        `SELECT count(*)::int AS count FROM tool_invocations
         WHERE owner_id=$1 AND conversation_id=$2 AND run_id=$3
           AND tool_id='sandbox_run' AND invocation_id <> $4
           AND state IN ('unknown', 'completed')`,
        [ctx.ownerId, ctx.conversationId, ctx.runId, binding.invocationId],
      );
      if ((rows[0]?.count ?? 0) >= SANDBOX_MAX_CALLS_PER_RUN) {
        throw new ApplicationError(
          429,
          'BUDGET_EXCEEDED',
          `本轮沙箱调用已达上限（${SANDBOX_MAX_CALLS_PER_RUN} 次）。`,
        );
      }
    },
    prepareDispatch: async (row) => {
      // Load and validate all input mounts (size, duplicates, hash) strictly before
      // transitioning reserved -> unknown so bad inputs never become TOOL_EFFECT_UNKNOWN.
      preparedInputs = await resolveSandboxInputs(pool, ctx, row);
    },
    execute: async (binding, options) => {
      const row = options?.row;
      if (!row) throw new Error('missing sandbox invocation row');
      const jobId = randomUUID();
      const scope = { ownerId: ctx.ownerId, runId: ctx.runId };
      const inputs = preparedInputs ?? (await resolveSandboxInputs(pool, ctx, row));
      const revocationAbort = new AbortController();
      const execSignal = AbortSignal.any([
        revocationAbort.signal,
        ...(ctx.signal ? [ctx.signal] : []),
        ...(ctx.ownership ? [ctx.ownership.signal] : []),
        ...(options?.slotSignal ? [options.slotSignal] : []),
      ]);

      // Subscribe BEFORE the final pre-dispatch authority check so no Bot update slips in between.
      const hub = getSignalHub(pool);
      const botRow = (
        await withOwnerRead(pool, ctx.ownerId, async (client) =>
          client.query<{ bot_id: string }>(
            'SELECT bot_id FROM conversations WHERE owner_id=$1 AND id=$2',
            [ctx.ownerId, ctx.conversationId],
          ),
        )
      ).rows[0];
      let monitoring = true;
      let checking = false;
      let recheckPending = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let pendingCheck: Promise<void> | undefined;

      const scheduleFallback = () => {
        if (!monitoring || execSignal.aborted || hub.isConnected()) return;
        timer = setTimeout(() => {
          timer = undefined;
          triggerRecheck();
        }, DISCONNECTED_AUTH_RECHECK_MS);
        timer.unref?.();
      };
      const triggerRecheck = () => {
        if (!monitoring || execSignal.aborted) return;
        if (checking) {
          recheckPending = true;
          return;
        }
        if (timer) {
          clearTimeout(timer);
          timer = undefined;
        }
        checking = true;
        recheckPending = false;
        pendingCheck = withRunTransaction(pool, ctx.ownership, async (client) => {
          const locked = await lockToolRunBinding(client, ctx, {
            excludeUnknownInvocationId: binding.invocationId,
          });
          if (
            !locked.canExecute ||
            options?.isSlotLost?.() ||
            !(await permitsNewInvocation(client, ctx, 'sandbox_run', binding.invocationId)) ||
            !(await liveBotAllows(client, ctx, row)) ||
            !(await workspaceAuthorized(client, ctx, row))
          ) {
            return false;
          }
          return true;
        })
          .then((ok) => {
            if (!ok && !revocationAbort.signal.aborted) {
              revocationAbort.abort(new Error('sandbox authority revoked in flight'));
            }
          })
          .catch((error) => {
            if (monitoring && !revocationAbort.signal.aborted) {
              revocationAbort.abort(error);
            }
          })
          .finally(() => {
            checking = false;
            pendingCheck = undefined;
            if (monitoring && !execSignal.aborted) {
              if (recheckPending) {
                recheckPending = false;
                triggerRecheck();
              } else {
                scheduleFallback();
              }
            }
          });
      };

      let killPromise: Promise<void> | undefined;
      const triggerKill = () => {
        killPromise ??= killSandboxJob(jobId, scope);
      };
      const unsubBot = botRow ? hub.subscribeBotChanged(botRow.bot_id, triggerRecheck) : undefined;
      const onExternalAbort = () => {
        triggerKill();
      };
      execSignal.addEventListener('abort', onExternalAbort, { once: true });

      try {
        // Authoritative check immediately after subscribing closes the subscribe-vs-check race window.
        const stillOk = await withRunTransaction(pool, ctx.ownership, async (client) => {
          const locked = await lockToolRunBinding(client, ctx, {
            excludeUnknownInvocationId: binding.invocationId,
          });
          return (
            locked.canExecute &&
            !options?.isSlotLost?.() &&
            (await permitsNewInvocation(client, ctx, 'sandbox_run', binding.invocationId)) &&
            (await liveBotAllows(client, ctx, row)) &&
            (await workspaceAuthorized(client, ctx, row))
          );
        });
        if (!stillOk || execSignal.aborted) return null;
        scheduleFallback();

        const response = await executeSandboxJob(
          { job_id: jobId, runtime: args.runtime, code: args.code, timeout_ms: timeoutMs, inputs },
          execSignal,
          scope,
        );
        if (options?.isSlotLost?.() || execSignal.aborted) return null;
        runnerResponse = response;

        if (response.status !== 'ok') {
          // Structured terminal failure from runner (process group killed & cleaned): record as `failed`, NEVER `ok`.
          const code = RUNNER_ERROR_CODES[response.status];
          const detail = truncateUtf8(
            response.stderr || response.stdout || response.status,
            1024,
          ).value;
          return {
            ...binding,
            evidenceRef: `sandbox:${jobId}:${response.status}`,
            result: {
              status: 'failed',
              error: {
                code,
                message: `沙箱执行失败（${response.status}）：${detail}`,
              },
            },
          } satisfies EffectEvidence;
        }

        // Validate allowlist & magic bytes strictly BEFORE staging any S3 pending reservation.
        const validated: typeof stagedArtifacts = [];
        const rejected: NonNullable<SandboxRunPayload['rejected_outputs']> = [
          ...response.rejected_outputs,
        ];
        let totalOutBytes = 0;
        for (const item of response.artifacts.slice(0, SANDBOX_MAX_OUTPUT_FILES)) {
          const bytes = Buffer.from(item.bytes_base64, 'base64');
          const actualSha = createHash('sha256').update(bytes).digest('hex');
          if (actualSha !== item.sha256.toLowerCase() || bytes.length !== item.byte_size) {
            rejected.push({ filename: item.name.slice(0, 255), reason: 'magic_mismatch' });
            continue;
          }
          if (totalOutBytes + bytes.length > SANDBOX_MAX_OUTPUT_BYTES) {
            rejected.push({ filename: item.name.slice(0, 255), reason: 'size_limit' });
            continue;
          }
          const check = validateSandboxArtifact(item.name, bytes);
          if (!check.ok) {
            rejected.push({ filename: item.name.slice(0, 255), reason: check.reason });
            continue;
          }
          totalOutBytes += bytes.length;
          validated.push({ meta: check.meta, bytes, sha256: actualSha });
        }
        stagedArtifacts = validated;
        rejectedOutputs = rejected.slice(0, 32);

        const stdout = truncateUtf8(response.stdout, SANDBOX_MAX_STREAM_BYTES);
        const stderr = truncateUtf8(response.stderr, SANDBOX_MAX_STREAM_BYTES);
        // Placeholder evidence; final artifact views with persisted IDs are populated in finalize().
        const placeholder: SandboxRunPayload = {
          kind: 'sandbox_run',
          runtime: args.runtime,
          status: 'ok',
          exit_code: 0,
          duration_ms: Math.max(0, Math.round(response.duration_ms)),
          stdout: stdout.value,
          stderr: stderr.value,
          stdout_truncated: response.stdout_truncated || stdout.truncated,
          stderr_truncated: response.stderr_truncated || stderr.truncated,
          artifacts: [],
          ...(rejectedOutputs.length ? { rejected_outputs: rejectedOutputs } : {}),
          untrusted_source: 'sandbox_output',
        };
        return {
          ...binding,
          evidenceRef: `sandbox:${jobId}:ok`,
          result: { status: 'ok', result: placeholder },
        } satisfies EffectEvidence;
      } catch (error) {
        if (error instanceof CodeRunnerRejectedError) {
          // Runner explicitly refused before spawning a job (400/401/413/503 busy).
          const code = error.status === 503 ? 'SANDBOX_UNAVAILABLE' : 'SANDBOX_INPUT_ERROR';
          return {
            ...binding,
            evidenceRef: `sandbox:${jobId}:rejected:${error.status}`,
            result: {
              status: 'failed',
              error: {
                code,
                message:
                  error.status === 503
                    ? '沙箱服务当前繁忙或不可用，作业未启动。'
                    : `沙箱请求被拒绝（${error.code}），作业未启动。`,
              },
            },
          } satisfies EffectEvidence;
        }
        // Transport errors, aborts, or client timeouts do NOT prove termination -> keep `unknown`.
        triggerKill();
        return null;
      } finally {
        monitoring = false;
        if (timer) clearTimeout(timer);
        unsubBot?.();
        execSignal.removeEventListener('abort', onExternalAbort);
        if (pendingCheck) await pendingCheck;
        // Drain the bounded kill request so revocation/abort delivers termination
        // before returning instead of racing caller teardown with a fire-and-forget fetch.
        if (killPromise) await killPromise;
      }
    },
    prepareAccept: async (evidence) => {
      if (
        'notApplied' in evidence ||
        !stagedArtifacts.length ||
        !runnerResponse ||
        runnerResponse.status !== 'ok'
      ) {
        return {
          finalize: async () => undefined,
          cleanup: async () => undefined,
        };
      }
      // Stage pending objects strictly outside business row locks; if the Nth upload fails,
      // release objects 1..N-1 immediately (object N itself is retired inside stagePendingBytes).
      const staged: Array<{
        objectId: string;
        meta: ValidatedSandboxArtifact;
        byteSize: number;
        sha256: string;
      }> = [];
      try {
        for (const item of stagedArtifacts) {
          const uploaded = await stagePendingBytes(
            pool,
            ctx.ownerId,
            'sandbox_artifact',
            item.bytes,
            item.meta.contentType,
            { filename: item.meta.filename, expectedSha256: item.sha256 },
          );
          staged.push({
            objectId: uploaded.id,
            meta: item.meta,
            byteSize: uploaded.byteSize,
            sha256: uploaded.sha256,
          });
        }
      } catch (error) {
        if (staged.length) {
          await releasePendingObjects(
            pool,
            ctx.ownerId,
            staged.map((s) => s.objectId),
          ).catch(() => undefined);
        }
        throw error;
      }
      const stagedIds = staged.map((s) => s.objectId);
      return {
        finalize: async (client, row) => {
          // Single sorted FOR UPDATE + batch commitStoredBytes call (never looped).
          await commitStoredBytes(client, ctx.ownerId, stagedIds);
          const inserted = await insertRunArtifacts(client, {
            ownerId: ctx.ownerId,
            conversationId: ctx.conversationId,
            runId: ctx.runId,
            invocationId: row.invocation_id,
            artifacts: staged.map((s) => ({
              objectId: s.objectId,
              filename: s.meta.filename,
              contentType: s.meta.contentType,
              byteSize: s.byteSize,
              sha256: s.sha256,
              kind: s.meta.kind,
            })),
          });
          if ('result' in evidence) {
            const current = evidence.result as { status: 'ok'; result: SandboxRunPayload };
            return {
              status: 'ok',
              result: {
                ...current.result,
                artifacts: inserted.map(toRunArtifactView),
              },
            };
          }
        },
        cleanup: async () => {
          await releasePendingObjects(pool, ctx.ownerId, stagedIds);
        },
      };
    },
  });
}

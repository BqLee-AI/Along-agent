import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import {
  chmod,
  chown,
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  realpath,
  rm,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import { HttpError, MAX_RESPONSE_BYTES } from './http.mjs';

export const JOB_UID = 10003;
export const JOB_GID = 10003;
export const MAX_CODE_BYTES = 64 * 1024;
export const MAX_INPUT_BYTES = 32 * 1024 * 1024;
export const MAX_OUTPUT_BYTES = 20 * 1024 * 1024;
export const MAX_OUTPUT_FILES = 10;
export const MAX_STREAM_BYTES = 32 * 1024;
export const DEFAULT_TIMEOUT_MS = 30_000;
export const MAX_TIMEOUT_MS = 60_000;
const KILL_TOMBSTONE_TTL_MS = 2 * 60_000;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const SHA256_RE = /^[a-f0-9]{64}$/iu;

const JOBS_ROOT = process.env.SANDBOX_JOBS_ROOT || '/tmp/jobs';

function sanitizeMountName(raw) {
  if (typeof raw !== 'string') throw new HttpError(400, 'invalid_mount_name');
  if (
    !raw ||
    raw.length > 128 ||
    raw !== raw.trim() ||
    raw === '.' ||
    raw === '..' ||
    /[\\/\p{Cc}\p{Cs}:*?"<>|]/u.test(raw)
  ) {
    throw new HttpError(400, 'invalid_mount_name');
  }
  return raw;
}

function validateJobRequest(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new HttpError(400, 'invalid_request');
  }
  const jobId = typeof body.job_id === 'string' ? body.job_id.toLowerCase() : '';
  if (!UUID_RE.test(jobId)) throw new HttpError(400, 'invalid_job_id');
  const runtime = body.runtime;
  if (runtime !== 'python' && runtime !== 'node') throw new HttpError(400, 'invalid_runtime');
  if (
    typeof body.code !== 'string' ||
    !body.code.length ||
    Buffer.byteLength(body.code, 'utf8') > MAX_CODE_BYTES
  ) {
    throw new HttpError(400, 'invalid_code');
  }
  const timeoutMs =
    body.timeout_ms === undefined
      ? DEFAULT_TIMEOUT_MS
      : Number.isInteger(body.timeout_ms) &&
          body.timeout_ms >= 100 &&
          body.timeout_ms <= MAX_TIMEOUT_MS
        ? body.timeout_ms
        : -1;
  if (timeoutMs < 0) throw new HttpError(400, 'invalid_timeout');

  const rawInputs = body.inputs ?? [];
  if (!Array.isArray(rawInputs) || rawInputs.length > 16) {
    throw new HttpError(400, 'invalid_inputs');
  }
  const seenNames = new Set();
  let totalInputBytes = 0;
  const inputs = rawInputs.map((item) => {
    if (!item || typeof item !== 'object') throw new HttpError(400, 'invalid_inputs');
    const name = sanitizeMountName(item.name);
    if (seenNames.has(name.toLowerCase())) throw new HttpError(400, 'duplicate_mount_name');
    seenNames.add(name.toLowerCase());
    if (typeof item.sha256 !== 'string' || !SHA256_RE.test(item.sha256)) {
      throw new HttpError(400, 'invalid_input_hash');
    }
    if (typeof item.content_base64 !== 'string') throw new HttpError(400, 'invalid_input_bytes');
    const bytes = Buffer.from(item.content_base64, 'base64');
    totalInputBytes += bytes.length;
    if (totalInputBytes > MAX_INPUT_BYTES) throw new HttpError(413, 'input_too_large');
    const actualSha = createHash('sha256').update(bytes).digest('hex');
    if (actualSha !== item.sha256.toLowerCase()) throw new HttpError(400, 'input_hash_mismatch');
    return { name, bytes, sha256: actualSha };
  });
  return { jobId, runtime, code: body.code, timeoutMs, inputs };
}

function appendBounded(state, chunk) {
  if (state.bytes >= MAX_STREAM_BYTES) {
    state.truncated = true;
    return;
  }
  const remaining = MAX_STREAM_BYTES - state.bytes;
  if (chunk.length > remaining) {
    state.chunks.push(chunk.subarray(0, remaining));
    state.bytes += remaining;
    state.truncated = true;
  } else {
    state.chunks.push(chunk);
    state.bytes += chunk.length;
  }
}

function decodeBounded(state) {
  const raw = Buffer.concat(state.chunks, state.bytes);
  // Decode permissively then normalize to valid Unicode so partial multi-byte tail bytes never throw.
  const text = raw.toString('utf8').toWellFormed();
  if (Buffer.byteLength(text, 'utf8') <= MAX_STREAM_BYTES) return text;
  let end = text.length;
  while (end > 0 && Buffer.byteLength(text.slice(0, end), 'utf8') > MAX_STREAM_BYTES) {
    end -= 1;
  }
  state.truncated = true;
  return text.slice(0, end);
}

/** Find all processes owned by JOB_UID via /proc and SIGKILL them until none survive. */
async function terminateAllJobProcesses(childPid, deadlineMs = 2_000) {
  if (typeof childPid === 'number' && childPid > 1) {
    try {
      process.kill(-childPid, 'SIGKILL');
    } catch (error) {
      if (error.code !== 'ESRCH') {
        // Continue to /proc sweep using CAP_KILL.
      }
    }
  }
  const start = Date.now();
  while (Date.now() - start <= deadlineMs) {
    let alive = [];
    let entries;
    try {
      entries = await readdir('/proc');
    } catch {
      return false;
    }
    for (const entry of entries) {
      if (!/^\d+$/u.test(entry)) continue;
      const pid = Number(entry);
      if (pid <= 1 || pid === process.pid) continue;
      try {
        const status = await readFile(`/proc/${pid}/status`, 'utf8');
        const uidLine = status.split('\n').find((line) => line.startsWith('Uid:'));
        if (!uidLine) continue;
        const uids = uidLine.trim().split(/\s+/u).slice(1).map(Number);
        if (uids.includes(JOB_UID)) alive.push(pid);
      } catch {
        // Process exited between readdir and readFile.
      }
    }
    if (alive.length === 0) return true;
    for (const pid of alive) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch (error) {
        if (error.code !== 'ESRCH') return false;
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return false;
}

/**
 * Reclaim ownership of a directory tree without following symlinks so the controller
 * can read outputs and remove the job root without holding CAP_DAC_OVERRIDE.
 */
async function reclaimTreeNoFollow(dirPath) {
  const dirStat = await lstat(dirPath);
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    throw new Error('job directory replaced with non-directory');
  }
  await chown(dirPath, 0, 0);
  await chmod(dirPath, 0o700);
  const entries = await readdir(dirPath);
  for (const name of entries) {
    const full = path.join(dirPath, name);
    const stat = await lstat(full);
    if (stat.isSymbolicLink()) continue;
    if (stat.isDirectory()) {
      await reclaimTreeNoFollow(full);
    } else {
      await chown(full, 0, 0);
      await chmod(full, 0o600);
    }
  }
}

/**
 * Safely collect regular files from `/work/out` strictly AFTER child termination.
 * Uses CAP_CHOWN to reclaim `out/` before traversal, rejects symlinks/subdirs/FIFOs/
 * devices/hardlinks, and verifies opened FD identity matches lstat via O_NOFOLLOW.
 */
async function collectOutputs(outDir) {
  const rootStat = await lstat(outDir);
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new Error('output directory replaced');
  }
  await chown(outDir, 0, 0);
  await chmod(outDir, 0o700);
  const realOut = await realpath(outDir);
  const entries = await readdir(outDir);
  const artifacts = [];
  const rejected = [];
  let totalBytes = 0;
  let exceededLimit = false;

  for (const name of entries.sort()) {
    const full = path.join(outDir, name);
    const st = await lstat(full);
    if (st.isSymbolicLink() || st.isDirectory() || !st.isFile() || st.nlink !== 1) {
      rejected.push({ filename: name.slice(0, 255), reason: 'symlink_or_special' });
      continue;
    }
    const resolved = await realpath(full);
    if (path.dirname(resolved) !== realOut) {
      rejected.push({ filename: name.slice(0, 255), reason: 'symlink_or_special' });
      continue;
    }
    if (artifacts.length >= MAX_OUTPUT_FILES) {
      exceededLimit = true;
      break;
    }
    await chown(full, 0, 0);
    await chmod(full, 0o400);
    const handle = await open(full, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
    try {
      const fstat = await handle.stat();
      if (!fstat.isFile() || fstat.nlink !== 1 || fstat.ino !== st.ino || fstat.dev !== st.dev) {
        rejected.push({ filename: name.slice(0, 255), reason: 'symlink_or_special' });
        continue;
      }
      if (totalBytes + fstat.size > MAX_OUTPUT_BYTES) {
        exceededLimit = true;
        break;
      }
      const bytes = await handle.readFile();
      totalBytes += bytes.length;
      if (totalBytes > MAX_OUTPUT_BYTES) {
        exceededLimit = true;
        break;
      }
      const sha256 = createHash('sha256').update(bytes).digest('hex');
      artifacts.push({
        name: name.slice(0, 255),
        byte_size: bytes.length,
        sha256,
        bytes_base64: bytes.toString('base64'),
      });
    } finally {
      await handle.close();
    }
  }
  return { artifacts, rejected, exceededLimit };
}

export class SandboxExecutor {
  constructor({ onFatal }) {
    this.onFatal = onFatal;
    this.active = null;
    this.killTombstones = new Map();
  }

  pruneTombstones() {
    const now = Date.now();
    for (const [id, entry] of this.killTombstones) {
      if (entry.expires <= now) this.killTombstones.delete(id);
    }
  }

  killJob(jobId, scope) {
    this.pruneTombstones();
    const id = jobId.toLowerCase();
    // Authorize BEFORE mutating tombstones so cross-owner 403 calls can never poison kill state.
    if (this.active && this.active.jobId === id) {
      if (scope?.ownerId && this.active.ownerId !== scope.ownerId) {
        throw new HttpError(403, 'forbidden');
      }
      this.killTombstones.set(id, {
        expires: Date.now() + KILL_TOMBSTONE_TTL_MS,
        ownerId: scope?.ownerId ?? this.active.ownerId,
      });
      this.active.abort('killed');
      return { job_id: id, status: 'killing' };
    }
    const existing = this.killTombstones.get(id);
    if (existing && scope?.ownerId && existing.ownerId && existing.ownerId !== scope.ownerId) {
      throw new HttpError(403, 'forbidden');
    }
    // Record tombstone even before /jobs/execute registers the job to close kill-before-start races.
    this.killTombstones.set(id, {
      expires: Date.now() + KILL_TOMBSTONE_TTL_MS,
      ownerId: scope?.ownerId ?? existing?.ownerId ?? null,
    });
    return { job_id: id, status: 'acknowledged' };
  }

  async executeJob(body, requestSignal, scope) {
    const job = validateJobRequest(body);
    this.pruneTombstones();
    const tombstone = this.killTombstones.get(job.jobId);
    if (
      tombstone &&
      (!tombstone.ownerId || !scope?.ownerId || tombstone.ownerId === scope.ownerId)
    ) {
      this.killTombstones.delete(job.jobId);
      return {
        job_id: job.jobId,
        status: 'runtime_error',
        exit_code: 137,
        stdout: '',
        stderr: 'job killed before start',
        stdout_truncated: false,
        stderr_truncated: false,
        duration_ms: 0,
        artifacts: [],
        rejected_outputs: [],
      };
    }

    const jobRoot = path.join(JOBS_ROOT, job.jobId);
    const inDir = path.join(jobRoot, 'in');
    const outDir = path.join(jobRoot, 'out');
    const tmpDir = path.join(jobRoot, 'tmp');
    const scriptFile = path.join(jobRoot, job.runtime === 'python' ? 'script.py' : 'script.mjs');

    let killReason = null;
    let childPid = null;
    const abortState = (reason) => {
      if (!killReason) killReason = reason;
      if (childPid !== null) {
        try {
          process.kill(-childPid, 'SIGKILL');
        } catch {
          // Handled by final /proc sweep.
        }
      }
    };
    this.active = { jobId: job.jobId, ownerId: scope.ownerId, abort: abortState };
    const startedAt = Date.now();
    const stdout = { chunks: [], bytes: 0, truncated: false };
    const stderr = { chunks: [], bytes: 0, truncated: false };
    let exitCode = null;
    let exitSignal = null;
    let cleanupOk = false;

    const onDisconnect = () => abortState('killed');
    requestSignal.addEventListener('abort', onDisconnect, { once: true });

    try {
      await mkdir(JOBS_ROOT, { recursive: true, mode: 0o711 });
      await rm(jobRoot, { recursive: true, force: true });
      await mkdir(jobRoot, { mode: 0o711 });
      // Create inDir writable by controller (no CAP_DAC_OVERRIDE) until all inputs are written.
      await mkdir(inDir, { mode: 0o700 });
      await mkdir(outDir, { mode: 0o700 });
      await mkdir(tmpDir, { mode: 0o700 });

      for (const file of job.inputs) {
        const dest = path.join(inDir, file.name);
        await writeFile(dest, file.bytes, { mode: 0o440 });
        await chmod(dest, 0o440);
        await chown(dest, 0, JOB_GID);
      }
      await chmod(inDir, 0o550);
      await chown(inDir, 0, JOB_GID);

      await writeFile(scriptFile, job.code, { mode: 0o440 });
      await chmod(scriptFile, 0o440);
      await chown(scriptFile, 0, JOB_GID);

      // Apply mode BEFORE chown: controller has CAP_CHOWN without CAP_FOWNER.
      await chmod(outDir, 0o700);
      await chown(outDir, JOB_UID, JOB_GID);
      await chmod(tmpDir, 0o700);
      await chown(tmpDir, JOB_UID, JOB_GID);

      // Re-check tombstone immediately before spawn.
      const preSpawnTombstone = this.killTombstones.get(job.jobId);
      if (
        (preSpawnTombstone &&
          (!preSpawnTombstone.ownerId ||
            !scope?.ownerId ||
            preSpawnTombstone.ownerId === scope.ownerId)) ||
        requestSignal.aborted
      ) {
        killReason = 'killed';
      } else {
        const runtimeCmd = job.runtime === 'python' ? '/opt/venv/bin/python3' : 'node';
        const child = spawn(
          'setpriv',
          [
            `--reuid=${JOB_UID}`,
            `--regid=${JOB_GID}`,
            '--clear-groups',
            '--no-new-privs',
            '--',
            '/usr/bin/env',
            `--chdir=${outDir}`,
            runtimeCmd,
            scriptFile,
          ],
          {
            // Controller lacks CAP_DAC_OVERRIDE, so spawn starts in jobRoot (0711) and `env --chdir`
            // switches into outDir (10003:10003 0700) strictly after setpriv drops privileges.
            cwd: jobRoot,
            detached: true,
            stdio: ['ignore', 'pipe', 'pipe'],
            env: {
              PATH: '/opt/venv/bin:/usr/local/bin:/usr/bin:/bin',
              HOME: tmpDir,
              TMPDIR: tmpDir,
              MPLCONFIGDIR: path.join(tmpDir, 'mpl'),
              MPLBACKEND: 'Agg',
              PYTHONDONTWRITEBYTECODE: '1',
              NODE_NO_WARNINGS: '1',
              PYTHONNOUSERSITE: '1',
              WORK_IN: inDir,
              WORK_OUT: outDir,
            },
          },
        );
        childPid = child.pid ?? null;

        const timer = setTimeout(() => abortState('timeout'), job.timeoutMs);
        timer.unref?.();

        child.stdout.on('data', (chunk) => appendBounded(stdout, chunk));
        child.stderr.on('data', (chunk) => appendBounded(stderr, chunk));

        let exited;
        const closePromise = new Promise((resolve) => {
          child.once('close', resolve);
        });
        await new Promise((resolve) => {
          child.once('error', (error) => {
            appendBounded(stderr, Buffer.from(error.message));
            exitCode = 127;
            exited = true;
            resolve();
          });
          // Wait on `exit` (not `close`) so a detached setsid orphan holding inherited
          // stdout/stderr FDs can never block the /proc uid=10003 reap sweep below.
          child.once('exit', (code, signal) => {
            exitCode = code;
            exitSignal = signal;
            exited = true;
            resolve();
          });
        });
        clearTimeout(timer);

        // Step 1: guarantee child and ALL uid=10003 descendants are dead before reading out/ or pipes.
        const reaped = await terminateAllJobProcesses(childPid);
        if (!reaped) {
          this.onFatal('failed to terminate job uid processes');
          throw new HttpError(500, 'cleanup_failed');
        }
        if (exited) {
          await Promise.race([
            closePromise,
            new Promise((resolve) => setTimeout(resolve, 250).unref?.()),
          ]);
          child.stdout.destroy();
          child.stderr.destroy();
        }
      }

      // Re-verify zero surviving uid=10003 processes (covers pre-spawn abort path too).
      const reaped = await terminateAllJobProcesses(childPid);
      if (!reaped) {
        this.onFatal('failed to terminate job uid processes');
        throw new HttpError(500, 'cleanup_failed');
      }

      const durationMs = Date.now() - startedAt;
      let status = 'ok';
      if (killReason === 'timeout') status = 'timeout';
      else if (killReason === 'killed') status = 'runtime_error';
      else if (exitSignal === 'SIGKILL' || exitCode === 137) status = 'oom';
      else if (exitCode !== 0) status = 'runtime_error';

      let collected = { artifacts: [], rejected: [], exceededLimit: false };
      if (status === 'ok') {
        collected = await collectOutputs(outDir);
        if (collected.exceededLimit) {
          status = 'output_limit_exceeded';
          collected.artifacts = [];
        }
      }

      const response = {
        job_id: job.jobId,
        status,
        exit_code: exitCode ?? 137,
        stdout: decodeBounded(stdout),
        stderr: decodeBounded(stderr),
        stdout_truncated: stdout.truncated,
        stderr_truncated: stderr.truncated,
        duration_ms: durationMs,
        artifacts: collected.artifacts,
        rejected_outputs: collected.rejected,
      };
      if (Buffer.byteLength(JSON.stringify(response), 'utf8') > MAX_RESPONSE_BYTES) {
        return {
          ...response,
          status: 'output_limit_exceeded',
          artifacts: [],
        };
      }
      return response;
    } finally {
      requestSignal.removeEventListener('abort', onDisconnect);
      this.active = null;
      this.killTombstones.delete(job.jobId);
      try {
        const reaped = await terminateAllJobProcesses(childPid);
        if (reaped) {
          await reclaimTreeNoFollow(jobRoot).catch((error) => {
            if (error.code !== 'ENOENT') throw error;
          });
          await rm(jobRoot, { recursive: true, force: true });
          cleanupOk = true;
        } else {
          console.error('[code-runner] fatal cleanup failure: surviving job process');
        }
      } catch (error) {
        console.error('[code-runner] fatal cleanup failure:', error?.message ?? 'unknown');
      }
      if (!cleanupOk) {
        this.onFatal('job directory cleanup failed');
      }
    }
  }
}

// HMAC-authenticated Unix socket client for the isolated `apps/code-runner` service (#399 Phase 2).
// Reuses `runnerHeaders` from browser-runner-auth; never falls back to host process execution.
import {
  SANDBOX_MAX_REQUEST_BYTES,
  SANDBOX_MAX_RESPONSE_BYTES,
  type SandboxRunStatus,
  type SandboxRuntime,
} from '@along/contracts';
import { runnerHeaders, type RunnerScope } from './browser-runner-auth.js';

const MIN_SECRET_BYTES = 32;
const KILL_TIMEOUT_MS = 3_000;

export interface CodeRunnerInputFile {
  name: string;
  sha256: string;
  content_base64: string;
}

export interface CodeRunnerExecuteRequest {
  job_id: string;
  runtime: SandboxRuntime;
  code: string;
  timeout_ms: number;
  inputs: CodeRunnerInputFile[];
}

export interface CodeRunnerArtifact {
  name: string;
  byte_size: number;
  sha256: string;
  bytes_base64: string;
}

export interface CodeRunnerExecuteResponse {
  job_id: string;
  status: SandboxRunStatus;
  exit_code: number;
  stdout: string;
  stderr: string;
  stdout_truncated: boolean;
  stderr_truncated: boolean;
  duration_ms: number;
  artifacts: CodeRunnerArtifact[];
  rejected_outputs: Array<{
    filename: string;
    reason:
      | 'disallowed_type'
      | 'magic_mismatch'
      | 'invalid_utf8'
      | 'symlink_or_special'
      | 'size_limit';
  }>;
}

/** Explicit HTTP/pre-dispatch rejection from code-runner proving no job was started. */
export class CodeRunnerRejectedError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
  ) {
    super(`sandbox runner rejected request (${status}: ${code})`);
    this.name = 'CodeRunnerRejectedError';
  }
}

function sandboxConfig(): { socketPath: string; secret: string } | null {
  const socketPath = process.env.SANDBOX_RUNNER_SOCKET?.trim();
  const secret = process.env.SANDBOX_RUNNER_AUTH_SECRET;
  if (!socketPath || typeof secret !== 'string') return null;
  if (Buffer.byteLength(secret.trim(), 'utf8') < MIN_SECRET_BYTES) return null;
  return { socketPath, secret };
}

export function codeRunnerConfigured(): boolean {
  return sandboxConfig() !== null;
}

async function readBoundedResponse(response: Response, limit: number): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return '';
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      total += next.value.byteLength;
      if (total > limit) {
        await reader.cancel().catch(() => undefined);
        throw new Error('sandbox response exceeded limit');
      }
      chunks.push(next.value);
    }
    return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, total));
  } finally {
    reader.releaseLock();
  }
}

export async function executeSandboxJob(
  input: CodeRunnerExecuteRequest,
  signal: AbortSignal,
  scope: RunnerScope,
): Promise<CodeRunnerExecuteResponse> {
  const config = sandboxConfig();
  if (!config) throw new CodeRunnerRejectedError(503, 'unavailable');
  const path = '/jobs/execute';
  const body = JSON.stringify(input);
  if (Buffer.byteLength(body, 'utf8') > SANDBOX_MAX_REQUEST_BYTES) {
    throw new CodeRunnerRejectedError(413, 'request_too_large');
  }
  const response = await fetch(`http://code-runner${path}`, {
    unix: config.socketPath,
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...runnerHeaders(config.secret, path, body, scope),
    },
    body,
    redirect: 'error',
    signal,
  });
  if (!response.ok) {
    const errorText = await readBoundedResponse(response, 4096).catch(() => '');
    let code = 'rejected';
    try {
      const parsedError = JSON.parse(errorText) as { error?: unknown };
      if (typeof parsedError?.error === 'string') code = parsedError.error;
    } catch {
      // Keep default code.
    }
    if (
      response.status === 400 ||
      response.status === 401 ||
      response.status === 413 ||
      response.status === 503
    ) {
      throw new CodeRunnerRejectedError(response.status, code);
    }
    throw new Error(`sandbox runner failed (${response.status}: ${code})`);
  }
  const text = await readBoundedResponse(response, SANDBOX_MAX_RESPONSE_BYTES);
  const parsed = JSON.parse(text) as CodeRunnerExecuteResponse;
  if (
    !parsed ||
    typeof parsed !== 'object' ||
    parsed.job_id !== input.job_id ||
    !['ok', 'timeout', 'oom', 'runtime_error', 'output_limit_exceeded'].includes(parsed.status) ||
    !Array.isArray(parsed.artifacts) ||
    !Array.isArray(parsed.rejected_outputs)
  ) {
    throw new Error('invalid sandbox runner response');
  }
  return parsed;
}

/**
 * Send an idempotent kill signal using an independent short timeout signal (never reusing
 * the caller's already-aborted execution signal) so hanging jobs are always terminated.
 */
export async function killSandboxJob(jobId: string, scope: RunnerScope): Promise<void> {
  const config = sandboxConfig();
  if (!config) return;
  const path = `/jobs/${jobId.toLowerCase()}/kill`;
  const body = '{}';
  try {
    const response = await fetch(`http://code-runner${path}`, {
      unix: config.socketPath,
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...runnerHeaders(config.secret, path, body, scope),
      },
      body,
      redirect: 'error',
      signal: AbortSignal.timeout(KILL_TIMEOUT_MS),
    });
    await response.body?.cancel().catch(() => undefined);
  } catch {
    // Best-effort abort; caller remains in unknown state until runner confirms termination.
  }
}

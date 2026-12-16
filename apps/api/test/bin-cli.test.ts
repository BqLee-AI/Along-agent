import { describe, expect, it } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const apiRoot = fileURLToPath(new URL('..', import.meta.url));
const validOwnerId = '11111111-1111-4111-8111-111111111111';

function runBin(script: string, args: readonly string[] = [], input?: string) {
  const env = { ...process.env };
  delete env.DATABASE_URL;
  const result = spawnSync(process.execPath, ['--no-env-file', `src/bin/${script}`, ...args], {
    cwd: apiRoot,
    env,
    input,
    encoding: 'utf8',
    timeout: 15_000,
  });
  if (result.error) throw result.error;
  return {
    status: result.status,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
  };
}

describe('API bin CLI argument, stdin, and database-requirement boundaries', () => {
  it.each([
    { label: 'missing owner UUID argument', args: [], input: '{}' },
    { label: 'malformed owner UUID argument', args: ['not-a-uuid'], input: '{}' },
    {
      label: 'extra positional argument',
      args: [validOwnerId, 'extra-arg'],
      input: JSON.stringify({
        name: 'Provider',
        base_url: 'https://model.example/v1',
        api_key: null,
        model_id: 'gpt',
      }),
    },
    { label: 'invalid JSON on stdin', args: [validOwnerId], input: '{broken' },
    { label: 'array payload on stdin', args: [validOwnerId], input: '[]' },
    {
      label: 'unexpected extra field in provider JSON',
      args: [validOwnerId],
      input: JSON.stringify({
        name: 'Provider',
        base_url: 'https://model.example/v1',
        api_key: null,
        model_id: 'gpt',
        extra: true,
      }),
    },
    {
      label: 'oversized provider name (>200 chars)',
      args: [validOwnerId],
      input: JSON.stringify({
        name: 'a'.repeat(201),
        base_url: 'https://model.example/v1',
        api_key: null,
        model_id: 'gpt',
      }),
    },
    {
      label: 'stdin exceeding 32 KiB limit',
      args: [validOwnerId],
      input: 'x'.repeat(32_769),
    },
    {
      label: 'valid payload when DATABASE_URL is absent',
      args: [validOwnerId],
      input: JSON.stringify({
        name: 'Provider',
        base_url: 'https://model.example/v1',
        api_key: 'sk-test-never-echoed',
        model_id: 'gpt',
      }),
    },
  ])(
    'import-model-provider rejects $label without leaking secrets to output',
    ({ args, input }) => {
      const res = runBin('import-model-provider.ts', [...args], input);
      expect(res.status).toBe(1);
      expect(res.stderr).toContain('Provider import failed');
      expect(res.stdout).not.toContain('sk-test-never-echoed');
      expect(res.stderr).not.toContain('sk-test-never-echoed');
    },
  );

  it.each([
    {
      label: 'seed-session requires DATABASE_URL',
      script: 'seed-session.ts',
      input: undefined,
      expectedStderr: 'DATABASE_URL is required',
    },
    {
      label: 'release-inspection requires DATABASE_URL',
      script: 'release-inspection.ts',
      input: undefined,
      expectedStderr: 'DATABASE_REQUIRED',
    },
    {
      label: 'release-stop requires DATABASE_URL',
      script: 'release-stop.ts',
      input: '{}',
      expectedStderr: 'DATABASE_REQUIRED',
    },
    {
      label: 'release-waiting-detail rejects invalid runId UUID before touching DB',
      script: 'release-waiting-detail.ts',
      input: JSON.stringify({ runId: 'not-a-uuid' }),
      expectedStderr: 'Invalid uuid',
    },
    {
      label: 'release-waiting-detail requires DATABASE_URL after valid runId UUID',
      script: 'release-waiting-detail.ts',
      input: JSON.stringify({ runId: validOwnerId }),
      expectedStderr: 'DATABASE_REQUIRED',
    },
  ])('$label', ({ script, input, expectedStderr }) => {
    const res = runBin(script, [], input);
    expect(res.status).not.toBe(0);
    expect(res.stderr).toContain(expectedStderr);
  });
});

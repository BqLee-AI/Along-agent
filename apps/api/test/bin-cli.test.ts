import { describe, expect, it } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  MAX_PROVIDER_IMPORT_STDIN_BYTES,
  parseImportOwnerId,
  readProviderImportPayload,
} from '../src/bin/import-model-provider.js';

const apiRoot = fileURLToPath(new URL('..', import.meta.url));
const validOwnerId = '11111111-1111-4111-8111-111111111111';
const basePayload = {
  name: 'Provider',
  base_url: 'https://model.example/v1',
  api_key: 'sk-test-never-echoed',
  model_id: 'gpt',
};

async function* chunksOf(text: string, chunkSize = 4096): AsyncGenerator<Buffer> {
  const bytes = Buffer.from(text, 'utf8');
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    yield bytes.subarray(offset, offset + chunkSize);
  }
}

function sizedValidProviderJson(totalBytes: number): string {
  // Build a structurally valid provider JSON payload whose UTF-8 byte length equals totalBytes exactly.
  const template = JSON.stringify({ ...basePayload, model_id: '' });
  const padLength = totalBytes - Buffer.byteLength(template, 'utf8');
  if (padLength < 1) throw new Error('totalBytes too small for valid provider JSON');
  const raw = JSON.stringify({ ...basePayload, model_id: 'm'.repeat(padLength) });
  expect(Buffer.byteLength(raw, 'utf8')).toBe(totalBytes);
  return raw;
}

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

describe('provider import CLI argument and stdin validation boundaries', () => {
  it('accepts a valid owner UUID with exact positional arity on non-TTY stdin', () => {
    expect(parseImportOwnerId(['bun', 'import-model-provider.ts', validOwnerId], false)).toBe(
      validOwnerId,
    );
  });

  it.each([
    {
      label: 'missing owner UUID argument',
      argv: ['bun', 'import-model-provider.ts'],
      isTTY: false,
    },
    {
      label: 'malformed owner UUID argument',
      argv: ['bun', 'import-model-provider.ts', 'not-a-uuid'],
      isTTY: false,
    },
    {
      label: 'extra positional argument',
      argv: ['bun', 'import-model-provider.ts', validOwnerId, 'extra-arg'],
      isTTY: false,
    },
    {
      label: 'interactive TTY stdin',
      argv: ['bun', 'import-model-provider.ts', validOwnerId],
      isTTY: true,
    },
  ])('rejects $label with invalid invocation', ({ argv, isTTY }) => {
    expect(() => parseImportOwnerId(argv, isTTY)).toThrow('invalid invocation');
  });

  it.each([
    {
      label: 'standard provider payload with string api_key',
      raw: JSON.stringify(basePayload),
      expected: basePayload,
    },
    {
      label: 'provider payload with null api_key',
      raw: JSON.stringify({ ...basePayload, api_key: null }),
      expected: { ...basePayload, api_key: null },
    },
    {
      label: 'exact field length maxima (name=200, base_url=2048, api_key=16384)',
      raw: JSON.stringify({
        name: 'n'.repeat(200),
        base_url: 'https://model.example/' + 'u'.repeat(2048 - 'https://model.example/'.length),
        api_key: 'k'.repeat(16384),
        model_id: 'gpt',
      }),
      expected: {
        name: 'n'.repeat(200),
        base_url: 'https://model.example/' + 'u'.repeat(2048 - 'https://model.example/'.length),
        api_key: 'k'.repeat(16384),
        model_id: 'gpt',
      },
    },
  ])('accepts valid $label', async ({ raw, expected }) => {
    await expect(readProviderImportPayload(chunksOf(raw))).resolves.toEqual(expected);
  });

  it('accepts a structurally valid JSON payload at the exact 32,768-byte limit and rejects 32,769 bytes', async () => {
    const atLimit = sizedValidProviderJson(MAX_PROVIDER_IMPORT_STDIN_BYTES);
    const parsed = await readProviderImportPayload(chunksOf(atLimit, 1024));
    expect(parsed.name).toBe(basePayload.name);
    expect(parsed.model_id.length).toBeGreaterThan(32_000);

    const overLimit = sizedValidProviderJson(MAX_PROVIDER_IMPORT_STDIN_BYTES + 1);
    await expect(readProviderImportPayload(chunksOf(overLimit, 1024))).rejects.toThrow(
      'input too large',
    );
  });

  it.each([
    { label: 'malformed JSON syntax', raw: '{broken', expectedError: SyntaxError },
    { label: 'array payload instead of object', raw: '[]', expectedError: 'invalid input' },
    {
      label: 'missing required field',
      raw: JSON.stringify({
        name: 'Provider',
        base_url: 'https://model.example/v1',
        api_key: null,
      }),
      expectedError: 'invalid input',
    },
    {
      label: 'unexpected extra field',
      raw: JSON.stringify({ ...basePayload, extra: true }),
      expectedError: 'invalid input',
    },
    {
      label: 'provider name exceeding 200 characters',
      raw: JSON.stringify({ ...basePayload, name: 'a'.repeat(201) }),
      expectedError: 'invalid input',
    },
    {
      label: 'base_url exceeding 2048 characters',
      raw: JSON.stringify({
        ...basePayload,
        base_url: 'https://model.example/' + 'u'.repeat(2040),
      }),
      expectedError: 'invalid input',
    },
    {
      label: 'api_key exceeding 16384 characters',
      raw: JSON.stringify({ ...basePayload, api_key: 'k'.repeat(16385) }),
      expectedError: 'invalid input',
    },
    {
      label: 'non-string model_id',
      raw: JSON.stringify({ ...basePayload, model_id: 123 }),
      expectedError: 'invalid input',
    },
  ])('rejects $label cleanly', async ({ raw, expectedError }) => {
    await expect(readProviderImportPayload(chunksOf(raw))).rejects.toThrow(expectedError);
  });
});

describe('API bin CLI subprocess exit and redaction contracts', () => {
  it.each([
    {
      label: 'valid payload with secret when DATABASE_URL is absent',
      args: [validOwnerId],
      input: JSON.stringify(basePayload),
    },
    {
      label: 'invalid payload containing a secret token',
      args: [validOwnerId],
      input: JSON.stringify({ ...basePayload, extra: true }),
    },
  ])(
    'import-model-provider exits with redacted error and never echoes secrets for $label',
    ({ args, input }) => {
      const res = runBin('import-model-provider.ts', args, input);
      expect(res.status).toBe(1);
      expect(res.stderr.trim()).toBe('Provider import failed');
      expect(res.stdout).not.toContain(basePayload.api_key);
      expect(res.stderr).not.toContain(basePayload.api_key);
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

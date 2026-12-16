import { describe, expect, it } from 'bun:test';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isSourceFirstReceiptValid, planLaneSteps } from '../ci/checks.mjs';
import { computeMigrationPrefixKey } from './fixtures/history-template.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const node = process.execPath;

function run(script: string, target: string): { code: number; output: string } {
  try {
    const output = execFileSync(node, [join(root, 'scripts', script), target], {
      encoding: 'utf8',
    });
    return { code: 0, output };
  } catch (error) {
    const err = error as { status?: number; stdout?: string; stderr?: string };
    return { code: err.status ?? 1, output: `${err.stdout ?? ''}${err.stderr ?? ''}` };
  }
}

describe('governance scripts', () => {
  it('gate manifest passes on repo root', () => {
    expect(run('check-gate-manifest.mjs', root).code).toBe(0);
  });

  it('gate manifest fails on deferred fixture', () => {
    const target = join(root, 'scripts', 'fixtures', 'gates-deferred-only');
    expect(run('check-gate-manifest.mjs', target).code).toBe(1);
  });

  it('frozen names pass on repo root', () => {
    expect(run('check-frozen-names.mjs', root).code).toBe(0);
  });

  it('frozen names catch fixture violation', () => {
    const target = join(root, 'scripts', 'fixtures', 'frozen-bad-only');
    expect(run('check-frozen-names.mjs', target).code).toBe(1);
  });

  it.each([
    'apps/api/src/probe.ts',
    'apps/web/src/probe.ts',
    'packages/contracts/src/probe.ts',
    'infra/migrations/9999_probe.sql',
  ])('common CI rejects frozen aliases in %s without selecting tooling', (path) => {
    const target = mkdtempSync(join(tmpdir(), 'along-common-gates-'));
    try {
      for (const script of ['ci/checks.mjs', 'check-frozen-names.mjs']) {
        const destination = join(target, 'scripts', script);
        mkdirSync(dirname(destination), { recursive: true });
        copyFileSync(join(root, 'scripts', script), destination);
      }
      mkdirSync(dirname(join(target, path)), { recursive: true });
      writeFileSync(
        join(target, path),
        path.endsWith('.sql')
          ? "SELECT 'SERVICE_NOT_READY';\n"
          : 'export const code = "SERVICE_NOT_READY";\n',
      );
      const result = spawnSync(
        process.execPath,
        [join(target, 'scripts/ci/checks.mjs'), 'common'],
        { cwd: target, encoding: 'utf8' },
      );
      expect(result.status).toBe(1);
      expect(result.stderr).toContain(
        path.replaceAll('/', process.platform === 'win32' ? '\\' : '/'),
      );
      expect(result.stderr).toContain('SERVICE_NOT_READY');
    } finally {
      rmSync(target, { recursive: true, force: true });
    }
  });

  it('copy scan passes on repo root', () => {
    expect(run('scan-copy-claims.mjs', root).code).toBe(0);
  });

  it('copy scan catches fixture violation', () => {
    const target = join(root, 'scripts', 'fixtures', 'copy-bad-only');
    expect(run('scan-copy-claims.mjs', target).code).toBe(1);
  });

  it('copy scan allows negated disclaimers', () => {
    const target = mkdtempSync(join(tmpdir(), 'copy-neg-'));
    writeFileSync(join(target, 'note.md'), '口径只说已记录步骤，不承诺必达，也不保证送达。');
    expect(run('scan-copy-claims.mjs', target).code).toBe(0);
  });

  it('copy scan skips test directories', () => {
    const target = mkdtempSync(join(tmpdir(), 'copy-testdir-'));
    mkdirSync(join(target, 'test'), { recursive: true });
    writeFileSync(join(target, 'test', 'reject.test.ts'), 'const claim = "必达";');
    expect(run('scan-copy-claims.mjs', target).code).toBe(0);
  });

  it('permits exactly account migration 0017 without broadening identity ownership', () => {
    for (const [name, accepted] of [
      ['0017_identity_account_access.sql', true],
      ['0016_identity_account_access.sql', false],
      ['0018_identity_account_access.sql', false],
      ['0017_identity_unapproved_change.sql', false],
    ] as const) {
      const target = mkdtempSync(join(tmpdir(), 'migration-account-'));
      try {
        mkdirSync(join(target, 'infra', 'migrations'), { recursive: true });
        writeFileSync(join(target, 'infra', 'migrations', name), 'BEGIN; COMMIT;');
        expect(run('check-migrations.mjs', target).code === 0).toBe(accepted);
      } finally {
        rmSync(target, { recursive: true, force: true });
      }
    }
  });

  it('permits exactly conversation history migration 0018 without broadening ownership', () => {
    for (const [name, accepted] of [
      ['0018_conversation_history.sql', true],
      ['0015_conversation_history.sql', false],
      ['0017_conversation_history.sql', false],
      ['0019_conversation_history.sql', false],
      ['0018_conversation_unapproved_change.sql', false],
    ] as const) {
      const target = mkdtempSync(join(tmpdir(), 'migration-history-'));
      try {
        mkdirSync(join(target, 'infra', 'migrations'), { recursive: true });
        writeFileSync(join(target, 'infra', 'migrations', name), 'BEGIN; COMMIT;');
        expect(run('check-migrations.mjs', target).code === 0).toBe(accepted);
      } finally {
        rmSync(target, { recursive: true, force: true });
      }
    }
  });

  it('permits exactly context policy migration 0019 without broadening ownership', () => {
    for (const [name, accepted] of [
      ['0019_conversation_context_policies.sql', true],
      ['0018_conversation_context_policies.sql', false],
      ['0020_conversation_context_policies.sql', false],
      ['0019_conversation_unapproved_change.sql', false],
    ] as const) {
      const target = mkdtempSync(join(tmpdir(), 'migration-context-'));
      try {
        mkdirSync(join(target, 'infra', 'migrations'), { recursive: true });
        writeFileSync(join(target, 'infra', 'migrations', name), 'BEGIN; COMMIT;');
        expect(run('check-migrations.mjs', target).code === 0).toBe(accepted);
      } finally {
        rmSync(target, { recursive: true, force: true });
      }
    }
  });
  it('permits exactly readonly routing migration 0020 without broadening conversation ownership', () => {
    for (const [name, accepted] of [
      ['0020_conversation_readonly_routing.sql', true],
      ['0019_conversation_readonly_routing.sql', false],
      ['0021_conversation_readonly_routing.sql', false],
      ['0020_conversation_unapproved_change.sql', false],
    ] as const) {
      const target = mkdtempSync(join(tmpdir(), 'migration-routing-'));
      try {
        mkdirSync(join(target, 'infra', 'migrations'), { recursive: true });
        writeFileSync(join(target, 'infra', 'migrations', name), 'BEGIN; COMMIT;');
        expect(run('check-migrations.mjs', target).code === 0).toBe(accepted);
      } finally {
        rmSync(target, { recursive: true, force: true });
      }
    }
  });
  it('permits only the reviewed invited account migration and rejects duplicate sequences', () => {
    for (const [names, accepted] of [
      [['0024_invited_accounts.sql'], true],
      [['0023_invited_accounts.sql'], false],
      [['0025_invited_accounts.sql'], false],
      [['0024_invited_unapproved.sql'], false],
      [['0024_identity_invited_accounts.sql'], false],
      [['0023_tasks_direct_creation.sql', '0024_invited_accounts.sql'], true],
      [['0024_invited_accounts.sql', '0024_commitments_duplicate.sql'], false],
    ] as const) {
      const target = mkdtempSync(join(tmpdir(), 'migration-invited-'));
      try {
        mkdirSync(join(target, 'infra', 'migrations'), { recursive: true });
        for (const name of names)
          writeFileSync(join(target, 'infra', 'migrations', name), 'BEGIN; COMMIT;');
        expect(run('check-migrations.mjs', target).code === 0).toBe(accepted);
      } finally {
        rmSync(target, { recursive: true, force: true });
      }
    }
  });
});

describe('CI checks same-job source-first deduplication', () => {
  const workflowPath = join(root, '.github', 'workflows', 'ci.yml');

  it('keeps full Web checks when source-first did not run (Web-only or ancestor reuse leaving Web-only)', () => {
    const env = { CI_CHECK_INPUTS_BUILT: '1' };
    expect(isSourceFirstReceiptValid(env)).toBe(false);
    const webSteps = planLaneSteps('web', env);
    expect(webSteps.map((s) => s.kind)).toEqual([
      'lint',
      'lint',
      'typecheck',
      'typecheck',
      'unit',
      'unit',
      'boundaries',
      'app-build',
      'app-build',
    ]);
  });

  it.each([
    { label: 'missing receipt path', payload: null, sha: 'abc123' },
    { label: 'non-existent receipt file', payload: undefined, sha: 'abc123' },
    { label: 'malformed JSON receipt', payload: '{not-json', sha: 'abc123' },
    {
      label: 'unverified receipt',
      payload: JSON.stringify({ sha: 'abc123', job: 'checks', verified: false }),
      sha: 'abc123',
    },
    {
      label: 'wrong job receipt',
      payload: JSON.stringify({ sha: 'abc123', job: 'database', verified: true }),
      sha: 'abc123',
    },
    {
      label: 'SHA mismatch (cross-commit / forged receipt)',
      payload: JSON.stringify({ sha: 'other-sha', job: 'checks', verified: true }),
      sha: 'abc123',
    },
  ])('fails closed and runs full lane on $label', ({ payload, sha }) => {
    const dir = mkdtempSync(join(tmpdir(), 'along-checks-receipt-'));
    try {
      const receiptPath = join(dir, 'receipt.json');
      if (typeof payload === 'string') writeFileSync(receiptPath, payload);
      const env = {
        CI_CHECK_INPUTS_BUILT: '1',
        GITHUB_SHA: sha,
        ...(payload === null ? {} : { CI_SOURCE_FIRST_RECEIPT: receiptPath }),
      };
      expect(isSourceFirstReceiptValid(env)).toBe(false);
      expect(planLaneSteps('api', env).map((s) => s.kind)).toEqual([
        'lint',
        'typecheck',
        'unit',
        'boundaries',
      ]);
      expect(planLaneSteps('tooling', env).map((s) => s.kind)).toEqual([
        'lint',
        'unit',
        'governance',
        'governance',
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('deduplicates only equivalent lint/unit/boundaries when same-job source-first receipt is valid and never empties tooling', () => {
    const dir = mkdtempSync(join(tmpdir(), 'along-checks-valid-receipt-'));
    try {
      const receiptPath = join(dir, 'along-source-first-verified.json');
      const sha = 'a'.repeat(40);
      writeFileSync(receiptPath, JSON.stringify({ sha, job: 'checks', verified: true }));
      const env = {
        CI_CHECK_INPUTS_BUILT: '1',
        GITHUB_SHA: sha,
        CI_SOURCE_FIRST_RECEIPT: receiptPath,
      };
      expect(isSourceFirstReceiptValid(env)).toBe(true);
      expect(planLaneSteps('web', env).map((s) => s.kind)).toEqual([
        'typecheck',
        'typecheck',
        'app-build',
        'app-build',
      ]);
      expect(planLaneSteps('api', env).map((s) => s.kind)).toEqual(['typecheck']);
      expect(planLaneSteps('packages', env).map((s) => s.kind)).toEqual(['typecheck']);
      const toolingSteps = planLaneSteps('tooling', env);
      expect(toolingSteps.map((s) => s.kind)).toEqual(['governance', 'governance']);
      expect(toolingSteps.map((s) => s.args[0])).toEqual([
        'scripts/check-gate-manifest.mjs',
        'scripts/check-gates-executable.mjs',
      ]);
      expect(planLaneSteps('common', env)).toHaveLength(4);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('workflow preserves pre/post no-dist source-first step with receipt and drops duplicate third verify', () => {
    const ciYaml = readFileSync(workflowPath, 'utf8');
    expect(ciYaml).toContain('Verify source-first unit and gates without dist');
    expect(ciYaml).toContain('bun run verify -- --skip typecheck');
    expect(ciYaml).toContain('CI_SOURCE_FIRST_RECEIPT=');
    expect(ciYaml).not.toContain('Verify full local gate chain');
  });
});

describe('history migration prefix template content-hash key', () => {
  it('distinguishes SQL byte changes, line endings, file additions, and historical variants', async () => {
    const baseDir = mkdtempSync(join(tmpdir(), 'along-hist-key-base-'));
    const sameDir = mkdtempSync(join(tmpdir(), 'along-hist-key-same-'));
    const crlfDir = mkdtempSync(join(tmpdir(), 'along-hist-key-crlf-'));
    const editedDir = mkdtempSync(join(tmpdir(), 'along-hist-key-edit-'));
    const extraDir = mkdtempSync(join(tmpdir(), 'along-hist-key-extra-'));
    const emptyDir = mkdtempSync(join(tmpdir(), 'along-hist-key-empty-'));
    try {
      const sql0001 = 'CREATE TABLE demo (id int);\n';
      const sql0002 = 'ALTER TABLE demo ADD COLUMN note text;\n';
      for (const dir of [baseDir, sameDir, extraDir]) {
        writeFileSync(join(dir, '0001_init.sql'), sql0001);
        writeFileSync(join(dir, '0002_note.sql'), sql0002);
      }
      writeFileSync(join(crlfDir, '0001_init.sql'), sql0001.replaceAll('\n', '\r\n'));
      writeFileSync(join(crlfDir, '0002_note.sql'), sql0002.replaceAll('\n', '\r\n'));
      writeFileSync(join(editedDir, '0001_init.sql'), sql0001);
      writeFileSync(join(editedDir, '0002_note.sql'), `${sql0002} `);
      writeFileSync(join(extraDir, '0003_extra.sql'), 'CREATE INDEX demo_id_idx ON demo(id);\n');

      const kBase = await computeMigrationPrefixKey(baseDir);
      const kSame = await computeMigrationPrefixKey(sameDir);
      const kCrlf = await computeMigrationPrefixKey(crlfDir);
      const kEdit = await computeMigrationPrefixKey(editedDir);
      const kExtra = await computeMigrationPrefixKey(extraDir);
      const kVariant = await computeMigrationPrefixKey(baseDir, 'legacy-0024');

      expect(kSame.templateName).toBe(kBase.templateName);
      expect(kCrlf.templateName).not.toBe(kBase.templateName);
      expect(kEdit.templateName).not.toBe(kBase.templateName);
      expect(kExtra.templateName).not.toBe(kBase.templateName);
      expect(kVariant.templateName).not.toBe(kBase.templateName);
      await expect(computeMigrationPrefixKey(emptyDir)).rejects.toThrow('No .sql migration files');
    } finally {
      for (const dir of [baseDir, sameDir, crlfDir, editedDir, extraDir, emptyDir]) {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });
});

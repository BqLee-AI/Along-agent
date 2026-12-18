import { describe, expect, it } from 'bun:test';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isSourceFirstReceiptValid, planLaneSteps } from '../ci/checks.mjs';
import { REQUIRED_WEB_E2E_JOURNEYS, verifyWebE2eJunit } from '../ci/verify-web-e2e-report.mjs';
import {
  createIdempotentShutdown,
  createLifecycleCoordinator,
  StartupAbortedError,
} from '../ci/web-e2e-host.js';
import {
  computeMigrationPrefixKey,
  ensureAndCloneFromPrefix,
  type AdminSqlClient,
  type HistoryTemplateDriver,
} from './fixtures/history-template.js';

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

  it('resolves active Markdown targets in the repository', () => {
    const result = run('check-docs-links.mjs', root);
    expect(result.code, result.output).toBe(0);
  });

  it('checks local files and directories without following examples, archives or draft links', () => {
    const target = mkdtempSync(join(tmpdir(), 'along-doc-links-'));
    try {
      for (const path of ['docs/archive/old.md', 'openspec/changes/draft/proposal.md']) {
        mkdirSync(dirname(join(target, path)), { recursive: true });
        writeFileSync(join(target, path), '[old](missing.md)');
      }
      writeFileSync(join(target, 'docs', 'real file.md'), '# Target');
      writeFileSync(
        join(target, 'README.md'),
        [
          '[file](docs/real%20file.md#heading) [dir](docs/) [anchor](#section)',
          '[web](https://example.org) [contact](mailto:example@example.org)',
          '````md',
          '```',
          '[example](missing.md)',
          '````',
          '  ~~~text',
          '[example](missing.md)',
          '  ~~~',
          '`[sample](missing.md)`',
        ].join('\n'),
      );
      const result = run('check-docs-links.mjs', target);
      expect(result.code, result.output).toBe(0);
    } finally {
      rmSync(target, { recursive: true, force: true });
    }
  });

  it('reports every broken target with its source, including links after code fences', () => {
    const target = mkdtempSync(join(tmpdir(), 'along-broken-links-'));
    try {
      const files = [
        'SECURITY.md',
        'docs/nested/guide.md',
        'openspec/README.md',
        'openspec/specs/example/spec.md',
        'apps/example/README.md',
        'packages/example/README.md',
        'infra/migrations/README.md',
      ];
      for (const [index, path] of files.entries()) {
        mkdirSync(dirname(join(target, path)), { recursive: true });
        writeFileSync(
          join(target, path),
          `~~~\n~~~\n[one](missing-${index}.md#part) [two](absent/)`,
        );
      }
      const result = run('check-docs-links.mjs', target);
      expect(result.code).toBe(1);
      for (const [index, path] of files.entries()) {
        expect(result.output.replaceAll('\\', '/')).toContain(path);
        expect(result.output).toContain(`missing-${index}.md`);
      }
      expect(result.output).toContain('absent/');
    } finally {
      rmSync(target, { recursive: true, force: true });
    }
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
  const validIdentity = {
    GITHUB_SHA: 'a'.repeat(40),
    GITHUB_JOB: 'checks',
    GITHUB_RUN_ID: '123456789',
    GITHUB_RUN_ATTEMPT: '1',
  };
  const validReceipt = {
    sha: validIdentity.GITHUB_SHA,
    job: validIdentity.GITHUB_JOB,
    runId: validIdentity.GITHUB_RUN_ID,
    runAttempt: validIdentity.GITHUB_RUN_ATTEMPT,
    verified: true,
  };

  it('keeps full Web checks when source-first did not run (Web-only or ancestor reuse leaving Web-only)', () => {
    const env = { ...validIdentity, CI_CHECK_INPUTS_BUILT: '1' };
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
    { label: 'missing receipt path', payload: null, envOverrides: {} },
    { label: 'non-existent receipt file', payload: undefined, envOverrides: {} },
    { label: 'malformed JSON receipt', payload: '{not-json', envOverrides: {} },
    {
      label: 'unverified receipt',
      payload: JSON.stringify({ ...validReceipt, verified: false }),
      envOverrides: {},
    },
    {
      label: 'missing current GITHUB_SHA',
      payload: JSON.stringify(validReceipt),
      envOverrides: { GITHUB_SHA: '' },
    },
    {
      label: 'wrong current GITHUB_JOB',
      payload: JSON.stringify(validReceipt),
      envOverrides: { GITHUB_JOB: 'database' },
    },
    {
      label: 'SHA mismatch (cross-commit receipt)',
      payload: JSON.stringify({ ...validReceipt, sha: 'b'.repeat(40) }),
      envOverrides: {},
    },
    {
      label: 'same SHA different GITHUB_RUN_ID',
      payload: JSON.stringify({ ...validReceipt, runId: '999999999' }),
      envOverrides: {},
    },
    {
      label: 'same run different GITHUB_RUN_ATTEMPT (rerun)',
      payload: JSON.stringify({ ...validReceipt, runAttempt: '2' }),
      envOverrides: {},
    },
    {
      label: 'missing GITHUB_RUN_ID in environment',
      payload: JSON.stringify(validReceipt),
      envOverrides: { GITHUB_RUN_ID: '' },
    },
  ])('fails closed and runs full lane on $label', ({ payload, envOverrides }) => {
    const dir = mkdtempSync(join(tmpdir(), 'along-checks-receipt-'));
    try {
      const receiptPath = join(dir, 'receipt.json');
      if (typeof payload === 'string') writeFileSync(receiptPath, payload);
      const env = {
        ...validIdentity,
        ...envOverrides,
        CI_CHECK_INPUTS_BUILT: '1',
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

  it('deduplicates only equivalent lint/unit/boundaries when same-job same-run receipt is valid and never empties tooling', () => {
    const dir = mkdtempSync(join(tmpdir(), 'along-checks-valid-receipt-'));
    try {
      const receiptPath = join(dir, 'along-source-first-verified.json');
      writeFileSync(receiptPath, JSON.stringify(validReceipt));
      const env = {
        ...validIdentity,
        CI_CHECK_INPUTS_BUILT: '1',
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
      const common = planLaneSteps('common', env);
      expect(common).toHaveLength(5);
      expect(common.map((s) => s.args[0])).toContain('scripts/check-docs-links.mjs');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('workflow enforces unconditional common gates, api/packages/tooling-only source-first trigger, pre/post no-dist ordering before receipt, and no duplicate third verify', () => {
    const ciYaml = readFileSync(workflowPath, 'utf8');
    const checksJob = ciYaml.match(/  checks:\r?\n([\s\S]*?)\r?\n  database:/)?.[1];
    expect(checksJob).toBeDefined();
    expect(checksJob).not.toContain('Verify full local gate chain');

    const commonBlock = checksJob!.match(
      /- name: Check common gates\r?\n([\s\S]*?)(?=\r?\n      - name:)/,
    )?.[1];
    expect(commonBlock).toBeDefined();
    // Common gates must stay unconditional even when all lanes are reused (`checks: []`).
    expect(commonBlock).not.toMatch(/^\s*if:/m);
    expect(commonBlock).toContain('bun scripts/ci/checks.mjs common');

    const sourceFirstBlock = checksJob!.match(
      /- name: Verify source-first unit and gates without dist\r?\n([\s\S]*?)(?=\r?\n      - name:)/,
    )?.[1];
    expect(sourceFirstBlock).toBeDefined();
    const ifLine = sourceFirstBlock!.match(/^\s*if:\s*(.+)$/m)?.[1] ?? '';
    expect(ifLine).toContain("'api'");
    expect(ifLine).toContain("'packages'");
    expect(ifLine).toContain("'tooling'");
    expect(ifLine).not.toContain("'web'");

    const distAssertion =
      'for dir in apps/api/dist packages/contracts/dist packages/stream-protocol/dist packages/time-core/dist packages/office-materials/dist;';
    const firstDistIndex = sourceFirstBlock!.indexOf(distAssertion);
    const verifyIndex = sourceFirstBlock!.indexOf('bun run verify -- --skip typecheck');
    const secondDistIndex = sourceFirstBlock!.indexOf(distAssertion, verifyIndex);
    const receiptWriteIndex = sourceFirstBlock!.indexOf('CI_SOURCE_FIRST_RECEIPT=');
    expect(firstDistIndex).toBeGreaterThan(-1);
    expect(verifyIndex).toBeGreaterThan(firstDistIndex);
    expect(secondDistIndex).toBeGreaterThan(verifyIndex);
    expect(receiptWriteIndex).toBeGreaterThan(secondDistIndex);
    expect(sourceFirstBlock).toContain('test ! -d "$dir"');
    expect(sourceFirstBlock).toContain('${{ github.sha }}');
    expect(sourceFirstBlock).toContain('${{ github.job }}');
    expect(sourceFirstBlock).toContain('${{ github.run_id }}');
    expect(sourceFirstBlock).toContain('${{ github.run_attempt }}');
  });
});

describe('history migration prefix template content-hash key and lifecycle safety', () => {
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

  function makeMigrationDir() {
    const dir = mkdtempSync(join(tmpdir(), 'along-hist-lifecycle-'));
    writeFileSync(join(dir, '0001_init.sql'), 'CREATE TABLE demo (id int);\n');
    return dir;
  }

  it('seals staging with ALLOW_CONNECTIONS false strictly before atomic rename to templateName', async () => {
    const dir = makeMigrationDir();
    try {
      const statements: string[] = [];
      const driver: HistoryTemplateDriver = {
        createAdminClient: () =>
          ({
            connect: async () => {},
            query: async (sql: string) => {
              statements.push(sql);
              if (sql.includes('FROM pg_database')) return { rowCount: 0, rows: [] };
              if (sql.includes('FROM pg_stat_activity'))
                return { rowCount: 1, rows: [{ active: '0' }] };
              return { rowCount: 0, rows: [] };
            },
            end: async () => {},
          }) as AdminSqlClient,
        initializeStaging: async () => {},
        dropDatabase: async () => {},
      };
      const result = await ensureAndCloneFromPrefix(
        'postgresql://along:along@127.0.0.1:5432/along',
        { migrationsDirectory: dir, expectedVersion: '0001' },
        driver,
      );
      const sealIndex = statements.findIndex((s) => s.includes('WITH ALLOW_CONNECTIONS false'));
      const renameIndex = statements.findIndex((s) =>
        s.includes(`RENAME TO "${result.templateName}"`),
      );
      const cloneIndex = statements.findIndex((s) =>
        s.includes(`TEMPLATE "${result.templateName}"`),
      );
      expect(sealIndex).toBeGreaterThan(-1);
      expect(renameIndex).toBeGreaterThan(sealIndex);
      expect(cloneIndex).toBeGreaterThan(renameIndex);
      expect(statements[sealIndex]).toContain('along_hist_stg_');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('drops staging and never publishes templateName when sealing fails', async () => {
    const dir = makeMigrationDir();
    try {
      const statements: string[] = [];
      const driver: HistoryTemplateDriver = {
        createAdminClient: () =>
          ({
            connect: async () => {},
            query: async (sql: string) => {
              statements.push(sql);
              if (sql.includes('FROM pg_database')) return { rowCount: 0, rows: [] };
              if (sql.includes('FROM pg_stat_activity'))
                return { rowCount: 1, rows: [{ active: '0' }] };
              if (sql.includes('WITH ALLOW_CONNECTIONS false')) {
                throw new Error('simulated seal failure');
              }
              return { rowCount: 0, rows: [] };
            },
            end: async () => {},
          }) as AdminSqlClient,
        initializeStaging: async () => {},
        dropDatabase: async () => {},
      };
      await expect(
        ensureAndCloneFromPrefix(
          'postgresql://along:along@127.0.0.1:5432/along',
          { migrationsDirectory: dir, expectedVersion: '0001' },
          driver,
        ),
      ).rejects.toThrow('simulated seal failure');
      expect(statements.some((s) => s.includes('RENAME TO'))).toBe(false);
      expect(statements.some((s) => s.startsWith('DROP DATABASE IF EXISTS "along_hist_stg_'))).toBe(
        true,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refuses to reuse a residual unsealed template database (datallowconn !== false)', async () => {
    const dir = makeMigrationDir();
    try {
      const statements: string[] = [];
      const driver: HistoryTemplateDriver = {
        createAdminClient: () =>
          ({
            connect: async () => {},
            query: async (sql: string) => {
              statements.push(sql);
              if (sql.includes('FROM pg_database')) {
                return { rowCount: 1, rows: [{ datallowconn: true }] };
              }
              return { rowCount: 0, rows: [] };
            },
            end: async () => {},
          }) as AdminSqlClient,
        initializeStaging: async () => {},
        dropDatabase: async () => {},
      };
      await expect(
        ensureAndCloneFromPrefix(
          'postgresql://along:along@127.0.0.1:5432/along',
          { migrationsDirectory: dir, expectedVersion: '0001' },
          driver,
        ),
      ).rejects.toThrow('Refusing to reuse unsealed history template database');
      expect(statements.some((s) => s.includes('TEMPLATE'))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('drops the cloned database and preserves errors when unlock or admin.end fails after cloning', async () => {
    const dir = makeMigrationDir();
    try {
      const dropped: string[] = [];
      const driver: HistoryTemplateDriver = {
        createAdminClient: () =>
          ({
            connect: async () => {},
            query: async (sql: string) => {
              if (sql.includes('FROM pg_database')) {
                return { rowCount: 1, rows: [{ datallowconn: false }] };
              }
              if (sql.includes('pg_advisory_unlock')) {
                throw new Error('simulated unlock failure');
              }
              return { rowCount: 0, rows: [] };
            },
            end: async () => {
              throw new Error('simulated admin end failure');
            },
          }) as AdminSqlClient,
        initializeStaging: async () => {},
        dropDatabase: async (_url, name) => {
          dropped.push(name);
        },
      };
      let caught: unknown;
      try {
        await ensureAndCloneFromPrefix(
          'postgresql://along:along@127.0.0.1:5432/along',
          { migrationsDirectory: dir, expectedVersion: '0001', databasePrefix: 'leak_guard' },
          driver,
        );
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(AggregateError);
      expect((caught as AggregateError).errors.map((e) => (e as Error).message)).toEqual([
        'simulated unlock failure',
        'simulated admin end failure',
      ]);
      expect(dropped).toHaveLength(1);
      expect(dropped[0]).toMatch(/^leak_guard_/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Playwright E2E and Bun unit discovery isolation', () => {
  it('excludes apps/web/e2e from root unit and Web CI unit lanes while preserving static checks', () => {
    const unitScript = readFileSync(join(root, 'scripts/test-unit.mjs'), 'utf8');
    expect(unitScript).toContain('--path-ignore-patterns "**/e2e/**"');

    const webSteps = planLaneSteps('web', {});
    const webUnitSteps = webSteps.filter((step) => step.kind === 'unit');
    expect(webUnitSteps.length).toBeGreaterThanOrEqual(2);
    for (const step of webUnitSteps) {
      expect(step.args).toContain('**/e2e/**');
    }

    const webTsconfig = JSON.parse(readFileSync(join(root, 'apps/web/tsconfig.json'), 'utf8')) as {
      include?: string[];
    };
    expect(webTsconfig.include).toContain('e2e/**/*.ts');

    const oxlintConfig = JSON.parse(readFileSync(join(root, '.oxlintrc.json'), 'utf8')) as {
      ignorePatterns?: string[];
    };
    expect(oxlintConfig.ignorePatterns?.some((pattern) => pattern.includes('e2e'))).toBe(false);
  });

  it('runs ordinary unit tests and skips e2e files when Bun applies the e2e ignore glob', () => {
    const dir = mkdtempSync(join(tmpdir(), 'along-e2e-isolation-'));
    try {
      mkdirSync(join(dir, 'test'), { recursive: true });
      mkdirSync(join(dir, 'e2e'), { recursive: true });
      writeFileSync(
        join(dir, 'test', 'ordinary.test.ts'),
        `import { expect, it } from 'bun:test';\nit('runs ordinary unit test', () => { expect(1 + 1).toBe(2); });\n`,
      );
      writeFileSync(
        join(dir, 'e2e', 'playwright-only.test.ts'),
        `throw new Error('e2e test must never be loaded by unit discovery');\n`,
      );
      const result = spawnSync(
        process.execPath,
        ['test', '--path-ignore-patterns', '**/e2e/**', dir],
        { cwd: root, encoding: 'utf8' },
      );
      expect(result.status).toBe(0);
      expect(`${result.stdout}${result.stderr}`).toContain('runs ordinary unit test');
      expect(`${result.stdout}${result.stderr}`).not.toContain('playwright-only.test.ts');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps apps/web/e2e/journeys.test.ts fail-closed without conditional describe.skip', () => {
    const source = readFileSync(join(root, 'apps/web/e2e/journeys.test.ts'), 'utf8');
    expect(source).not.toContain('describe.skip');
    expect(source).not.toContain('it.skip');
    for (const journey of REQUIRED_WEB_E2E_JOURNEYS) {
      expect(source).toContain(`'${journey}'`);
    }
  });

  it('verifies Web E2E JUnit reports strictly and blocks skipped, missing, duplicate, zero, or failed journeys', () => {
    const renderJunit = (entries: Array<{ name: string; body?: string }>) =>
      `<?xml version="1.0" encoding="UTF-8"?><testsuites tests="${entries.length}">${entries
        .map((item) =>
          item.body
            ? `<testcase name="${item.name}">${item.body}</testcase>`
            : `<testcase name="${item.name}" />`,
        )
        .join('')}</testsuites>`;

    const complete = renderJunit(REQUIRED_WEB_E2E_JOURNEYS.map((name) => ({ name })));
    expect(verifyWebE2eJunit(complete)).toEqual({
      total: REQUIRED_WEB_E2E_JOURNEYS.length,
      passed: REQUIRED_WEB_E2E_JOURNEYS.length,
    });

    const withOneSkipped = renderJunit(
      REQUIRED_WEB_E2E_JOURNEYS.map((name, index) =>
        index === 2 ? { name, body: '<skipped />' } : { name },
      ),
    );
    expect(() => verifyWebE2eJunit(withOneSkipped)).toThrow('Web E2E journeys were skipped');

    const withOneMissing = renderJunit(
      REQUIRED_WEB_E2E_JOURNEYS.slice(0, -1).map((name) => ({ name })),
    );
    expect(() => verifyWebE2eJunit(withOneMissing)).toThrow('Missing required Web E2E journeys');

    const withOneFailed = renderJunit(
      REQUIRED_WEB_E2E_JOURNEYS.map((name, index) =>
        index === 0 ? { name, body: '<failure message="boom" />' } : { name },
      ),
    );
    expect(() => verifyWebE2eJunit(withOneFailed)).toThrow('Web E2E journeys failed');

    const withDuplicate = renderJunit([
      ...REQUIRED_WEB_E2E_JOURNEYS.map((name) => ({ name })),
      { name: REQUIRED_WEB_E2E_JOURNEYS[0]! },
    ]);
    expect(() => verifyWebE2eJunit(withDuplicate)).toThrow('Duplicate required Web E2E journeys');

    expect(() => verifyWebE2eJunit(renderJunit([]))).toThrow('recorded zero testcases');
  });

  it('shares a single cleanup promise across overlapping shutdown signals and preserves failures without skipping later steps', async () => {
    const order: string[] = [];
    const gate = Promise.withResolvers<void>();
    const shutdown = createIdempotentShutdown([
      {
        name: 'delayed-web-stop',
        run: async () => {
          order.push('web-start');
          await gate.promise;
          order.push('web-done');
        },
      },
      {
        name: 'failing-api-stop',
        run: async () => {
          order.push('api-fail');
          throw new Error('api stop timed out');
        },
      },
      {
        name: 'db-and-workspace-cleanup',
        run: async () => {
          order.push('db-cleaned');
        },
      },
    ]);

    let firstSettled = false;
    let secondSettled = false;
    const rawFirst = shutdown();
    const rawSecond = shutdown();
    expect(rawSecond).toBe(rawFirst);
    const first = rawFirst.then(
      () => {
        firstSettled = true;
        return null;
      },
      (error: unknown) => {
        firstSettled = true;
        return error;
      },
    );
    const second = rawSecond.then(
      () => {
        secondSettled = true;
        return null;
      },
      (error: unknown) => {
        secondSettled = true;
        return error;
      },
    );
    await Bun.sleep(20);
    // Overlapping second signal MUST NOT resolve early while step 1 is still pending.
    expect(firstSettled).toBe(false);
    expect(secondSettled).toBe(false);

    gate.resolve();
    const [firstError, secondError] = await Promise.all([first, second]);
    expect(firstError).toBeInstanceOf(Error);
    expect((firstError as Error).message).toBe('failing-api-stop: api stop timed out');
    expect(secondError).toBe(firstError);
    expect(order).toEqual(['web-start', 'web-done', 'api-fail', 'db-cleaned']);
  });

  it('waits for an in-flight startup init handle before cleanup and blocks subsequent startup steps', async () => {
    const events: string[] = [];
    const dbInitGate = Promise.withResolvers<void>();
    let dbHandle: { close: () => Promise<void> } | undefined;

    const lifecycle = createLifecycleCoordinator([
      {
        name: 'close-db',
        run: async () => {
          if (dbHandle) await dbHandle.close();
          else events.push('db-handle-missing');
        },
      },
    ]);

    let signalAbortedDuringInit = false;
    const initRun = lifecycle.runInitStep(async (signal) => {
      events.push('db-creating');
      signal.addEventListener('abort', () => {
        signalAbortedDuringInit = true;
      });
      await dbInitGate.promise;
      dbHandle = {
        close: async () => {
          events.push('db-dropped');
        },
      };
      events.push('db-assigned');
    });

    // Trigger shutdown while createIntegrationDatabase-equivalent init is still running.
    let shutdownDone = false;
    const shutdownRun = lifecycle.shutdown().then(() => {
      shutdownDone = true;
    });
    expect(lifecycle.signal.aborted).toBe(true);
    expect(signalAbortedDuringInit).toBe(true);
    await Bun.sleep(20);
    expect(shutdownDone).toBe(false);
    expect(events).toEqual(['db-creating']);

    dbInitGate.resolve();
    const initError = await initRun.then(
      () => null,
      (error: unknown) => error,
    );
    await shutdownRun;
    expect(initError).toBeInstanceOf(StartupAbortedError);
    expect(events).toEqual(['db-creating', 'db-assigned', 'db-dropped']);

    // Subsequent startup steps must abort immediately without creating new resources.
    let nextStepRan = false;
    await expect(
      lifecycle.runInitStep(async () => {
        nextStepRan = true;
      }),
    ).rejects.toThrow(StartupAbortedError);
    expect(nextStepRan).toBe(false);
  });

  it('enters resource cleanup cleanly when an in-flight startup operation fails after a bounded timeout during shutdown', async () => {
    const events: string[] = [];
    const lifecycle = createLifecycleCoordinator([
      {
        name: 'stop-api',
        run: async () => {
          events.push('api-stopped');
        },
      },
      {
        name: 'close-db',
        run: async () => {
          events.push('db-closed');
        },
      },
    ]);

    // Simulate a DB query that ignores AbortSignal directly and fails when PostgreSQL statement_timeout expires.
    const slowDbStep = lifecycle.runInitStep(async () => {
      events.push('db-query-start');
      await Bun.sleep(40);
      events.push('db-query-timed-out');
      throw new Error('canceling statement due to statement timeout');
    });

    const shutdownRun = lifecycle.shutdown();
    const stepError = await slowDbStep.then(
      () => null,
      (error: unknown) => error,
    );
    await shutdownRun;
    expect(stepError).toBeInstanceOf(Error);
    expect((stepError as Error).message).toContain('statement timeout');
    expect(events).toEqual(['db-query-start', 'db-query-timed-out', 'api-stopped', 'db-closed']);
  });
});

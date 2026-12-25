import { describe, expect, it } from 'bun:test';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { planLaneSteps } from '../ci/checks.mjs';
import { REQUIRED_WEB_E2E_JOURNEYS, verifyWebE2eJunit } from '../ci/verify-web-e2e-report.mjs';
import {
  createIdempotentShutdown,
  createLifecycleCoordinator,
  StartupAbortedError,
} from '../ci/web-e2e-host.js';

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

  it('accepts sequential migrations starting at 0000 aligned with meta/_journal.json and rejects gaps, duplicates, drift, and bad names', () => {
    for (const [files, tags, accepted] of [
      [['0000_baseline.sql', '0001_policies.sql'], ['0000_baseline', '0001_policies'], true],
      [['0000_baseline.sql', '0002_gap.sql'], ['0000_baseline', '0002_gap'], false],
      [['0001_missing_first.sql'], ['0001_missing_first'], false],
      [['0000_init.sql', '0000_duplicate.sql'], ['0000_init', '0000_duplicate'], false],
      [['0000_Bad-Name.sql'], ['0000_Bad-Name'], false],
      [['0000_baseline.sql'], [], false],
      [['0000_baseline.sql'], ['0000_baseline', '0001_missing_file'], false],
      [[], [], false],
    ] as const) {
      const target = mkdtempSync(join(tmpdir(), 'migration-seq-'));
      try {
        mkdirSync(join(target, 'infra', 'migrations', 'meta'), { recursive: true });
        for (const name of files) {
          writeFileSync(join(target, 'infra', 'migrations', name), 'SELECT 1;\n');
        }
        writeFileSync(
          join(target, 'infra', 'migrations', 'meta', '_journal.json'),
          JSON.stringify({
            version: '7',
            dialect: 'postgresql',
            entries: tags.map((tag, idx) => ({
              idx,
              version: '7',
              when: idx,
              tag,
              breakpoints: true,
            })),
          }),
        );
        expect(run('check-migrations.mjs', target).code === 0).toBe(accepted);
      } finally {
        rmSync(target, { recursive: true, force: true });
      }
    }
  });

  it('enforces D5 append-only task_events and blocks S0 frozen aliases in migrations', () => {
    for (const [sql, accepted] of [
      [
        'CREATE TRIGGER block BEFORE UPDATE OR DELETE ON task_events EXECUTE FUNCTION deny();\n',
        true,
      ],
      ['-- UPDATE task_events SET payload = NULL;\n', true],
      ['UPDATE task_events SET payload = NULL;\n', false],
      ['DELETE FROM task_events WHERE id = 1;\n', false],
      ["SELECT 'outbox_events';\n", false],
      ["SELECT 'schedule_confirmed';\n", false],
      ["SELECT 'SERVICE_NOT_READY';\n", false],
      ["SELECT 'C-XXXX';\n", false],
    ] as const) {
      const target = mkdtempSync(join(tmpdir(), 'migration-safety-'));
      try {
        mkdirSync(join(target, 'infra', 'migrations', 'meta'), { recursive: true });
        writeFileSync(join(target, 'infra', 'migrations', '0000_check.sql'), sql);
        writeFileSync(
          join(target, 'infra', 'migrations', 'meta', '_journal.json'),
          JSON.stringify({
            version: '7',
            dialect: 'postgresql',
            entries: [{ idx: 0, version: '7', when: 0, tag: '0000_check', breakpoints: true }],
          }),
        );
        expect(run('check-migrations.mjs', target).code === 0).toBe(accepted);
      } finally {
        rmSync(target, { recursive: true, force: true });
      }
    }
  });

  it('passes check-migrations against the repository migrations directory', () => {
    expect(run('check-migrations.mjs', root).code).toBe(0);
  });
});

describe('CI checks lanes run directly from source without dist builds or receipts', () => {
  const workflowPath = join(root, '.github', 'workflows', 'ci.yml');

  it('keeps each lane scoped strictly to lint, typecheck, unit, boundaries, governance, and app builds', () => {
    expect(planLaneSteps('web').map((s) => s.kind)).toEqual([
      'lint',
      'typecheck',
      'unit',
      'boundaries',
      'app-build',
    ]);
    expect(planLaneSteps('api').map((s) => s.kind)).toEqual([
      'lint',
      'typecheck',
      'unit',
      'boundaries',
    ]);
    expect(planLaneSteps('packages').map((s) => s.kind)).toEqual([
      'lint',
      'typecheck',
      'unit',
      'boundaries',
    ]);
    const toolingSteps = planLaneSteps('tooling');
    expect(toolingSteps.map((s) => s.kind)).toEqual(['lint', 'unit']);
    expect(toolingSteps.map((s) => s.args[0])).toEqual(['x', 'test']);
    const common = planLaneSteps('common');
    expect(common).toHaveLength(5);
    expect(common.map((s) => s.args[0])).toContain('scripts/check-docs-links.mjs');
  });

  it('workflow runs unconditional common gates and lane checks directly without dist build or receipt steps', () => {
    const ciYaml = readFileSync(workflowPath, 'utf8');
    const checksJob = ciYaml.match(/  checks:\r?\n([\s\S]*?)\r?\n  database:/)?.[1];
    expect(checksJob).toBeDefined();
    expect(checksJob).not.toContain('Verify full local gate chain');
    expect(checksJob).not.toContain('Verify source-first unit and gates without dist');
    expect(checksJob).not.toContain('Build shared check inputs once');
    expect(checksJob).not.toContain('CI_SOURCE_FIRST_RECEIPT');
    expect(checksJob).not.toContain('CI_CHECK_INPUTS_BUILT');
    expect(checksJob).not.toContain('build:api');
    expect(checksJob).not.toContain('build:packages');

    const commonBlock = checksJob!.match(
      /- name: Check common gates\r?\n([\s\S]*?)(?=\r?\n      - name:)/,
    )?.[1];
    expect(commonBlock).toBeDefined();
    // Common gates must stay unconditional even when all lanes are reused (`checks: []`).
    expect(commonBlock).not.toMatch(/^\s*if:/m);
    expect(commonBlock).toContain('bun scripts/ci/checks.mjs common');
  });
});

describe('Playwright E2E and Bun unit discovery isolation', () => {
  it('excludes apps/web/e2e from root unit and Web CI unit lanes while preserving static checks', () => {
    const unitScript = readFileSync(join(root, 'scripts/test-unit.mjs'), 'utf8');
    expect(unitScript).toContain('--path-ignore-patterns "**/e2e/**"');

    const webSteps = planLaneSteps('web');
    const webUnitSteps = webSteps.filter((step) => step.kind === 'unit');
    expect(webUnitSteps.length).toBeGreaterThanOrEqual(1);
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

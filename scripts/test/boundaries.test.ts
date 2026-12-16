import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout } from 'bun:test';
import { execFile } from 'node:child_process';
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const modules = [
  'identity',
  'brief',
  'notifications',
  'conversations',
  'tasks',
  'tools',
  'approvals',
  'future-module',
];
const packages = [
  ['time-core', 'time-core-zero-egress'],
  ['contracts', 'contracts-zod-only'],
  ['stream-protocol', 'stream-protocol-zod-only'],
];
const inlinedPolicies = [
  {
    name: 'tasks-scheduler',
    targetPath: 'apps/api/src/features/tasks/scheduler/policy.ts',
    rule: 'tasks-scheduler-policy-purity',
  },
  {
    name: 'notifications',
    targetPath: 'apps/api/src/features/notifications/policy.ts',
    rule: 'notifications-policy-purity',
  },
] as const;
let target: string;
// Queue time counts towards Bun's per-test timeout; only this isolated file is concurrent.
setDefaultTimeout(30_000);
const cruises = [Promise.resolve(), Promise.resolve()];
let nextCruise = 0;
let closing = false;

beforeAll(() => {
  target = mkdtempSync(join(tmpdir(), 'along-boundaries-'));
  cpSync(join(root, 'scripts', 'fixtures', 'boundaries'), target, { recursive: true });
  mkdirSync(join(target, 'node_modules'));
  mkdirSync(join(target, 'apps/api/dist'), { recursive: true });
  writeFileSync(
    join(target, 'apps/api/dist/client-type.d.ts'),
    'export type App = { version: string };\n',
  );
  // Resolve installed dependencies, not fake modules: the fixture runs outside the workspace.
  const contractsRequire = createRequire(join(root, 'packages', 'contracts', 'package.json'));
  const rootRequire = createRequire(join(root, 'package.json'));
  for (const [name, require] of [
    ['zod', contractsRequire],
    ['typescript', rootRequire],
  ] as const) {
    symlinkSync(
      dirname(require.resolve(`${name}/package.json`)),
      join(target, 'node_modules', name),
      'junction',
    );
  }
  symlinkSync(
    join(root, 'apps', 'api', 'node_modules', 'elysia'),
    join(target, 'node_modules', 'elysia'),
    'junction',
  );
});

afterAll(async () => {
  closing = true;
  // Drain every queued/started CLI before removing the shared, read-only fixture.
  await Promise.all(cruises);
  if (target) rmSync(target, { recursive: true, force: true });
});

function cruise(
  entry: string | readonly string[],
  reporter = 'err',
  cwd = target,
): Promise<{ code: number; output: string }> {
  if (closing) return Promise.reject(new Error('Boundary fixture is closing'));
  const targetArgs = typeof entry === 'string' ? [entry] : [...entry];
  const args = [
    join(root, 'node_modules', 'dependency-cruiser', 'bin', 'dependency-cruiser.mjs'),
    '--config',
    join(root, '.dependency-cruiser.cjs'),
    '--output-type',
    reporter,
    ...targetArgs,
  ];
  const slot = nextCruise++ % cruises.length;
  const result = cruises[slot]!.then(
    () =>
      new Promise<{ code: number; output: string }>((resolve, reject) => {
        execFile(
          process.execPath,
          args,
          {
            cwd,
            encoding: 'utf8',
            env: { ...process.env, NO_COLOR: '1' },
          },
          (error, stdout, stderr) => {
            // Spawn, signal and buffer errors must fail the test, not look like a rule rejection.
            if (error && (typeof error.code !== 'number' || error.signal)) {
              reject(error);
            } else {
              resolve({ code: error?.code ?? 0, output: `${stdout}${stderr}` });
            }
          },
        );
      }),
  );
  // A failed CLI still releases its slot; retain its rejection for the calling test.
  cruises[slot] = result.then(
    () => {},
    () => {},
  );
  return result;
}

async function expectRed(entry: string, rule: string, cwd = target) {
  const result = await cruise(entry, 'err', cwd);
  expect(result.code, result.output).toBeGreaterThan(0);
  expect(result.output).toContain(`error ${rule}: ${entry} → `);
  // Local fixture imports use .js specifiers: a resolved .ts target proves real resolution.
  // The remaining cases resolve to an installed package or a Node builtin.
  expect(result.output).toMatch(
    /→ (?:[^\s]+\.ts|fs|[^\s]*node_modules\/(?:typescript|elysia)\/[^\s]+\.m?js)(?:\s|$)/,
  );
  console.info(`[red] exit=${result.code}${result.output}`);
}

describe.concurrent('D1 dependency boundaries (real depcruise)', () => {
  it('allows own storage, declared owner ports, confirm→cancel, HTTP and package dependencies', async () => {
    const result = await cruise('green.ts');
    expect(result.code, result.output).toBe(0);
    const report = JSON.parse((await cruise('green.ts', 'json')).output);
    expect(report.summary.violations).toEqual([]);
    expect(
      report.modules.flatMap((module: { dependencies: { couldNotResolve?: boolean }[] }) =>
        module.dependencies.filter((dependency) => dependency.couldNotResolve),
      ),
    ).toEqual([]);
  });

  it('allows alias-resolved views, viewmodels, models and shared HTTP', async () => {
    const entry = 'apps/web/src/features/tasks/view/screen.ts';
    const result = await cruise(entry, 'json');
    expect(result.code, result.output).toBe(0);
    const report = JSON.parse(result.output);
    expect(report.summary.violations).toEqual([]);
    const edges = report.modules.flatMap(
      (module: {
        source: string;
        dependencies: { resolved: string; couldNotResolve?: boolean }[];
      }) =>
        module.dependencies.map((dependency) => ({
          from: module.source,
          to: dependency.resolved,
          unresolved: dependency.couldNotResolve ?? false,
        })),
    );
    expect(edges.every((edge: { unresolved: boolean }) => !edge.unresolved)).toBe(true);
    expect(edges).toEqual(
      expect.arrayContaining([
        {
          from: entry,
          to: 'apps/web/src/features/tasks/viewmodel/controller.ts',
          unresolved: false,
        },
        {
          from: entry,
          to: 'apps/web/src/features/tasks/model/task.ts',
          unresolved: false,
        },
        {
          from: 'apps/web/src/features/tasks/viewmodel/controller.ts',
          to: 'apps/web/src/features/tasks/model/task.ts',
          unresolved: false,
        },
        {
          from: 'apps/web/src/features/tasks/model/task.ts',
          to: 'apps/web/src/shared/http/client.ts',
          unresolved: false,
        },
      ]),
    );
  });

  it.each([
    ['features/tasks/model/bad-view.ts', 'web-feature-model-no-presentation'],
    ['features/tasks/model/bad-viewmodel.ts', 'web-feature-model-no-presentation'],
    ['features/tasks/model/bad-route.ts', 'web-feature-model-no-presentation'],
    ['features/tasks/model/bad-shell-view.ts', 'web-feature-model-no-presentation'],
    ['features/tasks/model/bad-shared-ui.ts', 'web-feature-model-no-presentation'],
    ['features/tasks/view/bad-app.ts', 'web-feature-no-app'],
    ['shared/bad-feature.ts', 'web-shared-no-feature-or-shell'],
    ['shared/bad-shell.ts', 'web-shared-no-feature-or-shell'],
    ['features/tasks/model/bad-rootlib.ts', 'web-no-root-business-lib'],
    ['features/tasks/viewmodel/bad-rootlib-relative.ts', 'web-no-root-business-lib'],
  ])('rejects architectural dependency %s', async (entry, rule) => {
    await expectRed(`apps/web/src/${entry}`, rule);
  });

  it('rejects obsolete root-lib aliases after the target is deleted', async () => {
    const entry = 'apps/web/src/shared/bad-deleted-rootlib.ts';
    const result = await cruise(entry);
    expect(result.code, result.output).toBe(1);
    expect(result.output).toContain(
      `error web-no-root-business-lib: ${entry} → @/lib/deleted-business`,
    );
  });

  it('retains missing aliases as unresolved dependencies in the graph', async () => {
    const result = await cruise('apps/web/src/app/unresolved.ts', 'json');
    const report = JSON.parse(result.output);
    expect(report.modules).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          source: 'apps/web/src/app/unresolved.ts',
          dependencies: expect.arrayContaining([
            expect.objectContaining({
              module: '@/shared/http/missing',
              couldNotResolve: true,
            }),
          ]),
        }),
      ]),
    );
  });

  it.each([
    'apps/api/src/features/identity/bad-http.ts',
    'apps/api/src/features/identity/bad-route.ts',
    'apps/api/src/features/identity/bad-native-route.ts',
    'apps/api/src/features/identity/bad-nested-route.ts',
    'apps/api/src/features/identity/bad-elysia.ts',
    'apps/api/src/features/tasks/bad-http.ts',
    'apps/api/src/platform/bad-http.ts',
  ])('rejects business code depending on HTTP implementation: %s', async (entry) => {
    await expectRed(entry, 'api-business-no-http-implementation');
  });

  it.each(modules)(
    'rejects %s crossing into another owner’s private storage, including type imports',
    async (module) => {
      await expectRed(
        `apps/api/src/features/${module}/bad.ts`,
        `no-${module}-private-feature-imports`,
      );
    },
  );

  it.each(Array.from({ length: 12 }, (_, index) => index))(
    'rejects storage file/directory/suffix and nested type-import shape %i',
    async (index) => {
      await expectRed(
        `apps/api/src/features/identity/shapes/bad-${index}.ts`,
        'no-identity-private-feature-imports',
      );
    },
  );

  it('rejects ordinary private files, undeclared ports, and fake adapter exemptions', async () => {
    const result = await cruise('bad-owner-edges.ts');
    expect(result.code, result.output).toBeGreaterThan(0);
    const edges = [
      [
        'features/model-providers/runtime/bad-release-query.ts',
        'features/conversations/history/release-waiting.ts',
        'no-model-providers-private-feature-imports',
      ],
      [
        'features/approvals/bad.ts',
        'features/tasks/cancel.ts',
        'no-approvals-private-feature-imports',
      ],
      ...['future-public-service.ts', 'nested/public.ts', 'repository-helper.ts'].map((file) => [
        'features/future-module/public.ts',
        `features/tasks/${file}`,
        'no-future-module-private-feature-imports',
      ]),
      ...['notifications/service.ts', 'tasks/nested/public.ts'].map((file) => [
        'agent/tools/bad-entrypoints.ts',
        `features/${file}`,
        'agent-no-private-feature-imports',
      ]),
      ['features/identity/controller.ts', 'http/auth.ts', 'api-business-no-http-implementation'],
      [
        'features/identity/controller.ts',
        'agent/execution/driver/driver.ts',
        'feature-no-agent-implementation',
      ],
      [
        'features/conversations/controller.ts',
        'agent/tools/evidence/run-evidence.ts',
        'conversation-adapter-agent-entrypoints',
      ],
      [
        'features/conversations/controller.ts',
        'agent/execution/contracts.ts',
        'conversation-adapter-agent-contract-types-only',
      ],
      [
        'features/conversations/controller.ts',
        'bootstrap/application.ts',
        'api-no-reverse-bootstrap',
      ],
    ];
    for (const [source, destination, rule] of edges) {
      const from = `apps/api/src/${source}`;
      const to = `apps/api/src/${destination}`;
      // Match the full resolved .ts path, not its unresolved relative .js specifier.
      expect(result.output).toContain(`error ${rule}: ${from} → ${to}`);
    }
    console.info(`[red] exit=${result.code}${result.output}`);
  });

  it.each([
    ['bad.ts', 'no-web-to-api'],
    ['bad-type.ts', 'no-web-private-api-types'],
    ['bad-client-runtime.ts', 'no-web-to-api'],
  ])('rejects Web→API %s', async (entry, rule) => {
    await expectRed(`apps/web/${entry}`, rule);
  });

  it('allows only the declared client type entry from Web', async () => {
    const result = await cruise('apps/web/client-type.ts', 'json');
    expect(result.code, result.output).toBe(0);
    const report = JSON.parse(result.output);
    expect(report.summary.violations).toEqual([]);
    expect(
      report.modules.some(
        (module: { source: string }) => module.source === 'apps/api/dist/client-type.d.ts',
      ),
    ).toBe(true);
  });

  it.each([
    ['apps/api/src/features/identity/bad-agent.ts', 'feature-no-agent-implementation'],
    ['apps/api/src/agent/tools/bad-storage.ts', 'agent-no-private-feature-imports'],
  ])('rejects execution and persistence ownership leak %s', async (entry, rule) => {
    await expectRed(entry, rule);
  });

  it.each(
    packages.flatMap(([name, rule]) =>
      ['workspace', 'app', 'builtin', 'external'].map((kind) => ({ name, rule, kind })),
    ),
  )('rejects $name → undeclared $kind dependency', async ({ name, rule, kind }) => {
    await expectRed(`packages/${name}/src/bad-${kind}.ts`, rule);
  });

  it.each(
    inlinedPolicies.flatMap((policy) =>
      (['workspace', 'app', 'builtin', 'external'] as const).map((kind) => ({
        ...policy,
        kind,
      })),
    ),
  )(
    'rejects inlined $name policy → undeclared $kind dependency',
    async ({ name, targetPath, rule, kind }) => {
      // Mount each checked-in negative fixture at the exact production policy path in an
      // isolated temp copy so concurrent tests never mutate the shared green fixture.
      const isolated = mkdtempSync(join(tmpdir(), `along-policy-${name}-${kind}-`));
      try {
        cpSync(join(root, 'scripts', 'fixtures', 'boundaries'), isolated, { recursive: true });
        symlinkSync(join(target, 'node_modules'), join(isolated, 'node_modules'), 'junction');
        const badSource = readFileSync(
          join(
            root,
            'scripts',
            'fixtures',
            'boundaries',
            'policy-negative',
            `${name}-bad-${kind}.ts`,
          ),
          'utf8',
        );
        writeFileSync(join(isolated, targetPath), badSource);
        await expectRed(targetPath, rule, isolated);
      } finally {
        rmSync(isolated, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
      }
    },
  );

  it('resolves bare @along/* package specifiers in inlined policies without dist and still rejects undeclared packages', async () => {
    const isolated = mkdtempSync(join(tmpdir(), 'along-policy-bare-specifier-'));
    try {
      cpSync(join(root, 'scripts', 'fixtures', 'boundaries'), isolated, { recursive: true });
      mkdirSync(join(isolated, 'node_modules', '@along'), { recursive: true });
      for (const pkg of ['contracts', 'time-core', 'stream-protocol'] as const) {
        writeFileSync(
          join(isolated, 'packages', pkg, 'package.json'),
          JSON.stringify({
            name: `@along/${pkg}`,
            type: 'module',
            main: './dist/index.js',
            types: './dist/index.d.ts',
            exports: {
              '.': {
                types: './dist/index.d.ts',
                bun: './src/index.ts',
                default: './dist/index.js',
              },
            },
          }),
        );
        symlinkSync(
          join(isolated, 'packages', pkg),
          join(isolated, 'node_modules', '@along', pkg),
          'junction',
        );
      }

      const schedulerPolicy = 'apps/api/src/features/tasks/scheduler/policy.ts';
      const notificationPolicy = 'apps/api/src/features/notifications/policy.ts';
      writeFileSync(
        join(isolated, schedulerPolicy),
        "export { value as contract } from '@along/contracts';\nexport { value as time } from '@along/time-core';\n",
      );
      writeFileSync(
        join(isolated, notificationPolicy),
        "export { value as contract } from '@along/contracts';\n",
      );

      for (const [entry, expectedTargets] of [
        [schedulerPolicy, ['packages/contracts/src/index.ts', 'packages/time-core/src/index.ts']],
        [notificationPolicy, ['packages/contracts/src/index.ts']],
      ] as const) {
        const result = await cruise(entry, 'json', isolated);
        expect(result.code, result.output).toBe(0);
        const report = JSON.parse(result.output);
        expect(report.summary.violations).toEqual([]);
        const mod = report.modules.find((item: { source: string }) => item.source === entry);
        expect(mod).toBeDefined();
        expect(
          mod.dependencies.filter((dep: { couldNotResolve?: boolean }) => dep.couldNotResolve),
        ).toEqual([]);
        expect(mod.dependencies.map((dep: { resolved: string }) => dep.resolved).sort()).toEqual(
          [...expectedTargets].sort(),
        );
      }

      // Disallowed bare workspace package specifiers must still trip each purity rule without dist.
      writeFileSync(
        join(isolated, schedulerPolicy),
        "export { value } from '@along/stream-protocol';\n",
      );
      await expectRed(schedulerPolicy, 'tasks-scheduler-policy-purity', isolated);

      writeFileSync(
        join(isolated, notificationPolicy),
        "export { value } from '@along/time-core';\n",
      );
      await expectRed(notificationPolicy, 'notifications-policy-purity', isolated);
    } finally {
      rmSync(isolated, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    }
  });

  it('rejects ordinary Web source or unit-test imports of apps/web/e2e or playwright-core under the Web-only depcruise lane', async () => {
    const isolated = mkdtempSync(join(tmpdir(), 'along-web-e2e-boundary-'));
    try {
      // Provide an empty API features dir (read by .dependency-cruiser.cjs) and a clean Web tree
      // without the shared fixture's intentional bad-* files so the full Web-only lane runs cleanly.
      mkdirSync(join(isolated, 'apps/api/src/features'), { recursive: true });
      mkdirSync(join(isolated, 'apps/web/src'), { recursive: true });
      mkdirSync(join(isolated, 'apps/web/e2e'), { recursive: true });
      mkdirSync(join(isolated, 'apps/web/browser-test'), { recursive: true });
      mkdirSync(join(isolated, 'apps/web/test/helpers'), { recursive: true });
      mkdirSync(join(isolated, 'apps/web/node_modules'), { recursive: true });
      writeFileSync(
        join(isolated, 'apps/web/tsconfig.json'),
        JSON.stringify({ compilerOptions: { strict: true, moduleResolution: 'bundler' } }),
      );
      symlinkSync(join(target, 'node_modules'), join(isolated, 'node_modules'), 'junction');
      symlinkSync(
        join(root, 'apps', 'web', 'node_modules', 'playwright-core'),
        join(isolated, 'apps', 'web', 'node_modules', 'playwright-core'),
        'junction',
      );

      // Green fixture: shared helper has zero e2e/playwright imports; e2e and browser-test may import playwright-core.
      writeFileSync(
        join(isolated, 'apps/web/test/helpers/child-process-lifecycle.ts'),
        'export const stopChildProcess = () => Promise.resolve();\n',
      );
      writeFileSync(
        join(isolated, 'apps/web/e2e/harness.ts'),
        "import { chromium } from 'playwright-core';\nimport { stopChildProcess } from '../test/helpers/child-process-lifecycle';\nexport const start = () => ({ chromium, stopChildProcess });\n",
      );
      writeFileSync(
        join(isolated, 'apps/web/browser-test/nav.test.ts'),
        "import { chromium } from 'playwright-core';\nexport const run = () => chromium;\n",
      );
      writeFileSync(
        join(isolated, 'apps/web/test/good-lifecycle.test.ts'),
        "import { stopChildProcess } from './helpers/child-process-lifecycle';\nexport const ok = () => stopChildProcess();\n",
      );

      const webLaneArgs = ['--focus', 'apps/web/', 'apps/web'] as const;
      const green = await cruise(webLaneArgs, 'json', isolated);
      expect(green.code, green.output).toBe(0);
      expect(JSON.parse(green.output).summary.violations).toEqual([]);

      const expectWebLaneRed = async (expectedFrom: string, expectedToFragment: string) => {
        const errRun = await cruise(webLaneArgs, 'err', isolated);
        expect(errRun.code, errRun.output).toBeGreaterThan(0);
        expect(errRun.output).toContain('web-non-e2e-no-e2e-or-playwright');

        const jsonRun = await cruise(webLaneArgs, 'json', isolated);
        const violations = JSON.parse(jsonRun.output).summary.violations as Array<{
          rule: { name: string };
          from: string;
          to: string;
        }>;
        expect(
          violations.some(
            (v) =>
              v.rule.name === 'web-non-e2e-no-e2e-or-playwright' &&
              v.from === expectedFrom &&
              v.to.includes(expectedToFragment),
          ),
        ).toBe(true);
      };

      // Red fixture 1: ordinary Web unit test importing apps/web/e2e/harness.
      const badUnitE2e = join(isolated, 'apps/web/test/bad-e2e-import.test.ts');
      writeFileSync(
        badUnitE2e,
        "import { start } from '../e2e/harness';\nexport const leak = () => start();\n",
      );
      await expectWebLaneRed('apps/web/test/bad-e2e-import.test.ts', 'apps/web/e2e/harness.ts');
      rmSync(badUnitE2e);

      // Red fixture 2: ordinary Web unit test importing playwright-core directly.
      const badUnitPlaywright = join(isolated, 'apps/web/test/bad-playwright-import.test.ts');
      writeFileSync(
        badUnitPlaywright,
        "import { chromium } from 'playwright-core';\nexport const leak = () => chromium;\n",
      );
      await expectWebLaneRed(
        'apps/web/test/bad-playwright-import.test.ts',
        'node_modules/playwright-core',
      );
      rmSync(badUnitPlaywright);

      // Red fixture 3: Web runtime source importing apps/web/e2e/harness.
      const badSrcE2e = join(isolated, 'apps/web/src/bad-e2e-import.ts');
      writeFileSync(
        badSrcE2e,
        "import { start } from '../e2e/harness';\nexport const leak = () => start();\n",
      );
      await expectWebLaneRed('apps/web/src/bad-e2e-import.ts', 'apps/web/e2e/harness.ts');
    } finally {
      rmSync(isolated, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    }
  });
});

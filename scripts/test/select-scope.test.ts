import { describe, expect, it } from 'bun:test';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { classifyChanges, applyReuse } from '../ci/select-scope.mjs';

const runtimeTest = 'apps/api/test/integration/harness-native.test.ts';
const databaseTest = 'apps/api/test/integration/tasks-read.test.ts';
const otherDatabaseTest = 'apps/api/test/integration/tasks-cancel.test.ts';
const apiSource = 'apps/api/src/http/router.ts';
const webSource = 'apps/web/src/App.tsx';
const allChecks = ['web', 'api', 'packages', 'tooling'];
const all = {
  checks: allChecks,
  database: { mode: 'full', tests: [] },
  runtime: true,
  webE2e: true,
};

function select(paths: string[], status = 'M') {
  return classifyChanges(
    paths.map((path) => ({ status, path })),
    new Set([runtimeTest]),
  );
}

function plan(
  checks: string[],
  mode = 'none',
  runtime: boolean | string = false,
  tests: string[] = [],
  webE2e = false,
) {
  return { checks, database: { mode, tests }, runtime, webE2e };
}

function git(repo: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd: repo,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function commit(repo: string, files: Record<string, string>): string {
  for (const [path, contents] of Object.entries(files)) {
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    writeFileSync(join(repo, path), contents);
  }
  git(repo, 'add', '-A');
  git(repo, 'commit', '-qm', 'fixture change');
  return git(repo, 'rev-parse', 'HEAD');
}

async function fixture(run: (repo: string, base: string) => void | Promise<void>): Promise<void> {
  const repo = mkdtempSync(join(tmpdir(), 'along-ci-scope-'));
  try {
    git(repo, 'init', '-q');
    git(repo, 'config', 'user.name', 'CI fixture');
    git(repo, 'config', 'user.email', 'ci@example.invalid');
    const base = commit(repo, {
      [webSource]: 'web baseline\n',
      [apiSource]: 'api baseline\n',
      [databaseTest]: 'database baseline\n',
      [otherDatabaseTest]: 'other database baseline\n',
      'packages/contracts/src/index.ts': 'contracts baseline\n',
      'packages/time-core/src/index.ts': 'time baseline\n',
      'README.md': 'documentation baseline\n',
      '.github/workflows/ci.yml': 'workflow baseline\n',
      'scripts/ci/select-scope.mjs': 'planner baseline\n',
      'ci/runtime-tests.txt': `${runtimeTest}\n`,
      'bun.lock': 'lock baseline\n',
      'package.json': '{}\n',
      'tsconfig.base.json': '{}\n',
    });
    await run(repo, base);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
}

describe('affected CI selection', () => {
  it('keeps Web-only changes out of backend gates, including known deletes', () => {
    expect(select([webSource])).toEqual(plan(['web'], 'none', false, [], true));
    expect(select([webSource], 'D')).toEqual(plan(['web'], 'none', false, [], true));
    expect(
      classifyChanges(
        [
          { status: 'D', path: 'apps/web/src/Old.tsx' },
          { status: 'A', path: 'apps/web/src/New.tsx' },
        ],
        [],
      ),
    ).toEqual(plan(['web'], 'none', false, [], true));
  });

  it('includes runtime for Web frozen-install inputs but not styles or tests', () => {
    for (const path of ['apps/web/package.json', 'apps/web/vendor/library/index.js']) {
      expect(select([path])).toEqual(plan(['web'], 'none', true, [], true));
    }
    expect(select(['apps/web/test/component.test.ts'])).toEqual(plan(['web']));
    for (const path of ['apps/web/src/styles.css', 'apps/web/vite.config.ts']) {
      expect(select([path])).toEqual(plan(['web'], 'none', false, [], true));
    }
  });

  it('unions Web and API impact without enabling unrelated checks', () => {
    expect(select([webSource, apiSource])).toEqual(plan(['web', 'api'], 'api', true, [], true));
    expect(select([apiSource])).toEqual(plan(['web', 'api'], 'api', true, [], true));
  });

  it('selects package consumers without automatically including every app', () => {
    for (const name of ['contracts', 'stream-protocol']) {
      expect(select([`packages/${name}/src/index.ts`])).toEqual(
        plan(['web', 'api', 'packages'], 'full', true, [], true),
      );
    }
    for (const name of ['time-core', 'office-materials']) {
      expect(select([`packages/${name}/src/index.ts`])).toEqual(
        plan(['web', 'api', 'packages'], 'full', true, [], true),
      );
    }
  });

  it('distinguishes runtime, database-only, and unit tests', () => {
    expect(select([runtimeTest])).toEqual(plan(['api'], 'none', 'contracts'));
    expect(select([otherDatabaseTest, databaseTest])).toEqual(
      plan(['api'], 'api-tests', false, [otherDatabaseTest, databaseTest].sort()),
    );
    expect(select([databaseTest], 'D')).toEqual(plan(['api'], 'api'));
    expect(select(['apps/api/test/unit.test.ts'])).toEqual(plan(['api']));
    expect(select([runtimeTest, databaseTest])).toEqual(
      plan(['api'], 'api-tests', 'contracts', [databaseTest]),
    );
  });

  it('keeps new and moved tests in the right environment', () => {
    const storage = 'apps/api/test/integration/object-storage.test.ts';
    expect(select([storage], 'A')).toEqual(plan(['api'], 'api-tests', false, [storage]));
    expect(
      classifyChanges(
        [
          { status: 'D', path: databaseTest },
          { status: 'A', path: runtimeTest },
        ],
        new Set([runtimeTest]),
      ),
    ).toEqual(plan(['api'], 'api', 'contracts'));
    expect(select(['apps/api/test/helpers/pdf.ts'])).toEqual(plan(['api'], 'full', true));
  });

  it('widens shared integration setup and backend shared state', () => {
    expect(select(['apps/api/test/integration/setup.ts'])).toEqual(
      plan(['api'], 'full', true, [], true),
    );
    for (const path of [
      'apps/api/src/db/schema.ts',
      'apps/api/src/features/identity/account/account-service.ts',
      'apps/api/src/features/conversations/run/context-policy.ts',
      'apps/api/src/features/conversations/run-event-response.ts',
    ]) {
      expect(select([path])).toEqual(plan(['web', 'api'], 'full', true, [], true));
    }
  });

  it('routes browser, host and contracts changes to their consumers', () => {
    expect(select(['apps/browser-runner/src/runner/render.mjs'])).toEqual(plan([]));
    expect(select(['apps/browser-runner/src/runner/interactive/index.mjs'])).toEqual(plan([]));
    for (const path of [
      'apps/web/src/shared/http/eden.ts',
      'apps/web/src/app/api/[...path]/route.ts',
      'apps/web/src/shared/session/identity.ts',
    ])
      expect(select([path])).toEqual(plan(['web'], 'none', true, [], true));
    for (const paths of [
      [apiSource, runtimeTest],
      [runtimeTest, apiSource],
    ])
      expect(select(paths).runtime).toBe(true);
    expect(select(['apps/api/test/contracts.test.ts']).runtime).toBe('contracts');
  });

  it('does not schedule heavy work for documentation or documentation renames', () => {
    const docs = [
      'docs/guide.md',
      'openspec/change/design.mdx',
      'README.md',
      'CONTRIBUTING.md',
      'SECURITY.md',
      'CODE_OF_CONDUCT.md',
      '.github/ISSUE_TEMPLATE/bug.md',
      '.github/ISSUE_TEMPLATE/bug_report.yml',
      '.github/ISSUE_TEMPLATE/internal_task.yaml',
      '.github/ISSUE_TEMPLATE/config.yml',
      '.github/PULL_REQUEST_TEMPLATE.md',
      '.github/CODEOWNERS',
      '.github/release.yml',
      'LICENSE',
      'NOTICE',
      'THIRD_PARTY_NOTICES.md',
      'AGENTS.md',
      'apps/api/AGENTS.md',
      'apps/web/AGENTS.md',
      'packages/AGENTS.md',
      'docs/AGENTS.md',
      'apps/api/README.md',
      'packages/contracts/README.md',
      'infra/migrations/README.md',
      'apps/web/DESIGN.md',
    ];
    expect(select(docs)).toEqual(plan([]));
    expect(
      classifyChanges(
        [
          { status: 'D', path: 'docs/old.md' },
          { status: 'A', path: 'docs/new.md' },
        ],
        [],
      ),
    ).toEqual(plan([]));
    expect(select(['docs/guide.md', webSource])).toEqual(plan(['web'], 'none', false, [], true));
  });

  it.each(['docs/ops/rollback-prepare.sql', '.github/dependabot.yml'])(
    'keeps full checks for %s even alongside documentation',
    (path) => {
      expect(select(['README.md', path])).toEqual(all);
    },
  );

  it('maps infrastructure and script changes to their actual consumers', () => {
    const cases = [
      ['infra/migrations/001.sql', plan([], 'full', true, [], true)],
      ['infra/docker/compose.yml', plan([], 'none', true)],
      ['.dockerignore', plan([], 'none', true)],
      ['apps/unknown/src/main.ts', all],
      ['scripts/db/apply.sh', plan([], 'full')],
      ['scripts/db/d3-d5.test.sql', plan([], 'full')],
      ['scripts/test/other.test.ts', plan(['tooling'])],
      ['scripts/ci/verify-junit.mjs', plan(['tooling'], 'api', 'contracts', [], true)],
      ['scripts/ci/verify-d8-report.mjs', plan(['tooling'], 'none', 'contracts')],
      ['scripts/ci/web-e2e.sh', plan(['tooling'], 'none', false, [], true)],
      ['scripts/ci/web-e2e-host.ts', plan(['tooling'], 'none', false, [], true)],
      ['scripts/ci/web-e2e-api.ts', plan(['tooling'], 'none', false, [], true)],
      ['scripts/check.mjs', all],
      ['scripts/check-migrations.mjs', plan(['tooling'], 'full')],
      ['scripts/scan-copy-claims.mjs', plan(['tooling'])],
      ['scripts/check-docs-links.mjs', plan(['tooling'])],
      ['scripts/verify.mjs', plan(['tooling'])],
      ['scripts/test-unit.mjs', plan(allChecks)],
      ['ci/scheduler-tests.txt', plan(['tooling'], 'full')],
      ['scripts/test-scheduler.mjs', plan(['tooling'], 'full')],
      ['compose.yaml', all],
      ['scripts/lint-rules.mjs', plan(['web', 'tooling'])],
      ['scripts/test/fixtures/migrations.ts', plan(['tooling'], 'full')],
      [
        'apps/api/src/features/workspaces/registry/service.ts',
        plan(['web', 'api', 'tooling'], 'api', true, [], true),
      ],
      ['apps/api/src/http/errors.ts', plan(['web', 'api', 'tooling'], 'api', true, [], true)],
      ['ci/runtime-tests.txt', plan(['api', 'tooling'], 'full', true)],
    ] as const;
    for (const [path, expected] of cases) expect(select([path])).toEqual(expected);
  });

  it.each([
    ['Web app source triggers web-e2e', ['apps/web/src/app/login/page.tsx'], true],
    ['Playwright E2E suite triggers web-e2e', ['apps/web/e2e/journeys.test.ts'], true],
    [
      'Shared Web E2E child-process lifecycle helper triggers web-e2e',
      ['apps/web/test/helpers/child-process-lifecycle.ts'],
      true,
    ],
    [
      'Web E2E lifecycle unit test skips web-e2e',
      ['apps/web/test/e2e-harness-lifecycle.test.ts'],
      false,
    ],
    ['Ordinary Web DOM test helper skips web-e2e', ['apps/web/test/helpers/dom.ts'], false],
    ['Web package manifest triggers web-e2e', ['apps/web/package.json'], true],
    ['Web vendor archive triggers web-e2e', ['apps/web/vendor/ui.tgz'], true],
    ['Web E2E runner script triggers web-e2e', ['scripts/ci/web-e2e.sh'], true],
    ['Web E2E JUnit verifier triggers web-e2e', ['scripts/ci/verify-web-e2e-report.mjs'], true],
    ['Shared API integration setup triggers web-e2e', ['apps/api/test/integration/setup.ts'], true],
    ['Shared contracts trigger web-e2e', ['packages/contracts/src/index.ts'], true],
    ['Migrations trigger web-e2e', ['infra/migrations/0025_example.sql'], true],
    ['API entrypoint triggers web-e2e', ['apps/api/src/main.ts'], true],
    ['Core API agent runtime triggers web-e2e', ['apps/api/src/agent/run/admit-message.ts'], true],
    ['Core API tasks feature triggers web-e2e', ['apps/api/src/features/tasks/public.ts'], true],
    [
      'Core API approvals feature triggers web-e2e',
      ['apps/api/src/features/approvals/public.ts'],
      true,
    ],
    [
      'Non-core API feature skips web-e2e',
      ['apps/api/src/features/news-briefings/service.ts'],
      false,
    ],
    ['Ordinary Web unit test skips web-e2e', ['apps/web/test/news-screen.test.ts'], false],
    ['Pure documentation skips web-e2e', ['docs/design/13-p0-bootstrap-and-ci-rules.md'], false],
    ['browser-runner sandbox skips web-e2e', ['apps/browser-runner/src/runner/render.mjs'], false],
    ['Standalone API integration test skips web-e2e', [databaseTest], false],
  ])('applies the deterministic web-e2e trigger matrix: %s', (_label, paths, expectedWebE2e) => {
    expect(select([...paths]).webE2e).toBe(expectedWebE2e);
  });

  it('fails closed for unknown impact or status and shared CI configuration', () => {
    for (const path of [
      'unmapped/file.ts',
      '.github/workflows/ci.yml',
      '.github/actions/setup/action.yml',
      'scripts/ci/select-scope.mjs',
      'package.json',
      'bun.lock',
      'tsconfig.base.json',
    ]) {
      expect(select([path])).toEqual(all);
    }
    expect(select([])).toEqual(all);
    expect(select([webSource], '?')).toEqual(all);
  });
});

describe('CI event entry point', () => {
  it('uses the same Web impact for push and PR and fails closed without a base', async () => {
    await fixture((repo, base) => {
      const head = commit(repo, { [webSource]: 'updated Web\n' });
      const script = fileURLToPath(new URL('../ci/select-scope.mjs', import.meta.url));
      const eventPath = join(repo, 'event.json');
      const outputPath = join(repo, 'output.txt');
      const cases = [
        { name: 'push', event: { before: base }, expected: plan(['web'], 'none', false, [], true) },
        {
          name: 'pull_request',
          event: { number: 7, pull_request: { base: { sha: base }, head: { sha: head } } },
          expected: plan(['web'], 'none', false, [], true),
        },
        { name: 'push', event: {}, expected: all },
        { name: 'pull_request', event: { pull_request: { head: { sha: head } } }, expected: all },
      ];
      for (const item of cases) {
        writeFileSync(eventPath, JSON.stringify(item.event));
        writeFileSync(outputPath, '');
        execFileSync(process.execPath, [script], {
          cwd: repo,
          env: {
            ...process.env,
            GH_TOKEN: '',
            GITHUB_EVENT_NAME: item.name,
            GITHUB_EVENT_PATH: eventPath,
            GITHUB_OUTPUT: outputPath,
            GITHUB_STEP_SUMMARY: '',
          },
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        const output = readFileSync(outputPath, 'utf8').trim();
        expect(output.startsWith('plan=')).toBe(true);
        expect(JSON.parse(output.slice('plan='.length))).toEqual({
          ...item.expected,
          browser: item.expected === all,
        });
      }
      commit(repo, { 'apps/browser-runner/src/runner/render.mjs': 'browser change\n' });
      for (const item of cases.slice(0, 2)) {
        writeFileSync(eventPath, JSON.stringify(item.event));
        writeFileSync(outputPath, '');
        execFileSync(process.execPath, [script], {
          cwd: repo,
          env: {
            ...process.env,
            GH_TOKEN: '',
            GITHUB_EVENT_NAME: item.name,
            GITHUB_EVENT_PATH: eventPath,
            GITHUB_OUTPUT: outputPath,
            GITHUB_STEP_SUMMARY: '',
          },
        });
        const mixed = JSON.parse(readFileSync(outputPath, 'utf8').trim().slice('plan='.length));
        expect(mixed.browser).toBe(true);
        expect(mixed.webE2e).toBe(true);
      }
    });
  });

  it('wires web-e2e into ci.yml and executes the extracted integration jq gate across all valid and fail-closed states', () => {
    const workflow = readFileSync(
      fileURLToPath(new URL('../../.github/workflows/ci.yml', import.meta.url)),
      'utf8',
    );
    expect(workflow).toContain('\n  web-e2e:\n');
    expect(workflow).toContain('needs: [plan, runtime, database, browser, web-e2e]');
    expect(workflow).toContain('WEB_E2E: ${{ needs.web-e2e.result }}');

    const match = workflow.match(
      /jq -e --arg db "\$DATABASE" --arg runtime "\$RUNTIME" --arg browser "\$BROWSER" --arg web_e2e "\$WEB_E2E" '([\s\S]*?)' <<< "\$PLAN"/,
    );
    expect(match).not.toBeNull();
    const jqFilter = match![1]!;
    expect(jqFilter).toContain('(.webE2e | type) == "boolean"');
    expect(jqFilter).toContain('$web_e2e == expected(.webE2e)');

    const probe = spawnSync('jq', ['--version'], { encoding: 'utf8' });
    if (process.platform === 'linux') {
      expect(probe.status).toBe(0);
    }
    if (probe.status !== 0) return;

    const basePlan = {
      checks: [],
      database: { mode: 'none', tests: [] },
      runtime: false,
      browser: false,
    };
    const matrix: ReadonlyArray<readonly [string, Record<string, unknown>, string, boolean]> = [
      ['selected webE2e=true with success passes', { ...basePlan, webE2e: true }, 'success', true],
      ['selected webE2e=true with skipped blocks', { ...basePlan, webE2e: true }, 'skipped', false],
      ['selected webE2e=true with failure blocks', { ...basePlan, webE2e: true }, 'failure', false],
      [
        'selected webE2e=true with cancelled blocks',
        { ...basePlan, webE2e: true },
        'cancelled',
        false,
      ],
      [
        'unselected webE2e=false with skipped passes',
        { ...basePlan, webE2e: false },
        'skipped',
        true,
      ],
      [
        'unselected webE2e=false with unexpected success blocks',
        { ...basePlan, webE2e: false },
        'success',
        false,
      ],
      ['missing webE2e field blocks', { ...basePlan }, 'skipped', false],
      ['null webE2e field blocks', { ...basePlan, webE2e: null }, 'skipped', false],
      ['string "false" webE2e field blocks', { ...basePlan, webE2e: 'false' }, 'skipped', false],
    ];
    for (const [, payload, webE2eResult, expectedPass] of matrix) {
      const result = spawnSync(
        'jq',
        [
          '-e',
          '--arg',
          'db',
          'skipped',
          '--arg',
          'runtime',
          'skipped',
          '--arg',
          'browser',
          'skipped',
          '--arg',
          'web_e2e',
          webE2eResult,
          jqFilter,
        ],
        { input: JSON.stringify(payload), encoding: 'utf8' },
      );
      expect(result.status === 0).toBe(expectedPass);
    }
  });
});

function successfulRun(head: string, base: string) {
  return {
    id: 42,
    head_sha: head,
    status: 'completed',
    conclusion: 'success',
    event: 'pull_request',
    path: '.github/workflows/ci.yml',
    pull_requests: [{ number: 7, base: { sha: base } }],
    html_url: 'https://github.com/example/repo/actions/runs/42',
  };
}
function merge(repo: string, base: string, head: string) {
  const tree = git(repo, 'merge-tree', '--write-tree', base, head).split('\n')[0];
  return git(repo, 'commit-tree', tree, '-p', base, '-p', head, '-m', 'PR merge fixture');
}

// Native Response body readers can stall Bun's parallel test workers.
function response<T>(body: T, status = 200) {
  return { ok: status >= 200 && status < 300, status, json: async () => body };
}

function context(repo: string, base: string, head: string, prior: string) {
  const steps = {
    plan: [`Select affected checks (${merge(repo, base, prior)})`],
    checks: allChecks.map(
      (lane) => `Check ${lane === 'web' ? 'Web' : lane === 'api' ? 'API' : lane}`,
    ),
    database: ['Verify PostgreSQL'],
    runtime: ['Verify production runtime'],
  };
  return {
    cwd: repo,
    base,
    head,
    checkout: merge(repo, base, head),
    prNumber: 7,
    repository: 'example/repo',
    token: 'fixture-token',
    fetch: async () =>
      response({
        jobs: Object.entries(steps).map(([name, names]) => ({
          name,
          conclusion: 'success',
          steps: names.map((name) => ({ name, conclusion: 'success' })),
        })),
      }),
  };
}

describe('prior successful gate reuse', () => {
  it('reuses unchanged expensive lanes after docs and Web updates but reruns Web', async () => {
    await fixture(async (repo, base) => {
      const prior = commit(repo, {
        [apiSource]: 'validated API\n',
        'packages/contracts/src/index.ts': 'validated contracts\n',
      });
      const head = commit(repo, { [webSource]: 'new Web\n', 'README.md': 'new docs\n' });
      const original = structuredClone(all);
      const result = await applyReuse(
        all,
        [successfulRun(prior, base)],
        context(repo, base, head, prior),
      );
      expect(result.checks).toEqual(['web']);
      expect(result.database.mode).toBe('none');
      expect(result.runtime).toBe(false);
      expect(Object.keys(result.reused).sort()).toEqual([
        'api',
        'database',
        'packages',
        'runtime',
        'tooling',
      ]);
      expect(result.reused.api).toEqual({ runId: 42, url: successfulRun(prior, base).html_url });
      expect(all).toEqual(original);
    });
  });

  it.each([
    [apiSource, plan(['web', 'api'], 'api', true)],
    ['packages/contracts/src/index.ts', plan(['web', 'api', 'packages'], 'full', true)],
    ['packages/time-core/src/index.ts', plan(['web', 'api', 'packages'], 'full', true)],
    ['scripts/test/fixtures/0024_tasks_elapsed_basis.sql', plan([], 'full')],
    ['apps/api/src/features/workspaces/registry/service.ts', plan(['tooling'])],
    ['apps/api/src/http/errors.ts', plan(['tooling'])],
    ['scripts/ci/verify-junit.mjs', plan(['tooling'], 'api', 'contracts')],
    ['scripts/test-unit.mjs', plan(allChecks)],
    ['ci/scheduler-tests.txt', plan(['tooling'], 'full')],
    ['scripts/ci/select-scope.mjs', all],
  ] as const)('invalidates %s for its consumers', async (path, requested) => {
    await fixture(async (repo, base) => {
      const prior = commit(repo, {
        'packages/contracts/src/index.ts': 'validated dependency\n',
        [path]: 'validated input\n',
      });
      const head = commit(repo, { [path]: 'changed input\n' });
      const result = await applyReuse(
        requested,
        [successfulRun(prior, base)],
        context(repo, base, head, prior),
      );
      expect(result.checks).toEqual(requested.checks);
      expect(result.database).toEqual(requested.database);
      expect(result.runtime).toBe(requested.runtime);
      expect(Object.keys(result.reused)).toEqual([]);
    });
  });

  it('does not reuse a database subset even with identical current test inputs', async () => {
    await fixture(async (repo, base) => {
      const prior = commit(repo, { [databaseTest]: 'validated test\n' });
      const head = commit(repo, { 'README.md': 'new docs\n' });
      const requested = plan([], 'api-tests', false, [databaseTest, otherDatabaseTest].sort());
      expect(
        await applyReuse(requested, [successfulRun(prior, base)], context(repo, base, head, prior)),
      ).toEqual({ ...requested, reused: {} });
    });
  });

  it('accepts a successful owning job even when another job failed the overall run', async () => {
    await fixture(async (repo, base) => {
      const prior = commit(repo, { [webSource]: 'validated Web\n' });
      const head = commit(repo, { 'README.md': 'new docs\n' });
      const result = await applyReuse(
        plan(['web']),
        [{ ...successfulRun(prior, base), conclusion: 'failure' }],
        context(repo, base, head, prior),
      );
      expect(result.checks).toEqual([]);
      expect(result.reused.web).toEqual({ runId: 42, url: successfulRun(prior, base).html_url });
    });
  });

  it('rejects incompatible provenance and unfinished runs', async () => {
    await fixture(async (repo, base) => {
      const prior = commit(repo, { [webSource]: 'validated Web\n' });
      const head = commit(repo, { 'README.md': 'new docs\n' });
      const ctx = context(repo, base, head, prior);
      const valid = successfulRun(prior, base);
      const invalid = [
        { ...valid, status: 'in_progress', conclusion: null },
        { ...valid, path: '.github/workflows/other.yml' },
        { ...valid, pull_requests: [{ number: 8, base: { sha: base } }] },
        { ...valid, pull_requests: [{ number: 7, base: { sha: head } }] },
        { ...valid, pull_requests: [] },
      ];
      git(repo, 'checkout', '-q', '--orphan', 'unrelated');
      const unrelated = commit(repo, { 'README.md': 'unrelated history\n' });
      invalid.push({ ...valid, head_sha: unrelated });
      for (const candidate of invalid)
        expect(await applyReuse(all, [candidate], ctx)).toEqual({ ...all, reused: {} });
    });
  });

  it('requires a successful owning job and actual execution, not skipped or failed steps', async () => {
    await fixture(async (repo, base) => {
      const prior = commit(repo, { [webSource]: 'validated Web\n' });
      const head = commit(repo, { 'README.md': 'new docs\n' });
      const ctx = context(repo, base, head, prior);
      const { jobs } = await (await ctx.fetch()).json();
      const cases = [
        [],
        [
          {
            name: 'checks',
            conclusion: 'failure',
            steps: [{ name: 'Check Web', conclusion: 'success' }],
          },
        ],
        [{ name: 'checks', conclusion: 'success', steps: [] }],
        ...['skipped', 'failure', null].map((conclusion) => [
          {
            name: 'checks',
            conclusion: 'success',
            steps: [{ name: 'Check Web', conclusion }],
          },
        ]),
      ];
      for (const checks of cases) {
        expect(
          await applyReuse(plan(['web']), [successfulRun(prior, base)], {
            ...ctx,
            fetch: async () => response({ jobs: [jobs[0], ...checks] }),
          }),
        ).toEqual({ ...plan(['web']), reused: {} });
      }
    });
  });

  it('does not trust missing checkout evidence or a commit with the wrong merge parents', async () => {
    await fixture(async (repo, base) => {
      const prior = commit(repo, { [webSource]: 'validated Web\n' });
      const head = commit(repo, { 'README.md': 'new docs\n' });
      const ctx = context(repo, base, head, prior);
      const { jobs } = await (await ctx.fetch()).json();
      for (const name of ['Select affected checks', `Select affected checks (${prior})`]) {
        jobs[0].steps[0].name = name;
        expect(
          await applyReuse(plan(['web']), [successfulRun(prior, base)], {
            ...ctx,
            fetch: async () => response({ jobs }),
          }),
        ).toEqual({ ...plan(['web']), reused: {} });
      }
    });
  });

  it('hashes the tested merge tree when base adds a runtime test absent from the PR manifest', async () => {
    await fixture(async (repo, originalBase) => {
      const prior = commit(repo, { [databaseTest]: 'previous test\n' });
      const head = commit(repo, { [databaseTest]: 'changed runtime test\n' });
      git(repo, 'checkout', '-qb', 'target', originalBase);
      const base = commit(repo, { 'ci/runtime-tests.txt': `${runtimeTest}\n${databaseTest}\n` });
      const requested = plan(['api'], 'none', true);
      expect(
        await applyReuse(requested, [successfulRun(prior, base)], context(repo, base, head, prior)),
      ).toEqual({ ...requested, reused: {} });
    });
  });

  it('runs normally without evidence and stops querying when the shared deadline expires', async () => {
    await fixture(async (repo, base) => {
      const prior = commit(repo, { [apiSource]: 'validated API\n' });
      const head = commit(repo, { 'README.md': 'new docs\n' });
      const ctx = context(repo, base, head, prior);
      expect(
        await applyReuse(all, [successfulRun(prior, base)], {
          ...ctx,
          fetch: async () => response(null, 503),
        }),
      ).toEqual({ ...all, reused: {} });
      const controller = new AbortController();
      let calls = 0;
      expect(
        await applyReuse(all, [successfulRun(prior, base), successfulRun(prior, base)], {
          ...ctx,
          signal: controller.signal,
          fetch: async () => {
            calls++;
            controller.abort();
            throw controller.signal.reason;
          },
        }),
      ).toEqual({ ...all, reused: {} });
      expect(calls).toBe(1);
    });
  });

  it('leaves only Web selected when ancestor reuse covers API/packages/tooling so source-first stays skipped and Web runs in full', async () => {
    await fixture(async (repo, base) => {
      const prior = commit(repo, {
        [apiSource]: 'validated API\n',
        [webSource]: 'validated Web\n',
      });
      const head = commit(repo, { [webSource]: 'updated Web only\n' });
      const ctx = context(repo, base, head, prior);
      const requested = plan(['web', 'api'], 'api', true);
      const reused = await applyReuse(requested, [successfulRun(prior, base)], ctx);
      expect(reused.checks).toEqual(['web']);
      expect(reused.reused).toHaveProperty('api');
      expect(
        reused.checks.some((lane: string) => ['api', 'packages', 'tooling'].includes(lane)),
      ).toBe(false);
    });
  });

  it('selects zero checks when every lane is reused from a matching ancestor run', async () => {
    await fixture(async (repo, base) => {
      const prior = commit(repo, { [apiSource]: 'validated API\n' });
      const head = commit(repo, { 'README.md': 'docs only update\n' });
      const ctx = context(repo, base, head, prior);
      const requested = plan(['web', 'api'], 'api', true);
      const reused = await applyReuse(requested, [successfulRun(prior, base)], ctx);
      expect(reused.checks).toEqual([]);
      expect(reused.database).toEqual({ mode: 'none', tests: [] });
      expect(reused.runtime).toBe(false);
    });
  });

  it('never reuses ancestor checks or browser runs as evidence for webE2e', async () => {
    await fixture(async (repo, base) => {
      const prior = commit(repo, { [webSource]: 'validated Web\n' });
      const head = commit(repo, { 'README.md': 'docs only update\n' });
      const ctx = context(repo, base, head, prior);
      const requested = plan(['web'], 'none', false, [], true);
      const reused = await applyReuse(requested, [successfulRun(prior, base)], ctx);
      expect(reused.checks).toEqual([]);
      expect(reused.reused).toHaveProperty('web');
      expect(reused.reused).not.toHaveProperty('webE2e');
      expect(reused.webE2e).toBe(true);
    });
  });
});

import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout } from 'bun:test';
import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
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

const leaf = 'export const value = 1;\nexport type Row = number;\n';

const boundaryFixtures: Record<string, string> = {
  'bad-owner-edges.ts': [
    "export * as agent from './apps/api/src/agent/tools/bad-entrypoints.js';",
    "export * as privateCancel from './apps/api/src/features/approvals/bad.js';",
    "export * as conversationAdapter from './apps/api/src/features/conversations/controller.js';",
    "export * as fakeController from './apps/api/src/features/identity/controller.js';",
    "export * as futureModule from './apps/api/src/features/future-module/public.js';",
    "export * as modelBinding from './apps/api/src/features/model-providers/runtime/bad-release-query.js';",
  ].join('\n'),
  'green.ts': [
    "export * as identity from './apps/api/src/features/identity/own.js';",
    "export * as brief from './apps/api/src/features/brief/own.js';",
    "export * as notifications from './apps/api/src/features/notifications/own.js';",
    "export * as conversations from './apps/api/src/features/conversations/own.js';",
    "export * as tasks from './apps/api/src/features/tasks/own.js';",
    "export * as tools from './apps/api/src/features/tools/own.js';",
    "export * as approvals from './apps/api/src/features/approvals/own.js';",
    "export * as futureModule from './apps/api/src/features/future-module/own.js';",
    "export * as public0 from './apps/api/src/features/conversations/public.js';",
    "export * as public1 from './apps/api/src/features/tasks/public.js';",
    "export * as public2 from './apps/api/src/features/tools/public.js';",
    "export * as public3 from './apps/api/src/features/approvals/confirm.js';",
    "export * as public4 from './apps/api/src/features/brief/public.js';",
    "export * as client from './apps/web/client.js';",
    "export * as package0 from './packages/time-core/src/index.js';",
    "export * as package1 from './packages/contracts/src/index.js';",
    "export * as package2 from './packages/stream-protocol/src/index.js';",
    "export * as allowed0 from './packages/contracts/src/zod.js';",
    "export * as allowed1 from './packages/stream-protocol/src/zod.js';",
    "export * as schedulerPolicy from './apps/api/src/features/tasks/scheduler/policy.js';",
    "export * as notificationPolicy from './apps/api/src/features/notifications/policy.js';",
    "export * as accountRoute from './apps/api/src/features/identity/account/controller.js';",
    "export * as approvalRoute from './apps/api/src/features/approvals/controller.js';",
    "export * as conversationStream from './apps/api/src/features/conversations/run-event-response.js';",
    "export * as outbound from './apps/api/src/features/identity/outbound.js';",
  ].join('\n'),
  'apps/api/src/client-type.ts': 'export type App = { version: string };\n',
  'apps/api/src/shared.ts': leaf,
  'apps/api/src/agent/execution/contracts.ts':
    "export type ConversationDeps = { runId: string };\nexport const runtimeState = 'running';\n",
  'apps/api/src/agent/execution/driver/driver.ts': 'export function drive() {}\n',
  'apps/api/src/agent/run/public.ts':
    "export { upcomingTasks as run } from '../../features/tasks/public.js';\n",
  'apps/api/src/agent/tools/bad-entrypoints.ts':
    "export { value } from '../../features/notifications/service.js';\nexport type { NestedTask } from '../../features/tasks/nested/public.js';\n",
  'apps/api/src/agent/tools/bad-storage.ts': "import '../../features/tasks/read/repository.js';\n",
  'apps/api/src/agent/tools/evidence/run-evidence.ts':
    'export const readRunDocumentEvidence = () => [];\n',
  'apps/api/src/bootstrap/application.ts': "export const startApplication = () => 'started';\n",
  'apps/api/src/features/approvals/bad.ts':
    "import type { Row } from '../tasks/cancel-repository.js';\nexport type ImportedRow = Row;\nexport { value as privateCancel } from '../tasks/cancel.js';\n",
  'apps/api/src/features/approvals/confirm.ts': "export { cancel } from '../tasks/public.js';\n",
  'apps/api/src/features/approvals/controller.ts':
    "import type { ActorResolver } from '../../http/auth.js';\nexport { run } from '../../agent/run/public.js';\nexport { readRunDocumentEvidence } from '../../agent/tools/evidence/run-evidence.js';\nexport type DocumentRouteActor = ActorResolver;\n",
  'apps/api/src/features/approvals/create.ts': leaf,
  'apps/api/src/features/approvals/own.ts': "export { value } from './repository.js';\n",
  'apps/api/src/features/approvals/presentation.ts': leaf,
  'apps/api/src/features/approvals/public.ts':
    "export { value as createApproval } from './create.js';\nexport { value as presentApproval } from './presentation.js';\n",
  'apps/api/src/features/approvals/repository.ts': leaf,
  'apps/api/src/features/approvals/schema.ts': leaf,
  'apps/api/src/features/brief/bad.ts':
    "import type { Row } from '../tasks/read/repository.js';\nexport type ImportedRow = Row;\n",
  'apps/api/src/features/brief/own.ts': "export { value } from './repository.js';\n",
  'apps/api/src/features/brief/public.ts': "export { upcomingTasks } from '../tasks/public.js';\n",
  'apps/api/src/features/brief/repository.ts': leaf,
  'apps/api/src/features/conversations/bad.ts':
    "import type { Row } from '../tasks/read/repository.js';\nexport type ImportedRow = Row;\n",
  'apps/api/src/features/conversations/controller.ts':
    "export { readRunDocumentEvidence } from '../../agent/tools/evidence/run-evidence.js';\nexport { runtimeState } from '../../agent/execution/contracts.js';\nexport { startApplication } from '../../bootstrap/application.js';\n",
  'apps/api/src/features/conversations/own.ts': "export { value } from './repository.js';\n",
  'apps/api/src/features/conversations/public.ts':
    "export { toolGateway } from '../tools/public.js';\nexport { bindRunModel } from '../model-providers/public.js';\n",
  'apps/api/src/features/conversations/repository.ts': leaf,
  'apps/api/src/features/conversations/run-event-response.ts':
    "import type { ConversationDeps } from '../../agent/execution/contracts.js';\nexport { run } from '../../agent/run/public.js';\nexport type { ConversationDeps };\n",
  'apps/api/src/features/conversations/history/release-waiting.ts':
    'export const listReleaseWaitingRuns = () => [];\n',
  'apps/api/src/features/conversations/run/ownership.ts':
    'export const assertOwnedRun = () => true;\n',
  'apps/api/src/features/future-module/bad.ts':
    "import type { Row } from '../tasks/read/repository.js';\nexport type ImportedRow = Row;\n",
  'apps/api/src/features/future-module/own.ts':
    "export { value as own } from './schema.js';\nexport { upcomingTasks } from '../tasks/public.js';\n",
  'apps/api/src/features/future-module/public.ts':
    "export { value } from '../tasks/future-public-service.js';\nexport type { NestedTask } from '../tasks/nested/public.js';\nexport { value as helper } from '../tasks/repository-helper.js';\n",
  'apps/api/src/features/future-module/schema.ts': leaf,
  'apps/api/src/features/identity/bad-agent.ts':
    "import '../../agent/execution/driver/driver.js';\n",
  'apps/api/src/features/identity/bad-elysia.ts':
    "import { Elysia } from 'elysia';\nexport const businessApp = new Elysia();\n",
  'apps/api/src/features/identity/bad-http.ts':
    "import type { ActorResolver } from '../../http/auth.js';\nexport type BusinessActor = ActorResolver;\n",
  'apps/api/src/features/identity/bad-native-route.ts':
    "import { route } from './session/controller.js';\nexport const businessRoute = route;\n",
  'apps/api/src/features/identity/bad-nested-route.ts':
    "import { accountRoute } from './account/controller.js';\nexport const useRoute = accountRoute;\n",
  'apps/api/src/features/identity/bad-route.ts':
    "import type { RouteActor } from './controller.js';\nexport type BusinessActor = RouteActor;\n",
  'apps/api/src/features/identity/bad.ts':
    "import type { Row } from '../tasks/read/repository.js';\nexport type ImportedRow = Row;\n",
  'apps/api/src/features/identity/controller.ts':
    "import { Elysia } from 'elysia';\nimport type { ActorResolver } from '../../http/auth.js';\nexport { drive } from '../../agent/execution/driver/driver.js';\nexport const route = new Elysia();\nexport type RouteActor = ActorResolver;\n",
  'apps/api/src/features/identity/outbound.ts':
    "import { request } from 'node:http';\nexport const outboundRequest = request;\n",
  'apps/api/src/features/identity/own.ts': "export { value } from './repository.js';\n",
  'apps/api/src/features/identity/repository.ts': leaf,
  'apps/api/src/features/identity/account/controller.ts':
    "import { Elysia } from 'elysia';\nimport type { ActorResolver } from '../../../http/auth.js';\nexport const accountRoute = new Elysia();\nexport type AccountRouteActor = ActorResolver;\n",
  'apps/api/src/features/identity/session/controller.ts':
    "import { Elysia } from 'elysia';\nexport const route = new Elysia();\n",
  'apps/api/src/features/model-providers/public.ts':
    "export { bindRunModel } from './runtime/run-binding.js';\n",
  'apps/api/src/features/model-providers/runtime/bad-release-query.ts':
    "export { listReleaseWaitingRuns } from '../../conversations/history/release-waiting.js';\n",
  'apps/api/src/features/model-providers/runtime/run-binding.ts':
    "export { assertOwnedRun as bindRunModel } from '../../conversations/run/ownership.js';\n",
  'apps/api/src/features/notifications/bad.ts':
    "import type { Row } from '../tasks/read/repository.js';\nexport type ImportedRow = Row;\n",
  'apps/api/src/features/notifications/own.ts': "export { value } from './repository.js';\n",
  'apps/api/src/features/notifications/policy.ts':
    "export { value as contract } from '../../../../../packages/contracts/src/index.js';\n",
  'apps/api/src/features/notifications/public.ts':
    "export { value as taskNotices } from './service.js';\n",
  'apps/api/src/features/notifications/repository.ts': leaf,
  'apps/api/src/features/notifications/service.ts':
    "import { taskNotificationSource } from '../tasks/notification-source.js';\nexport const value = taskNotificationSource;\nexport type Row = number;\n",
  'apps/api/src/features/tasks/bad-http.ts':
    "import type { ActorResolver } from '../../http/auth.js';\nexport type BusinessActor = ActorResolver;\n",
  'apps/api/src/features/tasks/bad.ts':
    "import type { Row } from '../approvals/schema.js';\nexport type ImportedRow = Row;\n",
  'apps/api/src/features/tasks/cancel-repository.ts': leaf,
  'apps/api/src/features/tasks/cancel.ts': leaf,
  'apps/api/src/features/tasks/future-public-service.ts': leaf,
  'apps/api/src/features/tasks/notification-source.ts':
    "export { value as taskNotificationSource } from './read/repository.js';\n",
  'apps/api/src/features/tasks/own.ts': [
    "export { value } from './read/repository.js';",
    "export { value as schema } from './schema.js';",
    "export { value as schemas } from './schemas/index.js';",
    "export { value as nested } from './nested/item-repository/index.js';",
    "export { value as shared } from '../../shared.js';",
  ].join('\n'),
  'apps/api/src/features/tasks/public.ts':
    "export { taskNotices } from '../notifications/public.js';\nexport { value as cancel } from './cancel.js';\nexport { value as upcomingTasks } from './future-public-service.js';\n",
  'apps/api/src/features/tasks/repository-helper.ts': leaf,
  'apps/api/src/features/tasks/schema.ts': leaf,
  'apps/api/src/features/tasks/schemas.ts': leaf,
  'apps/api/src/features/tasks/nested/item-repository.ts': leaf,
  'apps/api/src/features/tasks/nested/item-schema.ts': leaf,
  'apps/api/src/features/tasks/nested/item-schemas.ts': leaf,
  'apps/api/src/features/tasks/nested/public.ts': 'export type NestedTask = { id: string };\n',
  'apps/api/src/features/tasks/nested/item-repository/index.ts': leaf,
  'apps/api/src/features/tasks/nested/item-schema/index.ts': leaf,
  'apps/api/src/features/tasks/nested/item-schemas/index.ts': leaf,
  'apps/api/src/features/tasks/read/repository.ts': leaf,
  'apps/api/src/features/tasks/repository/index.ts': leaf,
  'apps/api/src/features/tasks/scheduler/policy.ts':
    "export { value as contract } from '../../../../../../packages/contracts/src/index.js';\nexport { value as time } from '../../../../../../packages/time-core/src/index.js';\n",
  'apps/api/src/features/tasks/schema/index.ts': leaf,
  'apps/api/src/features/tasks/schemas/index.ts': leaf,
  'apps/api/src/features/tools/bad.ts':
    "import type { Row } from '../tasks/read/repository.js';\nexport type ImportedRow = Row;\n",
  'apps/api/src/features/tools/gateway.ts': leaf,
  'apps/api/src/features/tools/own.ts': "export { value } from './repository.js';\n",
  'apps/api/src/features/tools/public.ts':
    "export { createApproval, presentApproval } from '../approvals/public.js';\nexport { value as toolGateway } from './gateway.js';\n",
  'apps/api/src/features/tools/repository.ts': leaf,
  'apps/api/src/http/auth.ts': 'export interface ActorResolver { actorId: string; }\n',
  'apps/api/src/platform/bad-http.ts':
    "import type { ActorResolver } from '../http/auth.js';\nexport type BusinessActor = ActorResolver;\n",
  'apps/web/bad-client-runtime.ts': "import '../api/src/client-type.js';\n",
  'apps/web/bad-type.ts':
    "import type { Row } from '../api/src/shared.js';\nexport type ApiRow = Row;\n",
  'apps/web/bad.ts': "export { value } from '../api/src/shared.js';\n",
  'apps/web/client-type.ts':
    "import type { App } from '../api/src/client-type.js';\nexport type ApiContract = App;\n",
  'apps/web/client.ts': "export function getTasks() { return fetch('/api/tasks'); }\n",
  'apps/web/tsconfig.json': JSON.stringify({
    compilerOptions: {
      target: 'ES2022',
      module: 'ESNext',
      moduleResolution: 'Bundler',
      baseUrl: '.',
      paths: { '@/*': ['./src/*'] },
    },
    include: ['src/**/*.ts'],
  }),
  'apps/web/src/app/page.ts': 'export type RouteParams = { id: string };\n',
  'apps/web/src/app/unresolved.ts': "export { missing } from '@/shared/http/missing';\n",
  'apps/web/src/features/tasks/model/bad-rootlib.ts': "export { legacy } from '@/lib/business';\n",
  'apps/web/src/features/tasks/model/bad-route.ts':
    "export { route } from '@/features/tasks/route/adapter';\n",
  'apps/web/src/features/tasks/model/bad-shared-ui.ts':
    "export { button } from '@/shared/ui/button';\n",
  'apps/web/src/features/tasks/model/bad-shell-view.ts':
    "export { shell } from '@/shell/view/frame';\n",
  'apps/web/src/features/tasks/model/bad-view.ts':
    "export type { TaskProjection } from '@/features/tasks/view/screen';\n",
  'apps/web/src/features/tasks/model/bad-viewmodel.ts':
    "export { readTask } from '../viewmodel/controller.js';\n",
  'apps/web/src/features/tasks/model/task.ts':
    "import { request } from '@/shared/http/client';\nexport type Task = { label: string };\nexport function loadTask(): Task { return { label: request() }; }\n",
  'apps/web/src/features/tasks/route/adapter.ts': "export const route = 'tasks';\n",
  'apps/web/src/features/tasks/view/bad-app.ts': "export type { RouteParams } from '@/app/page';\n",
  'apps/web/src/features/tasks/view/screen.ts':
    "import type { Task } from '@/features/tasks/model/task';\nimport { readTask } from '@/features/tasks/viewmodel/controller';\nexport type TaskProjection = Pick<Task, 'label'>;\nexport const showTask = readTask;\n",
  'apps/web/src/features/tasks/viewmodel/bad-rootlib-relative.ts':
    "export { legacy } from '../../../lib/business.js';\n",
  'apps/web/src/features/tasks/viewmodel/controller.ts':
    "import { loadTask } from '@/features/tasks/model/task';\nexport const readTask = loadTask;\n",
  'apps/web/src/lib/business.ts': "export const legacy = 'obsolete business module';\n",
  'apps/web/src/shared/bad-deleted-rootlib.ts':
    "export { removed } from '@/lib/deleted-business';\n",
  'apps/web/src/shared/bad-feature.ts':
    "export type { Task } from '@/features/tasks/model/task';\n",
  'apps/web/src/shared/bad-shell.ts': "export { shell } from '@/shell/view/frame';\n",
  'apps/web/src/shared/http/client.ts': "export function request() { return 'frozen task'; }\n",
  'apps/web/src/shared/ui/button.ts': "export const button = 'button';\n",
  'apps/web/src/shell/view/frame.ts': "export const shell = 'workspace';\n",
  'packages/contracts/src/bad-app.ts': "export { value } from '../../../apps/api/src/shared.js';\n",
  'packages/contracts/src/bad-builtin.ts': "export { readFile } from 'node:fs';\n",
  'packages/contracts/src/bad-external.ts': "export { version } from 'typescript';\n",
  'packages/contracts/src/bad-workspace.ts':
    "export { value } from '../../time-core/src/local.js';\n",
  'packages/contracts/src/index.ts': "export { value } from './local.js';\n",
  'packages/contracts/src/local.ts': leaf,
  'packages/contracts/src/zod.ts': "export { z } from 'zod';\n",
  'packages/stream-protocol/src/bad-app.ts':
    "export { value } from '../../../apps/api/src/shared.js';\n",
  'packages/stream-protocol/src/bad-builtin.ts': "export { readFile } from 'node:fs';\n",
  'packages/stream-protocol/src/bad-external.ts': "export { version } from 'typescript';\n",
  'packages/stream-protocol/src/bad-workspace.ts':
    "export { value } from '../../time-core/src/local.js';\n",
  'packages/stream-protocol/src/index.ts': "export { value } from './local.js';\n",
  'packages/stream-protocol/src/local.ts': leaf,
  'packages/stream-protocol/src/zod.ts': "export { z } from 'zod';\n",
  'packages/time-core/src/bad-app.ts': "export { value } from '../../../apps/api/src/shared.js';\n",
  'packages/time-core/src/bad-builtin.ts': "export { readFile } from 'node:fs';\n",
  'packages/time-core/src/bad-external.ts': "export { version } from 'typescript';\n",
  'packages/time-core/src/bad-workspace.ts':
    "export { value } from '../../contracts/src/local.js';\n",
  'packages/time-core/src/index.ts': "export { value } from './local.js';\n",
  'packages/time-core/src/local.ts': leaf,
  // 12 storage file/directory/suffix and nested type-import shapes under identity/shapes/
  ...[
    '../../tasks/read/repository.js',
    '../../tasks/schema.js',
    '../../tasks/schemas.js',
    '../../tasks/repository/index.js',
    '../../tasks/schema/index.js',
    '../../tasks/schemas/index.js',
    '../../tasks/nested/item-repository.js',
    '../../tasks/nested/item-schema.js',
    '../../tasks/nested/item-schemas.js',
    '../../tasks/nested/item-repository/index.js',
    '../../tasks/nested/item-schema/index.js',
    '../../tasks/nested/item-schemas/index.js',
  ].reduce<Record<string, string>>((acc, specifier, index) => {
    acc[`apps/api/src/features/identity/shapes/bad-${index}.ts`] =
      `import type { Row } from '${specifier}';\nexport type ImportedRow = Row;\n`;
    return acc;
  }, {}),
};

const policyNegativeFixtures: Record<string, string> = {
  'notifications-bad-app': "export { value } from '../../shared.js';\n",
  'notifications-bad-builtin': "export { readFile } from 'node:fs';\n",
  'notifications-bad-external': "export { version } from 'typescript';\n",
  'notifications-bad-workspace':
    "export { value } from '../../../../../packages/time-core/src/local.js';\n",
  'tasks-scheduler-bad-app': "export { value } from '../../../shared.js';\n",
  'tasks-scheduler-bad-builtin': "export { readFile } from 'node:fs';\n",
  'tasks-scheduler-bad-external': "export { version } from 'typescript';\n",
  'tasks-scheduler-bad-workspace':
    "export { value } from '../../../../../../packages/stream-protocol/src/local.js';\n",
};

function writeBoundaryFixtures(dir: string) {
  for (const [relativePath, content] of Object.entries(boundaryFixtures)) {
    const file = join(dir, relativePath);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content);
  }
}

let target: string;
// Queue time counts towards Bun's per-test timeout; only this isolated file is concurrent.
setDefaultTimeout(30_000);
const cruises = [Promise.resolve(), Promise.resolve()];
let nextCruise = 0;
let closing = false;

beforeAll(() => {
  target = mkdtempSync(join(tmpdir(), 'along-boundaries-'));
  writeBoundaryFixtures(target);
  mkdirSync(join(target, 'node_modules'));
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
        // TypeScript 7.1's typescript/sync reads Node's POSIX pipe handle fds; invoke depcruise via Node.
        execFile(
          'node',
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
    /→ (?:[^\s]+\.ts|fs|[^\s]*node_modules\/(?:typescript|elysia)\/[^\s]+\.[cm]?js)(?:\s|$)/,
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
        (module: { source: string }) => module.source === 'apps/api/src/client-type.ts',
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
      // Mount each generated negative fixture at the exact production policy path in an
      // isolated temp copy so concurrent tests never mutate the shared green fixture.
      const isolated = mkdtempSync(join(tmpdir(), `along-policy-${name}-${kind}-`));
      try {
        writeBoundaryFixtures(isolated);
        symlinkSync(join(target, 'node_modules'), join(isolated, 'node_modules'), 'junction');
        const badSource = policyNegativeFixtures[`${name}-bad-${kind}`];
        if (!badSource) throw new Error(`Missing policy negative fixture: ${name}-bad-${kind}`);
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
      writeBoundaryFixtures(isolated);
      mkdirSync(join(isolated, 'node_modules', '@along'), { recursive: true });
      for (const pkg of ['contracts', 'time-core', 'stream-protocol'] as const) {
        writeFileSync(
          join(isolated, 'packages', pkg, 'package.json'),
          JSON.stringify({
            name: `@along/${pkg}`,
            type: 'module',
            main: './src/index.ts',
            types: './src/index.ts',
            exports: {
              '.': {
                types: './src/index.ts',
                bun: './src/index.ts',
                default: './src/index.ts',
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

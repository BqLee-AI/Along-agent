#!/usr/bin/env bun
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const unit = [
  'test',
  '--parallel=4',
  '--path-ignore-patterns',
  '**/test/{integration,contracts}/**',
  '--path-ignore-patterns',
  '**/browser-test/**',
];
const workspace = (name, script) => ['run', '--bun', '--filter', `@along/${name}`, script];
const lint = (path) => ['x', '--no-install', 'oxlint', path];
// Keep outgoing boundary edges visible, but never traverse another lane's consumers.
// --include-only would hide illegal Web → API imports instead of validating them.
const boundaries = (paths, owned) => [
  'node_modules/dependency-cruiser/bin/dependency-cruiser.mjs',
  '--config',
  '.dependency-cruiser.cjs',
  '--do-not-follow',
  `node_modules|^(?!${owned})`,
  ...paths,
];

const lanes = {
  common: [
    ['scripts/check-frozen-names.mjs'],
    ['scripts/scan-copy-claims.mjs'],
    ['x', '--bun', '--no-install', 'openspec', 'validate', '--all', '--strict'],
    ['run', 'format:check'],
  ],
  web: [
    ['run', 'build:api'],
    lint('apps/web'),
    lint('apps/extension'),
    workspace('web', 'typecheck'),
    workspace('extension', 'typecheck'),
    [...unit, './apps/web'],
    [...unit, './apps/extension'],
    boundaries(['apps/web'], 'apps/web/'),
    workspace('web', 'build'),
    workspace('extension', 'build'),
  ],
  api: [
    ['run', 'build:api'],
    lint('apps/api'),
    workspace('api', 'typecheck'),
    [...unit, './apps/api'],
    boundaries(['apps/api', 'packages'], '(?:apps/api/|packages/)'),
  ],
  packages: [
    ['run', 'build:packages'],
    lint('packages'),
    ['run', '--bun', '--sequential', '--filter', './packages/*', 'typecheck'],
    [...unit, './packages'],
    boundaries(['packages'], 'packages/'),
  ],
  tooling: [
    ['run', 'build:packages'],
    lint('scripts'),
    [...unit, './scripts/test'],
    ['scripts/check-gate-manifest.mjs'],
    ['scripts/check-gates-executable.mjs'],
  ],
};

const [lane, ...extra] = process.argv.slice(2);
if (extra.length || !Object.hasOwn(lanes, lane)) {
  console.error(`Usage: bun scripts/ci/checks.mjs <${Object.keys(lanes).join('|')}>`);
  process.exit(1);
}

const env = { ...process.env, OPENSPEC_TELEMETRY: '0' };
// Tooling's database helpers must skip even on a developer host with a database URL.
if (lane === 'tooling') delete env.DATABASE_URL;
for (const args of lanes[lane]) {
  if (
    env.CI_CHECK_INPUTS_BUILT === '1' &&
    args[0] === 'run' &&
    ['build:api', 'build:packages'].includes(args[1])
  )
    continue;
  console.log(`\n[checks:${lane}] bun ${args.join(' ')}`);
  const result = spawnSync(process.execPath, ['--no-env-file', ...args], {
    cwd: root,
    env,
    stdio: 'inherit',
  });
  if (result.error) console.error(result.error.message);
  if (result.status !== 0) process.exit(result.status ?? 1);
}

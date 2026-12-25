#!/usr/bin/env bun
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const unit = [
  'test',
  '--parallel=4',
  '--path-ignore-patterns',
  '**/test/{integration,contracts}/**',
  '--path-ignore-patterns',
  '**/browser-test/**',
  '--path-ignore-patterns',
  '**/e2e/**',
];
const workspace = (name, script) => ['run', '--bun', '--filter', `@along/${name}`, script];
const lint = (path) => ['x', '--no-install', 'oxlint', path];
// Keep outgoing boundary edges visible, but never traverse another lane's consumers.
// --include-only would hide illegal Web -> API imports instead of validating them.
const boundaries = (paths, owned) => [
  'node_modules/dependency-cruiser/bin/dependency-cruiser.mjs',
  '--config',
  '.dependency-cruiser.cjs',
  '--do-not-follow',
  `node_modules|^(?!${owned})`,
  ...paths,
];

const step = (kind, args) => ({ kind, args });

export const lanes = {
  common: [
    step('common', ['scripts/check-frozen-names.mjs']),
    step('common', ['scripts/scan-copy-claims.mjs']),
    step('common', ['scripts/check-docs-links.mjs']),
    step('common', ['x', '--bun', '--no-install', 'openspec', 'validate', '--all', '--strict']),
    step('common', ['run', 'format:check']),
  ],
  web: [
    step('lint', lint('apps/web')),
    step('typecheck', workspace('web', 'typecheck')),
    step('unit', [...unit, './apps/web']),
    step('boundaries', boundaries(['apps/web'], 'apps/web/')),
    step('app-build', workspace('web', 'build')),
  ],
  api: [
    step('lint', lint('apps/api')),
    step('typecheck', workspace('api', 'typecheck')),
    step('unit', [...unit, './apps/api']),
    step('boundaries', boundaries(['apps/api', 'packages'], '(?:apps/api/|packages/)')),
  ],
  packages: [
    step('lint', lint('packages')),
    step('typecheck', ['run', '--bun', '--parallel', '--filter', './packages/*', 'typecheck']),
    step('unit', [...unit, './packages']),
    step('boundaries', boundaries(['packages'], 'packages/')),
  ],
  tooling: [step('lint', lint('scripts')), step('unit', [...unit, './scripts/test'])],
};

/** Computes the exact commands a checks lane will execute. */
export function planLaneSteps(lane) {
  if (!Object.hasOwn(lanes, lane)) {
    throw new Error(`Unknown checks lane: ${lane}`);
  }
  return [...lanes[lane]];
}

function main() {
  const [lane, ...extra] = process.argv.slice(2);
  if (extra.length || !Object.hasOwn(lanes, lane)) {
    console.error(`Usage: bun scripts/ci/checks.mjs <${Object.keys(lanes).join('|')}>`);
    process.exit(1);
  }

  const env = { ...process.env, OPENSPEC_TELEMETRY: '0' };
  // Tooling's database helpers must skip even on a developer host with a database URL.
  if (lane === 'tooling') delete env.DATABASE_URL;
  const planned = planLaneSteps(lane);
  if (!planned.length) {
    console.error(`[checks:${lane}] Refusing empty lane execution.`);
    process.exit(1);
  }
  for (const { kind, args } of planned) {
    // TypeScript 7.1's typescript/sync IPC reads Node's POSIX stdout._handle.fd; running
    // dependency-cruiser under Bun on Linux fails transpiler init and orphans the child tsc process.
    const runner = kind === 'boundaries' ? 'node' : process.execPath;
    const runnerArgs = kind === 'boundaries' ? args : ['--no-env-file', ...args];
    console.log(`\n[checks:${lane}] ${kind === 'boundaries' ? 'node' : 'bun'} ${args.join(' ')}`);
    const result = spawnSync(runner, runnerArgs, {
      cwd: root,
      env,
      stdio: 'inherit',
    });
    if (result.error) console.error(result.error.message);
    if (result.status !== 0) process.exit(result.status ?? 1);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}

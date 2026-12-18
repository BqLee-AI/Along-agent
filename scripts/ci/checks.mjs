#!/usr/bin/env bun
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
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
    step('build', ['run', 'build:api']),
    step('lint', lint('apps/web')),
    step('lint', lint('apps/extension')),
    step('typecheck', workspace('web', 'typecheck')),
    step('typecheck', workspace('extension', 'typecheck')),
    step('unit', [...unit, './apps/web']),
    step('unit', [...unit, './apps/extension']),
    step('boundaries', boundaries(['apps/web'], 'apps/web/')),
    step('app-build', workspace('web', 'build')),
    step('app-build', workspace('extension', 'build')),
  ],
  api: [
    step('build', ['run', 'build:api']),
    step('lint', lint('apps/api')),
    step('typecheck', workspace('api', 'typecheck')),
    step('unit', [...unit, './apps/api']),
    step('boundaries', boundaries(['apps/api', 'packages'], '(?:apps/api/|packages/)')),
  ],
  packages: [
    step('build', ['run', 'build:packages']),
    step('lint', lint('packages')),
    step('typecheck', ['run', '--bun', '--sequential', '--filter', './packages/*', 'typecheck']),
    step('unit', [...unit, './packages']),
    step('boundaries', boundaries(['packages'], 'packages/')),
  ],
  tooling: [
    step('build', ['run', 'build:packages']),
    step('lint', lint('scripts')),
    step('unit', [...unit, './scripts/test']),
    step('governance', ['scripts/check-gate-manifest.mjs']),
    step('governance', ['scripts/check-gates-executable.mjs']),
  ],
};

// Sub-checks already executed in full by `bun run verify -- --skip typecheck`
// inside the same `checks` job. Governance scripts remain enabled in `tooling`
// so `Check tooling` always performs real verification and never becomes a no-op.
const SOURCE_FIRST_COVERED_KINDS = new Set(['lint', 'unit', 'boundaries']);

/**
 * Verifies a same-job, same-run, same-attempt receipt written by
 * `Verify source-first unit and gates without dist`.
 * Fails closed whenever the path, any required CI identity env var
 * (`GITHUB_SHA`, `GITHUB_JOB`, `GITHUB_RUN_ID`, `GITHUB_RUN_ATTEMPT`),
 * or any matching receipt field is absent, malformed, or mismatched.
 */
export function isSourceFirstReceiptValid(env = process.env) {
  const receiptPath = env.CI_SOURCE_FIRST_RECEIPT;
  const sha = env.GITHUB_SHA;
  const job = env.GITHUB_JOB;
  const runId = env.GITHUB_RUN_ID;
  const runAttempt = env.GITHUB_RUN_ATTEMPT;
  if (!receiptPath || !sha || !job || !runId || !runAttempt) return false;
  try {
    const parsed = JSON.parse(readFileSync(receiptPath, 'utf8'));
    if (!parsed || parsed.verified !== true) return false;
    return (
      parsed.sha === sha &&
      parsed.job === job &&
      parsed.runId === runId &&
      parsed.runAttempt === runAttempt
    );
  } catch {
    return false;
  }
}

/**
 * Computes the exact commands a checks lane will execute for the given environment.
 * When a valid same-job source-first receipt exists, skips only sub-checks that were
 * already proven by `verify -- --skip typecheck`; otherwise runs the full lane.
 */
export function planLaneSteps(lane, env = process.env) {
  if (!Object.hasOwn(lanes, lane)) {
    throw new Error(`Unknown checks lane: ${lane}`);
  }
  const sourceFirstVerified = lane !== 'common' && isSourceFirstReceiptValid(env);
  const inputsBuilt = env.CI_CHECK_INPUTS_BUILT === '1';
  return lanes[lane].filter(({ kind, args }) => {
    if (
      inputsBuilt &&
      kind === 'build' &&
      args[0] === 'run' &&
      ['build:api', 'build:packages'].includes(args[1])
    ) {
      return false;
    }
    if (sourceFirstVerified && SOURCE_FIRST_COVERED_KINDS.has(kind)) {
      return false;
    }
    return true;
  });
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
  const sourceFirstVerified = lane !== 'common' && isSourceFirstReceiptValid(env);
  if (sourceFirstVerified) {
    console.log(
      `[checks:${lane}] Same-job source-first receipt verified (${env.CI_SOURCE_FIRST_RECEIPT}); skipping duplicate lint/unit/boundaries.`,
    );
  }
  const planned = planLaneSteps(lane, env);
  if (!planned.length) {
    console.error(`[checks:${lane}] Refusing empty lane execution.`);
    process.exit(1);
  }
  for (const { args } of planned) {
    console.log(`\n[checks:${lane}] bun ${args.join(' ')}`);
    const result = spawnSync(process.execPath, ['--no-env-file', ...args], {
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

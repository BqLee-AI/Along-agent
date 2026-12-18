import { afterEach, describe, expect, it } from 'bun:test';
import { spawnSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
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
const scripts = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).scripts as Record<
  string,
  string
>;
const typescript = createRequire(import.meta.url).resolve('typescript/bin/tsc');
const targets: string[] = [];
const consumers = [
  {
    path: 'apps/consumer.test.ts',
    name: 'apps',
    value: 21,
  },
  {
    path: 'packages/prepared/test/consumer.test.ts',
    name: 'packages',
    value: 22,
  },
  {
    path: 'scripts/test/consumer.test.ts',
    name: 'scripts',
    value: 23,
  },
];
const otherSteps = [
  'lint',
  'depcruise',
  'gate-manifest',
  'gates-executable',
  'frozen-names',
  'copy-claims',
  'docs-links',
  'openspec',
  'format:check',
];

afterEach(() => {
  for (const target of targets.splice(0)) {
    rmSync(target, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  }
});

function fixture({ buildFails = false, typecheckFails = false } = {}) {
  const target = mkdtempSync(join(tmpdir(), 'along-verify-'));
  targets.push(target);
  function put(path: string, content: string) {
    const file = join(target, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content);
  }
  put(
    'package.json',
    JSON.stringify({
      private: true,
      type: 'module',
      workspaces: ['packages/*', 'apps/*'],
      scripts: {
        'build:packages': scripts['build:packages'],
        'build:api': scripts['build:api'],
        typecheck: scripts.typecheck,
        'test:unit': scripts['test:unit'],
      },
    }),
  );
  mkdirSync(join(target, 'scripts'), { recursive: true });
  for (const file of ['verify.mjs', 'test-unit.mjs']) {
    cpSync(join(root, 'scripts', file), join(target, 'scripts', file));
  }
  put(
    'apps/api/package.json',
    JSON.stringify({
      name: '@along/api',
      private: true,
      type: 'module',
      scripts: {
        build: `bun "${typescript}" --declaration --emitDeclarationOnly --outDir dist src/index.ts`,
      },
    }),
  );
  put('apps/api/src/index.ts', 'export interface App { value: number }\n');
  put(
    'packages/prepared/package.json',
    JSON.stringify({
      name: '@verify-fixture/prepared',
      private: true,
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
      scripts: {
        build: 'bun measure-build.mjs && bun build src/index.ts --outdir dist --target bun',
        typecheck: `bun "${typescript}" --noEmit --strict --target es2022 --module esnext --moduleResolution bundler src/check.ts`,
      },
    }),
  );
  // Mirror Bun workspace linking so all three discovery roots resolve the real package export map.
  mkdirSync(join(target, 'node_modules', '@verify-fixture'), { recursive: true });
  symlinkSync(
    join(target, 'packages', 'prepared'),
    join(target, 'node_modules', '@verify-fixture', 'prepared'),
    'junction',
  );
  // Count real build attempts, not a substitute for building or consuming the resulting module.
  put(
    'packages/prepared/measure-build.mjs',
    `import { existsSync, readFileSync, writeFileSync } from 'node:fs';
const file = new URL('./build-attempts.json', import.meta.url);
const count = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : 0;
writeFileSync(file, JSON.stringify(count + 1));
`,
  );
  put(
    'packages/prepared/src/index.ts',
    buildFails
      ? 'export const double = (value: number) => ;'
      : 'export const double = (value: number): number => value * 2;',
  );
  put(
    'packages/prepared/src/check.ts',
    `import { double } from './index';
import type { App } from '../../../apps/api/dist/index.js';
const result: ${typecheckFails ? 'string' : 'number'} = double(21);
const response: App = { value: result };
export { result, response };
`,
  );
  for (const consumer of consumers) {
    put(
      consumer.path,
      `import { expect, test } from 'bun:test';
import { writeFileSync } from 'node:fs';
import { double } from '@verify-fixture/prepared';
test('consumes the workspace package from ${consumer.name}', () => {
  const result = double(${consumer.value});
  expect(result).toBe(${consumer.value * 2});
  writeFileSync('consumed-${consumer.name}.json', JSON.stringify(result));
});
`,
    );
  }
  put(
    'apps/test/integration/excluded.test.ts',
    "throw new Error('The integration suite is not part of unit execution');",
  );
  return target;
}

function run(target: string, args: string[]) {
  const result = spawnSync(process.execPath, args, {
    cwd: target,
    encoding: 'utf8',
    timeout: 20_000,
    env: { ...process.env, NO_COLOR: '1' },
  });
  if (result.error) throw result.error;
  return { code: result.status, output: `${result.stdout}${result.stderr}` };
}

function verify(target: string, skipTypecheck = false) {
  return run(target, [
    'scripts/verify.mjs',
    '--skip',
    ...otherSteps,
    ...(skipTypecheck ? ['typecheck'] : []),
  ]);
}

function attempts(target: string) {
  const file = join(target, 'packages/prepared/build-attempts.json');
  return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : 0;
}

function expectConsumed(target: string) {
  for (const consumer of consumers) {
    expect(JSON.parse(readFileSync(join(target, `consumed-${consumer.name}.json`), 'utf8'))).toBe(
      consumer.value * 2,
    );
  }
}

function expectNotConsumed(target: string) {
  for (const consumer of consumers) {
    expect(existsSync(join(target, `consumed-${consumer.name}.json`))).toBe(false);
  }
}

describe('source-first unit consumers and artifact-producing verify gates', () => {
  it('fails verify on a broken documentation link before running unit consumers', () => {
    const target = fixture();
    cpSync(
      join(root, 'scripts/check-docs-links.mjs'),
      join(target, 'scripts/check-docs-links.mjs'),
    );
    writeFileSync(join(target, 'README.md'), '[guide](docs/missing.md)');
    const result = run(target, [
      'scripts/verify.mjs',
      '--skip',
      'typecheck',
      ...otherSteps.filter((step) => step !== 'docs-links'),
    ]);
    expect(result.code).toBe(1);
    expect(result.output).toContain('docs/missing.md');
    expectNotConsumed(target);
  });

  it('runs standalone unit across all three discovery roots without building workspace dist', () => {
    const target = fixture();
    expect(existsSync(join(target, 'packages/prepared/dist'))).toBe(false);
    const result = run(target, ['run', 'test:unit']);
    expect(result.code, result.output).toBe(0);
    expect(attempts(target)).toBe(0);
    expect(existsSync(join(target, 'packages/prepared/dist'))).toBe(false);
    expectConsumed(target);
  }, 30_000);

  it('runs verify with --skip typecheck without building workspace dist', () => {
    const target = fixture();
    expect(existsSync(join(target, 'packages/prepared/dist'))).toBe(false);
    const result = verify(target, true);
    expect(result.code, result.output).toBe(0);
    expect(attempts(target)).toBe(0);
    expect(existsSync(join(target, 'packages/prepared/dist'))).toBe(false);
    expectConsumed(target);
  }, 30_000);

  it('performs real package and API builds during full verify before unit runs', () => {
    const target = fixture();
    const result = verify(target);
    expect(result.code, result.output).toBe(0);
    expect(attempts(target)).toBe(1);
    expect(existsSync(join(target, 'packages/prepared/dist/index.js'))).toBe(true);
    expect(existsSync(join(target, 'apps/api/dist/index.d.ts'))).toBe(true);
    expectConsumed(target);
  }, 30_000);

  it('rebuilds stale dist artifacts on subsequent artifact-consuming verify runs', () => {
    const target = fixture();
    const first = verify(target);
    expect(first.code, first.output).toBe(0);
    expectConsumed(target);
    // Corrupt dist to prove artifact-consuming typecheck never trusts stale dist files.
    writeFileSync(
      join(target, 'packages/prepared/dist/index.js'),
      'export const double = () => -1;',
    );
    for (const consumer of consumers) {
      rmSync(join(target, `consumed-${consumer.name}.json`));
    }
    const second = verify(target);
    expect(second.code, second.output).toBe(0);
    expect(attempts(target)).toBe(2);
    expect(readFileSync(join(target, 'packages/prepared/dist/index.js'), 'utf8')).not.toContain(
      '() => -1',
    );
    expectConsumed(target);
  }, 30_000);

  it('stops verify before unit consumers when real package build fails', () => {
    const target = fixture({ buildFails: true });
    const result = verify(target);
    expect(result.code, result.output).not.toBe(0);
    expect(attempts(target)).toBe(1);
    expectNotConsumed(target);
    expect(existsSync(join(target, 'packages/prepared/dist/index.js'))).toBe(false);
  }, 30_000);

  it('stops before unit consumers when typecheck fails after a successful package build', () => {
    const target = fixture({ typecheckFails: true });
    const result = verify(target);
    expect(result.code, result.output).not.toBe(0);
    expect(attempts(target)).toBe(1);
    expect(existsSync(join(target, 'packages/prepared/dist/index.js'))).toBe(true);
    expectNotConsumed(target);
  }, 30_000);

  it('stops source-first verify immediately on lint failure without producing dist or running unit', () => {
    const target = fixture();
    const pkgPath = join(target, 'package.json');
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
    pkg.scripts.lint = 'node -e "process.exit(1)"';
    writeFileSync(pkgPath, JSON.stringify(pkg, null, 2));
    const result = run(target, [
      'scripts/verify.mjs',
      '--skip',
      'typecheck',
      'depcruise',
      'gate-manifest',
      'gates-executable',
      'frozen-names',
      'copy-claims',
      'docs-links',
      'openspec',
      'format:check',
    ]);
    expect(result.code, result.output).not.toBe(0);
    expect(attempts(target)).toBe(0);
    expect(existsSync(join(target, 'packages/prepared/dist'))).toBe(false);
    expectNotConsumed(target);
  }, 30_000);
});

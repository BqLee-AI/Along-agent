import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
let target: string;

const directClock = 'export const built = new Date();\nexport const clock = Date.now();\n';
const directFetch =
  "export function directRequests() {\n  fetch('/tasks');\n  window.fetch('/tasks');\n  globalThis.fetch('/tasks');\n}\n";
const directFetchJsx =
  "export function directRequests() {\n  fetch('/tasks');\n  window.fetch('/tasks');\n  globalThis.fetch('/tasks');\n  return <div />;\n}\n";

// Declarative lint fixtures materialized into an isolated temp directory per run.
const lintFixtures: Record<string, string> = {
  'red/apps/web/bad.js': directClock,
  'red/apps/web/bad.jsx': directClock,
  'red/apps/web/bad.ts': directClock,
  'red/apps/web/bad.tsx': directClock,
  'red/apps/web/nested/edges.ts': [
    'export function shadow(Date: { new (...args: unknown[]): unknown; now(): number }) {',
    "  const now = 'now';",
    '  new Date();',
    "  new Date('2026-10-20');",
    '  new Date;',
    '  new (Date)();',
    '  Date.now();',
    '  (Date.now)();',
    '  Date[now]();',
    '  Date?.now();',
    '  Date.now?.();',
    '}',
    '',
  ].join('\n'),
  'architecture-red/apps/web/src/features/tasks/view/bad.js': directFetch,
  'architecture-red/apps/web/src/features/tasks/view/bad.jsx': directFetchJsx,
  'architecture-red/apps/web/src/features/tasks/view/bad.ts': directFetch,
  'architecture-red/apps/web/src/features/tasks/view/bad.tsx': directFetchJsx,
  'architecture-red/apps/web/src/features/tasks/view/nested/edges.ts': [
    'export function edgeRequests() {',
    "  fetch?.('/tasks');",
    "  window?.fetch('/tasks');",
    "  window.fetch?.('/tasks');",
    "  globalThis['fetch']('/tasks');",
    "  window['fetch']('/tasks');",
    "  (fetch)('/tasks');",
    "  (globalThis.fetch)('/tasks');",
    '}',
    '',
  ].join('\n'),
  'green/apps/api/allowed.ts': directClock,
  'green/apps/web/allowed.cjs': 'module.exports = { built: new Date(), clock: Date.now() };\n',
  'green/apps/web/allowed.cts': directClock,
  'green/apps/web/allowed.mjs': directClock,
  'green/apps/web/allowed.mts': directClock,
  'green/apps/web/allowed.ts': [
    "'use client';",
    'const alias = Date.now;',
    'export const clock = alias();',
    "export const computed = Date['now']();",
    'export const property = new globalThis.Date();',
    "export const parsed = Date.parse('2026-10-20');",
    'export const asserted = new (Date as typeof Date)();',
    '',
  ].join('\n'),
  'green/apps/web/src/features/tasks/model/allowed.ts':
    "export function loadTasks() {\n  return fetch('/tasks');\n}\n",
  'green/apps/web/src/features/tasks/view/allowed.ts':
    'export function localAdapter(service: { fetch(): string }) {\n  return service.fetch();\n}\n',
  'green/apps/web/src/features/tasks/viewmodel/allowed.ts':
    "export function refreshTasks() {\n  return window.fetch('/tasks');\n}\n",
  'green/apps/web/src/shared/http/allowed.ts':
    "export function request() {\n  return globalThis.fetch('/tasks');\n}\n",
  'green/apps/webish/allowed.ts': directClock,
  'green/packages/time-core/allowed.ts': directClock,
  'policy/apps/api/bad.ts': [
    'const _unused = 1;',
    'const onlyTypeValue = 1;',
    'export type OnlyType = typeof onlyTypeValue;',
    'export type Unsafe = any;',
    'export function tail(used: number, _unused: number) {',
    '  return used;',
    '}',
    'true;',
    '',
  ].join('\n'),
};

beforeAll(() => {
  target = mkdtempSync(join(tmpdir(), 'along-lint-'));
  for (const [relPath, content] of Object.entries(lintFixtures)) {
    const dest = join(target, relPath);
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, content);
  }
  for (const group of ['red', 'green', 'policy', 'architecture-red']) {
    const cwd = join(target, group);
    cpSync(join(root, '.oxlintrc.json'), join(cwd, '.oxlintrc.json'));
    mkdirSync(join(cwd, 'scripts'), { recursive: true });
    cpSync(join(root, 'scripts/lint-rules.mjs'), join(cwd, 'scripts/lint-rules.mjs'));
  }
  for (const ignored of ['dist', 'node_modules', 'coverage', '.next']) {
    const dir = join(target, 'green/apps/web', ignored);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'ignored.ts'), directClock);
  }
});

afterAll(() => {
  if (target) rmSync(target, { recursive: true, force: true });
});

function lint(group: string) {
  const result = spawnSync(
    process.execPath,
    [join(root, 'node_modules/oxlint/bin/oxlint'), '--format', 'json', '.'],
    { cwd: join(target, group), encoding: 'utf8' },
  );
  if (result.error) throw result.error;
  const report = JSON.parse(result.stdout) as {
    diagnostics: { code: string; severity: string; filename: string }[];
  };
  return { code: result.status, errors: report.diagnostics.filter((d) => d.severity === 'error') };
}

describe('lint policy with the real Oxlint CLI', () => {
  it('rejects both frozen clock selectors in TS, TSX, JS, JSX and nested/shadow/optional forms', () => {
    const result = lint('red');
    expect(result.code).toBe(1);
    expect(result.errors).toHaveLength(17);
    expect(result.errors.every((d) => d.code.includes('no-web-time'))).toBe(true);
    expect([...new Set(result.errors.map((d) => d.filename))].sort()).toEqual([
      'apps/web/bad.js',
      'apps/web/bad.jsx',
      'apps/web/bad.ts',
      'apps/web/bad.tsx',
      'apps/web/nested/edges.ts',
    ]);
  });

  it('keeps directive prologues, exact selector exceptions and non-display directories legal', () => {
    const result = lint('green');
    expect(result.code).toBe(0);
    expect(result.errors).toEqual([]);
  });

  it('rejects direct and global fetch calls only inside feature views, including nested files', () => {
    const result = lint('architecture-red');
    expect(result.code).toBe(1);
    expect(result.errors).toHaveLength(19);
    expect(result.errors.every((d) => d.code.includes('no-feature-view-fetch'))).toBe(true);
    expect([...new Set(result.errors.map((d) => d.filename))].sort()).toEqual([
      'apps/web/src/features/tasks/view/bad.js',
      'apps/web/src/features/tasks/view/bad.jsx',
      'apps/web/src/features/tasks/view/bad.ts',
      'apps/web/src/features/tasks/view/bad.tsx',
      'apps/web/src/features/tasks/view/nested/edges.ts',
    ]);
  });

  it('still rejects explicit any, unused underscore/type-only values and unused expressions', () => {
    const result = lint('policy');
    expect(result.code).toBe(1);
    expect(result.errors.filter((d) => d.code.includes('no-unused-vars'))).toHaveLength(3);
    expect(result.errors.some((d) => d.code.includes('no-explicit-any'))).toBe(true);
    expect(result.errors.some((d) => d.code.includes('no-unused-expressions'))).toBe(true);
  });
});

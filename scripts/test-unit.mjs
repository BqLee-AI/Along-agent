#!/usr/bin/env bun
// 共享包直接从 src/index.ts 导出源码，单测不前置任何构建步骤。
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// Pass globs to Bun verbatim on every platform. Dedicated runners own the
// private sockets, database, production consumers and browser journeys.
export const unitArgs = [
  'test',
  '--parallel=4',
  '--path-ignore-patterns',
  '**/test/{integration,contracts}/**',
  '--path-ignore-patterns',
  '**/browser-test/**',
  '--path-ignore-patterns',
  '**/e2e/**',
  '--path-ignore-patterns',
  '**/browser-runner/test/**',
  '--path-ignore-patterns',
  '**/code-runner/test/**',
];

export function runUnit(roots = ['./apps', './packages', './scripts/test']) {
  return spawnSync('bun', [...unitArgs, ...roots], { stdio: 'inherit' });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const roots = process.argv.slice(2);
  process.exit(runUnit(roots.length ? roots : undefined).status ?? 1);
}

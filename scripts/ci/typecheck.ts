#!/usr/bin/env bun
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const tscBin = resolve(root, 'node_modules/typescript/bin/tsc');
const nextBin = resolve(root, 'apps/web/node_modules/next/dist/bin/next');

const PROJECTS = [
  'packages/contracts/tsconfig.json',
  'packages/time-core/tsconfig.json',
  'packages/stream-protocol/tsconfig.json',
  'packages/office-materials/tsconfig.json',
  'apps/api/tsconfig.json',
  'apps/web/tsconfig.json',
  'apps/desktop/tsconfig.json',
] as const;

type CheckResult = {
  label: string;
  code: number;
  ms: number;
  output: string;
};

async function runCommand(label: string, cmd: string[], cwd: string): Promise<CheckResult> {
  const started = performance.now();
  const proc = Bun.spawn(cmd, {
    cwd,
    env: process.env,
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return {
    label,
    code,
    ms: Math.round(performance.now() - started),
    output: `${stdout}${stderr}`.trim(),
  };
}

async function main() {
  const started = performance.now();

  // Generate Next.js route/layout types before running `tsc --noEmit` on apps/web.
  const typegen = await runCommand(
    'apps/web next typegen',
    [process.execPath, '--no-env-file', nextBin, 'typegen'],
    resolve(root, 'apps/web'),
  );
  if (typegen.code !== 0) {
    console.error(`[typecheck] FAILED ${typegen.label} (${typegen.ms}ms)`);
    if (typegen.output) console.error(typegen.output);
    process.exit(typegen.code);
  }
  console.log(`[typecheck] ok ${typegen.label} (${typegen.ms}ms)`);

  const results = await Promise.all(
    PROJECTS.map((project) =>
      runCommand(
        project,
        [process.execPath, '--no-env-file', tscBin, '--noEmit', '-p', resolve(root, project)],
        root,
      ),
    ),
  );

  let failed = false;
  for (const result of results) {
    if (result.code === 0) {
      console.log(`[typecheck] ok ${result.label} (${result.ms}ms)`);
    } else {
      failed = true;
      console.error(`[typecheck] FAILED ${result.label} (exit ${result.code}, ${result.ms}ms)`);
      if (result.output) console.error(result.output);
    }
  }

  const totalMs = Math.round(performance.now() - started);
  if (failed) {
    console.error(`[typecheck] failed in ${totalMs}ms`);
    process.exit(1);
  }
  console.log(`[typecheck] passed ${results.length} projects in ${totalMs}ms`);
}

await main();

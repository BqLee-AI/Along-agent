#!/usr/bin/env bun
import { existsSync, readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';

const root = new URL('../', import.meta.url).pathname.replace(/^\/([A-Za-z]:\/)/, '$1');
const builderConfigPath = join(root, 'electron-builder.yml');
const trayIconPath = join(root, 'assets', 'tray-icon.png');
const mainBundlePath = join(root, 'dist', 'electron', 'main.js');
const win32HelperPath = join(root, 'dist', 'win32-helper.exe');
const checkOnly = process.argv.includes('--check');

function assertConfigInvariants() {
  if (!existsSync(builderConfigPath)) {
    throw new Error(`Missing electron-builder.yml at ${builderConfigPath}`);
  }
  const yaml = readFileSync(builderConfigPath, 'utf8');
  if (!/requestedExecutionLevel:\s*asInvoker\b/u.test(yaml)) {
    throw new Error('electron-builder.yml MUST enforce requestedExecutionLevel: asInvoker');
  }
  if (/requireAdministrator/u.test(yaml)) {
    throw new Error('electron-builder.yml MUST NOT request administrator elevation');
  }
  if (!/npmRebuild:\s*false\b/u.test(yaml)) {
    throw new Error(
      'electron-builder.yml MUST disable node-gyp native rebuild (npmRebuild: false)',
    );
  }
  if (!/target:\s*nsis\b/u.test(yaml) || !/target:\s*portable\b/u.test(yaml)) {
    throw new Error(
      'electron-builder.yml MUST declare both nsis installer and portable .exe targets',
    );
  }
  if (!yaml.includes('dist/win32-helper.exe') || !yaml.includes('assets/tray-icon.png')) {
    throw new Error(
      'electron-builder.yml MUST bundle dist/win32-helper.exe and assets/tray-icon.png',
    );
  }
  if (!existsSync(trayIconPath)) {
    throw new Error(`Missing tray icon asset at ${trayIconPath}`);
  }
}

function run(cmd, args) {
  const res = spawnSync(cmd, args, {
    cwd: root,
    stdio: 'inherit',
    shell: process.platform === 'win32',
  });
  if (res.status !== 0) process.exit(res.status ?? 1);
}

assertConfigInvariants();
if (checkOnly) {
  console.log(
    'Validated @along/desktop Windows packaging configuration (asInvoker, nsis+portable, zero node-gyp).',
  );
  process.exit(0);
}

if (process.platform !== 'win32') {
  console.error(
    'package:win must be executed on Windows to compile win32-helper.exe and package .exe artifacts.',
  );
  process.exit(1);
}

run('bun', ['scripts/build.ts']);
run('bun', ['scripts/build-win32.mjs']);

if (!existsSync(mainBundlePath) || !existsSync(win32HelperPath)) {
  throw new Error('Missing compiled dist/electron/main.js or dist/win32-helper.exe');
}

run('npx', ['--yes', 'electron-builder', '--config', 'electron-builder.yml', '--win']);

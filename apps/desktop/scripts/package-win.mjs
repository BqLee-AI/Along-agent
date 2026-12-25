#!/usr/bin/env bun
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';

const root = new URL('../', import.meta.url).pathname.replace(/^\/([A-Za-z]:\/)/, '$1');
const builderConfigPath = join(root, 'electron-builder.yml');
const trayIconPath = join(root, 'assets', 'tray-icon.png');
const mainBundlePath = join(root, 'dist', 'electron', 'main.js');
const pairingPreloadPath = join(root, 'dist', 'electron', 'preload-pairing.cjs');
const skydivePreloadPath = join(root, 'dist', 'electron', 'preload-skydive.cjs');
const win32HelperPath = join(root, 'dist', 'win32-helper.exe');
const checkOnly = process.argv.includes('--check');
const electronVersion = process.env.ALONG_ELECTRON_VERSION ?? '35.7.5';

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
  if (
    !yaml.includes('dist/electron/preload-pairing.cjs') ||
    !yaml.includes('dist/electron/preload-skydive.cjs')
  ) {
    throw new Error('electron-builder.yml MUST bundle both sandboxed preload .cjs scripts');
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

const runtimeDir = join(root, '.electron-runtime');

function run(cmd, args, cwd = root) {
  const res = spawnSync(cmd, args, {
    cwd,
    stdio: 'inherit',
    shell: process.platform === 'win32',
    env: {
      ...process.env,
      npm_config_cache: join(runtimeDir, '.npm-cache'),
      ELECTRON_CACHE: join(runtimeDir, '.electron-cache'),
      ELECTRON_BUILDER_CACHE: join(runtimeDir, '.builder-cache'),
      ELECTRON_MIRROR: process.env.ELECTRON_MIRROR ?? 'https://npmmirror.com/mirrors/electron/',
      ELECTRON_BUILDER_BINARIES_MIRROR:
        process.env.ELECTRON_BUILDER_BINARIES_MIRROR ??
        'https://npmmirror.com/mirrors/electron-builder-binaries/',
    },
  });
  if (res.status !== 0) process.exit(res.status ?? 1);
}

assertConfigInvariants();
if (checkOnly) {
  console.log(
    'Validated @along/desktop Windows packaging configuration (asInvoker, nsis+portable, preloads, zero node-gyp).',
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

if (
  !existsSync(mainBundlePath) ||
  !existsSync(pairingPreloadPath) ||
  !existsSync(skydivePreloadPath) ||
  !existsSync(win32HelperPath)
) {
  throw new Error('Missing compiled dist/electron/* bundles or dist/win32-helper.exe');
}

const builderBin = join(runtimeDir, 'node_modules', '.bin', 'electron-builder.cmd');
if (!existsSync(builderBin)) {
  mkdirSync(runtimeDir, { recursive: true });
  const pkgPath = join(runtimeDir, 'package.json');
  if (!existsSync(pkgPath)) {
    writeFileSync(
      pkgPath,
      JSON.stringify({ name: 'along-electron-runtime', private: true }, null, 2),
      'utf8',
    );
  }
  console.log(`Installing isolated electron-builder + Electron ${electronVersion} ...`);
  run(
    'npm',
    ['install', '--no-save', `electron@${electronVersion}`, 'electron-builder'],
    runtimeDir,
  );
}

run(builderBin, [
  '--config',
  'electron-builder.yml',
  '--win',
  `-c.electronVersion=${electronVersion}`,
]);

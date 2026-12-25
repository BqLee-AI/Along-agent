#!/usr/bin/env bun
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';

if (process.platform !== 'win32') {
  console.error('dev:electron targets Windows Desktop Companion (win32).');
  process.exit(1);
}

const root = new URL('../', import.meta.url).pathname.replace(/^\/([A-Za-z]:\/)/, '$1');
const runtimeDir = join(root, '.electron-runtime');
const electronExe = join(runtimeDir, 'node_modules', 'electron', 'dist', 'electron.exe');
const electronVersion = process.env.ALONG_ELECTRON_VERSION ?? '35.7.5';

function run(cmd, args, cwd = root) {
  const res = spawnSync(cmd, args, {
    cwd,
    stdio: 'inherit',
    shell: true,
    env: {
      ...process.env,
      npm_config_cache: join(runtimeDir, '.npm-cache'),
      ELECTRON_CACHE: join(runtimeDir, '.electron-cache'),
      ELECTRON_MIRROR: process.env.ELECTRON_MIRROR ?? 'https://npmmirror.com/mirrors/electron/',
    },
  });
  if (res.status !== 0) process.exit(res.status ?? 1);
}

// 1. Build JS/preload bundles & Windows C# native helper.
run('bun', ['scripts/build.ts']);
run('bun', ['scripts/build-win32.mjs']);

// 2. Provision an isolated local Electron binary outside root bun.lock.
if (!existsSync(electronExe)) {
  mkdirSync(runtimeDir, { recursive: true });
  const pkgPath = join(runtimeDir, 'package.json');
  if (!existsSync(pkgPath)) {
    writeFileSync(
      pkgPath,
      JSON.stringify({ name: 'along-electron-runtime', private: true }, null, 2),
      'utf8',
    );
  }
  console.log(`Installing isolated Electron ${electronVersion} into ${runtimeDir} ...`);
  run('npm', ['install', '--no-save', `electron@${electronVersion}`], runtimeDir);
  if (!existsSync(electronExe)) {
    const installer = join(runtimeDir, 'node_modules', 'electron', 'install.js');
    if (existsSync(installer)) {
      run('node', [installer], runtimeDir);
    }
  }
}

if (!existsSync(electronExe)) {
  console.error(`Electron binary not found at ${electronExe}`);
  process.exit(1);
}

// 3. Launch Along Desktop Companion in real Windows Electron.
const entry = join(root, 'dist', 'electron', 'main.js');
const launched = spawnSync(electronExe, [entry, ...process.argv.slice(2)], {
  cwd: root,
  stdio: 'inherit',
  env: process.env,
});
process.exit(launched.status ?? 0);

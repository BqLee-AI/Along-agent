#!/usr/bin/env bun
import { existsSync, mkdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';

if (process.platform !== 'win32') {
  console.error('build:win32 requires Windows with .NET Framework csc.exe');
  process.exit(1);
}

const root = new URL('../', import.meta.url).pathname.replace(/^\/([A-Za-z]:\/)/, '$1');
const csc = 'C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe';
if (!existsSync(csc)) {
  console.error(`csc.exe not found at ${csc}`);
  process.exit(1);
}

const distDir = join(root, 'dist');
mkdirSync(distDir, { recursive: true });
const outExe = join(distDir, 'win32-helper.exe');
const srcCs = join(root, 'native', 'win32-helper.cs');

const wpfDir = 'C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\WPF';

const res = spawnSync(
  csc,
  [
    '/nologo',
    '/optimize+',
    '/target:exe',
    `/out:${outExe}`,
    '/r:System.Drawing.dll',
    '/r:System.Web.Extensions.dll',
    `/r:${join(wpfDir, 'UIAutomationClient.dll')}`,
    `/r:${join(wpfDir, 'UIAutomationTypes.dll')}`,
    `/r:${join(wpfDir, 'WindowsBase.dll')}`,
    srcCs,
  ],
  { stdio: 'inherit' },
);

if (res.status !== 0) process.exit(res.status ?? 1);
console.log(`Compiled ${outExe}`);

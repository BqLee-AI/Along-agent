import { mkdir, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';

const root = new URL('../', import.meta.url).pathname.replace(/^\/([A-Za-z]:\/)/, '$1');
const distDir = join(root, 'dist');

await rm(distDir, { recursive: true, force: true });
await mkdir(distDir, { recursive: true });

// 1. Main-process & protocol ESM bundles.
const builtMain = await Bun.build({
  entrypoints: [join(root, 'src/agent-client.ts'), join(root, 'src/electron/main.ts')],
  outdir: distDir,
  target: 'node',
  external: ['electron'],
  conditions: ['bun'],
  format: 'esm',
  minify: false,
  sourcemap: 'none',
});

if (!builtMain.success) {
  for (const log of builtMain.logs) console.error(log);
  process.exit(1);
}

// 2. Sandboxed Electron preload scripts MUST be CommonJS (.cjs).
const preloadOutDir = join(distDir, 'electron');
const builtPreloads = await Bun.build({
  entrypoints: [
    join(root, 'src/electron/preload-pairing.ts'),
    join(root, 'src/electron/preload-skydive.ts'),
  ],
  outdir: preloadOutDir,
  target: 'node',
  external: ['electron'],
  format: 'cjs',
  minify: false,
  sourcemap: 'none',
});

if (!builtPreloads.success) {
  for (const log of builtPreloads.logs) console.error(log);
  process.exit(1);
}

await rename(join(preloadOutDir, 'preload-pairing.js'), join(preloadOutDir, 'preload-pairing.cjs'));
await rename(join(preloadOutDir, 'preload-skydive.js'), join(preloadOutDir, 'preload-skydive.cjs'));

console.log(`Built @along/desktop to ${distDir}`);

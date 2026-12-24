import { mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';

const root = new URL('../', import.meta.url).pathname.replace(/^\/([A-Za-z]:\/)/, '$1');
const distDir = join(root, 'dist');

await rm(distDir, { recursive: true, force: true });
await mkdir(distDir, { recursive: true });

const built = await Bun.build({
  entrypoints: [join(root, 'src/agent-client.ts'), join(root, 'src/electron/main.ts')],
  outdir: distDir,
  target: 'node',
  external: ['electron'],
  conditions: ['bun'],
  format: 'esm',
  minify: false,
  sourcemap: 'none',
});

if (!built.success) {
  for (const log of built.logs) console.error(log);
  process.exit(1);
}

console.log(`Built @along/desktop to ${distDir}`);

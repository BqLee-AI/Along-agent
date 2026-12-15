import { copyFile, mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { deflateSync } from 'node:zlib';

const root = new URL('../', import.meta.url).pathname.replace(/^\/([A-Za-z]:\/)/, '$1');
const distDir = join(root, 'dist');
const publicDir = join(root, 'public');

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    crc ^= bytes[i]!;
    for (let bit = 0; bit < 8; bit++) {
      crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length, false);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)), false);
  return out;
}

/** Generates a crisp solid rounded-badge PNG icon so Edge / Chrome loads unpacked dist/ cleanly. */
function makePngIcon(size: number): Uint8Array {
  const raw = new Uint8Array((size * 4 + 1) * size);
  const radius = Math.max(2, Math.floor(size * 0.22));
  const inner = Math.max(2, Math.floor(size * 0.26));
  for (let y = 0; y < size; y++) {
    const rowStart = y * (size * 4 + 1);
    raw[rowStart] = 0;
    for (let x = 0; x < size; x++) {
      const px = rowStart + 1 + x * 4;
      const dx = x < radius ? radius - x : x >= size - radius ? x - (size - radius - 1) : 0;
      const dy = y < radius ? radius - y : y >= size - radius ? y - (size - radius - 1) : 0;
      const outside = dx * dx + dy * dy > radius * radius;
      if (outside) {
        raw[px] = 0;
        raw[px + 1] = 0;
        raw[px + 2] = 0;
        raw[px + 3] = 0;
        continue;
      }
      // Simple geometric "A" glyph mark in warm off-white on deep ink background.
      const nx = (x + 0.5) / size;
      const ny = (y + 0.5) / size;
      const onLeftLeg =
        ny >= 0.24 && ny <= 0.78 && Math.abs(nx - (0.5 - (ny - 0.24) * 0.42)) < 0.085;
      const onRightLeg =
        ny >= 0.24 && ny <= 0.78 && Math.abs(nx - (0.5 + (ny - 0.24) * 0.42)) < 0.085;
      const onBar = ny >= 0.54 && ny <= 0.63 && nx >= 0.36 && nx <= 0.64;
      const highlight = (x >= inner || y >= inner) && (onLeftLeg || onRightLeg || onBar);
      raw[px] = highlight ? 250 : 28;
      raw[px + 1] = highlight ? 249 : 25;
      raw[px + 2] = highlight ? 247 : 23;
      raw[px + 3] = 255;
    }
  }
  const ihdr = new Uint8Array(13);
  const ihdrView = new DataView(ihdr.buffer);
  ihdrView.setUint32(0, size, false);
  ihdrView.setUint32(4, size, false);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const idat = deflateSync(raw);
  const sig = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
  const chunks = [
    sig,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', new Uint8Array(idat)),
    pngChunk('IEND', new Uint8Array(0)),
  ];
  const total = chunks.reduce((sum, c) => sum + c.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

await rm(distDir, { recursive: true, force: true });
await mkdir(join(distDir, 'icons'), { recursive: true });

const built = await Bun.build({
  entrypoints: [join(root, 'src/sidepanel.ts'), join(root, 'src/background.ts')],
  outdir: distDir,
  target: 'browser',
  // Resolve workspace packages (`@along/contracts`, `@along/stream-protocol`) directly
  // from their `"bun"` source export so clean checkouts and `test:unit` work without `dist/`.
  conditions: ['bun'],
  format: 'esm',
  minify: false,
  sourcemap: 'none',
});

if (!built.success) {
  for (const log of built.logs) console.error(log);
  process.exit(1);
}

for (const file of ['manifest.json', 'sidepanel.html', 'styles.css']) {
  await copyFile(join(publicDir, file), join(distDir, file));
}

for (const size of [16, 48, 128]) {
  await writeFile(join(distDir, 'icons', `icon-${size}.png`), makePngIcon(size));
}

console.log(`Built @along/extension to ${distDir}`);

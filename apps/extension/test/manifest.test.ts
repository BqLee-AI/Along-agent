import { describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

const extensionRoot = new URL('../', import.meta.url).pathname.replace(/^\/([A-Za-z]:\/)/, '$1');
const publicManifestPath = join(extensionRoot, 'public', 'manifest.json');
const distDir = join(extensionRoot, 'dist');

describe('MV3 extension manifest and build artifacts', () => {
  test('declares strictly minimal permissions with no history, tabs, or all-site capture', async () => {
    const manifest = JSON.parse(await readFile(publicManifestPath, 'utf8')) as {
      manifest_version: number;
      permissions?: string[];
      optional_permissions?: string[];
      host_permissions?: string[];
      optional_host_permissions?: string[];
      content_scripts?: unknown[];
      side_panel?: { default_path?: string };
      background?: { service_worker?: string };
    };

    expect(manifest.manifest_version).toBe(3);
    expect(manifest.side_panel?.default_path).toBe('sidepanel.html');
    expect(manifest.background?.service_worker).toBe('background.js');
    expect([...(manifest.permissions ?? [])].sort()).toEqual([
      'activeTab',
      'scripting',
      'sidePanel',
      'storage',
    ]);
    expect(manifest.permissions).not.toContain('debugger');
    expect(manifest.permissions).not.toContain('history');
    expect(manifest.permissions).not.toContain('tabs');
    expect(manifest.permissions).not.toContain('cookies');
    expect(manifest.permissions).not.toContain('webNavigation');
    expect(manifest.permissions).not.toContain('<all_urls>');
    expect(manifest.optional_permissions).toEqual(['debugger']);
    expect(manifest.host_permissions).toBeUndefined();
    expect(manifest.optional_host_permissions).toEqual(['http://*/*', 'https://*/*']);
    expect(manifest.content_scripts).toBeUndefined();
  });

  test('background service worker contains zero tab or navigation listeners', async () => {
    const src = await readFile(join(extensionRoot, 'src', 'background.ts'), 'utf8');
    expect(src).not.toContain('tabs.onUpdated');
    expect(src).not.toContain('tabs.onActivated');
    expect(src).not.toContain('tabs.onRemoved');
    expect(src).not.toContain('debugger.');
    expect(src).not.toContain('webNavigation');
    expect(src).not.toContain('history.');
  });

  test('dist build output is complete and loadable as an unpacked Chrome/Edge extension', async () => {
    const proc = Bun.spawnSync([process.execPath, join(extensionRoot, 'scripts', 'build.ts')], {
      cwd: extensionRoot,
    });
    expect(proc.exitCode).toBe(0);
    for (const rel of [
      'manifest.json',
      'sidepanel.html',
      'sidepanel.js',
      'background.js',
      'styles.css',
      'icons/icon-16.png',
      'icons/icon-48.png',
      'icons/icon-128.png',
    ]) {
      expect(existsSync(join(distDir, rel))).toBe(true);
    }
    const distManifest = JSON.parse(await readFile(join(distDir, 'manifest.json'), 'utf8'));
    expect(distManifest.manifest_version).toBe(3);
    expect(distManifest.permissions).toEqual(['sidePanel', 'activeTab', 'scripting', 'storage']);
    expect(distManifest.optional_permissions).toEqual(['debugger']);
  });
});

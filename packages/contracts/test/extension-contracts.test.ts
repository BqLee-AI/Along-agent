import { describe, expect, test } from 'bun:test';
import {
  ExtensionTokenCreateSchema,
  ExtensionTokenViewSchema,
  isAllowedPageContextUrl,
  PAGE_CONTEXT_CONTENT_MAX_BYTES,
  PAGE_CONTEXT_CONTENT_MAX_CHARS,
  PageContextSchema,
} from '../src/index.js';

describe('browser extension & page context contracts', () => {
  test('accepts http and https URLs and rejects privileged or dangerous schemes', () => {
    expect(isAllowedPageContextUrl('https://docs.example.com/guide?a=1#s')).toBe(true);
    expect(isAllowedPageContextUrl('http://127.0.0.1:3100/page')).toBe(true);
    for (const bad of [
      'chrome://settings',
      'edge://extensions',
      'about:blank',
      'file:///etc/passwd',
      'javascript:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      'chrome-extension://abcdefghijklmnopabcdefghijklmnop/sidepanel.html',
      'https://user:pass@example.com/secret',
      'https://example.com/\n',
      '',
    ]) {
      expect(isAllowedPageContextUrl(bad)).toBe(false);
    }
  });

  test('enforces PageContext bounds on chars and UTF-8 bytes', () => {
    expect(
      PageContextSchema.safeParse({
        mode: 'page',
        title: 'Example Page',
        url: 'https://example.com/article',
        content: 'Readable excerpt',
        truncated: false,
      }).success,
    ).toBe(true);

    expect(
      PageContextSchema.safeParse({
        mode: 'selection',
        title: 'Example Page',
        url: 'chrome://settings',
        content: 'Selected text',
        truncated: false,
      }).success,
    ).toBe(false);

    // 11_000 CJK chars is <= 16_000 chars but 33_000 UTF-8 bytes > 32_768 bytes.
    const overBytes = '中'.repeat(11_000);
    expect(overBytes.length).toBeLessThanOrEqual(PAGE_CONTEXT_CONTENT_MAX_CHARS);
    expect(new TextEncoder().encode(overBytes).byteLength).toBeGreaterThan(
      PAGE_CONTEXT_CONTENT_MAX_BYTES,
    );
    expect(
      PageContextSchema.safeParse({
        mode: 'page',
        title: 'Big Page',
        url: 'https://example.com/big',
        content: overBytes,
        truncated: true,
      }).success,
    ).toBe(false);
  });

  test('validates extension token create and minimal read-only metadata view', () => {
    expect(ExtensionTokenCreateSchema.parse({ name: '  公司 Edge 侧栏  ' })).toEqual({
      name: '公司 Edge 侧栏',
    });
    expect(ExtensionTokenCreateSchema.safeParse({ name: '   ' }).success).toBe(false);
    expect(ExtensionTokenCreateSchema.safeParse({ name: 'bad\nname' }).success).toBe(false);

    const view = {
      id: '11111111-1111-4111-8111-111111111111',
      name: 'Edge 侧栏',
      status: 'active' as const,
      created_at: '2026-12-14T00:00:00.000Z',
      last_used_at: null,
      revoked_at: null,
    };
    expect(ExtensionTokenViewSchema.parse(view)).toEqual(view);
    // Reject leaking hash or plaintext token fields in view
    expect(ExtensionTokenViewSchema.safeParse({ ...view, token_hash: 'abc' }).success).toBe(false);
    expect(ExtensionTokenViewSchema.safeParse({ ...view, token: 'plain' }).success).toBe(false);
  });
});

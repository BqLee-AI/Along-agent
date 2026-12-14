import { describe, expect, test } from 'bun:test';
import { PAGE_CONTEXT_CONTENT_MAX_BYTES, PAGE_CONTEXT_CONTENT_MAX_CHARS } from '@along/contracts';
import { buildPageContextSnapshot, truncatePageText } from '../src/page-context.js';

describe('extension on-demand page context capture', () => {
  test('rejects privileged and unreadable browser pages with readable reasons', () => {
    for (const url of [
      'chrome://settings',
      'edge://extensions',
      'about:blank',
      'file:///C:/Users/secret.txt',
      'javascript:alert(1)',
      'chrome-extension://abcdefghijklmnopabcdefghijklmnop/sidepanel.html',
    ]) {
      const result = buildPageContextSnapshot('page', {
        title: 'System Page',
        url,
        text: 'internal text',
      });
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.reason.length).toBeGreaterThan(5);
      }
    }
  });

  test('rejects empty selection explicitly without fabricating placeholder context', () => {
    const result = buildPageContextSnapshot('selection', {
      title: 'Docs',
      url: 'https://docs.example.com/guide',
      text: '   \n\t  ',
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toContain('选中');
    }
  });

  test('truncates huge ASCII and multibyte pages strictly within char and UTF-8 byte caps', () => {
    const hugeAscii = 'a'.repeat(PAGE_CONTEXT_CONTENT_MAX_CHARS + 5000);
    const asciiResult = buildPageContextSnapshot('page', {
      title: 'Huge ASCII',
      url: 'https://example.com/long',
      text: hugeAscii,
    });
    expect(asciiResult.ok).toBe(true);
    if (asciiResult.ok) {
      expect(asciiResult.pageContext.truncated).toBe(true);
      expect(asciiResult.pageContext.content.length).toBeLessThanOrEqual(
        PAGE_CONTEXT_CONTENT_MAX_CHARS,
      );
      expect(
        new TextEncoder().encode(asciiResult.pageContext.content).byteLength,
      ).toBeLessThanOrEqual(PAGE_CONTEXT_CONTENT_MAX_BYTES);
    }

    // Multibyte CJK: 12_000 chars = 36_000 UTF-8 bytes (> 32_768 bytes)
    const hugeCjk = '中'.repeat(12_000);
    const cjk = truncatePageText(hugeCjk);
    expect(cjk.truncated).toBe(true);
    expect(new TextEncoder().encode(cjk.content).byteLength).toBeLessThanOrEqual(
      PAGE_CONTEXT_CONTENT_MAX_BYTES,
    );
    expect(/[\uD800-\uDFFF]/u.test(cjk.content)).toBe(false);
  });

  test('P2-3: truncates long titles without splitting Unicode surrogate pairs', () => {
    // 299 ASCII chars + 1 emoji (2 UTF-16 code units) => raw.length is 301 (> 300).
    // Naive .slice(0, 300) would leave a lone high surrogate (\uD83D) rejected by server/UTF-8.
    const emojiTitle = `${'A'.repeat(299)}🚀尾`;
    const result = buildPageContextSnapshot('page', {
      title: emojiTitle,
      url: 'https://example.com/emoji',
      text: '正文内容',
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.pageContext.title.length).toBeLessThanOrEqual(300);
      expect(result.pageContext.title).toBe('A'.repeat(299));
      // encodeURIComponent throws URIError if any lone UTF-16 surrogate exists
      expect(() => encodeURIComponent(result.pageContext.title)).not.toThrow();
    }

    // All-emoji title (200 emojis = 400 UTF-16 code units) -> 150 complete emojis (300 code units)
    const allEmoji = '🧪'.repeat(200);
    const res2 = buildPageContextSnapshot('page', {
      title: allEmoji,
      url: 'https://example.com/emoji2',
      text: '正文内容',
    });
    expect(res2.ok).toBe(true);
    if (res2.ok) {
      expect(res2.pageContext.title.length).toBe(300);
      expect(() => encodeURIComponent(res2.pageContext.title)).not.toThrow();
    }
  });
});

import { expect, test } from 'bun:test';
import { browserLinks, hasBrowserLink } from '../src/agent/tools/browser-links.js';

const page = 'https://example.com/wiki/Name_(title)';

test('extracts the same standalone URL from Markdown and punctuated prose', () => {
  expect([...browserLinks(`请读[资料](${page})，谢谢`)]).toEqual([]);
  expect([...browserLinks(`请读 [资料](${page})，谢谢`)]).toEqual([page]);
  expect([...browserLinks(`请读 「${page}」。`)]).toEqual([page]);
});

test('does not authorize a URL nested inside another address or model-added query', () => {
  expect(hasBrowserLink(`https://example.org/?next=${page}`, page)).toBe(false);
  expect(hasBrowserLink(`https://example.org/?next=。${page}`, page)).toBe(false);
  expect(hasBrowserLink(`http://example.org/?next=${page}`, page)).toBe(false);
  expect(hasBrowserLink(page, `${page}?extra=1`)).toBe(false);
});

test('preserves punctuation inside an unwrapped URL', () => {
  const url = 'https://example.com/a，b';
  expect([...browserLinks(`请读 ${url}`)]).toEqual([url]);
  expect(hasBrowserLink(url, 'https://example.com/a')).toBe(false);
});

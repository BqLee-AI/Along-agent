import { expect, it } from 'bun:test';
import {
  browserStartUrl,
  readBrowserTask,
  summarizePendingBrowserRequest,
} from '../src/features/conversations/model/browser-task';
import { okEnvelope } from './helpers/envelopes';

it('preserves the explicit HTTPS start URL path and query', () => {
  expect(browserStartUrl(' https://example.com/a%2Fb?view=1 ')).toBe(
    'https://example.com/a%2Fb?view=1',
  );
});

it.each([
  'example.com',
  '//example.com',
  'http://example.com',
  'https://example.com:81',
  'https://@example.com',
  'https://u:p@example.com',
])('rejects inadmissible browser start URL %s', (url) => {
  expect(browserStartUrl(url)).toBeNull();
});

it('summarizes the frozen JSON body without retaining control and direction override characters', () => {
  expect(
    summarizePendingBrowserRequest({
      method: 'POST',
      url: 'https://example.com/api/orders',
      body: JSON.stringify({
        item: 'Keyboard',
        quantity: 2,
        nested: { express: true },
        note: 'hello\u202eworld\u0007\nline2',
      }),
    }),
  ).toMatchObject({
    title: '向 example.com 提交数据（POST /api/orders）',
    bodyKind: 'json',
    fields: [
      { key: 'item', value: 'Keyboard', truncated: false },
      { key: 'quantity', value: '2', truncated: false },
      { key: 'nested', value: '{"express":true}', truncated: false },
      { key: 'note', value: 'hello world line2', truncated: false },
    ],
  });
});

it('distinguishes frozen form fields, query fields, and bodyless requests', () => {
  expect(
    summarizePendingBrowserRequest({
      method: 'POST',
      url: 'https://shop.example.org/submit',
      body: JSON.stringify([['recipient', 'Alice']]),
    }),
  ).toMatchObject({
    bodyKind: 'form',
    fields: [{ key: 'recipient', value: 'Alice', truncated: false }],
  });
  expect(
    summarizePendingBrowserRequest({
      method: 'DELETE',
      url: 'https://example.com/api/items/1',
      body: '',
    }),
  ).toMatchObject({
    title: '向 example.com 发起删除请求（DELETE /api/items/1）',
    bodyKind: 'empty',
    fields: [],
  });
  expect(
    summarizePendingBrowserRequest({
      method: 'GET',
      url: 'https://example.com/checkout?item=book&qty=1',
      body: '',
    }),
  ).toMatchObject({
    bodyKind: 'query',
    fields: [
      { key: 'item', value: 'book', truncated: false },
      { key: 'qty', value: '1', truncated: false },
    ],
  });
});

it('truncates the plain-text preview while keeping it text', () => {
  const summary = summarizePendingBrowserRequest({
    method: 'POST',
    url: 'https://example.com/raw',
    body: `<b>raw</b> ${'x'.repeat(300)}`,
  });
  expect(summary.bodyKind).toBe('text');
  expect(summary.truncated).toBe(true);
  expect(summary.textPreview).toContain('<b>raw</b>');
  expect(summary.textPreview!.length).toBeLessThan(260);
});

it('accepts an 800 KiB takeover screenshot in the browser state response', async () => {
  // This exceeds the historical 700 KiB limit while remaining below the 1 MiB limit.
  const image = `iVBORw0KGgo${'A'.repeat(4 * Math.ceil((800 * 1024) / 3) - 12)}=`;
  const state = {
    state: 'human' as const,
    origin: 'https://example.com',
    generation: 8,
    image,
    files: [],
  };
  const originalFetch = globalThis.fetch;
  globalThis.fetch = Object.assign(async () => okEnvelope(state), {
    preconnect: originalFetch.preconnect,
  });
  try {
    await expect(
      readBrowserTask('22222222-2222-4222-8222-222222222222', new AbortController().signal),
    ).resolves.toEqual(state);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

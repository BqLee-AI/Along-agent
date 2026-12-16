import { expect, it } from 'bun:test';
import {
  readBot,
  readBotSelection,
  readBots,
  saveBot,
  type PersonalBot,
} from '../src/features/conversations/model/personal-bot';
import { createBrowserApi } from '../src/shared/http/eden';
import { largeJpegAvatar, smallJpegAvatar } from './personal-bot-avatar-fixture';
import { okEnvelope } from './helpers/envelopes';

const id = '11111111-1111-4111-8111-111111111111';
const otherId = '22222222-2222-4222-8222-222222222222';
const format = 'avatars-v1';
const path = '/api/v1/bots?format=avatars-v1';
const detail = `/api/v1/bots/${id}?format=avatars-v1`;
const limit = 128 * 1024;
const config = {
  name: 'Research',
  introduction: '',
  role: '',
  instructions: '',
  avatar: largeJpegAvatar,
  model_selection: null,
  tool_ids: ['list_tasks'],
  workspace_ids: [otherId],
  skill_ids: [otherId],
};
const bot: PersonalBot = { id, config, revision: 1 };
const me = { user: { id, display_name: 'Owner' }, csrf_token: 'csrf', confirmed_timezone: null };
const ok = (data: unknown) => okEnvelope(data, { requestId: 'bot-boundary' });

it('returns the complete Bot list through one readBots call', async () => {
  const signal = new AbortController().signal;
  const paths: string[] = [];
  const client = createBrowserApi(async (input, init) => {
    expect(init?.signal).toBe(signal);
    const url = String(input);
    paths.push(url);
    if (url === path) return ok({ format, items: [bot], next_cursor: id });
    if (url === `${path}&cursor=${id}`) return ok({ format, items: [{ ...bot, id: otherId }] });
    throw new Error(`unexpected request: ${url}`);
  });
  expect(await readBots(null, signal, client)).toEqual({
    items: [bot, { ...bot, id: otherId }],
    nextCursor: null,
  });
  expect(paths).toEqual([path, `${path}&cursor=${id}`]);
});

it('preserves the read-only Bot when opening a legacy conversation link', async () => {
  const conversationId = '33333333-3333-4333-8333-333333333333';
  const historyBot = { ...bot, read_only: true as const };
  const client = createBrowserApi(async (input) => {
    const url = String(input);
    switch (url) {
      case `/api/v1/conversations/${conversationId}/bot?include_kind=1`:
        return ok({ bot_id: id, kind: 'ordinary' });
      case detail:
        return ok({ ...historyBot, format });
      default:
        throw new Error(`Unexpected request: ${url}`);
    }
  });
  await expect(
    readBotSelection(null, conversationId, new AbortController().signal, client),
  ).resolves.toEqual({ bot: historyBot, conversationKind: 'ordinary' });
});

const legacyConfig = { ...config, avatar: undefined };

it.each([false, true])('uses the full legacy list even during pagination (%s)', async (partial) => {
  const legacyItems = [
    { ...bot, config: legacyConfig },
    { ...bot, id: otherId, config: legacyConfig },
  ];
  const paths: string[] = [];
  const client = createBrowserApi(async (input) => {
    const url = String(input);
    paths.push(url);
    if (partial && url === path) return ok({ format, items: [bot], next_cursor: id });
    return ok({ items: legacyItems });
  });
  expect(await readBots(null, new AbortController().signal, client)).toEqual({
    items: legacyItems,
    nextCursor: null,
  });
  expect(paths).toEqual(partial ? [path, `${path}&cursor=${id}`] : [path]);
});

it('accepts legacy Bot reads and text saves but never confirms an unacknowledged avatar change', async () => {
  const legacy = { ...bot, config: legacyConfig };
  const signal = new AbortController().signal;
  const client = createBrowserApi(async (input, init) => {
    if (input === '/api/v1/me') return ok(me);
    expect(input).toBe(detail);
    if (init?.method === 'GET') return ok(legacy);
    return ok({ ...legacy, revision: 2 });
  });
  await expect(readBot(id, signal, client)).resolves.toEqual(legacy);
  await expect(saveBot(legacy, legacyConfig, signal, client)).resolves.toEqual({
    ...legacy,
    revision: 2,
  });
  await expect(saveBot(legacy, config, signal, client)).rejects.toThrow('尚未确认 Bot 头像变更');
  await expect(saveBot(bot, legacyConfig, signal, client)).rejects.toThrow('尚未确认 Bot 头像变更');
});

it('preserves an avatar that already fits, and rejects non-JPEG avatars at the read and save boundaries', async () => {
  let writes = 0;
  const signal = new AbortController().signal;
  const invalid = { ...config, avatar: 'https://example.com/image.jpg' };
  const client = createBrowserApi(async (input, init) => {
    if (input === '/api/v1/me') return ok(me);
    expect(input).toBe(path);
    if (init?.method === 'GET') return ok({ format, items: [{ ...bot, config: invalid }] });
    writes++;
    expect(JSON.parse(String(init?.body))).toEqual(config);
    return ok({ ...bot, format });
  });
  await expect(saveBot(null, config, signal, client)).resolves.toEqual(bot);
  await expect(saveBot(null, invalid, signal, client)).rejects.toThrow('JPEG');
  await expect(readBots(null, signal, client)).rejects.toThrow();
  expect(writes).toBe(1);
});

it('fits a large avatar through the browser JPEG codec boundary and keeps text, grants, and revision', async () => {
  const expanded = {
    ...config,
    introduction: '介'.repeat(2000),
    role: '角'.repeat(4000),
    instructions: '指'.repeat(16000),
  };
  expect(Buffer.byteLength(JSON.stringify({ ...expanded, revision: 1 }))).toBeGreaterThan(limit);
  const expected = { ...expanded, avatar: smallJpegAvatar };
  let writes = 0;
  let closed = false;
  const qualities: number[] = [];
  const client = createBrowserApi(async (input, init) => {
    if (input === '/api/v1/me') return ok(me);
    expect(input).toBe(detail);
    const body = String(init?.body);
    expect(Buffer.byteLength(body)).toBeLessThanOrEqual(limit);
    expect(JSON.parse(body)).toEqual({ ...expected, revision: 1 });
    writes++;
    return ok({ ...bot, config: expected, revision: 2, format });
  });
  const document = Object.getOwnPropertyDescriptor(globalThis, 'document');
  const createImageBitmap = Object.getOwnPropertyDescriptor(globalThis, 'createImageBitmap');
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    value: {
      createElement: () => ({
        getContext: () => ({ fillRect() {}, drawImage() {} }),
        toDataURL: (type: string, quality: number) => {
          expect(type).toBe('image/jpeg');
          qualities.push(quality);
          return quality === 0.85 ? largeJpegAvatar : smallJpegAvatar;
        },
      }),
    },
  });
  Object.defineProperty(globalThis, 'createImageBitmap', {
    configurable: true,
    value: async (file: File) => {
      expect(file.type).toBe('image/jpeg');
      expect(Buffer.from(await file.arrayBuffer()).toString('base64')).toBe(
        largeJpegAvatar.split(',')[1],
      );
      return {
        width: 128,
        height: 128,
        close: () => {
          closed = true;
        },
      };
    },
  });
  try {
    await expect(saveBot(bot, expanded, new AbortController().signal, client)).resolves.toEqual({
      ...bot,
      config: expected,
      revision: 2,
    });
    expect(writes).toBe(1);
    expect(qualities).toEqual([0.85, 0.55]);
    expect(closed).toBe(true);
  } finally {
    if (document) Object.defineProperty(globalThis, 'document', document);
    else Reflect.deleteProperty(globalThis, 'document');
    if (createImageBitmap)
      Object.defineProperty(globalThis, 'createImageBitmap', createImageBitmap);
    else Reflect.deleteProperty(globalThis, 'createImageBitmap');
  }
});

it('explains a request that cannot fit even without an avatar, before issuing any HTTP request', async () => {
  const oversized = {
    ...config,
    avatar: undefined,
    introduction: '\u0001'.repeat(2000),
    role: '\u0001'.repeat(4000),
    instructions: '\u0001'.repeat(16000),
  };
  const client = createBrowserApi(async () => {
    throw new Error('unexpected request');
  });
  await expect(saveBot(bot, oversized, new AbortController().signal, client)).rejects.toThrow(
    'Bot 配置超过 128 KiB',
  );
});

it('explains a transport 413 even when the local preflight passed', async () => {
  const client = createBrowserApi(async (input) => {
    if (input === '/api/v1/me') return ok(me);
    return Response.json(
      {
        code: 413,
        data: null,
        msg: 'request body too large',
        error: {
          code: 'PAYLOAD_TOO_LARGE',
          message: 'request body too large',
          request_id: 'bot-boundary',
        },
        request_id: 'bot-boundary',
      },
      { status: 413 },
    );
  });
  await expect(saveBot(bot, config, new AbortController().signal, client)).rejects.toThrow(
    'Bot 配置超过 128 KiB',
  );
});

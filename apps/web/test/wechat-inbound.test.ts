import { describe, expect, it } from 'bun:test';
import { act, createElement } from 'react';
import {
  listWechatBots,
  readWechatInbound,
  writeWechatInbound,
} from '../src/features/news/model/news-api';
import { clickButtonByText, withTestDom } from './helpers/dom';
import { errorEnvelope, meEnvelope, okEnvelope } from './helpers/envelopes';

const ownerId = '11111111-1111-4111-8111-111111111111';
const bindingId = '22222222-2222-4222-8222-222222222222';
const botId = '55555555-5555-4555-8555-555555555555';
const botBId = '77777777-7777-4777-8777-777777777777';
const legacyBotId = '66666666-6666-4666-8666-666666666666';

async function flushUi(rounds = 4) {
  for (let i = 0; i < rounds; i++) {
    await act(async () => {
      await Promise.resolve();
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
  }
}

describe('WeChat inbound API client contracts (#401 Inc-4)', () => {
  it('reads and writes explicit inbound authorization with binding_id on both enable and disable', async () => {
    const calls: Array<{ url: string; method: string; csrf: string | null; body: string | null }> =
      [];
    await withTestDom(
      {
        url: 'http://web.test/channels',
        fetch: (async (input, init) => {
          const url = String(input);
          const method = init?.method ?? 'GET';
          const headers = new Headers(init?.headers);
          calls.push({
            url,
            method,
            csrf: headers.get('x-csrf-token'),
            body: typeof init?.body === 'string' ? init.body : null,
          });
          if (url === '/api/v1/channels/wechat/inbound' && method === 'GET') {
            return okEnvelope({
              binding_id: bindingId,
              binding_status: 'active',
              enabled: false,
              default_bot_id: null,
              active_conversation_id: null,
              enabled_at: null,
            });
          }
          if (url === '/api/v1/channels/wechat/inbound' && method === 'PUT') {
            const payload = JSON.parse(String(init?.body ?? '{}')) as { enabled: boolean };
            return okEnvelope({
              binding_id: bindingId,
              binding_status: 'active',
              enabled: payload.enabled,
              default_bot_id: payload.enabled ? botId : null,
              active_conversation_id: null,
              enabled_at: payload.enabled ? '2026-12-24T12:00:00.123456Z' : null,
            });
          }
          if (url === '/api/v1/bots') {
            return okEnvelope({
              items: [
                { id: botId, config: { name: '工作助手' } },
                { id: legacyBotId, read_only: true, config: { name: '历史只读' } },
              ],
            });
          }
          throw new Error(`unexpected fetch: ${method} ${url}`);
        }) as typeof fetch,
      },
      async () => {
        const controller = new AbortController();
        const state = await readWechatInbound(controller.signal);
        expect(state.enabled).toBe(false);
        expect(state.binding_status).toBe('active');

        const bots = await listWechatBots(controller.signal);
        expect(bots).toEqual([{ id: botId, name: '工作助手' }]);

        const updated = await writeWechatInbound(
          { enabled: true, binding_id: bindingId, default_bot_id: botId },
          'csrf-tok',
          controller.signal,
        );
        expect(updated.enabled).toBe(true);
        expect(updated.default_bot_id).toBe(botId);

        const disabled = await writeWechatInbound(
          { enabled: false, binding_id: bindingId },
          'csrf-tok',
          controller.signal,
        );
        expect(disabled.enabled).toBe(false);

        const putCalls = calls.filter((c) => c.method === 'PUT');
        expect(putCalls).toHaveLength(2);
        expect(putCalls[0]?.csrf).toBe('csrf-tok');
        expect(JSON.parse(putCalls[0]?.body ?? '{}')).toEqual({
          enabled: true,
          binding_id: bindingId,
          default_bot_id: botId,
        });
        expect(JSON.parse(putCalls[1]?.body ?? '{}')).toEqual({
          enabled: false,
          binding_id: bindingId,
        });
      },
    );
  });

  it('P2-1: keeps server-confirmed default Bot on switch failure and syncs selectedBotId on 409 conflict', async () => {
    const botCId = '88888888-8888-4888-8888-888888888888';
    let putCount = 0;
    let serverDefaultBot = botId;
    await withTestDom(
      {
        url: 'http://web.test/channels',
        fetch: (async (input, init) => {
          const url = String(input);
          const method = init?.method ?? 'GET';
          if (url === '/api/v1/channels/wechat' && method === 'GET') {
            return okEnvelope({ binding_id: bindingId });
          }
          if (url === '/api/v1/channels/wechat/preferences' && method === 'GET') {
            return okEnvelope({ binding_id: bindingId, reminder: false, approval_notice: false });
          }
          if (url === '/api/v1/channels/wechat/inbound' && method === 'GET') {
            return okEnvelope({
              binding_id: bindingId,
              binding_status: 'active',
              enabled: true,
              default_bot_id: serverDefaultBot,
              active_conversation_id: null,
              enabled_at: '2026-12-24T12:00:00.123456Z',
            });
          }
          if (url === '/api/v1/bots' && method === 'GET') {
            return okEnvelope({
              items: [
                { id: botId, config: { name: '助手 A' } },
                { id: botBId, config: { name: '助手 B' } },
                { id: botCId, config: { name: '助手 C' } },
              ],
            });
          }
          if (url.includes('/api/v1/me')) {
            return meEnvelope({ id: ownerId, csrfToken: 'csrf-ui' });
          }
          if (url === '/api/v1/channels/wechat/inbound' && method === 'PUT') {
            putCount++;
            if (putCount === 1) {
              return errorEnvelope(500, 'INTERNAL_ERROR', 'boom');
            }
            // Another tab switched the server's default Bot to C before this PUT landed.
            serverDefaultBot = botCId;
            return errorEnvelope(409, 'STATE_CONFLICT', 'changed');
          }
          throw new Error(`unexpected fetch: ${method} ${url}`);
        }) as typeof fetch,
      },
      async ({ page, dom }) => {
        // Base UI checks for `document` at import time to enable dialog portals.
        const { WechatConnectionScreen } =
          await import('../src/features/capabilities/view/wechat-connection-screen');
        const { container } = await dom.mount(createElement(WechatConnectionScreen));
        await flushUi();
        await clickButtonByText(container, '管理');
        await flushUi();

        const selectBotOption = async (label: string) => {
          const trigger = page.document.querySelector(
            '#wechat-inbound-default-bot',
          ) as HTMLButtonElement | null;
          expect(trigger).not.toBeNull();
          await act(async () => {
            trigger!.click();
          });
          await flushUi();
          const option = [...page.document.querySelectorAll('[role="option"]')].find((el) =>
            el.textContent?.includes(label),
          ) as HTMLElement | undefined;
          expect(option).toBeDefined();
          await act(async () => {
            option!.click();
          });
          await flushUi();
        };

        const trigger = page.document.querySelector(
          '#wechat-inbound-default-bot',
        ) as HTMLButtonElement | null;
        expect(trigger).not.toBeNull();
        expect(trigger!.textContent).toContain('助手 A');

        // First switch fails with 500 -> must stay on server-confirmed botId.
        await selectBotOption('助手 B');
        expect(putCount).toBe(1);
        expect(trigger!.textContent).toContain('助手 A');

        // Second switch returns 409 -> refreshes server state and syncs selectedBotId to botCId.
        await selectBotOption('助手 B');
        expect(putCount).toBe(2);
        expect(trigger!.textContent).toContain('助手 C');
      },
    );
  });
});

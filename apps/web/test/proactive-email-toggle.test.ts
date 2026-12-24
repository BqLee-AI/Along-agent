import { expect, test } from 'bun:test';
import { act, createElement } from 'react';
import { ProactiveEmailToggle } from '../src/features/proactive-service/view/proactive-email-toggle';
import { withTestDom } from './helpers/dom';
import { meEnvelope, okEnvelope } from './helpers/envelopes';

test('ProactiveEmailToggle defaults missing email field to false and preserves all fields when saving', async () => {
  const savedBodies: Array<Record<string, unknown>> = [];
  const basePolicy = {
    enabled: true,
    document: true,
    calendar: false,
    memory: true,
    draft: false,
    channel: 'along',
    ordinary: 'morning',
    interruptWhen: '有截止日期变更时',
  };
  await withTestDom(
    {
      url: 'http://proactive.test/',
      fetch: async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (url.endsWith('/api/v1/me')) {
          return meEnvelope({ id: '11111111-1111-4111-8111-111111111111', csrfToken: 'csrf-tok' });
        }
        if (
          url === 'http://proactive.test/api/v1/proactive-service' ||
          url === '/api/v1/proactive-service'
        ) {
          return okEnvelope(
            {
              policy: basePolicy,
              destination: null,
              availableDestination: null,
              wechatAvailable: false,
              status: 'waiting',
            },
            { requestId: 'req-get' },
          );
        }
        if (url.endsWith('/api/v1/proactive-service/settings') && init?.method === 'POST') {
          const parsed = JSON.parse(String(init.body ?? '{}')) as Record<string, unknown>;
          savedBodies.push(parsed);
          return okEnvelope(
            {
              policy: parsed.policy,
              destination: null,
              availableDestination: null,
              wechatAvailable: false,
              status: 'waiting',
            },
            { requestId: 'req-post' },
          );
        }
        return new Response('not found', { status: 404 });
      },
    },
    async ({ dom }) => {
      const { container } = await dom.mount(createElement(ProactiveEmailToggle));
      await act(async () => {
        await new Promise((r) => setTimeout(r, 10));
      });
      const checkbox = container.querySelector('#proactive-email-source-toggle') as
        | (HTMLElement & { checked?: boolean })
        | null;
      expect(checkbox).not.toBeNull();
      const isChecked = (el: HTMLElement & { checked?: boolean }) =>
        el.getAttribute('aria-checked') === 'true' || el.checked === true;
      expect(isChecked(checkbox!)).toBe(false);
      await act(async () => {
        checkbox!.click();
        await new Promise((r) => setTimeout(r, 10));
      });
      expect(savedBodies).toHaveLength(1);
      expect(savedBodies[0]?.policy).toEqual({
        ...basePolicy,
        email: true,
      });
      expect(isChecked(checkbox!)).toBe(true);
    },
  );
});

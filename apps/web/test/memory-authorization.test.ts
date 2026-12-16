import { expect, test } from 'bun:test';
import { act, createElement } from 'react';
import MemoriesScreen from '../src/features/memories/view/memories-screen';
import { ModelCatalogProvider } from '../src/features/model-settings/viewmodel/model-catalog-context';
import { withTestDom } from './helpers/dom';
import { okEnvelope } from './helpers/envelopes';

const providerId = '11111111-1111-4111-8111-111111111111';
const destination = { provider_id: providerId, model_id: 'new-model', version_id: 'current' };
const policy = {
  enabled: false,
  document: true,
  calendar: false,
  memory: false,
  draft: false,
  channel: 'along',
  ordinary: 'timely',
};

const envelope = (data: unknown) => okEnvelope(data);

test('saving current model authorization unlocks the existing proactive draft without a page reload', async () => {
  let catalogReads = 0;
  let approved = false;
  await withTestDom(
    {
      url: 'http://web.test/memories',
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
        switch (new URL(String(input), window.location.href).pathname) {
          case '/api/v1/me':
            return envelope({
              user: { id: providerId, display_name: 'Tester' },
              csrf_token: 'test',
              confirmed_timezone: null,
            });
          case '/api/v1/memories':
          case '/api/v1/memories/account':
            return envelope({ items: [], nextCursor: null });
          case '/api/v1/model-providers':
            ++catalogReads;
            return envelope({
              items:
                catalogReads === 1
                  ? []
                  : [
                      {
                        id: providerId,
                        name: 'Test',
                        enabled: true,
                        base_url: 'https://model.example',
                        has_api_key: true,
                        key_hint: null,
                        models: [destination.model_id],
                        default_model_id: null,
                        model_context_windows: {},
                      },
                    ],
              default_selection: null,
            });
          case '/api/v1/memories/account/settings':
            if (init?.method === 'POST') {
              expect(JSON.parse(String(init.body))).toEqual({
                expectedRevision: 1,
                chat: false,
                office: false,
                model: { provider_id: providerId, model_id: destination.model_id },
              });
              approved = true;
            }
            return envelope({
              revision: approved ? 2 : 1,
              chat: false,
              office: false,
              binding: {
                ...destination,
                version_id: approved ? destination.version_id : 'previous',
              },
            });
          case '/api/v1/proactive-service':
            return envelope({
              policy,
              destination: null,
              availableDestination: approved ? destination : null,
              wechatAvailable: false,
              status: 'off',
            });
          default:
            throw new Error(`Unexpected request: ${input}`);
        }
      }) as typeof fetch,
    },
    async ({ dom }) => {
      const { container } = await dom.mount(
        createElement(
          ModelCatalogProvider,
          null,
          createElement(MemoriesScreen, { initialSection: 'proactive' }),
        ),
      );
      function button(label: string) {
        const selected = [...container.querySelectorAll('button')].find(
          (item) => item.textContent?.trim() === label,
        );
        if (!selected) throw new Error(`Missing button: ${label}`);
        return selected;
      }
      expect(button('主动服务').getAttribute('aria-pressed')).toBe('true');
      const proactive = container.querySelector('#memory-section-proactive')!;
      const enable = proactive.querySelector<HTMLInputElement>('label input[type="checkbox"]')!;
      await act(async () => enable.click());
      expect(button('保存提醒设置').disabled).toBe(true);
      await act(async () => button('共享记忆').click());
      await act(async () => button('学习与模型授权').click());
      expect(container.querySelector('#memory-learning-model')?.textContent).toContain('new-model');
      await act(async () => button('保存并确认授权').click());
      await act(async () => button('主动服务').click());
      expect(proactive.textContent).toContain('new-model');
      expect(button('保存提醒设置').disabled).toBe(false);
    },
  );
});

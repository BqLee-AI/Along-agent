import { afterEach, describe, expect, it } from 'bun:test';
import { act, createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ProviderView } from '@along/contracts';
import { ApiReadError } from '../src/shared/http/client';
import { TaskComposer } from '../src/features/conversations/view/task-views';
import {
  useConversationTask,
  type ConversationTask,
} from '../src/features/conversations/viewmodel/use-conversation-task';
import { canSetDefault } from '../src/features/model-settings/model/model-config';
import {
  modelAdmissionConflict,
  resolveModelReadiness,
} from '../src/features/model-settings/model/model-readiness';
import { ModelSetupGuide } from '../src/features/model-settings/view/model-setup-guide';
import { createDomHarness } from './helpers/dom';
import { errorEnvelope, meEnvelope, okEnvelope } from './helpers/envelopes';

const dom = createDomHarness();
afterEach(async () => {
  await dom.cleanup();
});

const enabledProvider: ProviderView = {
  id: '11111111-1111-4111-8111-111111111111',
  name: 'OpenAI',
  enabled: true,
  base_url: 'https://api.openai.com/v1',
  has_api_key: true,
  key_hint: null,
  default_model_id: 'gpt-5',
  models: ['gpt-5', 'gpt-5-mini'],
  model_context_windows: {},
};

describe('model readiness and pre-admission guidance', () => {
  it('classifies no_provider, no_default, bot_model_unavailable, and ready accurately', () => {
    expect(resolveModelReadiness({ items: [], default_selection: null })).toEqual({
      status: 'no_provider',
    });

    expect(
      resolveModelReadiness({
        items: [{ ...enabledProvider, enabled: false }],
        default_selection: null,
      }),
    ).toEqual({ status: 'no_provider' });

    expect(
      resolveModelReadiness({
        items: [{ ...enabledProvider, default_model_id: null }],
        default_selection: null,
      }),
    ).toEqual({ status: 'no_default', providerCount: 1 });

    expect(
      resolveModelReadiness({
        items: [enabledProvider],
        default_selection: { provider_id: enabledProvider.id, model_id: 'gpt-5' },
      }),
    ).toEqual({ status: 'ready', providerName: 'OpenAI', modelId: 'gpt-5' });

    expect(
      resolveModelReadiness(
        {
          items: [enabledProvider],
          default_selection: { provider_id: enabledProvider.id, model_id: 'gpt-5' },
        },
        { provider_id: enabledProvider.id, model_id: 'retired-model' },
      ),
    ).toEqual({ status: 'bot_model_unavailable', modelId: 'retired-model' });
  });

  it.each([
    { enabled: true, host: 'http://localhost:8000', models: ['local'], eligible: true },
    { enabled: false, host: 'http://localhost:8000', models: ['local'], eligible: false },
    { enabled: true, host: '  ', models: ['local'], eligible: false },
    { enabled: true, host: 'http://localhost:8000', models: [], eligible: false },
  ])(
    'uses the same eligibility for catalog and settings ($enabled, $host, $models)',
    ({ enabled, host, models: ids, eligible }) => {
      const models = [...ids];
      const provider = { ...enabledProvider, enabled, models, base_url: host, has_api_key: false };
      const selection = { provider_id: provider.id, model_id: 'local' };
      const snapshot = { items: [provider], default_selection: selection };
      for (const candidate of [provider, { enabled, models, apiHost: host }]) {
        expect(canSetDefault(candidate, null)).toBe(eligible);
        expect(canSetDefault(candidate, 'local')).toBe(eligible);
        expect(canSetDefault(candidate, 'retired')).toBe(false);
      }
      expect(resolveModelReadiness(snapshot).status).toBe(eligible ? 'ready' : 'no_provider');
      expect(resolveModelReadiness(snapshot, selection).status).toBe(
        eligible ? 'ready' : 'bot_model_unavailable',
      );
    },
  );

  it('treats deterministic 409 model selection conflicts as clean rejections without masking 503s', () => {
    const missing = new ApiReadError(409, 'STATE_CONFLICT', 'req-1', 'model selection required');
    const unavailable = new ApiReadError(
      409,
      'STATE_CONFLICT',
      'req-2',
      'model selection unavailable',
    );
    const revoked = new ApiReadError(409, 'STATE_CONFLICT', 'req-3', 'model credential revoked');
    const other409 = new ApiReadError(
      409,
      'STATE_CONFLICT',
      'req-4',
      'conversation has a running Run',
    );
    const service503 = new ApiReadError(503, 'HARNESS_UNAVAILABLE', 'req-5', '原生 Agent 暂不可用');

    expect(modelAdmissionConflict(missing)).toBe('missing');
    expect(modelAdmissionConflict(unavailable)).toBe('unavailable');
    expect(modelAdmissionConflict(revoked)).toBe('revoked');
    expect(modelAdmissionConflict(other409)).toBeNull();
    expect(modelAdmissionConflict(service503)).toBeNull();

    expect(
      modelAdmissionConflict(
        new ApiReadError(409, 'STATE_CONFLICT', 'model selection required', 'busy'),
      ),
    ).toBeNull();
  });

  it('keeps model guidance tied to the rejected send, not its translated text or the next error', async () => {
    const conversationId = '22222222-2222-4222-8222-222222222222';
    let rejection = errorEnvelope(409, 'STATE_CONFLICT', 'model version unavailable');
    dom.install({
      fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
        const { pathname } = new URL(String(input), 'http://web.test');
        if (pathname === '/api/v1/me') return meEnvelope();
        if (pathname === '/api/v1/conversations/messages' && init?.method === 'POST')
          return rejection;
        if (
          pathname === `/api/v1/conversations/${conversationId}/runs` ||
          pathname === `/api/v1/conversations/${conversationId}/messages`
        ) {
          return okEnvelope({ items: [], next_cursor: null });
        }
        throw new Error(`Unexpected request: ${pathname}`);
      },
    });
    let task!: ConversationTask;
    function Consumer() {
      task = useConversationTask({
        botId: enabledProvider.id,
        conversationId,
        toolIds: [],
        workspaceIds: [],
      });
      return null;
    }
    await dom.mount(createElement(Consumer));
    act(() => task.setInput('保留草稿'));
    await act(async () => task.send());
    expect(task.modelConflictKind).toBe('unavailable');
    expect(task.sendUncertain).toBe(false);
    expect(task.input).toBe('保留草稿');
    const composer = (value: ConversationTask) =>
      renderToStaticMarkup(createElement(TaskComposer, { botName: 'Bot', task: value }));
    expect(composer({ ...task, error: 'Model unavailable' })).toContain('href="/models"');

    rejection = errorEnvelope(403, 'FORBIDDEN', '无法访问设置 → 模型');
    await act(async () => task.send());
    expect(task.error).toContain('设置 → 模型');
    expect(task.modelConflictKind).toBeNull();
    expect(composer(task)).not.toContain('href="/models"');
  });

  it('renders clear setup guidance linking to /models and optional bot-edit action', async () => {
    dom.install();
    const first = await dom.mount(
      createElement(ModelSetupGuide, { readiness: { status: 'no_provider' } }),
    );
    const link = first.container.querySelector<HTMLAnchorElement>('a[href="/models"]');
    expect(link?.textContent).toContain('前往配置模型');
    await dom.unmountAll();

    let edited = 0;
    const second = await dom.mount(
      createElement(ModelSetupGuide, {
        readiness: { status: 'bot_model_unavailable', modelId: 'old-model' },
        onEditBot: () => {
          edited += 1;
        },
      }),
    );
    expect(second.container.textContent).toContain('old-model');
    const editBtn = second.container.querySelector<HTMLButtonElement>('button');
    expect(editBtn?.textContent).toContain('修改 Bot 模型');
    await act(async () => {
      editBtn?.click();
    });
    expect(edited).toBe(1);
    const settingsLink = second.container.querySelector<HTMLAnchorElement>('a[href="/models"]');
    expect(settingsLink?.textContent).toContain('查看模型设置');
  });
});

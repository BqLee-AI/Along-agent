import { afterEach, describe, expect, it } from 'bun:test';
import { act, createElement, Fragment } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ProviderView } from '@along/contracts';
import { TaskComposer } from '../src/features/conversations/view/task-views';
import {
  useConversationTask,
  type ConversationTask,
} from '../src/features/conversations/viewmodel/use-conversation-task';
import { useMultimodalCapabilities } from '../src/features/conversations/viewmodel/use-multimodal-capabilities';
import {
  addModel,
  createProvider,
  deleteProvider,
  removeModel,
  setDefault,
  syncModels,
  testConnection,
  testModel,
  testRealtime,
  updateModelSettings,
  updateProvider,
  type Provider,
} from '../src/features/model-settings/model/http-gateway';
import {
  removeCatalogProvider,
  replaceCatalogProvider,
} from '../src/features/model-settings/model/model-catalog';
import {
  canSetDefault,
  compareDraft,
  draftFrom,
  groupModels,
  isConfigured,
  selectionAfterDefaultChange,
  validateModelId,
} from '../src/features/model-settings/model/model-config';
import {
  modelAdmissionConflict,
  resolveModelReadiness,
} from '../src/features/model-settings/model/model-readiness';
import { availablePresets } from '../src/features/model-settings/model/provider-presets';
import { ModelSetupGuide } from '../src/features/model-settings/view/model-setup-guide';
import { ModelCatalogProvider } from '../src/features/model-settings/viewmodel/model-catalog-context';
import { useModelSettings } from '../src/features/model-settings/viewmodel/use-model-settings';
import { ApiReadError } from '../src/shared/http/client';
import { readModelProviders } from '../src/shared/http/read-queries';
import { createDomHarness } from './helpers/dom';
import { errorEnvelope, meEnvelope, okEnvelope } from './helpers/envelopes';

const providerId = '11111111-1111-4111-8111-111111111111';
const provider: Provider = {
  id: providerId,
  name: 'Example',
  enabled: true,
  base_url: 'https://old.test/v1',
  has_api_key: true,
  key_hint: null,
  models: ['vendor/model'],
  default_model_id: null,
  model_context_windows: { 'vendor/model': null },
};

const dom = createDomHarness();
const originalFetch = globalThis.fetch;
afterEach(async () => {
  await dom.cleanup();
  globalThis.fetch = originalFetch;
});

function installFetch(result: unknown, status = 200, csrf: string | null = 'csrf') {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init });
    if (String(url).endsWith('/me')) return meEnvelope({ csrfToken: csrf });
    return status === 200
      ? okEnvelope(result)
      : errorEnvelope(status, 'STATE_CONFLICT', '配置已变化');
  }) as typeof fetch;
  return calls;
}

describe('model settings HTTP contract', () => {
  it('handles list, create, delete, update, test, connection/realtime probes, sync, model settings, default, 409, and CSRF guard', async () => {
    let calls = installFetch({ items: [provider], default_selection: null });
    expect(await readModelProviders()).toEqual({ items: [provider], default_selection: null });
    expect(calls[0]?.init?.cache).toBe('no-store');

    calls = installFetch(provider);
    await createProvider('Example');
    expect(JSON.parse(String(calls[1]?.init?.body))).toEqual({ name: 'Example' });
    calls = installFetch({ deleted: true });
    await deleteProvider(providerId);
    expect(calls[1]?.url).toBe(`/api/v1/model-providers/${providerId}/actions/delete`);

    calls = installFetch(provider);
    await updateProvider(providerId, {
      base_url: 'https://new.test/v1',
      credential: { action: 'clear' },
    });
    expect(new Headers(calls[1]?.init?.headers).get('x-csrf-token')).toBe('csrf');

    const testRes = {
      text_stream: { status: 'passed', latency_ms: 1 },
      tool_round_trip: { status: 'not_tested', latency_ms: null },
      usage: { status: 'failed', latency_ms: 2 },
    } as const;
    calls = installFetch(testRes);
    expect(
      await testModel(providerId, {
        base_url: 'https://new.test/v1',
        credential: { action: 'replace', api_key: 'secret' },
        model_id: 'vendor/model',
      }),
    ).toEqual(testRes);
    expect(calls[1]?.url).toBe(`/api/v1/model-providers/${providerId}/actions/test`);

    const connDraft = { base_url: 'https://new.test/v1', credential: { action: 'clear' as const } };
    calls = installFetch({ status: 'passed', latency_ms: 23 });
    expect(await testConnection(providerId, connDraft)).toEqual({
      status: 'passed',
      latency_ms: 23,
    });
    expect(calls[1]?.url).toBe(`/api/v1/model-providers/${providerId}/actions/test-connection`);
    installFetch(null, 409);
    await expect(testConnection(providerId, connDraft)).rejects.toThrow('配置已变化');

    const rtDraft = {
      base_url: 'https://api.openai.com/v1',
      realtime_protocol: 'openai_realtime_ws' as const,
      realtime_ws_url: null,
      realtime_model: 'gpt-realtime-mini',
      credential: { action: 'keep' as const },
    };
    calls = installFetch({ status: 'passed', protocol: 'openai_realtime_ws', latency_ms: 42 });
    expect(await testRealtime(providerId, rtDraft)).toEqual({
      status: 'passed',
      protocol: 'openai_realtime_ws',
      latency_ms: 42,
    });
    expect(calls[1]?.url).toBe(`/api/v1/model-providers/${providerId}/actions/test-realtime`);

    calls = installFetch({ provider, added_model_ids: ['vendor/model'] });
    await syncModels(providerId);
    expect(JSON.parse(String(calls[1]?.init?.body))).toEqual({});

    const settings = {
      context_window_tokens: 32_768,
      max_output_tokens: 1_024,
      image_input: false,
    };
    calls = installFetch(provider);
    await addModel(providerId, 'vendor/model', settings);
    await updateModelSettings(providerId, 'vendor/model', {
      context_window_tokens: null,
      max_output_tokens: null,
      image_input: null,
    });
    await removeModel(providerId, 'vendor/model');
    expect(
      [calls[1]?.url, calls[3]?.url, calls[5]?.url].map((u) => u?.slice(u.indexOf('/models'))),
    ).toEqual(['/models', '/models/actions/context-window', '/models/actions/remove']);

    calls = installFetch({ ...provider, default_model_id: 'vendor/model' });
    await setDefault(providerId, 'vendor/model');
    expect(calls[1]?.url).toBe(`/api/v1/model-providers/${providerId}/actions/default-model`);
    installFetch(null, 409);
    await expect(setDefault(providerId, null)).rejects.toThrow('配置已变化');

    calls = installFetch(provider, 200, null);
    await expect(setDefault(providerId, null)).rejects.toThrow('CSRF');
    expect(calls.map((c) => c.url)).toEqual(['/api/v1/me']);
  });
});

describe('model settings form helpers and shared catalog', () => {
  const formProvider: ProviderView = { ...provider, models: ['a/one', 'a/two', 'plain'] };

  it('validates presets, drafts, credential binding, dirty/configured state, defaults, and catalog updates', () => {
    expect(availablePresets([], '智谱').map((i) => i.name)).toContain('智谱 BigModel');
    expect(availablePresets([{ ...formProvider, name: '智谱 BigModel' }], 'bigmodel')).toEqual([]);
    expect(
      draftFrom({ ...formProvider, name: 'Z.AI', base_url: '', has_api_key: false }).apiHost,
    ).toBe('https://api.z.ai/api/paas/v4');
    expect(
      draftFrom({ ...formProvider, name: 'Z.AI', base_url: '', has_api_key: true }).apiHost,
    ).toBe('');

    const draft = draftFrom(formProvider);
    expect(compareDraft(draft, formProvider).errors).toEqual({});
    expect(
      compareDraft({ ...draft, apiHost: 'https://new.test/v1' }, formProvider).errors.apiKey,
    ).toBeDefined();
    const cleared = compareDraft(
      { ...draft, apiHost: 'https://new.test/v1', credentialAction: 'clear' },
      formProvider,
    );
    expect(cleared.errors).toEqual({});
    expect(cleared.request.credential).toEqual({ action: 'clear' });
    expect(
      compareDraft({ ...draft, realtimeWsUrl: 'wss://relay.example.test/ws' }, formProvider).errors
        .apiKey,
    ).toBeDefined();
    expect(
      compareDraft({ ...draft, realtimeWsUrl: 'https://not-ws.test' }, formProvider).errors
        .realtimeWsUrl,
    ).toBeDefined();

    const unchanged = compareDraft(
      { ...draft, apiHost: ` ${formProvider.base_url} ` },
      formProvider,
    );
    expect(unchanged.dirty).toBe(false);
    expect(unchanged.request.credential).toEqual({ action: 'keep' });
    expect(compareDraft({ ...draft, realtimeProtocol: 'gemini_live_ws' }, formProvider).dirty).toBe(
      true,
    );
    expect(isConfigured({ ...formProvider, base_url: '' })).toBe(false);
    expect(isConfigured({ ...formProvider, has_api_key: false })).toBe(true);

    expect(selectionAfterDefaultChange({ provider_id: 'other', model_id: 'm' }, 'p', null)).toEqual(
      { provider_id: 'other', model_id: 'm' },
    );
    expect(
      selectionAfterDefaultChange({ provider_id: 'p', model_id: 'a/one' }, 'p', null),
    ).toBeNull();
    expect(validateModelId(' a/one ', formProvider)).not.toBeNull();
    expect(validateModelId('b/new', formProvider)).toBeNull();
    expect(groupModels(formProvider)).toEqual([
      { group: 'a', models: ['a/one', 'a/two'] },
      { group: 'Example', models: ['plain'] },
    ]);

    const snap = {
      items: [provider],
      default_selection: { provider_id: providerId, model_id: 'vendor/model' },
    };
    expect(
      replaceCatalogProvider(snap, { ...provider, default_model_id: 'vendor/model' }, () => null)
        .default_selection,
    ).toBeNull();
    expect(removeCatalogProvider(snap, providerId)).toEqual({ items: [], default_selection: null });
  });
});

async function mountCatalogSettings() {
  let vm!: ReturnType<typeof useModelSettings>;
  let imageInput: boolean | null = null;
  let key = 'first';
  let editing = true;
  function Settings({ configOpen }: { configOpen: boolean }) {
    vm = useModelSettings(configOpen);
    return null;
  }
  function ComposerCapabilities() {
    imageInput = useMultimodalCapabilities(null).modelImageInput;
    return null;
  }
  const tree = () =>
    createElement(
      ModelCatalogProvider,
      null,
      createElement(
        Fragment,
        null,
        createElement(ComposerCapabilities),
        createElement(Settings, { key, configOpen: editing }),
      ),
    );
  const { root } = await dom.mount(tree());
  return {
    get vm() {
      return vm;
    },
    get imageInput() {
      return imageInput;
    },
    remount: () =>
      act(async () => {
        key = 'second';
        root.render(tree());
      }),
    setEditing: (open: boolean) =>
      act(async () => {
        editing = open;
        root.render(tree());
      }),
  };
}

it('uses unsaved changes for each probe and updates saved configuration only on save or clear', async () => {
  let saved = provider;
  const writes: Array<{ action: string; body: Record<string, unknown> }> = [];
  const connectionResult = { status: 'passed', latency_ms: 1 } as const;
  const realtimeResult = { ...connectionResult, protocol: 'openai_realtime_ws' } as const;
  const modelResult = {
    text_stream: connectionResult,
    tool_round_trip: { status: 'not_tested', latency_ms: null },
    usage: connectionResult,
  } as const;
  dom.install({
    fetch: async (input, init) => {
      const url = String(input);
      if (url.endsWith('/me')) return meEnvelope({ id: providerId });
      if (url.endsWith('/model-providers'))
        return okEnvelope({ items: [saved], default_selection: null });
      const action = url.split('/').at(-1)!;
      const body = JSON.parse(String(init?.body));
      writes.push({ action, body });
      if (action === 'test-connection') return okEnvelope(connectionResult);
      if (action === 'test-realtime') return okEnvelope(realtimeResult);
      if (action === 'test') return okEnvelope(modelResult);
      if (action === 'update') {
        const { credential, ...config } = body;
        saved = { ...saved, ...config, has_api_key: credential.action === 'replace' };
        return okEnvelope(saved);
      }
      throw new Error(`Unexpected: ${url}`);
    },
  });

  const settings = await mountCatalogSettings();
  await act(async () => settings.vm.edit('apiHost', 'https://discarded.test/v1'));
  await settings.setEditing(false);
  await settings.setEditing(true);
  expect(settings.vm.draft?.apiHost).toBe('https://discarded.test/v1');
  await act(async () => settings.vm.reset());
  expect(settings.vm.draft?.apiHost).toBe(provider.base_url);
  expect(settings.vm.dirty).toBe(false);
  expect(writes).toEqual([]);

  await act(async () => settings.vm.edit('apiHost', ' https://new.test/v1 '));
  await act(async () => settings.vm.runTest());
  expect(settings.vm.errors.apiKey).toBeDefined();
  expect(writes).toEqual([]);

  await act(async () => settings.vm.edit('apiKey', 'new-key'));
  await act(async () => settings.vm.edit('realtimeProtocol', 'openai_realtime_ws'));
  await act(async () => settings.vm.edit('realtimeWsUrl', ' wss://new.test/realtime '));
  await act(async () => settings.vm.runTest());
  await act(async () => settings.vm.runModelTest('vendor/model'));
  await act(async () => settings.vm.runRealtimeTest());
  expect(settings.vm.connectionTest).toEqual({ kind: 'ok', result: connectionResult });
  expect(settings.vm.modelTests['vendor/model']).toEqual({ kind: 'ok', result: modelResult });
  expect(settings.vm.realtimeTest).toEqual({ kind: 'ok', result: realtimeResult });
  expect(settings.vm.selected?.base_url).toBe(provider.base_url);
  expect(settings.vm.dirty).toBe(true);

  const connection = {
    base_url: 'https://new.test/v1',
    credential: { action: 'replace', api_key: 'new-key' },
  };
  const realtime = {
    ...connection,
    realtime_protocol: 'openai_realtime_ws',
    realtime_ws_url: 'wss://new.test/realtime',
    realtime_model: null,
  };
  expect(writes).toEqual([
    { action: 'test-connection', body: connection },
    { action: 'test', body: { ...connection, model_id: 'vendor/model' } },
    { action: 'test-realtime', body: realtime },
  ]);

  await act(async () => settings.vm.save());
  expect(writes.at(-1)).toEqual({ action: 'update', body: realtime });
  expect(settings.vm.selected?.base_url).toBe(connection.base_url);
  expect(settings.vm.draft?.apiKey).toBe('');
  expect(settings.vm.dirty).toBe(false);

  await act(async () => settings.vm.clearKey());
  expect(writes.at(-1)).toEqual({ action: 'update', body: { credential: { action: 'clear' } } });
  expect(settings.vm.selected?.has_api_key).toBe(false);
});

describe('model readiness, pre-admission guidance, and catalog race protection', () => {
  const enabledProvider: ProviderView = {
    id: providerId,
    name: 'OpenAI',
    enabled: true,
    base_url: 'https://api.openai.com/v1',
    has_api_key: true,
    key_hint: null,
    default_model_id: 'gpt-5',
    models: ['gpt-5', 'gpt-5-mini'],
    model_context_windows: {},
  };

  it.each([
    { enabled: true, host: 'http://localhost:8000', models: ['local'], eligible: true },
    { enabled: false, host: 'http://localhost:8000', models: ['local'], eligible: false },
    { enabled: true, host: '  ', models: ['local'], eligible: false },
    { enabled: true, host: 'http://localhost:8000', models: [], eligible: false },
  ])(
    'shares eligibility across canSetDefault and resolveModelReadiness ($enabled, $host)',
    ({ enabled, host, models, eligible }) => {
      const p = {
        ...enabledProvider,
        enabled,
        models: [...models],
        base_url: host,
        has_api_key: false,
      };
      const sel = { provider_id: p.id, model_id: 'local' };
      expect(canSetDefault(p, 'local')).toBe(eligible);
      expect(resolveModelReadiness({ items: [p], default_selection: sel }).status).toBe(
        eligible ? 'ready' : 'no_provider',
      );
      expect(resolveModelReadiness({ items: [p], default_selection: sel }, sel).status).toBe(
        eligible ? 'ready' : 'bot_model_unavailable',
      );
    },
  );

  it('classifies readiness states, 409 admission conflicts, composer guidance, and ModelSetupGuide', async () => {
    expect(
      resolveModelReadiness({
        items: [{ ...enabledProvider, default_model_id: null }],
        default_selection: null,
      }),
    ).toEqual({ status: 'no_default', providerCount: 1 });
    expect(
      modelAdmissionConflict(
        new ApiReadError(409, 'STATE_CONFLICT', 'r1', 'model selection required'),
      ),
    ).toBe('missing');
    expect(
      modelAdmissionConflict(
        new ApiReadError(409, 'STATE_CONFLICT', 'r2', 'model selection unavailable'),
      ),
    ).toBe('unavailable');
    expect(
      modelAdmissionConflict(
        new ApiReadError(409, 'STATE_CONFLICT', 'r3', 'model credential revoked'),
      ),
    ).toBe('revoked');
    expect(
      modelAdmissionConflict(
        new ApiReadError(409, 'STATE_CONFLICT', 'r4', 'conversation has a running Run'),
      ),
    ).toBeNull();
    expect(
      modelAdmissionConflict(new ApiReadError(503, 'HARNESS_UNAVAILABLE', 'r5', '暂不可用')),
    ).toBeNull();

    const conversationId = '22222222-2222-4222-8222-222222222222';
    let rejection = errorEnvelope(409, 'STATE_CONFLICT', 'model version unavailable');
    dom.install({
      fetch: async (input, init) => {
        const { pathname } = new URL(String(input), 'http://web.test');
        if (pathname === '/api/v1/me') return meEnvelope();
        if (pathname === '/api/v1/conversations/messages' && init?.method === 'POST')
          return rejection;
        return okEnvelope({ items: [], next_cursor: null });
      },
    });
    let task!: ConversationTask;
    function Consumer() {
      task = useConversationTask({
        botId: providerId,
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
    expect(task.input).toBe('保留草稿');
    const composer = (t: ConversationTask) =>
      renderToStaticMarkup(createElement(TaskComposer, { botName: 'Bot', task: t }));
    expect(composer({ ...task, error: 'Model unavailable' })).toContain('href="/models"');
    rejection = errorEnvelope(403, 'FORBIDDEN', '无法访问设置 → 模型');
    await act(async () => task.send());
    expect(task.modelConflictKind).toBeNull();
    expect(composer(task)).not.toContain('href="/models"');

    let edited = 0;
    const { container } = await dom.mount(
      createElement(ModelSetupGuide, {
        readiness: { status: 'bot_model_unavailable', modelId: 'old-model' },
        onEditBot: () => {
          edited++;
        },
      }),
    );
    expect(container.querySelector('a[href="/models"]')).not.toBeNull();
    await act(async () => void container.querySelector<HTMLButtonElement>('button')!.click());
    expect(edited).toBe(1);
  });

  const secondProviderId = '22222222-2222-4222-8222-222222222222';

  it.each(['pending', 'failed'])(
    'reconciles both providers after a %s default refresh',
    async (readState) => {
      const vision = 'vision-model';
      const text = 'text-model';
      const previousDefault = { provider_id: providerId, model_id: text };
      const nextDefault = { provider_id: providerId, model_id: vision };
      let defaultSelection = previousDefault;
      let firstProvider = {
        ...provider,
        default_model_id: text,
        models: [text, vision],
        model_parameters: {
          [text]: { max_output_tokens: null, image_input: false },
          [vision]: { max_output_tokens: null, image_input: true },
        },
      };
      let secondProvider = { ...provider, id: secondProviderId };
      const defaultResponse = Promise.withResolvers<Response>();
      const toggleResponse = Promise.withResolvers<Response>();
      const staleRead = Promise.withResolvers<Response>();
      const catalogResponse = () =>
        okEnvelope({ items: [firstProvider, secondProvider], default_selection: defaultSelection });
      const reads: Response[] = [];

      dom.install({
        fetch: async (input) => {
          const url = String(input);
          if (url.endsWith('/me')) return meEnvelope({ id: providerId });
          if (url.endsWith('/model-providers')) {
            reads.push(catalogResponse());
            return reads.length === 2 ? staleRead.promise : reads.at(-1)!;
          }
          if (url.endsWith(`/model-providers/${providerId}/actions/default-model`)) {
            firstProvider = { ...firstProvider, default_model_id: vision };
            defaultSelection = nextDefault;
            return defaultResponse.promise;
          }
          if (url.endsWith(`/model-providers/${secondProviderId}/actions/update`))
            return toggleResponse.promise;
          throw new Error(`Unexpected: ${url}`);
        },
      });

      const settings = await mountCatalogSettings();
      expect(settings.imageInput).toBe(false);
      let oldWrite!: Promise<void>;
      await act(async () => {
        oldWrite = settings.vm.setDefault(vision);
      });
      await settings.remount();
      await act(async () => settings.vm.select(secondProviderId));
      await act(async () => settings.vm.edit('apiHost', 'https://unsaved.second.test/v1'));
      let newWrite!: Promise<void>;
      await act(async () => {
        newWrite = settings.vm.setEnabled(false, secondProviderId);
      });
      await act(async () => {
        defaultResponse.resolve(okEnvelope(firstProvider));
        await oldWrite;
      });
      expect(reads).toHaveLength(2);
      if (readState === 'failed') {
        await act(async () => staleRead.resolve(Response.error()));
        expect(settings.imageInput).toBeNull();
      }
      secondProvider = { ...secondProvider, enabled: false };
      await act(async () => {
        toggleResponse.resolve(okEnvelope(secondProvider));
        await newWrite;
      });
      if (readState === 'pending') await act(async () => staleRead.resolve(reads[1]!));

      expect(settings.vm.selection).toEqual(nextDefault);
      expect(settings.vm.selected?.id).toBe(secondProviderId);
      expect(settings.vm.selected?.enabled).toBe(false);
      expect(settings.vm.draft?.apiHost).toBe('https://unsaved.second.test/v1');
      expect(settings.imageInput).toBe(true);
      expect(reads).toHaveLength(3);
    },
  );

  it('keeps one selectable provider when a refresh sees the creation before the POST returns', async () => {
    const created = { ...provider, id: secondProviderId, base_url: '' };
    const configured = { ...created, base_url: 'https://configured.test/v1' };
    const oldResponse = Promise.withResolvers<Response>();
    const createResponse = Promise.withResolvers<Response>();
    let items = [provider];
    let reads = 0;
    dom.install({
      fetch: async (input, init) => {
        const url = String(input);
        if (url.endsWith('/me')) return meEnvelope({ id: providerId });
        if (url.endsWith('/model-providers')) {
          if (init?.method === 'POST') {
            items = [...items, configured];
            return createResponse.promise;
          }
          reads++;
          return okEnvelope({ items, default_selection: null });
        }
        if (url.endsWith(`/model-providers/${providerId}/actions/update`)) {
          items = [{ ...provider, enabled: false }];
          return oldResponse.promise;
        }
        throw new Error(`Unexpected: ${url}`);
      },
    });

    const settings = await mountCatalogSettings();
    let oldWrite!: Promise<void>;
    await act(async () => {
      oldWrite = settings.vm.setEnabled(false);
    });
    await settings.remount();
    let create!: Promise<boolean>;
    await act(async () => {
      create = settings.vm.addProvider('New provider');
    });
    await act(async () => {
      oldResponse.resolve(okEnvelope({ ...provider, enabled: false }));
      await oldWrite;
    });
    expect(settings.vm.providers.map((item) => item.id)).toEqual([providerId, secondProviderId]);
    await act(async () => {
      createResponse.resolve(okEnvelope(created));
      expect(await create).toBe(true);
    });

    expect(settings.vm.providers.map((item) => item.id)).toEqual([providerId, secondProviderId]);
    expect(settings.vm.selected?.id).toBe(secondProviderId);
    expect(settings.vm.draft?.apiHost).toBe(configured.base_url);
    expect(reads).toBe(2);
  });

  it.each([
    { oldCommit: 'before', oldResponseFirst: false },
    { oldCommit: 'after', oldResponseFirst: false },
    { oldCommit: 'after', oldResponseFirst: true },
  ])(
    'reconciles same-provider saves (old commits $oldCommit new; old response first: $oldResponseFirst)',
    async ({ oldCommit, oldResponseFirst }) => {
      let saved = {
        ...provider,
        has_api_key: false,
        models: [] as string[],
        base_url: 'https://old.example',
      };
      const firstResponse = Promise.withResolvers<Response>();
      const secondResponse = Promise.withResolvers<Response>();
      let updates = 0;
      let reads = 0;
      dom.install({
        url: 'http://web.test/',
        fetch: async (input, init) => {
          const url = String(input);
          if (url.endsWith('/me')) return meEnvelope({ id: providerId, csrfToken: 'csrf' });
          if (url.endsWith('/model-providers')) {
            reads++;
            return okEnvelope({ items: [saved], default_selection: null });
          }
          if (url.endsWith('/actions/update')) {
            const response = { ...saved, base_url: JSON.parse(String(init?.body)).base_url };
            if (++updates === 1) {
              if (oldCommit === 'before') saved = response;
              return firstResponse.promise;
            }
            saved = response;
            return oldResponseFirst ? secondResponse.promise : okEnvelope(saved);
          }
          throw new Error(`Unexpected: ${url}`);
        },
      });
      const settings = await mountCatalogSettings();
      await act(async () => settings.vm.edit('apiHost', 'https://first.example'));
      let first!: Promise<void>;
      await act(async () => {
        first = settings.vm.save();
      });
      await settings.remount();
      await act(async () => settings.vm.edit('apiHost', 'https://second.example'));
      let second!: Promise<void>;
      await act(async () => {
        second = settings.vm.save();
        if (!oldResponseFirst) await second;
      });
      const secondSaved = saved;
      if (!oldResponseFirst) {
        expect(settings.vm.selected?.base_url).toBe('https://second.example');
        expect(reads).toBe(1);
        await act(async () => settings.vm.edit('apiHost', 'https://unsaved.example'));
      }
      if (oldCommit === 'after') saved = { ...saved, base_url: 'https://first.example' };
      await act(async () => {
        firstResponse.resolve(okEnvelope({ ...saved, base_url: 'https://first.example' }));
        await first;
      });
      if (oldResponseFirst) {
        expect(settings.vm.selected?.base_url).toBe('https://first.example');
        await act(async () => {
          secondResponse.resolve(okEnvelope(secondSaved));
          await second;
        });
      }
      expect(settings.vm.selected?.base_url).toBe(saved.base_url);
      expect(settings.vm.draft?.apiHost).toBe(
        oldResponseFirst ? saved.base_url : 'https://unsaved.example',
      );
    },
  );
});

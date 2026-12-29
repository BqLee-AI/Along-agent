import { describe, expect, it } from 'bun:test';
import { act, createElement, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { ProviderListSchema } from '@along/contracts';
import {
  isBinaryOnlyChatFile,
  messageAttachmentDownloadUrl,
  resolveBinaryAttachmentType,
  uploadChatAttachment,
  validateAttachmentBatchCounts,
  type StagedChatAttachment,
} from '../src/features/conversations/model/chat-attachments';
import { buildAdmissionMessageBody } from '../src/features/conversations/model/task';
import {
  useConversationTask,
  type ConversationTask,
} from '../src/features/conversations/viewmodel/use-conversation-task';
import { useWorkspaceRegistration } from '../src/features/conversations/viewmodel/use-workspace-registration';
import { resolveModelImageInput } from '../src/features/model-settings/model/model-readiness';
import { createDomHarness } from './helpers/dom';
import { okEnvelope } from './helpers/envelopes';

const botId = '55555555-5555-4555-8555-555555555555';
const convA = '11111111-1111-4111-8111-111111111111';
const convB = '22222222-2222-4222-8222-222222222222';
const providerId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

describe('multimodal chat attachment helpers', () => {
  it.each([
    [{ name: 'chart.PNG', type: '' }, { contentType: 'image/png', kind: 'image' }, true],
    [
      { name: 'report.pdf', type: 'application/pdf' },
      { contentType: 'application/pdf', kind: 'pdf' },
      true,
    ],
    [
      { name: 'budget.xlsx', type: '' },
      {
        contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        kind: 'xlsx',
      },
      true,
    ],
    [
      { name: 'spec.docx', type: '' },
      {
        contentType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        kind: 'docx',
      },
      true,
    ],
    [{ name: 'any.csv', type: 'text/csv' }, { contentType: 'text/csv', kind: 'csv' }, false],
    [{ name: 'vector.svg', type: 'image/svg+xml' }, null, false],
    [{ name: 'anim.gif', type: 'image/gif' }, null, false],
    [{ name: 'note.md', type: 'text/markdown' }, null, false],
  ] as const)('classifies %j', (file, expectedType, binaryOnly) => {
    expect(resolveBinaryAttachmentType(file)).toEqual(expectedType);
    expect(isBinaryOnlyChatFile(file)).toBe(binaryOnly);
  });

  it('enforces max 4 images / 5 total attachments, admission payload order, model image_input, and download URL', () => {
    const mk = (i: number, kind: StagedChatAttachment['kind']): StagedChatAttachment => ({
      objectId: `00000000-0000-4000-8000-00000000000${i}`,
      filename: `f${i}.${kind === 'image' ? 'png' : kind}`,
      contentType: kind === 'image' ? 'image/png' : 'application/pdf',
      byteSize: 128,
      kind,
    });
    const fourImages = [1, 2, 3, 4].map((i) => mk(i, 'image'));
    expect(() =>
      validateAttachmentBatchCounts(fourImages, [
        new File(['x'], 'extra.png', { type: 'image/png' }),
      ]),
    ).toThrow('4');
    expect(() =>
      validateAttachmentBatchCounts(fourImages, [
        new File(['%PDF'], 'ok.pdf', { type: 'application/pdf' }),
      ]),
    ).not.toThrow();
    expect(() =>
      validateAttachmentBatchCounts(
        [1, 2, 3, 4, 5].map((i) => mk(i, 'pdf')),
        [new File(['x'], '6.csv', { type: 'text/csv' })],
      ),
    ).toThrow('5');

    const body = buildAdmissionMessageBody({
      text: 'Compare',
      conversationId: '33333333-3333-4333-8333-333333333333',
      intent: 'chat',
      idempotencyKey: '44444444-4444-4444-8444-444444444444',
      files: [{ name: 'ignored.txt', text: 'old' }],
      attachmentIds: [convB, convA],
    });
    expect(body.attachment_ids).toEqual([convB, convA]);
    expect(body.files).toBeUndefined();

    const snapshot = ProviderListSchema.parse({
      default_selection: { provider_id: providerId, model_id: 'text-only' },
      items: [
        {
          id: providerId,
          name: 'Test',
          base_url: 'https://api.example/v1',
          has_api_key: true,
          key_hint: null,
          default_model_id: 'text-only',
          enabled: true,
          models: ['text-only', 'vision-pro', 'undeclared'],
          model_context_windows: { 'text-only': 128_000, 'vision-pro': 128_000 },
          model_parameters: {
            'text-only': { max_output_tokens: 4096, image_input: false },
            'vision-pro': { max_output_tokens: 4096, image_input: true },
          },
        },
      ],
    });
    expect(resolveModelImageInput(snapshot, null)).toBe(false);
    expect(
      resolveModelImageInput(snapshot, { provider_id: providerId, model_id: 'vision-pro' }),
    ).toBe(true);
    expect(
      resolveModelImageInput(snapshot, { provider_id: providerId, model_id: 'undeclared' }),
    ).toBe(null);
    expect(messageAttachmentDownloadUrl('conv-1', 'msg-2', 'att-3')).toBe(
      '/api/v1/conversations/conv-1/messages/msg-2/attachments/att-3',
    );
  });

  it('performs reserve/PUT/commit upload and hands the object to the draft', async () => {
    const calls: Array<{ url: string; method: string; body?: unknown }> = [];
    const okFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      calls.push({ url, method, body: init?.body });
      if (url === '/api/v1/storage/uploads')
        return okEnvelope({
          object_id: convA,
          upload_url: 'https://storage.example/u/1',
          method: 'PUT',
          headers: { 'content-type': 'application/pdf' },
        });
      if (url === 'https://storage.example/u/1') return new Response(null, { status: 200 });
      if (url === `/api/v1/storage/uploads/${convA}/commit`)
        return okEnvelope({ object_id: convA, status: 'committed' });
      throw new Error(`Unexpected: ${method} ${url}`);
    }) as typeof fetch;

    const file = new File(['%PDF-1.4 hello'], 'summary.pdf', { type: 'application/pdf' });
    expect(await uploadChatAttachment(file, 'csrf', undefined, okFetch)).toEqual({
      objectId: convA,
      filename: 'summary.pdf',
      contentType: 'application/pdf',
      byteSize: file.size,
      kind: 'pdf',
    });
    expect(JSON.parse(String(calls[0]!.body))).toMatchObject({
      category: 'attachment',
      filename: 'summary.pdf',
      sha256: expect.stringMatching(/^[a-f0-9]{64}$/),
    });

    expect(calls.map((call) => call.method)).toEqual(['POST', 'PUT', 'POST']);
  });

  it.each(['PUT cancelled', 'commit cancelled', 'commit response lost'] as const)(
    'reclaims a reserved object when %s without passing the upload signal',
    async (failure) => {
      const ctrl = new AbortController();
      const error =
        failure === 'commit response lost'
          ? new TypeError('commit response lost')
          : new DOMException('Aborted', 'AbortError');
      const deleteCalls: Array<{ url: string; signal: AbortSignal | null | undefined }> = [];
      const failedFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = (init?.method ?? 'GET').toUpperCase();
        if (url === '/api/v1/storage/uploads')
          return okEnvelope({
            object_id: convB,
            upload_url: 'https://storage.example/u/2',
            method: 'PUT',
            headers: { 'content-type': 'application/pdf' },
          });
        if (url === 'https://storage.example/u/2') {
          if (failure === 'PUT cancelled') {
            ctrl.abort();
            throw error;
          }
          return new Response(null, { status: 200 });
        }
        if (url === `/api/v1/storage/uploads/${convB}/commit` && failure !== 'PUT cancelled') {
          if (failure === 'commit cancelled') ctrl.abort();
          throw error;
        }
        if (url === `/api/v1/storage/objects/${convB}` && method === 'DELETE') {
          deleteCalls.push({ url, signal: init?.signal });
          return okEnvelope({ object_id: convB, status: 'deleted' });
        }
        throw new Error(`Unexpected: ${method} ${url}`);
      }) as typeof fetch;

      const file = new File(['%PDF-1.4 hello'], 'summary.pdf', { type: 'application/pdf' });
      await expect(uploadChatAttachment(file, 'csrf', ctrl.signal, failedFetch)).rejects.toBe(
        error,
      );
      expect(deleteCalls).toEqual([{ url: `/api/v1/storage/objects/${convB}`, signal: undefined }]);
    },
  );
});

describe('document draft workspace selection', () => {
  it('does not revive a revoked choice and distinguishes failed registration from missing registration', async () => {
    const dom = createDomHarness();
    const grants = ['a', 'b'];
    const workspace = (id: string) => ({
      workspace_id: id,
      label: id,
      readable_paths: [],
      writable_paths: [],
    });
    let response = () => okEnvelope({ items: grants.map(workspace) });
    dom.install({ fetch: () => response() });

    let draft!: {
      id: string;
      select: (id: string) => void;
      workspaceState: string;
      readWorkspaces: () => Promise<void>;
    };
    function Host({ authorized }: { authorized: readonly string[] }) {
      const [id, select] = useState('a');
      draft = { ...useWorkspaceRegistration('document', select, authorized), id, select };
      return null;
    }

    try {
      const { root } = await dom.mount(createElement(Host, { authorized: grants }));
      expect(draft.workspaceState).toBe('ready');
      expect(draft.id).toBe('a');
      await act(async () => root.render(createElement(Host, { authorized: ['b'] })));
      await act(async () => root.render(createElement(Host, { authorized: grants })));
      expect(draft.id).toBe('');

      await act(async () => draft.select('a'));
      response = () => new Response(null, { status: 503 });
      await act(async () => draft.readWorkspaces());
      expect(draft.workspaceState).toBe('error');
      expect(draft.id).toBe('a');

      response = () => okEnvelope({ items: grants.map(workspace) });
      await act(async () => draft.readWorkspaces());
      expect(draft.workspaceState).toBe('ready');
      expect(draft.id).toBe('a');

      response = () => okEnvelope({ items: [workspace('b')] });
      await act(async () => draft.readWorkspaces());
      expect(draft.id).toBe('');
      response = () => okEnvelope({ items: grants.map(workspace) });
      await act(async () => draft.readWorkspaces());
      expect(draft.id).toBe('');
    } finally {
      await dom.cleanup();
    }
  });
});

describe('useConversationTask attachment lifecycle & orphan cleanup', () => {
  async function flush() {
    await act(async () => {
      for (let i = 0; i < 20; i++) await Promise.resolve();
    });
  }

  async function withAttachmentHookFixture(
    options: {
      onSecondUploadReserve?: (resolve: () => void, reject: (e: Error) => void) => void;
      onSendStream?: () => Promise<Response> | Response;
    },
    runTest: (ctx: {
      getTask: () => ConversationTask;
      selectConversation: (id: string) => Promise<void>;
      deletedIds: string[];
      createdUrls: string[];
      revokedUrls: string[];
    }) => Promise<void>,
  ) {
    const dom = createDomHarness();
    const origCreate = URL.createObjectURL;
    const origRevoke = URL.revokeObjectURL;
    let uploads = 0;
    let urls = 0;
    const deletedIds: string[] = [];
    const createdUrls: string[] = [];
    const revokedUrls: string[] = [];

    URL.createObjectURL = (() => {
      const u = `blob:mock-${++urls}`;
      createdUrls.push(u);
      return u;
    }) as typeof URL.createObjectURL;
    URL.revokeObjectURL = ((u: string) => {
      revokedUrls.push(u);
    }) as typeof URL.revokeObjectURL;

    const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const rawUrl =
        typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const pathname = new URL(rawUrl, 'http://localhost').pathname;
      const method = (init?.method ?? 'GET').toUpperCase();
      if (pathname === '/api/v1/me')
        return okEnvelope({
          user: { id: '77777777-7777-4777-8777-777777777777', display_name: 'Owner' },
          csrf_token: 'csrf-1',
          confirmed_timezone: 'Asia/Shanghai',
          storage_enabled: true,
        });
      if (pathname === '/api/v1/model-providers')
        return okEnvelope({
          default_selection: { provider_id: providerId, model_id: 'vision-pro' },
          items: [
            {
              id: providerId,
              name: 'V',
              base_url: 'https://api.example/v1',
              has_api_key: true,
              key_hint: null,
              default_model_id: 'vision-pro',
              enabled: true,
              models: ['vision-pro'],
              model_context_windows: { 'vision-pro': 128_000 },
              model_parameters: { 'vision-pro': { max_output_tokens: 4096, image_input: true } },
            },
          ],
        });
      if (
        (pathname.endsWith('/runs') ||
          pathname.endsWith('/events') ||
          pathname.endsWith('/messages')) &&
        method === 'GET'
      )
        return okEnvelope({ items: [], next_cursor: null });
      if (/\/runs\/[^/]+$/.test(pathname))
        return okEnvelope({
          run_id: pathname.split('/').pop()!,
          conversation_id: convA,
          execution: 'harness',
          model_selection: { state: 'legacy_unavailable' },
          status: 'done',
          attempt_id: '88888888-8888-4888-8888-888888888888',
          attempt_no: 1,
          waiting: null,
          can_resume: false,
          execution_lifecycle: 'request-bound',
          pause: null,
        });
      if (pathname.endsWith('/opening'))
        return okEnvelope({ pending: false, conversation_id: convA });
      if (pathname === '/api/v1/storage/uploads' && method === 'POST') {
        const idx = ++uploads;
        if (idx === 2 && options.onSecondUploadReserve)
          await new Promise<void>((res, rej) => options.onSecondUploadReserve!(res, rej));
        return okEnvelope({
          object_id: `00000000-0000-4000-8000-00000000000${idx}`,
          upload_url: `https://storage.example/put/${idx}`,
          method: 'PUT',
          headers: { 'content-type': 'image/png' },
        });
      }
      if (rawUrl.startsWith('https://storage.example/put/'))
        return new Response(null, { status: 200 });
      if (pathname.endsWith('/commit') && method === 'POST')
        return okEnvelope({ object_id: pathname.split('/')[5]!, status: 'committed' });
      if (pathname.startsWith('/api/v1/storage/objects/') && method === 'DELETE') {
        deletedIds.push(pathname.split('/')[5]!);
        return okEnvelope({ deleted: true });
      }
      if (pathname === '/api/v1/conversations/messages' && method === 'POST') {
        return options.onSendStream
          ? options.onSendStream()
          : new Response('event: thread.completed\ndata: {}\n\n', {
              status: 200,
              headers: { 'content-type': 'text/event-stream' },
            });
      }
      throw new Error(`Unexpected: ${method} ${pathname}`);
    }) as typeof fetch;

    dom.install({ url: 'http://web.test/', fetch: mockFetch });
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    let currentTask!: ConversationTask;
    function Host(props: { conversationId: string }) {
      currentTask = useConversationTask({
        botId,
        conversationId: props.conversationId,
        toolIds: [],
        workspaceIds: [],
      });
      return createElement('div');
    }
    try {
      await act(async () => root.render(createElement(Host, { conversationId: convA })));
      await flush();
      await runTest({
        getTask: () => currentTask,
        selectConversation: async (nextId) => {
          await act(async () => root.render(createElement(Host, { conversationId: nextId })));
          await flush();
        },
        deletedIds,
        createdUrls,
        revokedUrls,
      });
    } finally {
      await act(async () => root.unmount());
      container.remove();
      URL.createObjectURL = origCreate;
      URL.revokeObjectURL = origRevoke;
      await dom.cleanup();
    }
  }

  it('discards stale multi-file upload catch after conversation switch and cleans up first object + preview URL', async () => {
    let rejectSecond!: (e: Error) => void;
    let secondStarted!: () => void;
    const secondReady = new Promise<void>((r) => {
      secondStarted = r;
    });

    await withAttachmentHookFixture(
      {
        onSecondUploadReserve: (_res, rej) => {
          rejectSecond = rej;
          secondStarted();
        },
      },
      async ({ getTask, selectConversation, deletedIds, createdUrls, revokedUrls }) => {
        let uploadPromise!: Promise<void>;
        await act(async () => {
          uploadPromise = getTask().addAttachments([
            new File(['1'], 'one.png', { type: 'image/png' }),
            new File(['2'], 'two.png', { type: 'image/png' }),
          ]);
          await secondReady;
        });
        await selectConversation(convB);
        rejectSecond(new Error('network error'));
        await act(async () => {
          await uploadPromise;
        });
        await flush();
        expect(getTask().attachments).toEqual([]);
        expect(createdUrls).toEqual(['blob:mock-1']);
        expect(revokedUrls).toEqual(['blob:mock-1']);
        expect(deletedIds).toEqual(['00000000-0000-4000-8000-000000000001']);
      },
    );
  });

  it('deletes abandoned unbound attachments on switch, protects uncertain pendingSend, and revokes live preview URLs after admission', async () => {
    await withAttachmentHookFixture({}, async ({ getTask, selectConversation, deletedIds }) => {
      await act(async () => {
        await getTask().addAttachments([
          new File(['%PDF'], 'abandoned.pdf', { type: 'application/pdf' }),
        ]);
      });
      await selectConversation(convB);
      expect(deletedIds).toEqual(['00000000-0000-4000-8000-000000000001']);
    });

    await withAttachmentHookFixture(
      {
        onSendStream: async () => {
          throw new Error('network drop');
        },
      },
      async ({ getTask, selectConversation, deletedIds }) => {
        await act(async () => {
          await getTask().addAttachments([
            new File(['%PDF'], 'uncertain.pdf', { type: 'application/pdf' }),
          ]);
        });
        await act(async () => getTask().setInput('Inspect'));
        await act(async () => {
          await getTask().send();
        });
        await flush();
        expect(getTask().sendUncertain).toBe(true);
        await selectConversation(convB);
        expect(deletedIds).toEqual([]);
      },
    );

    const runId = '99999999-9999-4999-8999-999999999999';
    await withAttachmentHookFixture(
      {
        onSendStream: async () =>
          new Response(
            `event: thread.started\ndata: ${JSON.stringify({ protocol_version: 'v2', seq: 1, type: 'thread.started', request_id: 'r1', payload: { conversation_id: convA, run_id: runId, stream_protocol_version: 'v2', ruleset_id: 'rules-v1', tzdb_version: '2026a', authorization_revision: 'delegation/1', execution_lifecycle: 'request-bound' } })}\n\nevent: thread.completed\ndata: ${JSON.stringify({ protocol_version: 'v2', seq: 2, type: 'thread.completed', request_id: 'r1', payload: { conversation_id: convA, run_id: runId, approval_id: null, goal_result: { status: 'completed', outcomes: [], clarification: null, answer: 'done' } } })}\n\n`,
            { status: 200, headers: { 'content-type': 'text/event-stream' } },
          ),
      },
      async ({ getTask, deletedIds, createdUrls, revokedUrls }) => {
        await act(async () => {
          await getTask().addAttachments([new File(['png'], 'photo.png', { type: 'image/png' })]);
        });
        expect(createdUrls).toEqual(['blob:mock-1']);
        await act(async () => getTask().setInput('Look'));
        await act(async () => {
          await getTask().send();
        });
        await flush();
        expect(deletedIds).toEqual([]);
        expect(getTask().liveAttachments).toEqual([]);
        expect(revokedUrls).toEqual(['blob:mock-1']);
      },
    );
  });
});

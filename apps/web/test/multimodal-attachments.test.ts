import { describe, expect, it } from 'bun:test';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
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
import { resolveModelImageInput } from '../src/features/model-settings/model/model-readiness';
import { ProviderListSchema } from '@along/contracts';
import { createDomHarness } from './helpers/dom';
import { okEnvelope } from './helpers/envelopes';

describe('Web multimodal chat attachment helpers (#399 Phase 1)', () => {
  it('classifies supported image and office formats and rejects unsupported formats', () => {
    expect(resolveBinaryAttachmentType({ name: 'chart.PNG', type: '' })).toEqual({
      contentType: 'image/png',
      kind: 'image',
    });
    expect(resolveBinaryAttachmentType({ name: 'report.pdf', type: 'application/pdf' })).toEqual({
      contentType: 'application/pdf',
      kind: 'pdf',
    });
    expect(resolveBinaryAttachmentType({ name: 'budget.xlsx', type: '' })).toEqual({
      contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      kind: 'xlsx',
    });
    expect(resolveBinaryAttachmentType({ name: 'spec.docx', type: '' })).toEqual({
      contentType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      kind: 'docx',
    });
    expect(resolveBinaryAttachmentType({ name: 'any-cols.csv', type: 'text/csv' })).toEqual({
      contentType: 'text/csv',
      kind: 'csv',
    });
    expect(resolveBinaryAttachmentType({ name: 'vector.svg', type: 'image/svg+xml' })).toBeNull();
    expect(resolveBinaryAttachmentType({ name: 'anim.gif', type: 'image/gif' })).toBeNull();

    expect(isBinaryOnlyChatFile({ name: 'photo.jpg', type: 'image/jpeg' })).toBe(true);
    expect(isBinaryOnlyChatFile({ name: 'doc.pdf', type: 'application/pdf' })).toBe(true);
    expect(isBinaryOnlyChatFile({ name: 'data.csv', type: 'text/csv' })).toBe(false);
    expect(isBinaryOnlyChatFile({ name: 'note.md', type: 'text/markdown' })).toBe(false);
  });

  it('enforces max 5 total attachments and max 4 images per message', () => {
    const mkStaged = (i: number, kind: StagedChatAttachment['kind']): StagedChatAttachment => ({
      objectId: `00000000-0000-4000-8000-00000000000${i}`,
      filename: `f${i}.${kind === 'image' ? 'png' : kind}`,
      contentType: kind === 'image' ? 'image/png' : 'application/pdf',
      byteSize: 128,
      kind,
    });

    expect(() =>
      validateAttachmentBatchCounts(
        [mkStaged(1, 'image'), mkStaged(2, 'image'), mkStaged(3, 'image'), mkStaged(4, 'image')],
        [new File(['x'], 'extra.png', { type: 'image/png' })],
      ),
    ).toThrow('4');

    expect(() =>
      validateAttachmentBatchCounts(
        [mkStaged(1, 'image'), mkStaged(2, 'image'), mkStaged(3, 'image'), mkStaged(4, 'image')],
        [new File(['%PDF-1.4'], 'ok.pdf', { type: 'application/pdf' })],
      ),
    ).not.toThrow();

    expect(() =>
      validateAttachmentBatchCounts(
        [
          mkStaged(1, 'pdf'),
          mkStaged(2, 'pdf'),
          mkStaged(3, 'pdf'),
          mkStaged(4, 'pdf'),
          mkStaged(5, 'pdf'),
        ],
        [new File(['x'], 'sixth.csv', { type: 'text/csv' })],
      ),
    ).toThrow('5');
  });

  it('performs two-stage storage reservation, presigned PUT, and commit with category=attachment', async () => {
    const objectId = '11111111-1111-4111-8111-111111111111';
    const calls: Array<{ url: string; method: string; body?: unknown }> = [];
    const mockFetch: typeof fetch = (async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      const method = init?.method ?? 'GET';
      calls.push({ url, method, body: init?.body });
      if (url === '/api/v1/storage/uploads' && method === 'POST') {
        return new Response(
          JSON.stringify({
            code: 0,
            msg: 'ok',
            request_id: 'req-1',
            data: {
              object_id: objectId,
              upload_url: 'https://storage.example/upload/1',
              method: 'PUT',
              headers: { 'content-type': 'application/pdf' },
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url === 'https://storage.example/upload/1' && method === 'PUT') {
        return new Response(null, { status: 200 });
      }
      if (url === `/api/v1/storage/uploads/${objectId}/commit` && method === 'POST') {
        return new Response(
          JSON.stringify({
            code: 0,
            msg: 'ok',
            request_id: 'req-2',
            data: { object_id: objectId, status: 'committed' },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      throw new Error(`Unexpected fetch: ${method} ${url}`);
    }) as typeof fetch;

    const file = new File(['%PDF-1.4 hello'], 'summary.pdf', { type: 'application/pdf' });
    const staged = await uploadChatAttachment(file, 'csrf-token', undefined, mockFetch);
    expect(staged).toEqual({
      objectId,
      filename: 'summary.pdf',
      contentType: 'application/pdf',
      byteSize: file.size,
      kind: 'pdf',
    });
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      'POST /api/v1/storage/uploads',
      'PUT https://storage.example/upload/1',
      `POST /api/v1/storage/uploads/${objectId}/commit`,
    ]);
    const reservePayload = JSON.parse(String(calls[0]!.body));
    expect(reservePayload.category).toBe('attachment');
    expect(reservePayload.filename).toBe('summary.pdf');
    expect(reservePayload.sha256).toMatch(/^[a-f0-9]{64}$/);
  });

  it('preserves submitted attachment_ids order and keeps attachment_ids mutually exclusive with files', () => {
    const idA = '11111111-1111-4111-8111-111111111111';
    const idB = '22222222-2222-4222-8222-222222222222';
    const body = buildAdmissionMessageBody({
      text: 'Compare both',
      conversationId: '33333333-3333-4333-8333-333333333333',
      intent: 'chat',
      idempotencyKey: '44444444-4444-4444-8444-444444444444',
      files: [{ name: 'ignored.txt', text: 'old' }],
      attachmentIds: [idB, idA],
      skill: null,
      pendingNewsEditionId: null,
      workspaceId: '',
      browserUrl: null,
      ambiguousProposal: null,
      foldChoice: '',
      clarificationReply: false,
      clarificationSourceId: null,
    });
    expect(body.attachment_ids).toEqual([idB, idA]);
    expect(body.files).toBeUndefined();
  });

  it('resolves model image_input capability from active bot or account default selection', () => {
    const providerId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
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
  });

  it('builds encoded owner-only message attachment download URLs', () => {
    expect(messageAttachmentDownloadUrl('conv-1', 'msg-2', 'att-3')).toBe(
      '/api/v1/conversations/conv-1/messages/msg-2/attachments/att-3',
    );
  });

  it('CR2 P2-3: reclaims known reservation.object_id without aborted signal when cancelled during commit response reading', async () => {
    const objectId = '22222222-2222-4222-8222-222222222222';
    const controller = new AbortController();
    const deleteCalls: Array<{ url: string; signalAborted: boolean | undefined }> = [];

    const mockFetch: typeof fetch = (async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      const method = (init?.method ?? 'GET').toUpperCase();
      if (url === '/api/v1/storage/uploads' && method === 'POST') {
        return new Response(
          JSON.stringify({
            code: 0,
            msg: 'ok',
            request_id: 'req-1',
            data: {
              object_id: objectId,
              upload_url: 'https://storage.example/upload/2',
              method: 'PUT',
              headers: { 'content-type': 'application/pdf' },
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url === 'https://storage.example/upload/2' && method === 'PUT') {
        return new Response(null, { status: 200 });
      }
      if (url === `/api/v1/storage/uploads/${objectId}/commit` && method === 'POST') {
        // Simulate cancellation occurring while waiting for/reading the commit response.
        controller.abort();
        throw new DOMException('Aborted during commit', 'AbortError');
      }
      if (url === `/api/v1/storage/objects/${objectId}` && method === 'DELETE') {
        deleteCalls.push({ url, signalAborted: init?.signal?.aborted });
        return new Response(
          JSON.stringify({ code: 0, msg: 'ok', request_id: 'req-del', data: { deleted: true } }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      throw new Error(`Unexpected fetch: ${method} ${url}`);
    }) as typeof fetch;

    const file = new File(['%PDF-1.4 cancelled'], 'cancel.pdf', { type: 'application/pdf' });
    await expect(
      uploadChatAttachment(file, 'csrf-token', controller.signal, mockFetch),
    ).rejects.toThrow();

    // Flush fire-and-forget cleanup promise.
    await Promise.resolve();
    expect(deleteCalls).toEqual([
      { url: `/api/v1/storage/objects/${objectId}`, signalAborted: undefined },
    ]);
  });
});

describe('Web multimodal attachment lifecycle in useConversationTask (P2-1 / P2-2 / P2-3)', () => {
  const botId = '55555555-5555-4555-8555-555555555555';
  const convA = '11111111-1111-4111-8111-111111111111';
  const convB = '22222222-2222-4222-8222-222222222222';
  const providerId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

  async function flushMicrotasks() {
    await act(async () => {
      for (let i = 0; i < 20; i++) await Promise.resolve();
    });
  }

  async function withAttachmentHookFixture(
    options: {
      onSecondUploadReserve?: (resolveSecond: () => void, rejectSecond: (e: Error) => void) => void;
      onSendStream?: () => Promise<Response> | Response;
    },
    runTest: (ctx: {
      getTask: () => ConversationTask;
      selectConversation: (conversationId: string) => Promise<void>;
      unmount: () => Promise<void>;
      deletedIds: string[];
      createdUrls: string[];
      revokedUrls: string[];
    }) => Promise<void>,
  ) {
    const dom = createDomHarness();
    const originalCreateObjectURL = URL.createObjectURL;
    const originalRevokeObjectURL = URL.revokeObjectURL;

    let uploadCounter = 0;
    let urlCounter = 0;
    const deletedIds: string[] = [];
    const createdUrls: string[] = [];
    const revokedUrls: string[] = [];

    URL.createObjectURL = (() => {
      urlCounter += 1;
      const url = `blob:mock-preview-${urlCounter}`;
      createdUrls.push(url);
      return url;
    }) as typeof URL.createObjectURL;
    URL.revokeObjectURL = ((url: string) => {
      revokedUrls.push(url);
    }) as typeof URL.revokeObjectURL;

    const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const rawUrl =
        typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const pathname = new URL(rawUrl, 'http://localhost').pathname;
      const method = (init?.method ?? 'GET').toUpperCase();

      if (pathname === '/api/v1/me' && method === 'GET') {
        return okEnvelope({
          user: {
            id: '77777777-7777-4777-8777-777777777777',
            display_name: 'Owner',
          },
          csrf_token: 'csrf-1',
          confirmed_timezone: 'Asia/Shanghai',
          storage_enabled: true,
        });
      }
      if (pathname === '/api/v1/model-providers' && method === 'GET') {
        return okEnvelope({
          default_selection: { provider_id: providerId, model_id: 'vision-pro' },
          items: [
            {
              id: providerId,
              name: 'Vision',
              base_url: 'https://api.example/v1',
              has_api_key: true,
              key_hint: null,
              default_model_id: 'vision-pro',
              enabled: true,
              models: ['vision-pro'],
              model_context_windows: { 'vision-pro': 128_000 },
              model_parameters: {
                'vision-pro': { max_output_tokens: 4096, image_input: true },
              },
            },
          ],
        });
      }
      if (pathname.endsWith('/runs') && method === 'GET') {
        return okEnvelope({ items: [], next_cursor: null });
      }
      if (/\/api\/v1\/conversations\/[^/]+\/runs\/[^/]+$/.test(pathname) && method === 'GET') {
        const runId = pathname.split('/').pop()!;
        return okEnvelope({
          run_id: runId,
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
      }
      if (
        /\/api\/v1\/conversations\/[^/]+\/runs\/[^/]+\/events$/.test(pathname) &&
        method === 'GET'
      ) {
        return okEnvelope({ items: [], next_cursor: null });
      }
      if (pathname.endsWith('/messages') && method === 'GET') {
        return okEnvelope({ items: [], next_cursor: null });
      }
      if (pathname.endsWith('/opening') && method === 'GET') {
        return okEnvelope({ pending: false, conversation_id: convA });
      }
      if (pathname === '/api/v1/storage/uploads' && method === 'POST') {
        uploadCounter += 1;
        const idx = uploadCounter;
        const objectId = `00000000-0000-4000-8000-00000000000${idx}`;
        if (idx === 2 && options.onSecondUploadReserve) {
          await new Promise<void>((resolve, reject) => {
            options.onSecondUploadReserve!(resolve, reject);
          });
        }
        return okEnvelope({
          object_id: objectId,
          upload_url: `https://storage.example/put/${idx}`,
          method: 'PUT',
          headers: { 'content-type': 'image/png' },
        });
      }
      if (rawUrl.startsWith('https://storage.example/put/') && method === 'PUT') {
        return new Response(null, { status: 200 });
      }
      if (
        pathname.startsWith('/api/v1/storage/uploads/') &&
        pathname.endsWith('/commit') &&
        method === 'POST'
      ) {
        const objectId = pathname.split('/')[5]!;
        return okEnvelope({ object_id: objectId, status: 'committed' });
      }
      if (pathname.startsWith('/api/v1/storage/objects/') && method === 'DELETE') {
        const objectId = pathname.split('/')[5]!;
        deletedIds.push(objectId);
        return okEnvelope({ deleted: true });
      }
      if (pathname === '/api/v1/conversations/messages' && method === 'POST') {
        if (options.onSendStream) return options.onSendStream();
        return new Response('event: thread.completed\ndata: {}\n\n', {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        });
      }
      throw new Error(`Unexpected fetch in attachment lifecycle test: ${method} ${pathname}`);
    }) as typeof fetch;

    dom.install({ url: 'http://web.test/', fetch: mockFetch });
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    let currentTask!: ConversationTask;
    let alive = true;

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
      await act(async () => {
        root.render(createElement(Host, { conversationId: convA }));
      });
      await flushMicrotasks();
      await runTest({
        getTask: () => currentTask,
        selectConversation: async (nextId) => {
          await act(async () => {
            root.render(createElement(Host, { conversationId: nextId }));
          });
          await flushMicrotasks();
        },
        unmount: async () => {
          if (!alive) return;
          alive = false;
          await act(async () => {
            root.unmount();
          });
          await flushMicrotasks();
        },
        deletedIds,
        createdUrls,
        revokedUrls,
      });
    } finally {
      if (alive) {
        await act(async () => {
          root.unmount();
        });
      }
      container.remove();
      URL.createObjectURL = originalCreateObjectURL;
      URL.revokeObjectURL = originalRevokeObjectURL;
      await dom.cleanup();
    }
  }

  it('P2-1: discards stale multi-file upload catch results after conversation switch and cleans up first uploaded object + preview URL', async () => {
    let rejectSecond!: (e: Error) => void;
    let secondStarted!: () => void;
    const secondReady = new Promise<void>((resolve) => {
      secondStarted = resolve;
    });

    await withAttachmentHookFixture(
      {
        onSecondUploadReserve: (_resolve, reject) => {
          rejectSecond = reject;
          secondStarted();
        },
      },
      async ({ getTask, selectConversation, deletedIds, createdUrls, revokedUrls }) => {
        expect(getTask().storageEnabled).toBe(true);
        const f1 = new File(['png1'], 'one.png', { type: 'image/png' });
        const f2 = new File(['png2'], 'two.png', { type: 'image/png' });

        let uploadPromise!: Promise<void>;
        await act(async () => {
          uploadPromise = getTask().addAttachments([f1, f2]);
          await secondReady;
        });

        // Switch from convA to convB while file #2 is still in flight
        await selectConversation(convB);
        rejectSecond(new Error('network error on second file'));
        await act(async () => {
          await uploadPromise;
        });
        await flushMicrotasks();

        // First file from convA MUST NOT bleed into convB
        expect(getTask().attachments).toEqual([]);
        expect(createdUrls).toEqual(['blob:mock-preview-1']);
        expect(revokedUrls).toEqual(['blob:mock-preview-1']);
        expect(deletedIds).toEqual(['00000000-0000-4000-8000-000000000001']);
      },
    );
  });

  it('P2-2: deletes explicitly abandoned unbound attachments on conversation switch, but protects objects referenced by an uncertain pendingSend', async () => {
    // 1) Explicit abandon on conversation switch -> DELETE called
    await withAttachmentHookFixture({}, async ({ getTask, selectConversation, deletedIds }) => {
      const f1 = new File(['%PDF-1.4'], 'abandoned.pdf', { type: 'application/pdf' });
      await act(async () => {
        await getTask().addAttachments([f1]);
      });
      expect(getTask().attachments).toHaveLength(1);
      await selectConversation(convB);
      expect(deletedIds).toEqual(['00000000-0000-4000-8000-000000000001']);
    });

    // 2) Uncertain send (network drop on admission) -> pendingSend protects object from DELETE on switch/unmount
    await withAttachmentHookFixture(
      {
        onSendStream: async () => {
          throw new Error('simulated network drop');
        },
      },
      async ({ getTask, selectConversation, deletedIds }) => {
        const f1 = new File(['%PDF-1.4'], 'uncertain.pdf', { type: 'application/pdf' });
        await act(async () => {
          await getTask().addAttachments([f1]);
        });
        await act(async () => {
          getTask().setInput('Please inspect this PDF');
        });
        await act(async () => {
          await getTask().send();
        });
        await flushMicrotasks();
        expect(getTask().sendUncertain).toBe(true);

        // Switching conversations must NOT delete the object awaiting same-key idempotent retry
        await selectConversation(convB);
        expect(deletedIds).toEqual([]);
      },
    );
  });

  it('P2-3: revokes liveAttachments blob preview URLs when history refresh takes over after admission', async () => {
    await withAttachmentHookFixture(
      {
        onSendStream: async () =>
          new Response(
            `event: thread.started\ndata: ${JSON.stringify({
              protocol_version: 'v2',
              seq: 1,
              type: 'thread.started',
              request_id: 'req-1',
              payload: {
                conversation_id: convA,
                run_id: '99999999-9999-4999-8999-999999999999',
                stream_protocol_version: 'v2',
                ruleset_id: 'rules-v1',
                tzdb_version: '2026a',
                authorization_revision: 'delegation/1',
                execution_lifecycle: 'request-bound',
              },
            })}\n\nevent: thread.completed\ndata: ${JSON.stringify({
              protocol_version: 'v2',
              seq: 2,
              type: 'thread.completed',
              request_id: 'req-1',
              payload: {
                conversation_id: convA,
                run_id: '99999999-9999-4999-8999-999999999999',
                approval_id: null,
                goal_result: {
                  status: 'completed',
                  outcomes: [],
                  clarification: null,
                  answer: 'done',
                },
              },
            })}\n\n`,
            { status: 200, headers: { 'content-type': 'text/event-stream' } },
          ),
      },
      async ({ getTask, deletedIds, createdUrls, revokedUrls }) => {
        const img = new File(['png-bytes'], 'photo.png', { type: 'image/png' });
        await act(async () => {
          await getTask().addAttachments([img]);
        });
        expect(createdUrls).toEqual(['blob:mock-preview-1']);
        await act(async () => {
          getTask().setInput('Look at this photo');
        });
        await act(async () => {
          await getTask().send();
        });
        await flushMicrotasks();

        // Admitted object MUST NOT be deleted as unbound, AND its preview URL MUST be revoked once history refresh clears liveAttachments
        expect(deletedIds).toEqual([]);
        expect(getTask().liveAttachments).toEqual([]);
        expect(revokedUrls).toEqual(['blob:mock-preview-1']);
      },
    );
  });
});

import { expect, test } from 'bun:test';
import {
  createMinutes,
  listSpaces,
  readDocument,
  searchDocuments,
  TencentDocsError,
} from '../src/features/office-connectors/tencent-docs/client.js';

const token = 'synthetic-personal-token';
const spaceId = 'selected-space';
const title = '会议纪要';
const markdown = '# 决定\n\n- [ ] Alice: send the follow-up';
const endpoint = 'https://docs.qq.com/openapi/mcp';
const nodeId = 'created-node-id';
const spaceDocumentUrl = `https://docs.qq.com/space/encoded-space?resourceId=${nodeId}&mode=wiki_mode`;

type CapturedRequest = { url: string; init: RequestInit };
type SearchFile = { file_id: string; title: string; ext: string };

function reply(payload: unknown, id = 1) {
  return Response.json({
    jsonrpc: '2.0',
    id,
    result: {
      content: [{ type: 'text', text: JSON.stringify(payload) }],
    },
  });
}
function controlled(...responses: Array<Response | Error>) {
  const calls: CapturedRequest[] = [];
  const request = async (url: string, init: RequestInit): Promise<Response> => {
    calls.push({ url, init });
    const response = responses.shift();
    if (response instanceof Response) return response;
    throw response ?? new Error('Unexpected request');
  };
  return { request, calls };
}
function expectCall(
  call: CapturedRequest | undefined,
  name: string,
  args: Record<string, unknown>,
) {
  if (!call || typeof call.init.body !== 'string') throw new Error('Missing Tencent Docs request');
  expect(call.url).toBe(endpoint);
  expect(call.init.method).toBe('POST');
  expect(call.init.redirect).toBe('error');
  expect(call.init.signal).toBeInstanceOf(AbortSignal);
  const headers = new Headers(call.init.headers);
  expect(headers.get('authorization')).toBe(token);
  expect(headers.get('content-type')).toBe('application/json');
  expect(JSON.parse(call.init.body)).toEqual({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name, arguments: args },
  });
}

function searchFile(id: string, title: string, ext = 'tencentdoc'): SearchFile {
  return { file_id: id, title, ext };
}

function searchReply(list: SearchFile[], next: string, isOver: boolean, total: number) {
  return reply({
    list,
    next,
    is_over: isOver,
    total: String(total),
    error: '',
    trace_id: 'synthetic-trace',
  });
}

function searchArgs(query: string, offset: number) {
  return { search_key: query, folder_id: spaceId, from: offset, size: 20, disable_ai_search: true };
}

function info(id: string, space = spaceId) {
  return reply({
    file_id: id,
    space_id: space,
    title: 'Source title',
    type: 'smartcanvas',
    url: 'https://docs.qq.com/aio/source',
    error: '',
    trace_id: 'synthetic-trace',
  });
}

function created(url: string | undefined) {
  return reply({
    node_info: {
      node_id: nodeId,
      node_type: 'wiki_file',
      doc_type: 'word',
      title,
      url,
      has_child: false,
    },
    error: '',
    trace_id: 'synthetic-trace',
  });
}

function inserted() {
  return reply({
    data: {
      edit_result: { new_version: 1, trace_id: 'synthetic-trace' },
      version: 1,
      trace_id: 'synthetic-trace',
    },
    trace_id: 'synthetic-trace',
  });
}

test('lists the personal token’s accessible spaces with zero-based pagination', async () => {
  const { request, calls } = controlled(
    reply({
      spaces: [{ space_id: spaceId, title: 'Team notes', can_edit: true }],
      has_next: true,
      error: '',
    }),
    reply({ spaces: [], has_next: false, error: '' }),
  );
  await expect(listSpaces(token, 0, request)).resolves.toEqual({
    spaces: [{ id: spaceId, title: 'Team notes' }],
    nextPage: 1,
  });
  await expect(listSpaces(token, 1, request)).resolves.toEqual({ spaces: [], nextPage: null });
  expect(calls).toHaveLength(2);
  expectCall(calls[0], 'query_space_list', { num: 0 });
  expectCall(calls[1], 'query_space_list', { num: 1 });
});

test('space listing rejects malformed metadata and a successor beyond the final supported page', async () => {
  const { request } = controlled(
    reply({ spaces: [{ space_id: spaceId }], has_next: false, error: '' }),
    reply({ spaces: [], has_next: true, error: '' }),
  );
  await expect(listSpaces(token, 0, request)).rejects.toMatchObject({ code: 'unavailable' });
  await expect(listSpaces(token, 100, request)).rejects.toMatchObject({ code: 'unavailable' });
});

test('search sends the selected space and returns matching native document titles with their file IDs', async () => {
  const match = searchFile('recap-id', '产品 ＰＬＡＮ');
  const { request, calls } = controlled(
    searchReply(
      [
        searchFile('body-match', '产品更新'),
        searchFile('folder', 'Plan 存档', 'folder'),
        searchFile('pdf', 'Plan 附件', 'pdf'),
        searchFile('invalid-type', 'Plan 其他', 'constructor'),
        match,
        match,
        searchFile('notes-id', 'PLAN notes', 'smartcanvas'),
      ],
      '7',
      true,
      7,
    ),
  );
  await expect(searchDocuments(token, spaceId, 'plan', 0, request)).resolves.toEqual({
    documents: [
      { id: 'recap-id', title: '产品 ＰＬＡＮ' },
      { id: 'notes-id', title: 'PLAN notes' },
    ],
    nextPage: null,
  });
  expect(calls).toHaveLength(1);
  expectCall(calls[0], 'manage.search_file', searchArgs('plan', 0));
});

test('search follows the provider’s offset even when a page contains no matching titles', async () => {
  const { request, calls } = controlled(
    searchReply([searchFile('body-match', '产品更新')], '12', false, 13),
    searchReply([searchFile('review-id', '复盘会议')], '13', true, 13),
  );
  await expect(searchDocuments(token, spaceId, '会议', 7, request)).resolves.toEqual({
    documents: [],
    nextPage: 12,
  });
  await expect(searchDocuments(token, spaceId, '会议', 12, request)).resolves.toEqual({
    documents: [{ id: 'review-id', title: '复盘会议' }],
    nextPage: null,
  });
  expect(calls).toHaveLength(2);
  expectCall(calls[0], 'manage.search_file', searchArgs('会议', 7));
  expectCall(calls[1], 'manage.search_file', searchArgs('会议', 12));
});

test.each(['', 'NaN', '7', '6', '8.5', ' 8', '8e0', '28', '9007199254740992'])(
  'search rejects an invalid or out-of-window provider cursor %p',
  async (next) => {
    const { request, calls } = controlled(searchReply([], next, false, 100));
    await expect(searchDocuments(token, spaceId, title, 7, request)).rejects.toMatchObject({
      code: 'unavailable',
    });
    expect(calls).toHaveLength(1);
  },
);

test('search rejects a nonterminal cursor at the end of the provider’s result count', async () => {
  const { request } = controlled(searchReply([], '8', false, 8));
  await expect(searchDocuments(token, spaceId, title, 7, request)).rejects.toMatchObject({
    code: 'unavailable',
  });
});

test('empty search is distinct from an invalid response and a mismatched RPC ID', async () => {
  const { request } = controlled(
    searchReply([], '', true, 0),
    reply({ next: '', is_over: true, total: 0 }),
    reply({ list: [], next: '', is_over: true, total: 0 }, 2),
  );
  await expect(searchDocuments(token, spaceId, title, 0, request)).resolves.toEqual({
    documents: [],
    nextPage: null,
  });
  await expect(searchDocuments(token, spaceId, title, 0, request)).rejects.toMatchObject({
    code: 'unavailable',
  });
  await expect(searchDocuments(token, spaceId, title, 0, request)).rejects.toMatchObject({
    code: 'unavailable',
  });
});

test('read verifies file and space membership first and preserves empty and nonempty document text', async () => {
  const text = '\n议题 🚀\n下面是记录\n';
  const { request, calls } = controlled(
    info('source-id'),
    reply({ content: text, error: '', trace_id: 'synthetic-trace' }),
    info('empty-id'),
    reply({ content: '', error: '' }),
    info('missing-content'),
    reply({ error: '' }),
  );
  await expect(readDocument(token, spaceId, 'source-id', request)).resolves.toBe(text);
  await expect(readDocument(token, spaceId, 'empty-id', request)).resolves.toBe('');
  await expect(readDocument(token, spaceId, 'missing-content', request)).rejects.toMatchObject({
    code: 'unavailable',
  });
  expect(calls).toHaveLength(6);
  expectCall(calls[0], 'manage.query_file_info', { file_id: 'source-id' });
  expectCall(calls[1], 'get_content', { file_id: 'source-id' });
});

test.each([
  ['source-id', 'other-space'],
  ['source-id', ''],
  ['other-id', spaceId],
])(
  'read rejects mismatched file/space metadata %p %p before fetching content',
  async (returnedId, returnedSpace) => {
    const { request, calls } = controlled(info(returnedId, returnedSpace));
    await expect(readDocument(token, spaceId, 'source-id', request)).rejects.toMatchObject({
      code: 'space_mismatch',
    });
    expect(calls).toHaveLength(1);
    expectCall(calls[0], 'manage.query_file_info', { file_id: 'source-id' });
  },
);

test('read stops before fetching content when the provider omits space metadata', async () => {
  const { request, calls } = controlled(reply({ file_id: 'source-id', error: '' }));
  await expect(readDocument(token, spaceId, 'source-id', request)).rejects.toMatchObject({
    code: 'unavailable',
  });
  expect(calls).toHaveLength(1);
});

test('create makes a Word document in the selected space and inserts Markdown at index zero', async () => {
  const { request, calls } = controlled(created(spaceDocumentUrl), inserted());
  await expect(createMinutes(token, spaceId, title, markdown, request)).resolves.toEqual({
    url: spaceDocumentUrl,
  });
  expect(calls).toHaveLength(2);
  expectCall(calls[0], 'create_space_node', {
    space_id: spaceId,
    node_type: 'wiki_tdoc',
    title,
    wiki_tdoc_node: { title, doc_type: 'word' },
  });
  expectCall(calls[1], 'doc.insert_markdown', { file_id: nodeId, idx: 0, markdown });
});

test('create retains the query of a trusted direct document link', async () => {
  const url = 'https://docs.qq.com/doc/p/example?nlc=1';
  const { request } = controlled(created(url), inserted());
  await expect(createMinutes(token, spaceId, title, markdown, request)).resolves.toEqual({ url });
});

test('read failures are sanitized across HTTP, JSON-RPC and tool business errors', async () => {
  const { request } = controlled(
    new Response(token, { status: 401 }),
    Response.json({
      jsonrpc: '2.0',
      id: 1,
      error: { code: -32603, message: `failure: type:business, code:400012, msg:${token}` },
    }),
    reply({ content: '', error: token }),
    new Response(token, { status: 503 }),
    new Error(token),
  );
  for (const code of ['auth', 'auth', 'unavailable', 'unavailable', 'unavailable']) {
    try {
      await readDocument(token, spaceId, 'id', request);
      throw new Error('Expected Tencent Docs to fail');
    } catch (error) {
      expect(error).toBeInstanceOf(TencentDocsError);
      expect(error).toMatchObject({ code });
      expect(String(error)).not.toContain(token);
      expect(error).not.toHaveProperty('cause');
    }
  }
});

test('read rejects an oversized streamed response and cancels the body', async () => {
  let canceled = false;
  const { request } = controlled(
    info('id'),
    new Response(
      new ReadableStream<Uint8Array>({
        pull(controller) {
          controller.enqueue(new Uint8Array(512 * 1024 + 1));
        },
        cancel() {
          canceled = true;
        },
      }),
    ),
  );
  await expect(readDocument(token, spaceId, 'id', request)).rejects.toMatchObject({
    code: 'unavailable',
  });
  expect(canceled).toBe(true);
});

test('create distinguishes a rejected token from an ambiguous write and does not retry', async () => {
  const { request, calls } = controlled(new Response(token, { status: 401 }));
  await expect(createMinutes(token, spaceId, title, markdown, request)).rejects.toMatchObject({
    code: 'auth',
  });
  expect(calls).toHaveLength(1);

  const lostReceipt = controlled(new Error(token));
  await expect(
    createMinutes(token, spaceId, title, markdown, lostReceipt.request),
  ).rejects.toMatchObject({
    code: 'create_indeterminate',
    message:
      'Tencent Docs may have created the minutes. Check the space before creating them again.',
  });
  expect(lostReceipt.calls).toHaveLength(1);
});

test('create never inserts Markdown with a missing or untrusted node receipt', async () => {
  for (const url of [
    undefined,
    'http://docs.qq.com/doc/id',
    'https://docs.qq.com.evil.invalid/doc/id',
    'https://user@docs.qq.com/doc/id',
    'https://docs.qq.com/',
    '/doc/id',
    'https://docs.qq.com/space/encoded-space',
    'https://docs.qq.com/space/encoded-space?resourceId=other-id',
    `${spaceDocumentUrl}&resourceId=other-id`,
  ]) {
    const { request, calls } = controlled(created(url));
    await expect(createMinutes(token, spaceId, title, markdown, request)).rejects.toMatchObject({
      code: 'create_indeterminate',
    });
    expect(calls).toHaveLength(1);
  }
});

test('create treats every failed or unconfirmed Markdown insert as indeterminate', async () => {
  for (const failure of [
    new Response(token, { status: 401 }),
    new Error(token),
    reply({ error: `type:business, code:400012, msg:${token}` }),
    reply({ data: { version: 1 }, error: '' }),
  ]) {
    const { request, calls } = controlled(created(spaceDocumentUrl), failure);
    await expect(createMinutes(token, spaceId, title, markdown, request)).rejects.toMatchObject({
      code: 'create_indeterminate',
    });
    expect(calls).toHaveLength(2);
    expectCall(calls[1], 'doc.insert_markdown', { file_id: nodeId, idx: 0, markdown });
  }
});

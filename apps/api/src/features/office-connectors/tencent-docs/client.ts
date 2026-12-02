import { z } from 'zod';

// Tencent's MCP API accepts stateless JSON-RPC tools/call POSTs.
const ENDPOINT = 'https://docs.qq.com/openapi/mcp';
const MAX_RESPONSE_BYTES = 512 * 1024;
const REQUEST_TIMEOUT_MS = 10_000;
const SEARCH_PAGE_SIZE = 20;
export const MAX_SPACE_PAGE = 100;

type Request = (url: string, init: RequestInit) => Promise<Response>;
type Tool =
  | 'query_space_list'
  | 'manage.search_file'
  | 'manage.query_file_info'
  | 'get_content'
  | 'create_space_node'
  | 'doc.insert_markdown';
type Failure = 'auth' | 'unavailable' | 'space_mismatch' | 'create_indeterminate';

const messages: Record<Failure, string> = {
  auth: 'Tencent Docs rejected the personal token or denied access.',
  unavailable: 'Tencent Docs could not complete the request.',
  space_mismatch: 'Tencent Docs could not confirm that the document belongs to the selected space.',
  create_indeterminate:
    'Tencent Docs may have created the minutes. Check the space before creating them again.',
};

export class TencentDocsError extends Error {
  constructor(readonly code: Failure) {
    super(messages[code]);
    this.name = 'TencentDocsError';
  }
}

const object = z.record(z.unknown());
const nonempty = z.string().refine((value) => value.trim().length > 0);
const spacePage = z.object({
  spaces: z.array(z.object({ space_id: nonempty, title: nonempty })).max(100),
  has_next: z.boolean(),
});
const searchPage = z.object({
  list: z
    .array(z.object({ file_id: nonempty, title: nonempty, ext: z.string().optional() }))
    .max(SEARCH_PAGE_SIZE),
  next: z.string(),
  is_over: z.boolean(),
  total: z.union([
    z
      .string()
      .regex(/^\d+$/)
      .refine((value) => Number.isSafeInteger(Number(value))),
    z.number().int().nonnegative().safe(),
  ]),
});
const documentExtensions: Record<string, true> = {
  tencentdoc: true,
  tencentsheet: true,
  tencentslide: true,
  tencentform: true,
  doc: true,
  sheet: true,
  slide: true,
  form: true,
  smartcanvas: true,
  smartsheet: true,
  mind: true,
  flowchart: true,
  board: true,
};
const fileInfo = z.object({ file_id: nonempty, space_id: z.string() });
const document = z.object({ content: z.string() });
const createdNode = z.object({
  node_info: z.object({
    node_id: nonempty,
    node_type: z.literal('wiki_file'),
    doc_type: z.literal('word'),
    title: nonempty,
    url: nonempty,
  }),
});
const insertedMarkdown = z.object({
  data: z.object({
    version: z.number().int().positive(),
    edit_result: z.object({ new_version: z.number().int().positive() }),
  }),
});
const rpcError = z.object({ code: z.number().int(), message: z.string() });
const toolResult = z.object({
  isError: z.boolean().optional(),
  content: z.tuple([z.object({ type: z.literal('text'), text: z.string() })]),
});

function authFailure(code: number | undefined, message: string): boolean {
  return (
    code === 400005 ||
    code === 400006 ||
    code === 400012 ||
    /(?:^|\btype:business, )code:(?:400005|400006|400012)(?=,|$)/.test(message)
  );
}

function checkBusinessError(value: unknown): void {
  if (value === undefined || value === '') return;
  if (typeof value === 'string' && authFailure(undefined, value))
    throw new TencentDocsError('auth');
  throw new TencentDocsError('unavailable');
}

function cancel(stream: { cancel(): Promise<void> } | null) {
  void stream?.cancel().catch(() => undefined);
}

async function readJson(response: Response): Promise<unknown> {
  const body = response.body;
  if (Number(response.headers.get('content-length')) > MAX_RESPONSE_BYTES || !body) {
    cancel(body);
    throw new TencentDocsError('unavailable');
  }
  const reader = body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let bytes = 0;
  let text = '';
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      bytes += chunk.value.byteLength;
      if (bytes > MAX_RESPONSE_BYTES) throw new TencentDocsError('unavailable');
      text += decoder.decode(chunk.value, { stream: true });
    }
    return JSON.parse(text + decoder.decode());
  } finally {
    cancel(reader);
    reader.releaseLock();
  }
}

async function call<T>(
  token: string,
  name: Tool,
  args: Record<string, unknown>,
  schema: z.ZodType<T>,
  request: Request,
  signal: AbortSignal,
): Promise<T> {
  try {
    const id = 1; // A single JSON-RPC request per HTTP response.
    const response = await request(ENDPOINT, {
      method: 'POST',
      headers: {
        authorization: token,
        'content-type': 'application/json',
        accept: 'application/json',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id,
        method: 'tools/call',
        params: { name, arguments: args },
      }),
      redirect: 'error',
      signal,
    });
    if (!response.ok) {
      cancel(response.body);
      throw new TencentDocsError(
        response.status === 401 || response.status === 403 ? 'auth' : 'unavailable',
      );
    }
    const envelope = object.parse(await readJson(response));
    if (envelope.jsonrpc !== '2.0' || envelope.id !== id) throw new TencentDocsError('unavailable');
    if (envelope.error !== undefined) {
      if (envelope.result !== undefined) throw new TencentDocsError('unavailable');
      const error = rpcError.parse(envelope.error);
      throw new TencentDocsError(authFailure(error.code, error.message) ? 'auth' : 'unavailable');
    }
    const result = toolResult.parse(envelope.result);
    const [{ text }] = result.content;
    if (result.isError) {
      throw new TencentDocsError(authFailure(undefined, text) ? 'auth' : 'unavailable');
    }
    const payload = object.parse(JSON.parse(text));
    checkBusinessError(payload.error);
    // Older examples wrap tool fields in a content object. Live tools also return fields directly.
    const nested = object.safeParse(payload.content);
    if (nested.success) checkBusinessError(nested.data.error);
    return schema.parse(nested.success ? nested.data : payload);
  } catch (error) {
    // Request, parser and upstream error text can contain credentials or document data.
    if (error instanceof TencentDocsError) throw error;
    throw new TencentDocsError('unavailable');
  }
}

export async function listSpaces(
  token: string,
  page: number,
  request: Request = fetch,
): Promise<{ spaces: { id: string; title: string }[]; nextPage: number | null }> {
  const { spaces, has_next: hasNext } = await call(
    token,
    'query_space_list',
    { num: page },
    spacePage,
    request,
    AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  );
  if (hasNext && page >= MAX_SPACE_PAGE) throw new TencentDocsError('unavailable');
  return {
    spaces: spaces.map(({ space_id: id, title }) => ({ id, title })),
    nextPage: hasNext ? page + 1 : null,
  };
}

export async function searchDocuments(
  token: string,
  spaceId: string,
  query: string,
  offset: number,
  request: Request = fetch,
): Promise<{ documents: { id: string; title: string }[]; nextPage: number | null }> {
  const data = await call(
    token,
    'manage.search_file',
    {
      search_key: query,
      folder_id: spaceId,
      from: offset,
      size: SEARCH_PAGE_SIZE,
      disable_ai_search: true,
    },
    searchPage,
    request,
    AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  );
  let nextPage: number | null = null;
  if (!data.is_over) {
    const next = Number(data.next);
    if (
      !/^\d+$/.test(data.next) ||
      !Number.isSafeInteger(next) ||
      next <= offset ||
      next - offset > SEARCH_PAGE_SIZE ||
      next >= Number(data.total)
    ) {
      throw new TencentDocsError('unavailable');
    }
    nextPage = next;
  }
  const term = query.normalize('NFKC').toLowerCase();
  const documents = new Map<string, { id: string; title: string }>();
  // A provider page can have a successor even if none of its results match by title.
  for (const { file_id: id, title, ext } of data.list) {
    if (
      ext &&
      Object.hasOwn(documentExtensions, ext) &&
      title.normalize('NFKC').toLowerCase().includes(term) &&
      !documents.has(id)
    ) {
      documents.set(id, { id, title });
    }
  }
  return { documents: [...documents.values()], nextPage };
}

export async function readDocument(
  token: string,
  spaceId: string,
  id: string,
  request: Request = fetch,
): Promise<string> {
  const signal = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  const args = { file_id: id };
  const info = await call(token, 'manage.query_file_info', args, fileInfo, request, signal);
  if (info.file_id !== id || info.space_id !== spaceId)
    throw new TencentDocsError('space_mismatch');
  const data = await call(token, 'get_content', args, document, request, signal);
  return data.content;
}

function documentUrl(value: string, id: string): string {
  const url = new URL(value);
  if (url.origin !== 'https://docs.qq.com' || url.username || url.password) {
    throw new TencentDocsError('unavailable');
  }
  if (/^\/(?:aio|doc)\/(?:p\/)?[A-Za-z0-9_-]+\/?$/.test(url.pathname)) return url.href;
  if (/^\/space\/[A-Za-z0-9_-]+\/?$/.test(url.pathname)) {
    // Tencent encodes the space separately in its URL. The resource ID identifies the created node.
    const resources = url.searchParams.getAll('resourceId');
    if (resources.length === 1 && resources[0] === id) return url.href;
  }
  throw new TencentDocsError('unavailable');
}

export async function createMinutes(
  token: string,
  spaceId: string,
  title: string,
  markdown: string,
  request: Request = fetch,
): Promise<{ url: string }> {
  const signal = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  let nodeCreated = false;
  try {
    const { node_info: node } = await call(
      token,
      'create_space_node',
      {
        space_id: spaceId,
        node_type: 'wiki_tdoc',
        title,
        wiki_tdoc_node: { title, doc_type: 'word' },
      },
      createdNode,
      request,
      signal,
    );
    nodeCreated = true;
    const url = documentUrl(node.url, node.node_id);
    await call(
      token,
      'doc.insert_markdown',
      { file_id: node.node_id, idx: 0, markdown },
      insertedMarkdown,
      request,
      signal,
    );
    return { url };
  } catch (error) {
    if (!nodeCreated && error instanceof TencentDocsError && error.code === 'auth') throw error;
    // A lost receipt or failed edit can leave a document in the space.
    throw new TencentDocsError('create_indeterminate');
  }
}

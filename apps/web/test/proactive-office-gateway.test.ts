import { expect, test } from 'bun:test';
import { officeLearningApi } from '../src/features/office-learning/model/office-learning';
import { proactiveApi } from '../src/features/proactive-service/model/proactive-service';
import { safeHttpsUrl } from '../src/shared/http/safe-url';

const id = '11111111-1111-4111-8111-111111111111';
const me = {
  user: { id, display_name: '本人' },
  csrf_token: 'test-csrf',
  confirmed_timezone: null,
};

function denied(status: number, code: string, message: string, details?: object) {
  const request_id = 'gateway-test';
  return Response.json(
    { code: status, msg: message, error: { code, message, request_id, details }, request_id },
    { status },
  );
}

async function withFetch(
  handle: (path: string, init?: RequestInit) => Response,
  run: () => Promise<void>,
) {
  const saved = globalThis.fetch;
  globalThis.fetch = (async (input, init) => handle(String(input), init)) as typeof fetch;
  try {
    await run();
  } finally {
    globalThis.fetch = saved;
  }
}

test('proactive writes send a session CSRF token and retain the backend conflict message', async () => {
  await withFetch(
    (path, init) => {
      if (path === '/api/v1/me')
        return Response.json({ code: 0, msg: 'ok', data: me, request_id: 'me-test' });
      expect(path).toBe(`/api/v1/proactive-service/conversations/${id}/feedback`);
      expect(init?.method).toBe('POST');
      expect(new Headers(init?.headers).get('x-csrf-token')).toBe('test-csrf');
      expect(JSON.parse(String(init?.body))).toEqual({ id, command: 'continue' });
      return denied(409, 'STATE_CONFLICT', '此事项已停止跟进。');
    },
    async () => {
      await expect(proactiveApi.feedback(id, { id, command: 'continue' })).rejects.toThrow(
        '此事项已停止跟进。',
      );
    },
  );
});

test.each([
  [
    403,
    'FORBIDDEN',
    '飞书不允许读取该范围，请检查权限或重新授权。',
    { reason: 'OFFICE_PERMISSION_DENIED' },
  ],
  [503, 'NOT_READY', '飞书暂时不可用，请稍后重试。', undefined],
] as const)(
  'office HTTP %i retains the message supplied by the backend',
  async (status, code, message, details) => {
    await withFetch(
      () => denied(status, code, message, details),
      async () => {
        await expect(officeLearningApi.browse('wiki')).rejects.toThrow(message);
      },
    );
  },
);

test('expired protected reads and CSRF admission redirect to login without replaying a write', async () => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const redirects: string[] = [];
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: {
      location: {
        pathname: '/connectors',
        search: '?app=feishu',
        replace: (href: string) => redirects.push(href),
      },
    },
  });
  try {
    const requests: string[] = [];
    await withFetch(
      (path) => {
        requests.push(path);
        // Even a non-JSON proxy response must take the shared 401 path.
        return new Response('', { status: 401 });
      },
      async () => {
        await expect(proactiveApi.brief()).rejects.toThrow('会话已过期');
        await expect(officeLearningApi.status()).rejects.toThrow('会话已过期');
        await expect(officeLearningApi.authorize('documents')).rejects.toThrow('会话已过期');
      },
    );
    expect(requests).toEqual([
      '/api/v1/proactive-service/brief',
      '/api/v1/office/learning',
      '/api/v1/me',
    ]);
    expect(redirects).toEqual(Array(3).fill('/login?returnTo=%2Fconnectors%3Fapp%3Dfeishu'));
  } finally {
    if (original) Object.defineProperty(globalThis, 'window', original);
    else Reflect.deleteProperty(globalThis, 'window');
  }
});

test('citation links require absolute HTTPS without embedded credentials', () => {
  expect(safeHttpsUrl('https://example.test/article#source')?.href).toBe(
    'https://example.test/article#source',
  );
  for (const value of [
    null,
    '/article',
    '//example.test',
    'http://example.test',
    'javascript:void(0)',
    'https://user:pass@example.test',
  ]) {
    expect(safeHttpsUrl(value)).toBeNull();
  }
});

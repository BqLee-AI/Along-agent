export const deepSeekEndpoints = {
  search: 'https://api.deepseek.com/v1/tools/search',
  fetch: 'https://api.deepseek.com/v1/tools/fetch',
} as const;

type SearchRequest = {
  url: string;
  method: string | undefined;
  authorization: string | null;
  body: unknown;
};

export async function withDeepSeekSearchFixture(
  socket: string | undefined,
  respond: (call: SearchRequest) => Response | Promise<Response>,
  run: (calls: SearchRequest[]) => Promise<void>,
): Promise<void> {
  const env = {
    DEEPSEEK_SEARCH_API_KEY: 'fixture-search-key',
    BROWSER_RUNNER_SOCKET: socket,
    WEB_SEARCH_URL: '',
    WEB_SEARCH_BAIDU_URL: 'https://baidu-fixture.invalid/search',
    WEB_SEARCH_FREE_URL: 'https://free-fixture.invalid/search',
  };
  const previous = Object.keys(env).map((key) => [key, process.env[key]] as const);
  const beforeFetch = globalThis.fetch;
  const calls: SearchRequest[] = [];
  try {
    for (const [key, value] of Object.entries(env)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    globalThis.fetch = Object.assign(
      async (input: string | URL | Request, init?: RequestInit) => {
        const url = new URL(input instanceof Request ? input.url : input);
        if (url.protocol === 'http:' && url.hostname === '127.0.0.1')
          return beforeFetch(input, init);
        const call: SearchRequest = {
          url: url.href,
          method: init?.method,
          authorization: new Headers(init?.headers).get('authorization'),
          body: typeof init?.body === 'string' ? (JSON.parse(init.body) as unknown) : null,
        };
        calls.push(call);
        return respond(call);
      },
      { preconnect: beforeFetch.preconnect },
    );
    await run(calls);
  } finally {
    globalThis.fetch = beforeFetch;
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

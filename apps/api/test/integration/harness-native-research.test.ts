import { expect, it } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { createRunDriver } from '../../src/agent/execution/driver/driver.js';
import { listProviders, measureSdkContext } from '../../src/features/model-providers/public.js';
import { readSearchBudget } from '../../src/features/search-budget/public.js';
import { setTestSearchBudget } from '../helpers/search-budget.js';
import { deepSeekEndpoints, withDeepSeekSearchFixture } from './fixtures/deepseek-search.js';
import { findModelObservation, frames, started } from '../helpers/harness-consumer.js';
import {
  availabilityFact,
  availabilityQuery,
  browserUrl,
  defineNativeSuite,
  failedReleaseQuery,
  latestResearchObservation,
  ModelBody,
  officialAvailabilityUrl,
  officialReleaseUrl,
  oldSearchGrant,
  PrefsObservation,
  releaseFact,
  releaseQuery,
  researchTool,
  searchGrant,
  searchObservation,
  searchQueries,
  searchTool,
  simpleFact,
  simpleQuery,
  simpleSourceUrl,
} from './harness-native-helpers.js';

defineNativeSuite(
  'production native iterative web research and authorized web search boundaries',
  (ctx) => {
    const { modelCalls, modelRequests, actor, post, input } = ctx;

    it('lets the selected native Run model choose read evidence, follow up, and stop when sufficient', async () => {
      const selectedModel = 'fixture-selected-search-author';
      const { headers, conversationId, session } = await actor(undefined, selectedModel);
      await ctx.database.pool.query(
        `UPDATE personal_bots SET config = jsonb_set(
         config, '{tool_ids}', (config->'tool_ids') || jsonb_build_array($2::text))
       WHERE id = (SELECT bot_id FROM conversations WHERE id = $1)`,
        [conversationId, searchGrant],
      );
      const candidates = Array.from({ length: 10 }, (_, index) =>
        index === 7
          ? {
              url: `${officialReleaseUrl}#release`,
              title: 'Aurora 2 official release notes',
              summary: 'First-party release notes.',
            }
          : {
              url: `https://example.org/candidate/${index + 1}`,
              title: `Candidate ${index + 1}`,
              summary: 'Unverified release speculation.',
            },
      );
      const messagePath = '/api/v1/conversations/messages';
      const before = await readSearchBudget(ctx.database.pool, session.userId, true);
      ctx.browserRunDriver = createRunDriver(ctx.database.pool);
      try {
        await withDeepSeekSearchFixture(
          undefined,
          (call) => {
            if (call.url === deepSeekEndpoints.search) {
              const { query } = z.object({ query: z.string() }).parse(call.body);
              if (query === failedReleaseQuery) return new Response(null, { status: 503 });
              if (query === releaseQuery) {
                return Response.json({
                  results: [
                    { url: 'http://example.com/cleartext', title: 'Excluded' },
                    { url: 'https://127.0.0.1/private', title: 'Excluded' },
                    ...candidates,
                    { url: 'https://example.org/over-limit', title: 'Beyond the source limit' },
                  ],
                });
              }
              if (query === availabilityQuery) {
                return Response.json({
                  results: [
                    {
                      url: officialAvailabilityUrl,
                      title: 'Official availability',
                      summary: availabilityFact,
                    },
                  ],
                });
              }
              if (query === simpleQuery) {
                return Response.json({
                  results: [
                    { url: simpleSourceUrl, title: 'Official forum calendar', summary: simpleFact },
                  ],
                });
              }
            }
            if (
              call.url === deepSeekEndpoints.fetch &&
              z.object({ url: z.string() }).parse(call.body).url === officialReleaseUrl
            ) {
              return Response.json({ title: 'Aurora 2 release notes', content: releaseFact });
            }
            return new Response(null, { status: 500 });
          },
          async (calls) => {
            for (const mode of ['full', 'simple', 'closing']) {
              const simple = mode !== 'full';
              const closing = mode === 'closing';
              const id = randomUUID();
              const kind = simple ? 'webresearchsimple' : 'webresearch';
              const prompt = simple
                ? '帮我找到公开技术论坛的官方日程链接。'
                : `请核对${releaseQuery}；只核实正式发布日期，另外列出公众可用日期的未核实摘要线索。私人草稿内容仅供参考。`;
              const payload = {
                ...input(conversationId, id, kind),
                authorization_revision: 'delegation/1',
                raw_text: `nativeCase:${id}:${kind} ${prompt}`,
              };
              const measurements: { tools: string[]; tail: string | null | undefined }[] = [];
              const previousIterations = ctx.maxIterations;
              const previousMeasure = ctx.testMeasure;
              if (closing) {
                ctx.maxIterations = 2;
                ctx.testMeasure = async (...args) => {
                  measurements.push({
                    tools: args[1].map((tool) => tool.name),
                    tail: args[0].messages.at(-1)?.content,
                  });
                  return measureSdkContext(...args);
                };
              }
              let text: string;
              try {
                const response = await post(messagePath, payload, headers);
                expect(response.status).toBe(200);
                text = await response.text();
              } finally {
                ctx.maxIterations = previousIterations;
                ctx.testMeasure = previousMeasure;
              }
              const requests = modelRequests.get(id) ?? [];
              const rounds = simple ? 2 : 6;
              expect(requests.map((request) => request.model)).toEqual(
                Array(rounds).fill(selectedModel),
              );
              const initialTools = requests[0]?.tools?.map((tool) => tool.function.name);
              expect(initialTools).toContain(researchTool);
              expect(initialTools).not.toContain(searchTool);
              for (const followup of requests.slice(1)) {
                const names = followup.tools?.map((tool) => tool.function.name);
                if (closing) {
                  expect(measurements.at(-2)?.tools).toContain(researchTool);
                  expect(names).toEqual(['finish_goal']);
                  expect(measurements.at(-1)).toEqual({
                    tools: ['finish_goal'],
                    tail: followup.messages.at(-1)?.content,
                  });
                  expect(followup.messages.at(-1)?.role).toBe('system');
                } else {
                  expect(names).toEqual(
                    expect.arrayContaining([researchTool, 'get_user_prefs', 'finish_goal']),
                  );
                }
                expect(names).not.toContain('set_user_timezone');
                expect(names).not.toContain('cancel_reminder');
              }
              const searched = latestResearchObservation(requests[simple ? 1 : 2]!.messages)!;
              expect(searched.result.result).toMatchObject({
                action: 'search',
                provider: 'deepseek',
              });
              let answer = `${simpleFact} [搜索摘要](${simpleSourceUrl})`;
              let receipts = [searched.invocation_id];
              if (simple) {
                expect(searched.result.result.items).toEqual([
                  {
                    source_id: `${searched.invocation_id}:1`,
                    url: simpleSourceUrl,
                    title: 'Official forum calendar',
                    snippet: simpleFact,
                    page: null,
                  },
                ]);
              } else {
                expect(searched.result.result.items).toEqual(
                  candidates.map(({ url, title, summary }, index) => ({
                    source_id: `${searched.invocation_id}:${index + 1}`,
                    url: url.replace(/#release$/, ''),
                    title,
                    snippet: summary,
                    page: null,
                  })),
                );
                const read = latestResearchObservation(requests[4]!.messages)!;
                expect(read.result.result).toMatchObject({
                  action: 'read',
                  items: [
                    {
                      ...searched.result.result.items[7],
                      page: {
                        url: officialReleaseUrl,
                        title: 'Aurora 2 release notes',
                        text: releaseFact,
                        truncated: false,
                      },
                    },
                  ],
                });
                const followed = latestResearchObservation(requests[5]!.messages)!;
                expect(followed.result.result).toMatchObject({
                  action: 'search',
                  items: [{ url: officialAvailabilityUrl, snippet: availabilityFact, page: null }],
                });
                answer = `${releaseFact} [官方发布说明](${officialReleaseUrl}) ${availabilityFact} [未核实的搜索摘要](${officialAvailabilityUrl})`;
                receipts = [read.invocation_id, followed.invocation_id];
              }
              expect(frames(text).at(-1)).toMatchObject({
                type: 'thread.completed',
                payload: {
                  goal_result: {
                    status: 'completed',
                    outcomes: [{ status: 'achieved', receipt_refs: receipts }],
                    answer,
                  },
                },
              });
              const replay = await post(messagePath, payload, headers);
              expect(replay.status).toBe(200);
              expect(await replay.text()).toBe(text);
              expect(modelCalls.get(id)).toBe(rounds);
            }
            const unavailableId = randomUUID();
            const unavailable = await post(
              messagePath,
              {
                ...input(conversationId, unavailableId, 'webresearchunread'),
                authorization_revision: 'delegation/1',
                raw_text: `nativeCase:${unavailableId}:webresearchunread 请联网核实论坛开幕日期。`,
              },
              headers,
            );
            expect(frames(await unavailable.text()).at(-1)).toMatchObject({
              type: 'thread.completed',
              payload: {
                goal_result: {
                  status: 'blocked',
                  answer: '仅有搜索摘要，未取得正文，无法核实日期。',
                },
              },
            });
            const authorizedPost = { method: 'POST', authorization: 'Bearer fixture-search-key' };
            const searchRequest = (query: string) => ({
              ...authorizedPost,
              url: deepSeekEndpoints.search,
              body: { query, count: 10, need_content: false },
            });
            expect(calls).toEqual([
              searchRequest(failedReleaseQuery),
              searchRequest(releaseQuery),
              {
                ...authorizedPost,
                url: deepSeekEndpoints.fetch,
                body: { url: officialReleaseUrl },
              },
              searchRequest(availabilityQuery),
              searchRequest(simpleQuery),
              searchRequest(simpleQuery),
              searchRequest(simpleQuery),
              { ...authorizedPost, url: deepSeekEndpoints.fetch, body: { url: simpleSourceUrl } },
            ]);
            const after = await readSearchBudget(ctx.database.pool, session.userId, true);
            expect(after.personal).toEqual(before.personal);
            expect(after.admin).toEqual(before.admin);
          },
        );
      } finally {
        await ctx.browserRunDriver.shutdown();
        ctx.browserRunDriver = undefined;
      }
    }, 30_000);

    it('allows one authorized search, then local steps without a second dispatch', async () => {
      const socketRoot = await mkdtemp(join(tmpdir(), 'along-search-'));
      const socket = join(socketRoot, 'runner.sock');
      const originalSocket = process.env.BROWSER_RUNNER_SOCKET;
      const originalKey = process.env.MODEL_PROVIDER_ENCRYPTION_KEY;
      const originalSearch = process.env.WEB_SEARCH_URL;
      const originalFreeSearch = process.env.WEB_SEARCH_FREE_URL;
      const originalBaiduSearch = process.env.WEB_SEARCH_BAIDU_URL;
      delete process.env.WEB_SEARCH_BAIDU_URL;
      delete process.env.WEB_SEARCH_FREE_URL;
      let ownerId: string;
      let restoreBudget: (() => Promise<unknown>) | undefined;
      const paidUsageAtDispatch: number[] = [];
      const freeQueries: string[] = [];
      const sentQueries: string[] = [];
      const fetchedPages: unknown[] = [];
      const pendingSearch = Promise.withResolvers<void>();
      const releaseSearch = Promise.withResolvers<void>();
      const runner = Bun.serve({
        unix: socket,
        async fetch(request) {
          const { url } = z.object({ url: z.string() }).parse(await request.json());
          fetchedPages.push(url);
          if (url !== 'https://example.com/a') return new Response(null, { status: 415 });
          return Response.json({
            kind: 'browser_read_public_page',
            url: 'https://example.com/final',
            title: 'Verified source',
            text: 'A fact present only in the page.',
            truncated: false,
          });
        },
      });
      process.env.BROWSER_RUNNER_SOCKET = socket;
      process.env.MODEL_PROVIDER_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString('base64');
      const search = Bun.serve({
        hostname: '127.0.0.1',
        port: 0,
        async fetch(request) {
          expect(new URL(request.url).pathname).toBe('/search');
          expect(request.method).toBe('POST');
          expect(request.headers.has('authorization')).toBe(false);
          const form = await request.formData();
          const query = String(form.get('q'));
          expect([...form.entries()]).toEqual([
            ['q', query],
            ['format', 'json'],
            ['locale', 'en'],
          ]);
          sentQueries.push(query);
          paidUsageAtDispatch.push(
            (await readSearchBudget(ctx.database.pool, ownerId, false)).personal.used,
          );
          if (query === searchQueries.websearchfailure) return new Response(null, { status: 503 });
          if (query === searchQueries.websearchcaptcha)
            return Response.json({
              results: [],
              unresponsive_engines: [['duckduckgo', 'CAPTCHA']],
            });
          if (query === searchQueries.websearchlegacyfree) return Response.json({ results: [] });
          if (query === searchQueries.websearchempty) return Response.json({ results: [] });
          if (query === searchQueries.websearchrevoked) {
            pendingSearch.resolve();
            await releaseSearch.promise;
          }
          return Response.json({
            results: [
              { url: 'http://example.com/cleartext', title: 'Excluded', content: 'No' },
              { url: 'https://example.com/a', title: 'A search title', content: 'Search preview' },
              { url: 'https://example.com/a#same', title: 'Duplicate', content: 'No' },
              {
                url: 'https://example.com/b',
                title: 'Preview only',
                content: 'Unable to open this page',
              },
            ],
          });
        },
      });
      const freeSearch = Bun.serve({
        hostname: '127.0.0.1',
        port: 0,
        async fetch(request) {
          expect(new URL(request.url).pathname).toBe('/search');
          expect(request.method).toBe('POST');
          expect(request.headers.has('authorization')).toBe(false);
          const form = await request.formData();
          const query = String(form.get('q'));
          expect([...form.entries()]).toEqual([
            ['q', query],
            ['format', 'json'],
            ['locale', 'en'],
          ]);
          freeQueries.push(query);
          if (query === searchQueries.websearchfreefailure)
            return new Response(null, { status: 503 });
          if (query !== searchQueries.websearchplatform) return Response.json({ results: [] });
          return Response.json({
            results: [
              { url: 'https://example.com/b', title: 'A free source', content: 'A preview' },
            ],
            unresponsive_engines: [['mwmbl', 'network error']],
          });
        },
      });
      const endpoint = new URL('/search', search.url).href;
      process.env.WEB_SEARCH_URL = endpoint;
      const freeEndpoint = new URL('/search', freeSearch.url).href;
      ctx.browserRunDriver = createRunDriver(ctx.database.pool);
      try {
        const { headers, conversationId, session } = await actor();
        ownerId = session.userId;
        const initialBudget = (await readSearchBudget(ctx.database.pool, ownerId, true)).admin!;
        const initialSettings = {
          personalDailyLimit: initialBudget.personalDailyLimit,
          freeDailyCalls: initialBudget.freeDailyCalls,
          paidDailyBudgetFen: initialBudget.paidDailyBudgetFen,
        };
        restoreBudget = () => setTestSearchBudget(ctx.database.pool, ownerId, initialSettings);
        const provider = (await listProviders(ctx.database.pool, session.userId)).items[0]!;
        const providerPath = `/api/v1/model-providers/${provider.id}`;
        const messagePath = '/api/v1/conversations/messages';
        async function setSearchGrants(...grants: string[]) {
          await ctx.database.pool.query(
            `UPDATE personal_bots SET config = jsonb_set(
             config, '{tool_ids}', ((config->'tool_ids') - ARRAY[$2, $3, $4]::text[]) || $5::jsonb)
           WHERE id = (SELECT bot_id FROM conversations WHERE id = $1)`,
            [conversationId, searchTool, oldSearchGrant, searchGrant, JSON.stringify(grants)],
          );
        }
        function searchMessage(kind: string, topic = '公开发布动态') {
          const id = randomUUID();
          return {
            id,
            payload: {
              ...input(conversationId, id, kind),
              authorization_revision: 'delegation/1',
              raw_text: ` \tnativeCase:${id}:${kind} ${topic} \n`,
            },
          };
        }
        function toolNames(request: z.infer<typeof ModelBody> | undefined) {
          return request?.tools?.map((tool) => tool.function.name) ?? [];
        }
        async function ordinaryMessage(
          kind: string,
          topic?: string,
          files?: { name: string; text: string }[],
        ) {
          const { id, payload } = searchMessage(kind, topic);
          const response = await post(
            messagePath,
            files ? { ...payload, files } : payload,
            headers,
          );
          expect(response.status).toBe(200);
          expect(frames(await response.text()).at(-1)).toMatchObject({
            type: 'thread.completed',
            payload: { goal_result: { status: 'completed', answer: '普通回答，未查询公网。' } },
          });
          const names = toolNames(modelRequests.get(id)?.[0]);
          expect(names).toContain('get_user_prefs');
          expect(names).not.toContain(searchGrant);
          expect(names).not.toContain('browser_read_public_page');
          expect(names.includes(searchTool)).toBe(kind === 'websearchchat');
          expect(sentQueries).toEqual([]);
          return payload.raw_text.trim();
        }

        await ordinaryMessage('websearchnogrant');
        await setSearchGrants(searchTool);
        await ordinaryMessage('websearchlegacygrant');
        await setSearchGrants(oldSearchGrant);
        await ordinaryMessage('websearchpreviousgrant');
        await setSearchGrants(searchGrant);
        delete process.env.WEB_SEARCH_URL;
        await ordinaryMessage('websearchnoendpoint');
        process.env.WEB_SEARCH_URL = endpoint;
        delete process.env.BROWSER_RUNNER_SOCKET;
        await ordinaryMessage('websearchnosocket');
        process.env.BROWSER_RUNNER_SOCKET = socket;
        await ordinaryMessage('websearchattachment', '请阅读私有附件', [
          { name: 'private.txt', text: 'Private file' },
        ]);
        await ordinaryMessage('websearchlink', browserUrl);
        const privateHistory = await ordinaryMessage(
          'websearchchat',
          '正在讨论 AI 新模型发布。这是我的私人草稿',
        );
        process.env.WEB_SEARCH_FREE_URL = freeEndpoint;

        const { id, payload } = searchMessage(
          'websearch',
          '那就上个月的。' + ' '.repeat(100) + '请附来源。',
        );
        const legacy = await post(messagePath, { ...payload, web_search: true }, headers);
        expect(legacy.status).toBe(400);
        expect(await legacy.json()).toMatchObject({ error: { code: 'VALIDATION_ERROR' } });
        expect(modelRequests.has(id)).toBe(false);
        expect(sentQueries).toEqual([]);
        const configured = await post(
          `${providerPath}/actions/update`,
          {
            base_url: 'https://relay.example.com/v1',
            credential: { action: 'replace', api_key: 'fixture-model-key' },
          },
          headers,
        );
        expect(configured.status).toBe(200);
        const parameters = await post(
          `${providerPath}/models/actions/context-window`,
          {
            model_id: 'fixture-transport-only',
            context_window_tokens: null,
            max_output_tokens: 384,
            image_input: true,
          },
          headers,
        );
        expect(parameters.status).toBe(200);
        expect(await parameters.json()).toMatchObject({
          data: {
            model_parameters: {
              'fixture-transport-only': { max_output_tokens: 384, image_input: true },
            },
          },
        });
        const response = await post(messagePath, payload, headers);
        expect(response.status).toBe(200);
        const text = await response.text();
        const calls = modelRequests.get(id)!;
        expect(calls).toHaveLength(2);
        expect(calls[0]?.max_tokens).toBe(384);
        expect(toolNames(calls[0])).toEqual(
          expect.arrayContaining([searchTool, 'get_user_prefs', 'finish_goal']),
        );
        expect(toolNames(calls[0])).not.toContain(searchGrant);
        expect(
          calls[0]?.messages.some((message) => message.content?.includes(privateHistory)),
        ).toBe(true);
        expect(toolNames(calls[1])).toEqual(
          expect.arrayContaining(['get_user_prefs', 'finish_goal']),
        );
        expect(toolNames(calls[1])).not.toContain(searchTool);
        expect(toolNames(calls[1])).not.toContain('set_user_timezone');
        const observation = findModelObservation(calls[1]!.messages, searchObservation);
        expect(observation?.result).toMatchObject({
          status: 'ok',
          result: {
            items: [
              {
                url: 'https://example.com/a',
                page: {
                  url: 'https://example.com/final',
                  text: 'A fact present only in the page.',
                },
              },
              { url: 'https://example.com/b', snippet: 'Unable to open this page', page: null },
            ],
          },
        });
        expect(frames(text).at(-1)).toMatchObject({
          type: 'thread.completed',
          payload: {
            goal_result: {
              status: 'completed',
              outcomes: [{ status: 'achieved', receipt_refs: [observation!.invocation_id] }],
              answer: 'A fact present only in the page. [来源](https://example.com/final)',
            },
          },
        });
        const successfulQuery = releaseQuery;
        expect(sentQueries).toEqual([successfulQuery]);
        const readPages = ['https://example.com/a', 'https://example.com/b'];
        expect(fetchedPages).toEqual(readPages);

        await setSearchGrants();
        const replay = await post(messagePath, payload, headers);
        expect(replay.status).toBe(200);
        expect(await replay.text()).toBe(text);
        expect((await post(messagePath, { ...payload, raw_text: 'changed' }, headers)).status).toBe(
          409,
        );
        expect(modelCalls.get(id)).toBe(2);
        expect(sentQueries).toEqual([successfulQuery]);
        expect(fetchedPages).toEqual(readPages);
        await setSearchGrants(searchGrant);

        for (const kind of ['websearchmixed', 'websearchlate']) {
          const scenario = searchMessage(kind);
          const ordinary = await post(messagePath, scenario.payload, headers);
          expect(ordinary.status).toBe(200);
          const events = frames(await ordinary.text());
          const late = kind === 'websearchlate';
          expect(events.at(-1)).toMatchObject({
            type: 'thread.completed',
            payload: {
              goal_result: {
                status: 'completed',
                answer: late ? 'prefs:Europe/London' : '普通回答，未查询公网。',
              },
            },
          });
          const requests = modelRequests.get(scenario.id)!;
          expect(requests).toHaveLength(late ? 3 : 2);
          expect(toolNames(requests[0])).toEqual(
            expect.arrayContaining([searchTool, 'get_user_prefs']),
          );
          if (late) {
            for (const request of requests.slice(1))
              expect(toolNames(request)).not.toContain(searchTool);
            expect(findModelObservation(requests[1]!.messages, PrefsObservation)).toMatchObject({
              result: { status: 'ok', result: { kind: 'prefs', timezone_id: 'Europe/London' } },
            });
          }
          expect(
            (
              await ctx.database.pool.query(
                'SELECT tool_id FROM tool_invocations WHERE run_id=$1',
                [started(events).run_id],
              )
            ).rows,
          ).toEqual(late ? [{ tool_id: 'get_user_prefs' }] : []);
          expect(sentQueries).toEqual([successfulQuery]);
          expect(fetchedPages).toEqual(readPages);
        }

        const cleared = await post(
          `${providerPath}/actions/update`,
          { credential: { action: 'clear' } },
          headers,
        );
        expect(cleared.status).toBe(200);
        expect(await cleared.json()).toMatchObject({ data: { has_api_key: false } });
        const sent = [successfulQuery];
        for (const scenario of [
          {
            kind: 'websearchfailure',
            outcome: { status: 'failed', error: { code: 'WEB_SEARCH_UNAVAILABLE' } },
            answer: '搜索服务不可用，未能核实公开来源。',
          },
          {
            kind: 'websearchcaptcha',
            outcome: { status: 'failed', error: { code: 'WEB_SEARCH_UNAVAILABLE' } },
            answer: '搜索来源要求验证，此次未查成。',
          },
          {
            kind: 'websearchempty',
            outcome: { status: 'ok', result: { kind: searchTool, items: [] } },
            answer: '没有找到公开来源。',
          },
        ]) {
          const message = searchMessage(scenario.kind);
          const result = await post(messagePath, message.payload, headers);
          expect(result.status).toBe(200);
          const events = frames(await result.text());
          expect(events.at(-1)).toMatchObject({
            type: 'thread.completed',
            payload: { goal_result: { status: 'blocked', answer: scenario.answer } },
          });
          const requests = modelRequests.get(message.id)!;
          const empty = scenario.kind === 'websearchempty';
          expect(requests).toHaveLength(empty ? 3 : 2);
          for (const request of requests.slice(1)) {
            expect(toolNames(request)).toEqual(
              expect.arrayContaining(['get_user_prefs', 'finish_goal']),
            );
            expect(toolNames(request)).not.toContain(searchTool);
          }
          expect(
            findModelObservation(requests[1]!.messages, searchObservation)?.result,
          ).toMatchObject(scenario.outcome);
          expect(
            (
              await ctx.database.pool.query(
                'SELECT tool_id FROM tool_invocations WHERE run_id=$1',
                [started(events).run_id],
              )
            ).rows,
          ).toEqual(
            empty
              ? expect.arrayContaining([{ tool_id: searchTool }, { tool_id: 'get_user_prefs' }])
              : [{ tool_id: searchTool }],
          );
          if (empty) {
            expect(
              findModelObservation(requests[2]!.messages, PrefsObservation)?.result.status,
            ).toBe('ok');
          }
          sent.push(searchQueries[scenario.kind]!);
          expect(sentQueries).toEqual(sent);
          expect(fetchedPages).toEqual(readPages);
        }

        const revoked = searchMessage('websearchrevoked');
        const inFlight = await post(messagePath, revoked.payload, headers);
        expect(inFlight.status).toBe(200);
        const resultText = inFlight.text();
        try {
          await Promise.race([
            pendingSearch.promise,
            resultText.then(() => {
              throw new Error('run ended before dispatching the gated search');
            }),
          ]);
          await setSearchGrants();
        } finally {
          releaseSearch.resolve();
        }
        const revokedEvents = frames(await resultText);
        expect(revokedEvents.at(-1)).toMatchObject({
          type: 'thread.completed',
          payload: { goal_result: { status: 'blocked', answer: '未能使用公开搜索。' } },
        });
        const revokedRequests = modelRequests.get(revoked.id)!;
        expect(toolNames(revokedRequests[1])).toEqual(['finish_goal']);
        expect(
          findModelObservation(revokedRequests[1]!.messages, searchObservation)?.result.status,
        ).toBe('denied');
        expect(
          (
            await ctx.database.pool.query(
              'SELECT tool_id, outcome_kind FROM tool_invocations WHERE run_id=$1',
              [started(revokedEvents).run_id],
            )
          ).rows,
        ).toEqual([{ tool_id: searchTool, outcome_kind: 'denied' }]);
        expect(sentQueries).toEqual([...sent, searchQueries.websearchrevoked]);
        expect(fetchedPages).toEqual(readPages);
        expect(paidUsageAtDispatch).toEqual([1, 2, 3, 4, 5]);
        expect(freeQueries).toEqual([]);

        await setSearchGrants(searchGrant);
        await setTestSearchBudget(ctx.database.pool, ownerId, {
          ...initialSettings,
          personalDailyLimit: 5,
        });

        async function searchResult(kind: string) {
          const message = searchMessage(kind);
          const response = await post(messagePath, message.payload, headers);
          expect(response.status).toBe(200);
          const events = frames(await response.text());
          const requests = modelRequests.get(message.id)!;
          expect(requests).toHaveLength(2);
          expect(toolNames(requests[1])).toContain('get_user_prefs');
          expect(toolNames(requests[1])).not.toContain(searchTool);
          return {
            observation: findModelObservation(requests[1]!.messages, searchObservation)?.result,
            terminal: events.at(-1),
          };
        }

        expect(await searchResult('websearchpersonal')).toMatchObject({
          observation: { status: 'ok', result: { baidu_quota: 'personal_limit', items: [] } },
          terminal: {
            payload: {
              goal_result: {
                status: 'blocked',
                answer: '百度额度已用完，免费来源未找到匹配结果。',
              },
            },
          },
        });
        expect((await searchResult('websearchfreefailure')).observation).toMatchObject({
          status: 'failed',
          error: { code: 'WEB_SEARCH_UNAVAILABLE' },
        });

        process.env.WEB_SEARCH_FREE_URL = new URL('/search?format=json', freeEndpoint).href;
        expect((await searchResult('websearchinvalidfree')).observation).toMatchObject({
          status: 'failed',
          error: { code: 'WEB_SEARCH_PERSONAL_LIMIT' },
        });
        process.env.WEB_SEARCH_FREE_URL = new URL('/alternate', endpoint).href;
        expect((await searchResult('websearchsamefree')).observation).toMatchObject({
          status: 'failed',
          error: { code: 'WEB_SEARCH_PERSONAL_LIMIT' },
        });

        delete process.env.WEB_SEARCH_FREE_URL;
        process.env.WEB_SEARCH_BAIDU_URL = endpoint;
        delete process.env.WEB_SEARCH_URL;
        expect((await searchResult('websearchnofree')).observation).toMatchObject({
          status: 'failed',
          error: { code: 'WEB_SEARCH_PERSONAL_LIMIT' },
        });
        delete process.env.WEB_SEARCH_BAIDU_URL;
        process.env.WEB_SEARCH_URL = endpoint;
        expect((await searchResult('websearchlegacyfree')).observation).toEqual({
          status: 'ok',
          result: { kind: searchTool, items: [] },
        });
        expect(freeQueries).toEqual([
          searchQueries.websearchpersonal,
          searchQueries.websearchfreefailure,
        ]);

        process.env.WEB_SEARCH_FREE_URL = freeEndpoint;
        await setTestSearchBudget(ctx.database.pool, ownerId, {
          ...initialSettings,
          freeDailyCalls: initialBudget.used + 5,
          paidDailyBudgetFen: 0,
        });
        expect((await searchResult('websearchplatform')).observation).toMatchObject({
          status: 'ok',
          result: {
            baidu_quota: 'platform_limit',
            items: [{ url: 'https://example.com/b', snippet: 'A preview', page: null }],
          },
        });

        delete process.env.WEB_SEARCH_URL;
        expect((await searchResult('websearchfreeonly')).observation).toEqual({
          status: 'ok',
          result: { kind: searchTool, items: [] },
        });
        expect(freeQueries.slice(2)).toEqual([
          searchQueries.websearchplatform,
          searchQueries.websearchfreeonly,
        ]);
        expect(sentQueries).toEqual([
          ...sent,
          searchQueries.websearchrevoked,
          searchQueries.websearchlegacyfree,
        ]);
        expect(paidUsageAtDispatch).toEqual([1, 2, 3, 4, 5, 5]);
        expect((await readSearchBudget(ctx.database.pool, ownerId, false)).personal.used).toBe(5);
      } finally {
        releaseSearch.resolve();
        await ctx.browserRunDriver.shutdown();
        ctx.browserRunDriver = undefined;
        if (originalSearch === undefined) delete process.env.WEB_SEARCH_URL;
        else process.env.WEB_SEARCH_URL = originalSearch;
        if (originalFreeSearch === undefined) delete process.env.WEB_SEARCH_FREE_URL;
        else process.env.WEB_SEARCH_FREE_URL = originalFreeSearch;
        if (originalBaiduSearch === undefined) delete process.env.WEB_SEARCH_BAIDU_URL;
        else process.env.WEB_SEARCH_BAIDU_URL = originalBaiduSearch;
        if (originalSocket === undefined) delete process.env.BROWSER_RUNNER_SOCKET;
        else process.env.BROWSER_RUNNER_SOCKET = originalSocket;
        if (originalKey === undefined) delete process.env.MODEL_PROVIDER_ENCRYPTION_KEY;
        else process.env.MODEL_PROVIDER_ENCRYPTION_KEY = originalKey;
        await search.stop(true);
        await freeSearch.stop(true);
        await runner.stop(true);
        await rm(socketRoot, { recursive: true, force: true });
        await restoreBudget?.();
      }
    }, 30_000);
  },
);

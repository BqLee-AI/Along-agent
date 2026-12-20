import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { withTransaction } from '../../src/db/transaction.js';
import { forbidden } from '../../src/platform/errors.js';
import {
  addModel,
  createConfiguredSdkStep,
  createProvider,
  measureSdkContext,
  readModelGrantRevision,
  removeModel,
  requestAccountInference,
  resolveSelection,
  updateProvider,
  type ModelTransportFactory,
} from '../../src/features/model-providers/public.js';
import {
  createIntegrationDatabase,
  databaseUrl,
  seedAdmittedSession,
  type IntegrationDatabase,
} from './setup.js';

(databaseUrl ? describe : describe.skip)('account-scoped inference without chat runs', () => {
  let db: IntegrationDatabase;
  beforeAll(async () => {
    db = await createIntegrationDatabase();
  });
  afterAll(async () => {
    await db?.close();
  });
  async function setup(modelId = 'test-model', baseUrl = 'https://provider.example.test/v1') {
    const { userId: ownerId } = await seedAdmittedSession(db.pool);
    const { id } = await createProvider(db.pool, ownerId, 'account model');
    await updateProvider(db.pool, ownerId, id, { base_url: baseUrl });
    await addModel(db.pool, ownerId, id, modelId);
    const binding = await withTransaction(db.pool, (client) =>
      resolveSelection(client, ownerId, { provider_id: id, model_id: modelId }),
    );
    return {
      ownerId,
      binding,
      purpose: 'memory' as const,
      system: 'Extract a supported preference',
      material: 'Short answers, please.',
      authorize: async () => {},
    };
  }
  function inference(
    afterDispatch?: () => Promise<void>,
    usage: { total_tokens: number } | null = { total_tokens: 17 },
  ): ModelTransportFactory {
    return async () => ({
      measure: measureSdkContext,
      model: async function* (_request, tools, _signal, authorize) {
        expect(tools).toEqual([]);
        await authorize!(() => {});
        await afterDispatch?.();
        yield {
          type: 'complete',
          reply: { message: { content: 'Preference: concise answers.', tool_calls: [] }, usage },
        };
      },
    });
  }
  test('disables reasoning on the wire only for opted-in background model calls', async () => {
    const key = 'MODEL_PROVIDER_BACKGROUND_NO_REASONING_ORIGINS';
    const previous = process.env[key];
    const modelId = 'deepseek-v4.1-flash';
    const origin = 'https://provider.example.test';
    const baseUrl = `${origin}/v1`;
    const content = '{"decisions":[]}';
    const expectWireEffort =
      (expected?: 'none'): ModelTransportFactory =>
      async (config) => ({
        measure: measureSdkContext,
        model: createConfiguredSdkStep(
          { baseUrl: config.base_url, model: config.model_id },
          async (_url, init, authorize) => {
            await authorize!(() => {});
            const body = JSON.parse(String(init?.body));
            if (expected) expect(body.reasoning_effort).toBe(expected);
            else expect(body).not.toHaveProperty('reasoning_effort');
            const data = JSON.stringify({
              choices: [{ index: 0, delta: { content }, finish_reason: 'stop' }],
            });
            return new Response(`data: ${data}\n\ndata: [DONE]\n\n`, {
              headers: { 'content-type': 'text/event-stream' },
            });
          },
        ),
      });
    try {
      process.env[key] = `https://unrelated.example.test, ${origin}`;
      const selected = await setup(modelId, baseUrl);
      for (const purpose of ['service', 'memory'] as const) {
        expect(
          await requestAccountInference(
            db.pool,
            { ...selected, purpose },
            expectWireEffort('none'),
          ),
        ).toBe(content);
      }
      expect(
        await requestAccountInference(
          db.pool,
          { ...selected, purpose: 'opening' },
          expectWireEffort(),
        ),
      ).toBe(content);
      const sameModelOtherProvider = await setup(modelId, `${origin}.different.test/v1`);
      expect(
        await requestAccountInference(db.pool, sameModelOtherProvider, expectWireEffort()),
      ).toBe(content);
      expect(await requestAccountInference(db.pool, await setup(), expectWireEffort())).toBe(
        content,
      );
      delete process.env[key];
      expect(await requestAccountInference(db.pool, selected, expectWireEffort())).toBe(content);
    } finally {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    }
  });
  test('accounts for real usage independently of chat without imposing a fixed daily cap', async () => {
    const input = await setup();
    expect(await requestAccountInference(db.pool, input, inference())).toBe(
      'Preference: concise answers.',
    );
    await requestAccountInference(db.pool, input, inference(undefined, null));
    const { rows } = await db.pool.query(
      'SELECT actual_tokens, charged_tokens FROM account_inference_calls WHERE owner_id=$1 ORDER BY started_at',
      [input.ownerId],
    );
    expect(rows[0]).toEqual({ actual_tokens: 17, charged_tokens: 17 });
    expect(rows[1].actual_tokens).toBeNull();
    expect(rows[1].charged_tokens).toBeGreaterThan(17);
    await db.pool.query(
      `INSERT INTO account_inference_calls (id,owner_id,provider_version_id,purpose,charged_tokens)
       SELECT gen_random_uuid(),$1,$2,'memory',200000 FROM generate_series(1,70)`,
      [input.ownerId, input.binding.version_id],
    );
    expect(await requestAccountInference(db.pool, input, inference())).toBe(
      'Preference: concise answers.',
    );
  });
  test('persists only reported token counts and attributes model and feature independently of purpose', async () => {
    const input = await setup('usage-model');
    const fixture =
      (usage?: Record<string, number>, finish: 'stop' | 'length' = 'stop'): ModelTransportFactory =>
      async (config) => ({
        measure: measureSdkContext,
        model: createConfiguredSdkStep(
          { baseUrl: config.base_url, model: config.model_id },
          async (_url, _init, authorize) => {
            await authorize!(() => {});
            const content = JSON.stringify({
              choices: [{ index: 0, delta: { content: 'Result' }, finish_reason: finish }],
            });
            const trailer =
              usage === undefined ? '' : `data: ${JSON.stringify({ choices: [], usage })}\n\n`;
            return new Response(`data: ${content}\n\n${trailer}data: [DONE]\n\n`, {
              headers: { 'content-type': 'text/event-stream' },
            });
          },
        ),
      });

    expect(
      await requestAccountInference(
        db.pool,
        { ...input, purpose: 'opening', featureSource: 'bot_opening' },
        fixture({ prompt_tokens: 0, completion_tokens: 5, total_tokens: 5 }),
      ),
    ).toBe('Result');
    expect(
      await requestAccountInference(
        db.pool,
        { ...input, purpose: 'memory', featureSource: 'account_memory' },
        fixture({ prompt_tokens: 9 }),
      ),
    ).toBe('Result');
    expect(
      await requestAccountInference(
        db.pool,
        { ...input, purpose: 'service', featureSource: 'proactive_service' },
        fixture(),
      ),
    ).toBe('Result');
    await expect(
      requestAccountInference(
        db.pool,
        { ...input, purpose: 'service', featureSource: 'standing_task' },
        fixture({ prompt_tokens: 10, completion_tokens: 12, total_tokens: 22 }, 'length'),
      ),
    ).rejects.toMatchObject({ errorCode: 'STATE_CONFLICT' });

    const { rows } = await db.pool.query(
      `SELECT purpose,feature_source,model_id,prompt_tokens,completion_tokens,actual_tokens,
              dispatched,charged_tokens FROM account_inference_calls WHERE owner_id=$1
       ORDER BY feature_source`,
      [input.ownerId],
    );
    expect(rows).toEqual([
      {
        purpose: 'memory',
        feature_source: 'account_memory',
        model_id: 'usage-model',
        prompt_tokens: 9,
        completion_tokens: null,
        actual_tokens: null,
        dispatched: true,
        charged_tokens: expect.any(Number),
      },
      {
        purpose: 'opening',
        feature_source: 'bot_opening',
        model_id: 'usage-model',
        prompt_tokens: 0,
        completion_tokens: 5,
        actual_tokens: 5,
        dispatched: true,
        charged_tokens: 5,
      },
      {
        purpose: 'service',
        feature_source: 'proactive_service',
        model_id: 'usage-model',
        prompt_tokens: null,
        completion_tokens: null,
        actual_tokens: null,
        dispatched: true,
        charged_tokens: expect.any(Number),
      },
      {
        purpose: 'service',
        feature_source: 'standing_task',
        model_id: 'usage-model',
        prompt_tokens: 10,
        completion_tokens: 12,
        actual_tokens: 22,
        dispatched: true,
        charged_tokens: 22,
      },
    ]);
    expect(rows[0].charged_tokens).toBeGreaterThan(9);
    expect(rows[2].charged_tokens).toBeGreaterThan(0);
  });

  test('revocation between reservation and dispatch sends no bytes and releases the token charge', async () => {
    const input = await setup();
    let permitted = true;
    let enqueued = false;
    const invoke = requestAccountInference(
      db.pool,
      {
        ...input,
        authorize: async () => {
          if (!permitted) throw Error('source withdrawn');
        },
      },
      async () => {
        permitted = false;
        return {
          measure: measureSdkContext,
          model: async function* (_request, _tools, _signal, authorize) {
            await authorize!(() => {
              enqueued = true;
            });
            yield {
              type: 'complete',
              reply: { message: { content: 'unused', tool_calls: [] }, usage: null },
            };
          },
        };
      },
    );
    await expect(invoke).rejects.toThrow('source withdrawn');
    expect(enqueued).toBe(false);
    const { rows } = await db.pool.query(
      'SELECT charged_tokens,actual_tokens FROM account_inference_calls WHERE owner_id=$1',
      [input.ownerId],
    );
    expect(rows).toEqual([{ charged_tokens: 0, actual_tokens: null }]);
  });
  test('reports feature authorization withdrawal rather than model failure at dispatch', async () => {
    const input = await setup();
    const { ownerId, binding } = input;
    let enqueued = false;
    await expect(
      requestAccountInference(
        db.pool,
        {
          ...input,
          async authorize(client) {
            if (!(await readModelGrantRevision(client, ownerId, binding)))
              throw forbidden('feature destination withdrawn');
          },
        },
        async () => {
          await removeModel(db.pool, ownerId, binding.provider_id, binding.model_id);
          return {
            measure: measureSdkContext,
            model: createConfiguredSdkStep(
              { baseUrl: 'https://provider.example.test/v1', model: binding.model_id },
              async (_url, _init, authorize) => {
                await authorize!(() => {
                  enqueued = true;
                });
                throw new Error('unexpected model request');
              },
            ),
          };
        },
      ),
    ).rejects.toMatchObject({ errorCode: 'FORBIDDEN', message: 'feature destination withdrawn' });
    expect(enqueued).toBe(false);
  });

  test('blocks pre-dispatch work after a pause and preserves usage for an already dispatched call', async () => {
    const input = await setup();
    const pause = () =>
      db.pool.query(
        `INSERT INTO account_background_pauses(owner_id,paused_since,updated_at)
       VALUES($1,clock_timestamp(),clock_timestamp())
       ON CONFLICT(owner_id) DO UPDATE SET paused_since=clock_timestamp(),resumed_at=NULL,updated_at=clock_timestamp()`,
        [input.ownerId],
      );
    const resume = () =>
      db.pool.query(
        'UPDATE account_background_pauses SET resumed_at=clock_timestamp() WHERE owner_id=$1',
        [input.ownerId],
      );

    let enqueued = false;
    await expect(
      requestAccountInference(db.pool, input, async () => {
        await pause();
        await resume();
        return {
          measure: measureSdkContext,
          model: async function* (_request, _tools, _signal, authorize) {
            await authorize!(() => {
              enqueued = true;
            });
            yield {
              type: 'complete',
              reply: { message: { content: 'avoidable call', tool_calls: [] }, usage: null },
            };
          },
        };
      }),
    ).rejects.toMatchObject({ errorCode: 'STATE_CONFLICT' });
    expect(enqueued).toBe(false);
    await expect(
      requestAccountInference(
        db.pool,
        input,
        inference(async () => {
          await pause();
        }),
      ),
    ).rejects.toMatchObject({ errorCode: 'STATE_CONFLICT' });
    const { rows } = await db.pool.query(
      `SELECT dispatched, charged_tokens, actual_tokens FROM account_inference_calls
       WHERE owner_id=$1 ORDER BY started_at`,
      [input.ownerId],
    );
    expect(rows).toEqual([
      { dispatched: false, charged_tokens: 0, actual_tokens: null },
      { dispatched: true, charged_tokens: 17, actual_tokens: 17 },
    ]);
    expect(
      await requestAccountInference(db.pool, { ...input, purpose: 'opening' }, inference()),
    ).toBe('Preference: concise answers.');
  });

  test('rejects cross-owner use and withholds a result after provider changes during dispatch', async () => {
    const input = await setup();
    const { userId: other } = await seedAdmittedSession(db.pool);
    await expect(
      requestAccountInference(db.pool, { ...input, ownerId: other }, inference()),
    ).rejects.toMatchObject({ errorCode: 'FORBIDDEN' });
    const change = async () => {
      await updateProvider(db.pool, input.ownerId, input.binding.provider_id, {
        base_url: 'https://replacement.example.test/v1',
      });
    };
    await expect(requestAccountInference(db.pool, input, inference(change))).rejects.toMatchObject({
      errorCode: 'STATE_CONFLICT',
    });
    await expect(requestAccountInference(db.pool, input, inference())).rejects.toMatchObject({
      errorCode: 'STATE_CONFLICT',
    });
    const { rows } = await db.pool.query(
      'SELECT actual_tokens FROM account_inference_calls WHERE owner_id=$1',
      [input.ownerId],
    );
    expect(rows).toEqual([{ actual_tokens: 17 }]);
  });
});

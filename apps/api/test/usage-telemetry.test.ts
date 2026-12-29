import { describe, expect, test } from 'bun:test';
import { HarnessModelStepSchema } from '../src/platform/harness-contracts';
import { reportedModelUsage } from '../src/features/model-providers/inference/model-contract.js';
import { createConfiguredSdkStep } from '../src/features/model-providers/inference/sdk-step.js';

const counts = { prompt_tokens: 12, completion_tokens: 3, total_tokens: 15 };

describe('provider usage telemetry', () => {
  async function run(usage?: unknown, finish = 'stop') {
    const content = JSON.stringify({
      choices: [{ index: 0, delta: { content: 'hello' }, finish_reason: finish }],
    });
    const trailer =
      usage === undefined ? '' : `data: ${JSON.stringify({ choices: [], usage })}\n\n`;
    const model = createConfiguredSdkStep(
      { baseUrl: 'https://provider.example.test/v1', model: 'usage-fixture' },
      async () =>
        new Response(`data: ${content}\n\n${trailer}data: [DONE]\n\n`, {
          headers: { 'content-type': 'text/event-stream' },
        }),
    );
    const steps = await Array.fromAsync(
      model(
        {
          type: 'model',
          messages: [{ role: 'user', content: 'test' }],
          remaining_tokens: null,
          max_output_tokens: 100,
        },
        [],
        new AbortController().signal,
      ),
    );
    const terminal = steps.at(-1);
    if (!terminal || terminal.type === 'delta') throw new Error('missing terminal model step');
    return terminal;
  }

  test('configured SDK carries split counts alongside unchanged native complete and failure frames', async () => {
    const complete = await run(counts);
    expect(HarnessModelStepSchema.parse(complete)).toEqual({
      type: 'complete',
      reply: { message: { content: 'hello', tool_calls: [] }, usage: { total_tokens: 15 } },
    });
    expect(reportedModelUsage.get(complete)).toEqual(counts);

    const failed = await run(counts, 'length');
    expect(HarnessModelStepSchema.parse(failed)).toMatchObject({
      type: 'failed',
      error: { code: 'HARNESS_CONTEXT_LIMIT' },
      usage: { total_tokens: 15 },
    });
    expect(reportedModelUsage.get(failed)).toEqual(counts);
  });

  test('configured SDK does not fill in unknown totals or splits', async () => {
    const partial = await run({ prompt_tokens: 8, completion_tokens: 0 });
    expect(partial).toMatchObject({ type: 'complete', reply: { usage: null } });
    expect(reportedModelUsage.get(partial)).toEqual({ prompt_tokens: 8, completion_tokens: 0 });

    const totalOnly = await run({ total_tokens: 7 });
    expect(totalOnly).toMatchObject({ type: 'complete', reply: { usage: { total_tokens: 7 } } });
    expect(reportedModelUsage.get(totalOnly)).toEqual({ total_tokens: 7 });

    const unknown = await run();
    expect(unknown).toMatchObject({ type: 'complete', reply: { usage: null } });
    expect(reportedModelUsage.has(unknown)).toBe(false);
  });
});

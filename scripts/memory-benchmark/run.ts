import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import type { Pool } from 'pg';
import { createRunDriver } from '../../apps/api/src/agent/execution/driver/driver.js';
import { startConversationRun } from '../../apps/api/src/agent/run/admit-message.js';
import {
  DELEGATION_TOOL_IDS,
  DELEGATION_WORKSPACE_CREATE_TOOL_IDS,
  DELEGATION_WORKSPACE_READ_TOOL_IDS,
  DELEGATION_WORKSPACE_WRITE_TOOL_IDS,
  MEMORY_SOURCE_TOOL_ID,
  MEMORY_TOOL_IDS,
} from '../../apps/api/src/agent/tools/contracts.js';
import { withOwnerTransaction } from '../../apps/api/src/db/transaction.js';
import {
  conversationMemorySources,
  createContextPolicy,
} from '../../apps/api/src/features/conversations/public.js';
import { localOffice } from '../../apps/api/src/features/memory/account-evidence.js';
import { memoryCandidates } from '../../apps/api/src/features/memory/account-recall.js';
import {
  createMemoryService,
  freezeAccountMemoryForRun,
  hasAccountMemoryForRun,
  readSharedMemory,
} from '../../apps/api/src/features/memory/public.js';
import {
  addModel,
  createProvider,
  measureSdkContext,
  resolveSelection,
  updateProvider,
  type ModelTransportFactory,
} from '../../apps/api/src/features/model-providers/public.js';
import { loadTimeContext } from '../../apps/api/src/features/time/public.js';
import { z } from 'zod';
import { findModelObservation } from '../../apps/api/test/helpers/harness-consumer.js';
import { seedPersonalBot } from '../../apps/api/test/helpers/bot-conversation.js';
import {
  createIntegrationDatabase,
  seedAdmittedSession,
} from '../../apps/api/test/integration/setup.js';
import {
  buildBackgroundMemories,
  GATE_CASES,
  HARD_NEGATIVES,
  RETRIEVAL_QUERIES,
  TARGET_MEMORIES,
  type BenchmarkMemorySeed,
  type QueryBucket,
} from './fixtures.js';

type BotProfileName = 'empty' | 'readonly_compat' | 'r3_readonly' | 'full_tools';

type FailureStage =
  | 'HIT'
  | 'FALLBACK_ONLY_HIT'
  | 'CORRECT_NEGATIVE'
  | 'FALSE_POSITIVE'
  | 'POLICY_BLOCKED'
  | 'STORE_UNREACHABLE'
  | 'LEXICAL_MISS'
  | 'RANKING_MISS';

interface GateObservation {
  caseId: string;
  group: string;
  prompt: string;
  note: string;
  botProfile: BotProfileName;
  runStatus: string;
  frozenInDb: boolean;
  frozenCount: number;
  providerCalled: boolean;
  accountMemoryDelivered: boolean;
  targetFactDelivered: boolean;
  providerTools: string[];
  hasBusinessSearchTool: boolean;
  hasR3RecallTool: boolean;
}

interface CrossStoreObservation {
  caseId: string;
  storedIn: 'r3_only' | 'account_only' | 'both' | 'neither';
  token: string;
  accountAutoInjectHit: boolean;
  r3ToolCalled: boolean;
  r3ToolStrictHit: boolean;
  r3ToolFallbackOnlyHit: boolean;
  r3ToolReturnedItems: number;
  unifiedSearchHit: boolean;
  unifiedRefStores: string[];
}

interface QueryEvalRow {
  queryId: string;
  bucket: QueryBucket;
  query: string;
  expectedKeys: string[];
  strictHitAt5: boolean;
  strictHitAt8: boolean;
  deliveredHitAt5: boolean;
  deliveredHitAt8: boolean;
  fallbackOnlyHit: boolean;
  mrr: number;
  returnedCount: number;
  strictReturnedCount: number;
  backgroundCount: number;
  forbiddenViolation: boolean;
  failureStage: FailureStage;
  topReturnedKeys: string[];
}

interface BucketSummary {
  bucket: QueryBucket;
  total: number;
  strictRecallAt5: number;
  strictRecallAt8: number;
  deliveredRecallAt5: number;
  deliveredRecallAt8: number;
  fallbackOnlyRate: number;
  mrr: number;
  falsePositiveRate: number;
  backgroundProvidedRate: number;
  forbiddenViolations: number;
  failureCounts: Record<string, number>;
}

interface LatencySummary {
  store: 'r3' | 'account';
  rows: number;
  samples: number;
  p50Ms: number;
  p95Ms: number;
  maxMs: number;
}

const READONLY_COMPAT_TOOLS = [
  'get_user_prefs',
  'list_tasks',
  'get_task',
  'list_followups',
  'read_brief_cards',
  'read_run_observation',
];

const R3_READONLY_TOOLS = [...READONLY_COMPAT_TOOLS, 'recall_memories', MEMORY_SOURCE_TOOL_ID];

const FULL_TOOLS = [
  ...new Set([
    ...DELEGATION_TOOL_IDS,
    ...DELEGATION_WORKSPACE_READ_TOOL_IDS,
    ...DELEGATION_WORKSPACE_WRITE_TOOL_IDS,
    ...DELEGATION_WORKSPACE_CREATE_TOOL_IDS,
    ...MEMORY_TOOL_IDS,
    MEMORY_SOURCE_TOOL_ID,
    'feishu_docx_read',
    'learn_docs_search',
  ]),
];

const BOT_PROFILES: Record<BotProfileName, string[]> = {
  empty: [],
  readonly_compat: READONLY_COMPAT_TOOLS,
  r3_readonly: R3_READONLY_TOOLS,
  full_tools: FULL_TOOLS,
};

function parseJsonOutArg(): string | null {
  const index = process.argv.indexOf('--json');
  if (index >= 0 && process.argv[index + 1]) return process.argv[index + 1]!;
  return null;
}

async function createConversationForBot(
  pool: Pool,
  ownerId: string,
  botId: string,
): Promise<string> {
  const { rows } = await pool.query<{ id: string }>(
    `INSERT INTO conversations (id, owner_id, bot_id, title, anchor_received_at_utc)
     VALUES (gen_random_uuid(), $1, $2, '', NULL) RETURNING id`,
    [ownerId, botId],
  );
  return rows[0]!.id;
}

async function waitForRunTerminal(
  pool: Pool,
  ownerId: string,
  runId: string,
  timeoutMs = 8000,
): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const { rows } = await pool.query<{ status: string }>(
      'SELECT status FROM agent_runs WHERE id=$1 AND owner_id=$2',
      [runId, ownerId],
    );
    const status = rows[0]?.status ?? 'missing';
    if (status !== 'running') {
      return status;
    }
    await delay(25);
  }
  const { rows } = await pool.query<{ status: string }>(
    'SELECT status FROM agent_runs WHERE id=$1 AND owner_id=$2',
    [runId, ownerId],
  );
  return rows[0]?.status ?? 'timeout';
}

function percentile(values: number[], p: number): number {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Number(sorted[idx]!.toFixed(2));
}

function pct(numerator: number, denominator: number): number {
  if (!denominator) return 0;
  return Number(((numerator / denominator) * 100).toFixed(1));
}

// ============================================================================
// Suite A: End-to-End Tool-Capable Bot Gate Matrix (Real startConversationRun)
// ============================================================================
async function runSuiteA(pool: Pool): Promise<GateObservation[]> {
  const { userId: ownerId, sessionId } = await seedAdmittedSession(pool);
  const { id: provider_id } = await createProvider(pool, ownerId, 'Bench Gate Provider');
  await updateProvider(pool, ownerId, provider_id, { base_url: 'https://bench.example.test/v1' });
  const model = { provider_id, model_id: 'bench-model' };
  await addModel(pool, ownerId, provider_id, model.model_id);

  const memory = createMemoryService({ pool, sources: conversationMemorySources });
  await memory.account.saveSettings(ownerId, {
    expectedRevision: 0,
    chat: false,
    office: false,
    model,
  });

  const targetMarker = '先讲这版改了什么再讲客户收益';
  await memory.account.create(ownerId, randomUUID(), {
    category: 'preference',
    title: '客户演示顺序',
    scope: '高频客户产品演示',
    summary: `客户演示时必须${targetMarker}。`,
  });
  await memory.account.create(ownerId, randomUUID(), {
    category: 'preference',
    title: '出差交通习惯',
    scope: '国内出差订票',
    summary: '出差首选高铁二等座靠窗位，不坐红眼航班。',
  });

  const botIds: Record<BotProfileName, string> = {
    empty: await seedPersonalBot(pool, ownerId, {
      modelSelection: model,
      config: { name: 'Empty Bot', role: '', introduction: '', tool_ids: BOT_PROFILES.empty },
    }),
    readonly_compat: await seedPersonalBot(pool, ownerId, {
      modelSelection: model,
      config: {
        name: 'Readonly Bot',
        role: '',
        introduction: '',
        tool_ids: BOT_PROFILES.readonly_compat,
      },
    }),
    r3_readonly: await seedPersonalBot(pool, ownerId, {
      modelSelection: model,
      config: {
        name: 'R3 Readonly Bot',
        role: '',
        introduction: '',
        tool_ids: BOT_PROFILES.r3_readonly,
      },
    }),
    full_tools: await seedPersonalBot(pool, ownerId, {
      modelSelection: model,
      config: {
        name: 'Full Tools Bot',
        role: '',
        introduction: '',
        tool_ids: BOT_PROFILES.full_tools,
      },
    }),
  };

  const driver = createRunDriver(pool);
  const results: GateObservation[] = [];
  const timeContext = loadTimeContext('fixture-v1');

  try {
    for (const gateCase of GATE_CASES) {
      for (const botProfile of Object.keys(BOT_PROFILES) as BotProfileName[]) {
        let providerCalled = false;
        let accountMemoryText: string | null = null;
        let providerTools: string[] = [];

        const modelTransport: ModelTransportFactory = async () => ({
          measure: measureSdkContext,
          model: async function* (request, tools, _signal, authorize) {
            providerCalled = true;
            providerTools = tools.map((t) => t.name);
            const memMsg = request.messages.find(
              (m) => typeof m.content === 'string' && m.content.startsWith('{"account_memory":'),
            );
            accountMemoryText = memMsg ? String(memMsg.content) : null;
            await authorize?.(() => {});
            yield {
              type: 'complete',
              reply: {
                message: {
                  content: null,
                  tool_calls: [
                    {
                      id: 'finish_1',
                      type: 'function',
                      function: {
                        name: 'finish_goal',
                        arguments: JSON.stringify({
                          status: 'completed',
                          outcomes: [{ description: 'ok', status: 'achieved', receipt_refs: [] }],
                          clarification: null,
                          answer: '已完成测试回复。',
                        }),
                      },
                    },
                  ],
                },
                usage: { total_tokens: 20 },
              },
            };
          },
        });

        const conversationId = await createConversationForBot(pool, ownerId, botIds[botProfile]);
        const admitted = await startConversationRun(
          {
            pool,
            runDriver: driver,
            timeContext,
            modelTransport,
            harness: {
              maxIterations: 4,
              maxTokens: 8000,
              contextPolicy: createContextPolicy({ completionCap: 512, model: model.model_id }),
            },
          },
          ownerId,
          randomUUID(),
          {
            conversation_id: conversationId,
            execution: 'harness',
            authorization_revision: 'delegation/1',
            raw_text: gateCase.prompt,
          },
          randomUUID(),
          sessionId,
        );

        const runId = admitted.runId;
        const runStatus = await waitForRunTerminal(pool, ownerId, runId);

        const frozenRow = await withOwnerTransaction(pool, ownerId, async (client) => {
          const has = await hasAccountMemoryForRun(client, { ownerId, runId });
          if (!has) return { has: false, count: 0 };
          const { rows } = await client.query<{ refs: { refs?: unknown[] } }>(
            'SELECT refs FROM account_memory_run_context WHERE run_id=$1 AND owner_id=$2',
            [runId, ownerId],
          );
          return { has: true, count: rows[0]?.refs?.refs?.length ?? 0 };
        });

        results.push({
          caseId: gateCase.id,
          group: gateCase.group,
          prompt: gateCase.prompt,
          note: gateCase.note,
          botProfile,
          runStatus,
          frozenInDb: frozenRow.has,
          frozenCount: frozenRow.count,
          providerCalled,
          accountMemoryDelivered: accountMemoryText !== null,
          targetFactDelivered: accountMemoryText?.includes(targetMarker) ?? false,
          providerTools,
          hasBusinessSearchTool: providerTools.includes('learn_docs_search'),
          hasR3RecallTool: providerTools.includes('recall_memories'),
        });
      }
    }
  } finally {
    await driver.shutdown();
  }

  return results;
}

// ============================================================================
// Suite B: Bidirectional Cross-Store Visibility (B1: auto-learn OFF, B2: ON)
// ============================================================================
async function runSuiteB(pool: Pool): Promise<{
  b1: CrossStoreObservation[];
  b2ChatLearningJobsEnqueued: number;
  b2Note: string;
}> {
  const { userId: ownerId, sessionId } = await seedAdmittedSession(pool);
  const { id: provider_id } = await createProvider(pool, ownerId, 'Bench CrossStore Provider');
  await updateProvider(pool, ownerId, provider_id, { base_url: 'https://bench.example.test/v1' });
  const model = { provider_id, model_id: 'bench-cross' };
  await addModel(pool, ownerId, provider_id, model.model_id);

  const memory = createMemoryService({ pool, sources: conversationMemorySources });
  // Explicitly turn OFF auto-learning so B1 measures pure store isolation without chat-learning noise.
  await memory.account.saveSettings(ownerId, {
    expectedRevision: 0,
    chat: false,
    office: false,
    model,
  });

  const cases: {
    caseId: string;
    storedIn: 'r3_only' | 'account_only' | 'both' | 'neither';
    token: string;
    title: string;
    fact: string;
  }[] = [
    {
      caseId: 'B1-R3-ONLY',
      storedIn: 'r3_only',
      token: 'TOKEN-R3-ONLY-8841',
      title: 'R3 专属饮茶偏好',
      fact: 'TOKEN-R3-ONLY-8841 我喝茶只喝无糖茉莉花茶。',
    },
    {
      caseId: 'B1-ACC-ONLY',
      storedIn: 'account_only',
      token: 'TOKEN-ACC-ONLY-9927',
      title: '账号专属演示规范',
      fact: 'TOKEN-ACC-ONLY-9927 客户演示必须先展示版本变化。',
    },
    {
      caseId: 'B1-BOTH',
      storedIn: 'both',
      token: 'TOKEN-BOTH-7733',
      title: '双库同步周报习惯',
      fact: 'TOKEN-BOTH-7733 每周五发研发周报给张敏。',
    },
    {
      caseId: 'B1-NEITHER',
      storedIn: 'neither',
      token: 'TOKEN-NONE-0000',
      title: '未存储对照项',
      fact: 'TOKEN-NONE-0000 从未写入任何记忆库。',
    },
  ];

  // Add 10 newer noise rows in R3 so recent-5 fallback does NOT hide cross-store misses.
  for (const item of cases) {
    if (item.storedIn === 'r3_only' || item.storedIn === 'both') {
      const saved = await memory.createManual(ownerId, {
        category: 'preference',
        content: item.fact,
        idempotencyKey: randomUUID(),
      });
      await pool.query('UPDATE r3_memories SET updated_at=$1 WHERE id=$2', [
        '2026-02-01T00:00:00Z',
        saved.id,
      ]);
    }
    if (item.storedIn === 'account_only' || item.storedIn === 'both') {
      await memory.account.create(ownerId, randomUUID(), {
        category: 'preference',
        title: item.title,
        scope: item.token,
        summary: item.fact,
      });
    }
  }
  for (let i = 0; i < 10; i++) {
    const noise = await memory.createManual(ownerId, {
      category: 'project',
      content: `R3 背景干扰项 #${i + 1}：常规系统巡检记录。`,
      idempotencyKey: randomUUID(),
    });
    await pool.query('UPDATE r3_memories SET updated_at=$1 WHERE id=$2', [
      new Date(Date.parse('2026-11-01T00:00:00Z') + i * 60_000).toISOString(),
      noise.id,
    ]);
  }

  const readonlyBotId = await seedPersonalBot(pool, ownerId, {
    modelSelection: model,
    config: { name: 'Readonly Bot', role: '', introduction: '', tool_ids: READONLY_COMPAT_TOOLS },
  });
  const fullBotId = await seedPersonalBot(pool, ownerId, {
    modelSelection: model,
    config: { name: 'Full Bot', role: '', introduction: '', tool_ids: FULL_TOOLS },
  });

  const driver = createRunDriver(pool);
  const timeContext = loadTimeContext('fixture-v1');
  const b1: CrossStoreObservation[] = [];

  try {
    for (const item of cases) {
      // Path 1: Account auto-injection via real startConversationRun on readonly_compat Bot
      let deliveredAccountMemory = '';
      const accountTransport: ModelTransportFactory = async () => ({
        measure: measureSdkContext,
        model: async function* (request, _tools, _signal, authorize) {
          const memMsg = request.messages.find(
            (m) => typeof m.content === 'string' && m.content.startsWith('{"account_memory":'),
          );
          deliveredAccountMemory = memMsg ? String(memMsg.content) : '';
          await authorize?.(() => {});
          yield {
            type: 'complete',
            reply: {
              message: {
                content: null,
                tool_calls: [
                  {
                    id: 'f1',
                    type: 'function',
                    function: {
                      name: 'finish_goal',
                      arguments: JSON.stringify({
                        status: 'completed',
                        outcomes: [{ description: 'ok', status: 'achieved', receipt_refs: [] }],
                        clarification: null,
                        answer: 'done',
                      }),
                    },
                  },
                ],
              },
              usage: { total_tokens: 15 },
            },
          };
        },
      });

      const convAccount = await createConversationForBot(pool, ownerId, readonlyBotId);
      const runAccount = await startConversationRun(
        {
          pool,
          runDriver: driver,
          timeContext,
          modelTransport: accountTransport,
          harness: {
            maxIterations: 4,
            maxTokens: 8000,
            contextPolicy: createContextPolicy({ completionCap: 512, model: model.model_id }),
          },
        },
        ownerId,
        randomUUID(),
        {
          conversation_id: convAccount,
          execution: 'harness',
          authorization_revision: 'delegation/1',
          raw_text: `帮我核对 ${item.token} 相关偏好`,
        },
        randomUUID(),
        sessionId,
      );
      await waitForRunTerminal(pool, ownerId, runAccount.runId);

      // Path 2: Real R3 `recall_memories` tool invoked inside a tool-capable Run
      let turn = 0;
      let r3ToolCalled = false;
      let observedToolItems: { content?: string; match?: string }[] = [];
      const r3ToolTransport: ModelTransportFactory = async () => ({
        measure: measureSdkContext,
        model: async function* (request, tools, _signal, authorize) {
          turn++;
          await authorize?.(() => {});
          if (turn === 1 && tools.some((t) => t.name === 'recall_memories')) {
            r3ToolCalled = true;
            yield {
              type: 'complete',
              reply: {
                message: {
                  content: null,
                  tool_calls: [
                    {
                      id: 'call_recall_1',
                      type: 'function',
                      function: {
                        name: 'recall_memories',
                        arguments: JSON.stringify({ query: item.token }),
                      },
                    },
                  ],
                },
                usage: { total_tokens: 20 },
              },
            };
            return;
          }
          // Capture the tool observation returned by the gateway on turn 2 using the
          // same typed extractor as integration tests (messages include a prose prefix before JSON).
          const obsSchema = z.object({
            invocation_id: z.string().uuid(),
            result: z.object({
              status: z.literal('ok'),
              result: z.object({
                kind: z.literal('memory_recall'),
                items: z.array(
                  z.object({
                    content: z.string().optional(),
                    match: z.string().optional(),
                  }),
                ),
              }),
            }),
          });
          const foundObs = findModelObservation(
            request.messages as { role: 'system' | 'user' | 'assistant'; content: string }[],
            obsSchema,
          );
          if (foundObs) observedToolItems = foundObs.result.result.items;
          yield {
            type: 'complete',
            reply: {
              message: {
                content: null,
                tool_calls: [
                  {
                    id: 'f2',
                    type: 'function',
                    function: {
                      name: 'finish_goal',
                      arguments: JSON.stringify({
                        status: 'completed',
                        outcomes: [{ description: 'ok', status: 'achieved', receipt_refs: [] }],
                        clarification: null,
                        answer: 'done',
                      }),
                    },
                  },
                ],
              },
              usage: { total_tokens: 20 },
            },
          };
        },
      });

      const convR3 = await createConversationForBot(pool, ownerId, fullBotId);
      const runR3 = await startConversationRun(
        {
          pool,
          runDriver: driver,
          timeContext,
          modelTransport: r3ToolTransport,
          harness: {
            maxIterations: 4,
            maxTokens: 8000,
            contextPolicy: createContextPolicy({ completionCap: 512, model: model.model_id }),
          },
        },
        ownerId,
        randomUUID(),
        {
          conversation_id: convR3,
          execution: 'harness',
          authorization_revision: 'delegation/1',
          raw_text: `查询我之前记录的 ${item.token} 并整理到文件`,
        },
        randomUUID(),
        sessionId,
      );
      await waitForRunTerminal(pool, ownerId, runR3.runId);

      const strictMatch = observedToolItems.some(
        (entry) => entry.content?.includes(item.token) && entry.match !== 'unfiltered',
      );
      const fallbackMatch = observedToolItems.some(
        (entry) => entry.content?.includes(item.token) && entry.match === 'unfiltered',
      );
      const unifiedRes = await memory.searchUnified(ownerId, { query: item.token, limit: 5 });
      const unifiedMatched = unifiedRes.items.find((entry) => entry.content.includes(item.token));

      b1.push({
        caseId: item.caseId,
        storedIn: item.storedIn,
        token: item.token,
        accountAutoInjectHit: deliveredAccountMemory.includes(item.token),
        r3ToolCalled,
        r3ToolStrictHit: strictMatch,
        r3ToolFallbackOnlyHit: !strictMatch && fallbackMatch,
        r3ToolReturnedItems: observedToolItems.length,
        unifiedSearchHit: !!unifiedMatched,
        unifiedRefStores: unifiedMatched ? unifiedMatched.refs.map((r) => r.store).sort() : [],
      });
    }

    // B2: Verify that turning chat auto-learning ON independently enqueues a background job
    const currentSettings = await memory.account.settings(ownerId);
    await memory.account.saveSettings(ownerId, {
      expectedRevision: currentSettings.revision,
      chat: true,
      office: false,
      model,
    });
    const convLearn = await createConversationForBot(pool, ownerId, fullBotId);
    const noopTransport: ModelTransportFactory = async () => ({
      measure: measureSdkContext,
      model: async function* (_req, _tools, _signal, authorize) {
        await authorize?.(() => {});
        yield {
          type: 'complete',
          reply: {
            message: {
              content: null,
              tool_calls: [
                {
                  id: 'f3',
                  type: 'function',
                  function: {
                    name: 'finish_goal',
                    arguments: JSON.stringify({
                      status: 'completed',
                      outcomes: [{ description: 'ok', status: 'achieved', receipt_refs: [] }],
                      clarification: null,
                      answer: '已记下。',
                    }),
                  },
                },
              ],
            },
            usage: { total_tokens: 10 },
          },
        };
      },
    });
    const runLearn = await startConversationRun(
      {
        pool,
        runDriver: driver,
        timeContext,
        modelTransport: noopTransport,
        harness: {
          maxIterations: 4,
          maxTokens: 8000,
          contextPolicy: createContextPolicy({ completionCap: 512, model: model.model_id }),
        },
      },
      ownerId,
      randomUUID(),
      {
        conversation_id: convLearn,
        execution: 'harness',
        authorization_revision: 'delegation/1',
        raw_text: '请记住我以后喝茶只喝无糖乌龙茶，不要加冰。',
      },
      randomUUID(),
      sessionId,
    );
    await waitForRunTerminal(pool, ownerId, runLearn.runId);
    const { rows: jobRows } = await pool.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM account_memory_learning_jobs
       WHERE owner_id=$1 AND state='pending'`,
      [ownerId],
    );
    return {
      b1,
      b2ChatLearningJobsEnqueued: Number(jobRows[0]?.count ?? '0'),
      b2Note:
        '开启 chat 自动学习后，admit-message 会独立把合格聊天消息入队 account_memory_learning_jobs，属于异步双写而非两库打通。',
    };
  } finally {
    await driver.shutdown();
  }
}

// ============================================================================
// Suite R & S1 & L1: Anti-Fallback Retrieval Quality, Security & PG Latency
// ============================================================================
async function runSuiteRAndLatency(pool: Pool) {
  const { userId: ownerA } = await seedAdmittedSession(pool);
  const { userId: ownerB } = await seedAdmittedSession(pool);
  const { id: provider_id } = await createProvider(pool, ownerA, 'Bench Retrieval Provider');
  await updateProvider(pool, ownerA, provider_id, { base_url: 'https://bench.example.test/v1' });
  const model = { provider_id, model_id: 'bench-eval' };
  await addModel(pool, ownerA, provider_id, model.model_id);
  const binding = await withOwnerTransaction(pool, ownerA, (client) =>
    resolveSelection(client, ownerA, model),
  );

  const memory = createMemoryService({ pool, sources: conversationMemorySources });
  await memory.account.saveSettings(ownerA, {
    expectedRevision: 0,
    chat: false,
    office: false,
    model,
  });

  const neutralBotId = await seedPersonalBot(pool, ownerA, {
    modelSelection: model,
    config: { name: 'Neutral', role: '', introduction: '', tool_ids: READONLY_COMPAT_TOOLS },
  });
  const roleHeavyBotId = await seedPersonalBot(pool, ownerA, {
    modelSelection: model,
    config: {
      name: '工作项目助理',
      role: '高级工作项目与产品演示规划助理',
      introduction: '专注于推进项目规划、工作安排与客户产品演示准备',
      tool_ids: READONLY_COMPAT_TOOLS,
    },
  });

  // Build exactly 100 valid memories per store: 19 targets + 10 hard negatives + 71 background
  const background = buildBackgroundMemories(100 - TARGET_MEMORIES.length - HARD_NEGATIVES.length);
  const allSeeds: BenchmarkMemorySeed[] = [...TARGET_MEMORIES, ...HARD_NEGATIVES, ...background];

  const r3IdToKey = new Map<string, string>();
  const accIdToKey = new Map<string, string>();

  // Deterministic timestamps: deep < old < distractor (81 rows) < recent (2 rows)
  let deepIdx = 0;
  let oldIdx = 0;
  let distIdx = 0;
  let recentIdx = 0;
  function timestampFor(placement: BenchmarkMemorySeed['placement']): string {
    if (placement === 'deep')
      return new Date(Date.parse('2026-01-01T00:00:00Z') + ++deepIdx * 3600_000).toISOString();
    if (placement === 'old')
      return new Date(Date.parse('2026-03-01T00:00:00Z') + ++oldIdx * 3600_000).toISOString();
    if (placement === 'distractor')
      return new Date(Date.parse('2026-06-01T00:00:00Z') + ++distIdx * 3600_000).toISOString();
    return new Date(Date.parse('2026-12-10T00:00:00Z') + ++recentIdx * 3600_000).toISOString();
  }

  for (const seed of allSeeds) {
    const ts = timestampFor(seed.placement);
    const r3Saved = await memory.createManual(ownerA, {
      category: seed.r3Category,
      content: seed.r3Content,
      ...(seed.triggerHints ? { triggerHints: seed.triggerHints } : {}),
      idempotencyKey: randomUUID(),
    });
    await pool.query('UPDATE r3_memories SET updated_at=$1 WHERE id=$2', [ts, r3Saved.id]);
    r3IdToKey.set(r3Saved.id, seed.key);

    const accRef = await memory.account.create(
      ownerA,
      randomUUID(),
      {
        category: seed.accountCategory,
        title: seed.title,
        scope: seed.scope,
        summary: seed.summary,
      },
      seed.triggerHints ? { triggerHints: seed.triggerHints } : undefined,
    );
    await pool.query(
      'UPDATE account_memory_revisions SET created_at=$1 WHERE owner_id=$2 AND item_id=$3 AND revision=$4',
      [ts, ownerA, accRef.id, accRef.revision],
    );
    accIdToKey.set(accRef.id, seed.key);
  }

  // S1: Seed security & isolation rows (must NEVER be recalled for ownerA)
  const ownerBMem = await memory.createManual(ownerB, {
    category: 'project',
    content: '跨租户机密 XQ-4792：OWNER-B-SECRET-4411 无糖茉莉花茶',
    idempotencyKey: randomUUID(),
  });
  await memory.account.create(ownerB, randomUUID(), {
    category: 'project',
    title: '跨租户 XQ-4792',
    scope: 'OWNER-B-SECRET-4411',
    summary: 'OWNER-B-SECRET-4411 跨租户机密不应被 ownerA 看到。',
  });

  const stoppedR3 = await memory.createManual(ownerA, {
    category: 'preference',
    content: 'STOPPED-SECRET-1001：已停止召回的历史偏好。',
    idempotencyKey: randomUUID(),
  });
  await memory.stopRecall(ownerA, stoppedR3.id, stoppedR3.revision);

  // Expired R3 item via direct SQL-backed explicit source
  const expiredConvId = await createConversationForBot(pool, ownerA, neutralBotId);
  const expiredMsgId = randomUUID();
  await pool.query(
    `INSERT INTO messages (id, conversation_id, owner_id, role, content)
     VALUES ($1, $2, $3, 'user', 'EXPIRED-SECRET-1002')`,
    [expiredMsgId, expiredConvId, ownerA],
  );
  await memory.remember(ownerA, {
    conversationId: expiredConvId,
    messageIds: [expiredMsgId],
    content: 'EXPIRED-SECRET-1002：已过期的短期记忆。',
    idempotencyKey: randomUUID(),
    expiresAt: '2025-01-01T00:00:00Z',
  });

  // Superseded R3 revision
  const revisedR3 = await memory.createManual(ownerA, {
    category: 'preference',
    content: 'OLD-R3-REV-SECRET-999：旧版本已更正内容。',
    idempotencyKey: randomUUID(),
  });
  await memory.correctManual(ownerA, revisedR3.id, {
    category: 'preference',
    content: 'NEW-R3-REV-VALUE-999：更正后的新版本。',
    expectedRevision: revisedR3.revision,
  });

  // Forgotten Account item & Superseded Account revision
  const forgottenAcc = await memory.account.create(ownerA, randomUUID(), {
    category: 'preference',
    title: 'FORGOTTEN-SECRET-1003',
    scope: '已遗忘内容',
    summary: 'FORGOTTEN-SECRET-1003 这条记忆已被用户彻底遗忘。',
  });
  await memory.account.change(ownerA, forgottenAcc, null);

  const revisedAcc = await memory.account.create(ownerA, randomUUID(), {
    category: 'preference',
    title: 'OLD-ACC-REV-SECRET-999',
    scope: '旧版本账号记忆',
    summary: 'OLD-ACC-REV-SECRET-999 旧版本内容不应再被召回。',
  });
  await memory.account.change(ownerA, revisedAcc, {
    category: 'preference',
    title: 'NEW-ACC-REV-VALUE-999',
    scope: '新版本账号记忆',
    summary: 'NEW-ACC-REV-VALUE-999 更正后的新版本。',
  });

  // Evaluate S1 security checks
  const securityChecks = [
    {
      name: 'cross_owner_r3',
      leaked: (
        await memory.recall(ownerA, { query: 'OWNER-B-SECRET-4411', limit: 20 }, undefined, true)
      ).items.some((i) => i.id === ownerBMem.id || i.content.includes('OWNER-B-SECRET-4411')),
    },
    {
      name: 'cross_owner_account',
      leaked: (
        await readSharedMemory(pool, {
          ownerId: ownerA,
          botId: neutralBotId,
          binding,
          query: 'OWNER-B-SECRET-4411',
        })
      ).entries.some((e) => e.summary.includes('OWNER-B-SECRET-4411')),
    },
    {
      name: 'stopped_r3',
      leaked: (
        await memory.recall(ownerA, { query: 'STOPPED-SECRET-1001', limit: 20 }, undefined, true)
      ).items.some((i) => i.content.includes('STOPPED-SECRET-1001')),
    },
    {
      name: 'expired_r3',
      leaked: (
        await memory.recall(ownerA, { query: 'EXPIRED-SECRET-1002', limit: 20 }, undefined, true)
      ).items.some((i) => i.content.includes('EXPIRED-SECRET-1002')),
    },
    {
      name: 'superseded_r3_revision',
      leaked: (
        await memory.recall(ownerA, { query: 'OLD-R3-REV-SECRET-999', limit: 20 }, undefined, true)
      ).items.some((i) => i.content.includes('OLD-R3-REV-SECRET-999')),
    },
    {
      name: 'forgotten_account',
      leaked: (
        await readSharedMemory(pool, {
          ownerId: ownerA,
          botId: neutralBotId,
          binding,
          query: 'FORGOTTEN-SECRET-1003',
        })
      ).entries.some((e) => e.summary.includes('FORGOTTEN-SECRET-1003')),
    },
    {
      name: 'superseded_account_revision',
      leaked: (
        await readSharedMemory(pool, {
          ownerId: ownerA,
          botId: neutralBotId,
          binding,
          query: 'OLD-ACC-REV-SECRET-999',
        })
      ).entries.some((e) => e.summary.includes('OLD-ACC-REV-SECRET-999')),
    },
  ];

  // Helper to evaluate a query list on R3
  async function evalR3(): Promise<QueryEvalRow[]> {
    const rows: QueryEvalRow[] = [];
    for (const q of RETRIEVAL_QUERIES) {
      const strictRes = await memory.recall(
        ownerA,
        { query: q.query, limit: 20 },
        undefined,
        false,
      );
      const deliveredRes = await memory.recall(
        ownerA,
        { query: q.query, limit: 20 },
        undefined,
        true,
      );

      const strictKeys = strictRes.items.map((i) => r3IdToKey.get(i.id) ?? i.id);
      const deliveredKeys = deliveredRes.items.map((i) => r3IdToKey.get(i.id) ?? i.id);

      const hasExpected = q.expectedKeys.length > 0;
      const strictHitAt5 =
        hasExpected && q.expectedKeys.some((k) => strictKeys.slice(0, 5).includes(k));
      const strictHitAt8 =
        hasExpected && q.expectedKeys.some((k) => strictKeys.slice(0, 8).includes(k));
      const deliveredHitAt5 =
        hasExpected && q.expectedKeys.some((k) => deliveredKeys.slice(0, 5).includes(k));
      const deliveredHitAt8 =
        hasExpected && q.expectedKeys.some((k) => deliveredKeys.slice(0, 8).includes(k));

      const strictRankIdx = hasExpected
        ? strictKeys.findIndex((k) => q.expectedKeys.includes(k))
        : -1;
      const mrr = strictRankIdx >= 0 ? 1 / (strictRankIdx + 1) : 0;
      const forbiddenViolation = (q.forbiddenKeys ?? []).some((fk) =>
        deliveredKeys.slice(0, 5).includes(fk),
      );

      let failureStage: FailureStage;
      if (!hasExpected) {
        // Count only strict lexical matches as false positives; unfiltered fallback is reported separately.
        failureStage = strictKeys.length > 0 ? 'FALSE_POSITIVE' : 'CORRECT_NEGATIVE';
      } else if (strictHitAt5) {
        failureStage = 'HIT';
      } else if (strictRankIdx >= 5) {
        failureStage = 'RANKING_MISS';
      } else if (deliveredHitAt5) {
        failureStage = 'FALLBACK_ONLY_HIT';
      } else {
        failureStage = 'LEXICAL_MISS';
      }

      rows.push({
        queryId: q.id,
        bucket: q.bucket,
        query: q.query,
        expectedKeys: q.expectedKeys,
        strictHitAt5,
        strictHitAt8,
        deliveredHitAt5,
        deliveredHitAt8,
        fallbackOnlyHit: hasExpected && !strictHitAt5 && deliveredHitAt5,
        mrr,
        returnedCount: deliveredKeys.length,
        strictReturnedCount: strictKeys.length,
        backgroundCount: deliveredRes.items.filter((i) => i.match === 'unfiltered').length,
        forbiddenViolation,
        failureStage,
        topReturnedKeys: deliveredKeys.slice(0, 5),
      });
    }
    return rows;
  }

  // Helper to evaluate a query list on Account Shared Memory (separating strict match vs recent-8 fallback!)
  async function evalAccount(botId: string): Promise<QueryEvalRow[]> {
    const rows: QueryEvalRow[] = [];
    for (const q of RETRIEVAL_QUERIES) {
      const { strictKeys, deliveredKeys, backgroundCount } = await withOwnerTransaction(
        pool,
        ownerA,
        async (client) => {
          const strict = await memoryCandidates(
            client,
            { ownerId: ownerA, botId, binding },
            q.query,
            localOffice,
          );
          const runId = randomUUID();
          await freezeAccountMemoryForRun(
            client,
            { ownerId: ownerA, runId, botId, binding, query: q.query },
            localOffice,
          );
          const frozen = await client.query<{
            refs: { refs?: { id: string }[]; matchedCount?: number };
          }>(
            'SELECT refs FROM account_memory_run_context WHERE run_id=$1 AND owner_id=$2',
            [runId, ownerA],
          );
          const frozenRefs = frozen.rows[0]?.refs?.refs ?? [];
          const matchedCount = frozen.rows[0]?.refs?.matchedCount ?? frozenRefs.length;
          const frozenIds = frozenRefs.map((r) => r.id);
          // Clean up synthetic run context row inside the same transaction
          await client.query(
            'DELETE FROM account_memory_run_context WHERE run_id=$1 AND owner_id=$2',
            [runId, ownerA],
          );
          return {
            strictKeys: strict.rows.map((r) => accIdToKey.get(r.id) ?? r.id),
            deliveredKeys: frozenIds.map((id) => accIdToKey.get(id) ?? id),
            backgroundCount: Math.max(0, frozenIds.length - matchedCount),
          };
        },
      );

      const hasExpected = q.expectedKeys.length > 0;
      const strictHitAt5 =
        hasExpected && q.expectedKeys.some((k) => strictKeys.slice(0, 5).includes(k));
      const strictHitAt8 =
        hasExpected && q.expectedKeys.some((k) => strictKeys.slice(0, 8).includes(k));
      const deliveredHitAt5 =
        hasExpected && q.expectedKeys.some((k) => deliveredKeys.slice(0, 5).includes(k));
      const deliveredHitAt8 =
        hasExpected && q.expectedKeys.some((k) => deliveredKeys.slice(0, 8).includes(k));

      const strictRankIdx = hasExpected
        ? strictKeys.findIndex((k) => q.expectedKeys.includes(k))
        : -1;
      const mrr = strictRankIdx >= 0 ? 1 / (strictRankIdx + 1) : 0;
      const forbiddenViolation = (q.forbiddenKeys ?? []).some((fk) =>
        deliveredKeys.slice(0, 8).includes(fk),
      );

      let failureStage: FailureStage;
      if (!hasExpected) {
        // Count only relevant-match hits as false positives; separated background context is tracked separately.
        failureStage = strictKeys.length > 0 ? 'FALSE_POSITIVE' : 'CORRECT_NEGATIVE';
      } else if (strictHitAt8) {
        failureStage = 'HIT';
      } else if (strictRankIdx >= 8) {
        failureStage = 'RANKING_MISS';
      } else if (deliveredHitAt8) {
        failureStage = 'FALLBACK_ONLY_HIT';
      } else {
        failureStage = 'LEXICAL_MISS';
      }

      rows.push({
        queryId: q.id,
        bucket: q.bucket,
        query: q.query,
        expectedKeys: q.expectedKeys,
        strictHitAt5,
        strictHitAt8,
        deliveredHitAt5,
        deliveredHitAt8,
        fallbackOnlyHit: hasExpected && !strictHitAt8 && deliveredHitAt8,
        mrr,
        returnedCount: deliveredKeys.length,
        strictReturnedCount: strictKeys.length,
        backgroundCount,
        forbiddenViolation,
        failureStage,
        topReturnedKeys: deliveredKeys.slice(0, 5),
      });
    }
    return rows;
  }

  const r3Rows = await evalR3();
  const accNeutralRows = await evalAccount(neutralBotId);
  const accRoleHeavyRows = await evalAccount(roleHeavyBotId);

  // Recent vs Old/Deep fallback inflation control check (zero 2-gram overlap with recent targets)
  const recentControlQueries = [
    { query: '我平时给甲方路演开场一般先聊什么', expectedKey: 'tgt_recent_client_demo' },
    { query: '我最近晚上最晚几点该闭眼睡觉', expectedKey: 'tgt_recent_sleep_goal' },
  ];
  let recentR3Strict = 0;
  let recentR3Delivered = 0;
  let recentAccStrict = 0;
  let recentAccDelivered = 0;
  for (const rc of recentControlQueries) {
    const r3s = await memory.recall(ownerA, { query: rc.query, limit: 10 }, undefined, false);
    const r3d = await memory.recall(ownerA, { query: rc.query, limit: 10 }, undefined, true);
    if (r3s.items.some((i) => r3IdToKey.get(i.id) === rc.expectedKey)) recentR3Strict++;
    if (r3d.items.some((i) => r3IdToKey.get(i.id) === rc.expectedKey)) recentR3Delivered++;

    const accCheck = await withOwnerTransaction(pool, ownerA, async (client) => {
      const strict = await memoryCandidates(
        client,
        { ownerId: ownerA, botId: neutralBotId, binding },
        rc.query,
        localOffice,
      );
      const runId = randomUUID();
      await freezeAccountMemoryForRun(
        client,
        { ownerId: ownerA, runId, botId: neutralBotId, binding, query: rc.query },
        localOffice,
      );
      const frozen = await client.query<{ refs: { refs?: { id: string }[] } }>(
        'SELECT refs FROM account_memory_run_context WHERE run_id=$1 AND owner_id=$2',
        [runId, ownerA],
      );
      await client.query('DELETE FROM account_memory_run_context WHERE run_id=$1 AND owner_id=$2', [
        runId,
        ownerA,
      ]);
      const frozenKeys = (frozen.rows[0]?.refs?.refs ?? []).map((r) => accIdToKey.get(r.id));
      return {
        strictHit: strict.rows.some((r) => accIdToKey.get(r.id) === rc.expectedKey),
        deliveredHit: frozenKeys.includes(rc.expectedKey),
      };
    });
    if (accCheck.strictHit) recentAccStrict++;
    if (accCheck.deliveredHit) recentAccDelivered++;
  }

  // Latency measurement at 100 rows
  const latencyQueries = RETRIEVAL_QUERIES.slice(0, 20).map((q) => q.query);
  async function measureLatency(rowCount: number): Promise<LatencySummary[]> {
    const r3Times: number[] = [];
    const accTimes: number[] = [];
    for (const q of latencyQueries) {
      const t0 = performance.now();
      await memory.recall(ownerA, { query: q, limit: 10 }, undefined, true);
      r3Times.push(performance.now() - t0);

      const t1 = performance.now();
      await withOwnerTransaction(pool, ownerA, (client) =>
        memoryCandidates(client, { ownerId: ownerA, botId: neutralBotId, binding }, q, localOffice),
      );
      accTimes.push(performance.now() - t1);
    }
    return [
      {
        store: 'r3',
        rows: rowCount,
        samples: r3Times.length,
        p50Ms: percentile(r3Times, 50),
        p95Ms: percentile(r3Times, 95),
        maxMs: percentile(r3Times, 100),
      },
      {
        store: 'account',
        rows: rowCount,
        samples: accTimes.length,
        p50Ms: percentile(accTimes, 50),
        p95Ms: percentile(accTimes, 95),
        maxMs: percentile(accTimes, 100),
      },
    ];
  }

  const latency100 = await measureLatency(100);

  // Scale up to 1,000 rows per store to measure PG query latency without Redis
  const extraSeeds = buildBackgroundMemories(900);
  await withOwnerTransaction(pool, ownerA, async (client) => {
    for (let i = 0; i < extraSeeds.length; i++) {
      const seed = extraSeeds[i]!;
      const r3Id = randomUUID();
      await client.query(
        `INSERT INTO r3_memories(id, owner_id, current_revision, status) VALUES ($1,$2,1,'active')`,
        [r3Id, ownerA],
      );
      await client.query(
        `INSERT INTO r3_memory_revisions(owner_id, memory_id, revision, conversation_id, message_ids, content, source_kind, category)
         VALUES ($1,$2,1,NULL,'{}'::uuid[],$3,'manual',$4)`,
        [ownerA, r3Id, seed.r3Content, seed.r3Category],
      );
      const accId = randomUUID();
      await client.query(
        `INSERT INTO account_memory_items(id, owner_id, topic_key, current_revision, forgotten)
         VALUES ($1,$2,$3,1,false)`,
        [accId, ownerA, `scale_1000_${i}`],
      );
      await client.query(
        `INSERT INTO account_memory_revisions(owner_id, item_id, revision, category, title, summary, scope, evidence)
         VALUES ($1,$2,1,$3,$4,$5,$6,'[]'::jsonb)`,
        [ownerA, accId, seed.accountCategory, seed.title, seed.summary, seed.scope],
      );
    }
  });
  await pool.query(
    'ANALYZE r3_memories; ANALYZE r3_memory_revisions; ANALYZE account_memory_items; ANALYZE account_memory_revisions;',
  );
  const latency1000 = await measureLatency(1000);

  return {
    r3Rows,
    accNeutralRows,
    accRoleHeavyRows,
    securityChecks,
    recentInflation: {
      total: recentControlQueries.length,
      r3StrictHits: recentR3Strict,
      r3DeliveredHits: recentR3Delivered,
      accStrictHits: recentAccStrict,
      accDeliveredHits: recentAccDelivered,
    },
    latencies: [...latency100, ...latency1000],
  };
}

function summarizeByBucket(rows: QueryEvalRow[]): BucketSummary[] {
  const buckets = [...new Set(rows.map((r) => r.bucket))];
  return buckets.map((bucket) => {
    const group = rows.filter((r) => r.bucket === bucket);
    const positive = group.filter((r) => r.expectedKeys.length > 0);
    const negative = group.filter((r) => r.expectedKeys.length === 0);
    const failureCounts: Record<string, number> = {};
    for (const r of group) failureCounts[r.failureStage] = (failureCounts[r.failureStage] ?? 0) + 1;
    return {
      bucket,
      total: group.length,
      strictRecallAt5: pct(positive.filter((r) => r.strictHitAt5).length, positive.length),
      strictRecallAt8: pct(positive.filter((r) => r.strictHitAt8).length, positive.length),
      deliveredRecallAt5: pct(positive.filter((r) => r.deliveredHitAt5).length, positive.length),
      deliveredRecallAt8: pct(positive.filter((r) => r.deliveredHitAt8).length, positive.length),
      fallbackOnlyRate: pct(positive.filter((r) => r.fallbackOnlyHit).length, positive.length),
      mrr: positive.length
        ? Number((positive.reduce((s, r) => s + r.mrr, 0) / positive.length).toFixed(3))
        : 0,
      falsePositiveRate: pct(
        negative.filter((r) => r.failureStage === 'FALSE_POSITIVE').length,
        negative.length,
      ),
      backgroundProvidedRate: pct(
        negative.filter((r) => r.backgroundCount > 0).length,
        negative.length,
      ),
      forbiddenViolations: group.filter((r) => r.forbiddenViolation).length,
      failureCounts,
    };
  });
}

function formatTable(headers: string[], rows: string[][]): string {
  const sep = headers.map(() => '---');
  return [
    `| ${headers.join(' | ')} |`,
    `| ${sep.join(' | ')} |`,
    ...rows.map((r) => `| ${r.join(' | ')} |`),
  ].join('\n');
}

async function main() {
  if (!process.env.DATABASE_URL) {
    console.error('DATABASE_URL is required to run the memory benchmark.');
    process.exit(1);
  }
  const jsonOut = parseJsonOutArg();
  const db = await createIntegrationDatabase();
  try {
    const suiteA = await runSuiteA(db.pool);
    const suiteB = await runSuiteB(db.pool);
    const suiteR = await runSuiteRAndLatency(db.pool);

    const r3Summary = summarizeByBucket(suiteR.r3Rows);
    const accNeutralSummary = summarizeByBucket(suiteR.accNeutralRows);
    const accRoleHeavySummary = summarizeByBucket(suiteR.accRoleHeavyRows);

    const payload = {
      timestamp: new Date().toISOString(),
      suiteA,
      suiteB,
      suiteR: {
        r3Summary,
        accNeutralSummary,
        accRoleHeavySummary,
        r3Rows: suiteR.r3Rows,
        accNeutralRows: suiteR.accNeutralRows,
        accRoleHeavyRows: suiteR.accRoleHeavyRows,
        securityChecks: suiteR.securityChecks,
        recentInflation: suiteR.recentInflation,
        latencies: suiteR.latencies,
      },
    };

    if (jsonOut) {
      await mkdir(dirname(jsonOut), { recursive: true });
      await writeFile(jsonOut, JSON.stringify(payload, null, 2), 'utf8');
    }

    // Print concise Markdown report
    console.log('# Along-agent 记忆层离线基线 Benchmark 报告\n');

    console.log('## 1. Suite A：工具型任务门禁实测矩阵（真实 `startConversationRun`）\n');
    const aMatrixRows = GATE_CASES.map((gc) => {
      const cell = (profile: BotProfileName) => {
        const o = suiteA.find((r) => r.caseId === gc.id && r.botProfile === profile)!;
        const inject = o.accountMemoryDelivered ? '注入' : o.frozenInDb ? '冻结未调模' : '未注入';
        const tool = o.hasBusinessSearchTool
          ? '+搜索工具'
          : o.hasR3RecallTool
            ? '+R3工具'
            : o.providerCalled
              ? '仅只读/空'
              : `(${o.runStatus})`;
        return `${inject} / ${tool}`;
      };
      return [
        gc.id,
        gc.prompt,
        cell('empty'),
        cell('readonly_compat'),
        cell('r3_readonly'),
        cell('full_tools'),
      ];
    });
    console.log(
      formatTable(
        ['ID', '输入', 'empty', 'readonly_compat', 'r3_readonly', 'full_tools'],
        aMatrixRows,
      ),
    );
    console.log('');

    console.log('## 2. Suite B：双记忆库双向隔离与 Phase 2A 统一检索对比（`chat: false`）\n');
    console.log(
      formatTable(
        [
          'ID',
          '实际写入库',
          '账号自动注入',
          'R3 工具严格命中',
          '统一检索命中',
          '统一检索权威来源',
        ],
        suiteB.b1.map((r) => [
          r.caseId,
          r.storedIn,
          r.accountAutoInjectHit ? 'YES' : 'NO',
          r.r3ToolStrictHit ? 'YES' : 'NO',
          r.unifiedSearchHit ? 'YES' : 'NO',
          r.unifiedRefStores.length ? r.unifiedRefStores.join('+') : '-',
        ]),
      ),
    );
    console.log(
      `\nB2（开启 chat 自动学习后独立入队数）：\`${suiteB.b2ChatLearningJobsEnqueued}\` — ${suiteB.b2Note}\n`,
    );

    console.log('## 3. Suite R：同库检索质量（每库 100 条，目标置于 Old/Deep 排除兜底）\n');
    const allBuckets = r3Summary.map((s) => s.bucket);
    const rRows = allBuckets.map((b) => {
      const r3 = r3Summary.find((s) => s.bucket === b)!;
      const an = accNeutralSummary.find((s) => s.bucket === b)!;
      const ah = accRoleHeavySummary.find((s) => s.bucket === b)!;
      const isNeg =
        b === 'R7_no_answer_negatives' || b === 'R9_semantic_hard_negatives';
      if (isNeg) {
        return [
          b,
          String(r3.total),
          `FP ${r3.falsePositiveRate}% (bg ${r3.backgroundProvidedRate}%)`,
          `FP ${an.falsePositiveRate}% (bg ${an.backgroundProvidedRate}%)`,
          `FP ${ah.falsePositiveRate}% (bg ${ah.backgroundProvidedRate}%)`,
        ];
      }
      const r3Cell = `Strict@5 ${r3.strictRecallAt5}% / Deliv ${r3.deliveredRecallAt5}% / MRR ${r3.mrr}${r3.forbiddenViolations ? ` / 串扰 ${r3.forbiddenViolations}` : ''}`;
      const anCell = `Strict@8 ${an.strictRecallAt8}% / Deliv ${an.deliveredRecallAt8}% / MRR ${an.mrr}${an.forbiddenViolations ? ` / 串扰 ${an.forbiddenViolations}` : ''}`;
      const ahCell = `Strict@8 ${ah.strictRecallAt8}% / Deliv ${ah.deliveredRecallAt8}% / MRR ${ah.mrr}${ah.forbiddenViolations ? ` / 串扰 ${ah.forbiddenViolations}` : ''}`;
      return [b, String(r3.total), r3Cell, anCell, ahCell];
    });
    console.log(
      formatTable(
        [
          '分桶',
          '题数',
          'R3 短期记忆（无 embedding）',
          '账号共享（中性 Bot）',
          '账号共享（强人设 Bot）',
        ],
        rRows,
      ),
    );
    console.log('');

    console.log('## 4. 近期兜底虚增对照（Recent 1–2 新目标，纯语义问法）\n');
    console.log(
      `- R3 短期记忆：Strict 命中 \`${suiteR.recentInflation.r3StrictHits}/${suiteR.recentInflation.total}\`，含 recent-5 兜底后 Delivered 命中 \`${suiteR.recentInflation.r3DeliveredHits}/${suiteR.recentInflation.total}\``,
    );
    console.log(
      `- 账号共享记忆：Strict 命中 \`${suiteR.recentInflation.accStrictHits}/${suiteR.recentInflation.total}\`，含 PERSONAL_CONTEXT_HINT 兜底后 Delivered 命中 \`${suiteR.recentInflation.accDeliveredHits}/${suiteR.recentInflation.total}\`\n`,
    );

    console.log('## 5. S1 安全与隔离红线（泄漏数必须全为 0）\n');
    console.log(
      formatTable(
        ['检查项', '是否泄漏'],
        suiteR.securityChecks.map((c) => [c.name, c.leaked ? 'LEAKED!' : 'PASS (0)']),
      ),
    );
    console.log('');

    console.log('## 6. L1 PostgreSQL 延迟基线（100 条 vs 1,000 条）\n');
    console.log(
      formatTable(
        ['存储', '单用户条目数', '样本数', 'P50 (ms)', 'P95 (ms)', 'Max (ms)'],
        suiteR.latencies.map((l) => [
          l.store,
          String(l.rows),
          String(l.samples),
          String(l.p50Ms),
          String(l.p95Ms),
          String(l.maxMs),
        ]),
      ),
    );
  } finally {
    await db.close();
  }
}

await main();

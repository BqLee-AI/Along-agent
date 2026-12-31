import { afterAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { withOwnerTransaction } from '../../src/db/transaction.js';
import {
  freezeR3Context,
  readConversationCompactState,
  readLatestSummary,
  readR3Context,
  saveConversationSummary,
} from '../../src/features/conversations/public.js';
import { compactConversation } from '../../src/agent/compact/compact-conversation.js';
import { loadTimeContext } from '../../src/features/time/public.js';
import type { ModelTransportFactory } from '../../src/features/model-providers/public.js';
import { createRlsTestDatabase } from '../helpers/pg.js';
import { databaseUrl, seedAdmittedSession } from './setup.js';
import { createFixtureConversation } from '../helpers/bot-conversation.js';
import { configureTestModel } from '../helpers/model-selection.js';

const integration = databaseUrl ? describe : describe.skip;

integration('explicit conversation compaction on PG16', () => {
  const dbPromise = createRlsTestDatabase(databaseUrl!);
  afterAll(async () => {
    await (await dbPromise).close();
  });

  const noContent = {
    status: 'no_content',
    summary_id: null,
    revision: null,
    covered_count: 0,
  } as const;

  const unexpectedTransport: ModelTransportFactory = async () => {
    throw new Error('unexpected model transport');
  };

  const stubTransport =
    (
      summaryText: string,
      onModel?: (content: unknown) => Promise<void> | void,
    ): ModelTransportFactory =>
    async () => ({
      measure: () => {
        throw new Error('unexpected measure');
      },
      model: async function* (request, tools) {
        expect(tools).toEqual([]);
        expect(request.messages.map((m) => m.role)).toEqual(['system', 'user']);
        await onModel?.(request.messages[1]?.content);
        yield {
          type: 'complete',
          reply: {
            message: { role: 'assistant', content: summaryText, tool_calls: [] },
            finish_reason: 'stop',
            usage: { total_tokens: 42 },
          },
        };
      },
    });

  async function fixture({ configureModel = true } = {}) {
    const { pool, appPool } = await dbPromise;
    const { userId: ownerId } = await seedAdmittedSession(pool);
    if (configureModel) await configureTestModel(pool, ownerId, 'compact-test-model');
    const conversationId = await createFixtureConversation(pool, ownerId, {
      title: 'Compact Test',
    });
    const inConversation = <T>(fn: Parameters<typeof withOwnerTransaction<T>>[2]) =>
      withOwnerTransaction(appPool, ownerId, fn);
    const idPrefix = randomUUID().slice(0, -6);
    let nextId = 0;
    async function append(...turn: [role: 'user' | 'assistant', content: string][]) {
      const ids = turn.map(() => idPrefix + (++nextId).toString(16).padStart(6, '0'));
      await inConversation(async (client) => {
        await client.query('SELECT 1 FROM conversations WHERE id = $1 FOR UPDATE', [
          conversationId,
        ]);
        // All timestamps tie. The canonical order is UUID, not insertion order.
        await client.query(
          `INSERT INTO messages (id, owner_id, conversation_id, role, content, created_at)
           SELECT id, $1, $2, role, content, '2026-01-01T00:00:00Z'
             FROM unnest($3::uuid[], $4::text[], $5::text[]) AS m(id, role, content)
            ORDER BY id DESC`,
          [ownerId, conversationId, ids, turn.map(([role]) => role), turn.map(([, text]) => text)],
        );
      });
      return ids;
    }
    const deps = { pool: appPool, timeContext: loadTimeContext('fixture-v1') };
    return {
      ownerId,
      conversationId,
      inConversation,
      append,
      compact: (modelTransport?: ModelTransportFactory) =>
        compactConversation(
          { ...deps, ...(modelTransport && { modelTransport }) },
          ownerId,
          conversationId,
        ),
      latest: () => inConversation((client) => readLatestSummary(client, ownerId, conversationId)),
    };
  }

  test('folds only the old prefix and freezes the verbatim tail and a post-preparation input', async () => {
    const f = await fixture();
    const [u1, a1, u2, a2, u3, a3] = await f.append(
      ['user', 'First question'],
      ['assistant', 'First answer'],
      ['user', 'Second question'],
      ['assistant', 'Second answer'],
      ['user', 'Which serial numbers are available?'],
      ['assistant', 'ZX-271 and ZX-938.'],
    );
    // A private answer predating the retained tail must not enter either the prompt or coverage.
    await f.inConversation((client) =>
      client.query(
        `WITH private_run AS (
           INSERT INTO agent_runs(id, owner_id, conversation_id, agent_revision, input_message_id,
                                  mode, execution, status, budget_max_iterations, budget_max_tokens)
           VALUES ($1, $2, $3, 'test-rev', $4, 'chat', 'business', 'done', 4, 4096)
           RETURNING id
         )
         INSERT INTO messages(id, owner_id, conversation_id, role, content, created_at, source_run_id)
         SELECT $5, $2, $3, 'assistant', 'Restricted answer', '2025-12-31T23:59:59Z', id
         FROM private_run`,
        [randomUUID(), f.ownerId, f.conversationId, u1, randomUUID()],
      ),
    );
    const attachmentId = randomUUID();
    await f.inConversation((client) =>
      client.query(
        `WITH attachment_object AS (
         INSERT INTO stored_objects
           (id, owner_id, category, storage_key, original_filename, content_type, byte_size, sha256, status, bound)
         VALUES ($4, $1, 'attachment', $4::uuid::text, 'catalog.pdf', 'application/pdf', 16, $5, 'committed', true)
         RETURNING id
       )
       INSERT INTO message_attachments
         (id, owner_id, conversation_id, message_id, object_id, position, filename, content_type, byte_size, sha256, kind, parse_status, extracted_meta)
       SELECT $4, $1, $2, $3, id, 0, 'catalog.pdf', 'application/pdf', 16, $5, 'pdf', 'ready', '{}'::jsonb
       FROM attachment_object`,
        [f.ownerId, f.conversationId, u3, attachmentId, 'a'.repeat(64)],
      ),
    );

    let followUpId: string | undefined;
    const result = await f.compact(
      stubTransport('Summary of the first two turns.', async (content) => {
        expect(content).toBe(
          'New messages to fold into the summary:\nuser: First question\nassistant: First answer\nuser: Second question\nassistant: Second answer',
        );
        [followUpId] = await f.append(['user', 'Repeat the second serial number.']);
      }),
    );
    expect(result).toMatchObject({ status: 'published', revision: 1, covered_count: 4 });
    if (!followUpId) throw new Error('model was not called');
    const inputId = followUpId;
    const binding = {
      ownerId: f.ownerId,
      conversationId: f.conversationId,
      runId: randomUUID(),
      userMessageId: followUpId,
    };
    await f.inConversation(async (client) => {
      await client.query(
        `INSERT INTO agent_runs(id, owner_id, conversation_id, agent_revision, input_message_id, mode, execution, status, budget_max_iterations, budget_max_tokens)
         VALUES ($1, $2, $3, 'test-rev', $4, 'chat', 'business', 'running', 4, 4096)`,
        [binding.runId, binding.ownerId, binding.conversationId, binding.userMessageId],
      );
      const frozen = await freezeR3Context(client, binding);
      expect(frozen.summary).toEqual({
        id: result.summary_id!,
        revision: '1',
        text: 'Summary of the first two turns.',
        message_ids: [u1, a1, u2, a2],
      });
      expect(frozen.messages).toEqual([
        {
          message_id: u3,
          role: 'user',
          content: 'Which serial numbers are available?',
          attachments: [
            {
              attachment_id: attachmentId,
              filename: 'catalog.pdf',
              content_type: 'application/pdf',
              byte_size: 16,
              sha256: 'a'.repeat(64),
              kind: 'pdf',
              parse_status: 'ready',
            },
          ],
        },
        { message_id: a3, role: 'assistant', content: 'ZX-271 and ZX-938.' },
      ]);
      expect(frozen.input).toEqual({
        type: 'user',
        message_id: inputId,
        content: 'Repeat the second serial number.',
      });
      expect(await readR3Context(client, binding)).toEqual(frozen);
      const state = await readConversationCompactState(client, f.ownerId, f.conversationId);
      expect(state.uncovered.map((m) => m.id)).toEqual([u3, a3, inputId]);
      const original = await client.query(
        'SELECT id, content FROM messages WHERE conversation_id = $1 AND source_run_id IS NULL ORDER BY id',
        [f.conversationId],
      );
      expect(original.rows.slice(0, 4)).toEqual([
        { id: u1, content: 'First question' },
        { id: a1, content: 'First answer' },
        { id: u2, content: 'Second question' },
        { id: a2, content: 'Second answer' },
      ]);
    });
  });

  test('returns no_content before resolving a model when only the latest turn exists', async () => {
    const f = await fixture({ configureModel: false });
    await f.append(['user', 'Only question'], ['assistant', 'Only answer']);
    expect(await f.compact()).toEqual(noContent);
    expect(await f.compact(unexpectedTransport)).toEqual(noContent);
    expect(await f.latest()).toBeNull();
  });

  test('keeps a legacy revision through empty output and folds only the newly eligible turn', async () => {
    const f = await fixture();
    const legacyIds = await f.append(
      ['user', 'Already covered question'],
      ['assistant', 'Already covered answer'],
    );
    const legacy = await f.inConversation((client) =>
      saveConversationSummary(client, {
        ownerId: f.ownerId,
        conversationId: f.conversationId,
        summaryText: 'Legacy summary.',
        coveredMessageIds: legacyIds,
      }),
    );
    const legacySummary = {
      id: legacy.id,
      revision: '1',
      text: 'Legacy summary.',
      messageIds: legacyIds,
    };
    expect(await f.compact()).toEqual(noContent);
    const older = await f.append(['user', 'New question'], ['assistant', 'New answer']);
    await f.append(['user', 'Unanswered latest question']);
    await expect(f.compact(stubTransport('  \n'))).rejects.toMatchObject({
      code: 502,
      errorCode: 'COMPACT_INVALID_RESPONSE',
    });
    expect(await f.latest()).toEqual(legacySummary);

    const result = await f.compact(
      stubTransport('Updated summary.', (content) => {
        expect(content).toBe(
          'Previous summary:\nLegacy summary.\n\nNew messages to fold into the summary:\nuser: New question\nassistant: New answer',
        );
      }),
    );
    expect(result).toMatchObject({ status: 'published', revision: 2, covered_count: 4 });
    expect(await f.compact(unexpectedTransport)).toEqual(noContent);
    expect(await f.latest()).toEqual({
      id: result.summary_id!,
      revision: '2',
      text: 'Updated summary.',
      messageIds: [...legacyIds, ...older],
    });
  });

  test.each(['summary', 'run'] as const)(
    'rejects stale publication after a concurrent %s commits',
    async (competitor) => {
      const { pool, appPool } = await dbPromise;
      const f = await fixture();
      const [u1, a1] = await f.append(
        ['user', 'Old question'],
        ['assistant', 'Old answer'],
        ['user', 'Latest question'],
      );
      const model = stubTransport('Stale summary.', async () => {
        // Commit the competitor (including its conversation write lock) after the stale preparation,
        // but before its publication. No sleeps or timing assumptions.
        if (competitor === 'summary') {
          expect(await f.compact(stubTransport('Winning summary.'))).toMatchObject({
            status: 'published',
            revision: 1,
            covered_count: 2,
          });
        } else {
          await f.inConversation(async (client) => {
            await client.query('SELECT 1 FROM conversations WHERE id = $1 FOR UPDATE', [
              f.conversationId,
            ]);
            await client.query(
              `INSERT INTO agent_runs(id, owner_id, conversation_id, agent_revision, mode, execution, status, budget_max_iterations, budget_max_tokens)
             VALUES ($1, $2, $3, 'test-rev', 'chat', 'business', 'running', 4, 4096)`,
              [randomUUID(), f.ownerId, f.conversationId],
            );
          });
        }
      });
      const message = competitor === 'summary' ? /summary was concurrently updated/ : /active Run/;
      await expect(f.compact(model)).rejects.toThrow(message);
      if (competitor === 'summary') {
        expect(await f.latest()).toMatchObject({
          revision: '1',
          text: 'Winning summary.',
          messageIds: [u1, a1],
        });
        const other = await seedAdmittedSession(pool);
        await expect(
          compactConversation(
            { pool: appPool, timeContext: loadTimeContext('fixture-v1') },
            other.userId,
            f.conversationId,
          ),
        ).rejects.toThrow(/conversation unavailable/);
        expect(
          await withOwnerTransaction(appPool, other.userId, (client) =>
            readLatestSummary(client, f.ownerId, f.conversationId),
          ),
        ).toBeNull();
      } else {
        expect(await f.latest()).toBeNull();
        await expect(f.compact()).rejects.toThrow(/active Run/);
      }
    },
  );
});

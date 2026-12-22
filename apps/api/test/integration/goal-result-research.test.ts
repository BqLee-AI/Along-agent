import { expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { CONTEXTUAL_PUBLIC_WEB_SEARCH_GRANT, type GoalResult } from '@along/contracts';
import {
  MissingResearchEvidence,
  validateGoalResult,
} from '../../src/agent/execution/result/goal-result.js';
import type { ToolContext, ToolResult } from '../../src/agent/tools/contracts.js';
import { freezeContext } from '../../src/agent/tools/invocations/binding.js';
import { toolDefinition } from '../../src/agent/tools/definitions.js';
import { withTransaction } from '../../src/db/transaction.js';
import { insertRun, insertAttempt } from '../../src/features/conversations/run/repository.js';
import { insertMessage } from '../../src/features/conversations/run/messages.js';
import { loadTimeContext } from '../../src/features/time/context.js';
import { createFixtureConversation } from '../helpers/bot-conversation.js';
import { createIntegrationDatabase, databaseUrl, seedAdmittedSession } from './setup.js';

const run = databaseUrl ? test : test.skip;

run(
  'goal completion checks mixed research receipts even when the model omits research entirely',
  async () => {
    const db = await createIntegrationDatabase();
    try {
      const { userId: ownerId } = await seedAdmittedSession(db.pool);
      const conversationId = await createFixtureConversation(db.pool, ownerId);
      await db.pool.query(
        `UPDATE personal_bots SET config=jsonb_set(config,'{tool_ids}',(config->'tool_ids') || jsonb_build_array($2::text))
       WHERE id=(SELECT bot_id FROM conversations WHERE id=$1)`,
        [conversationId, CONTEXTUAL_PUBLIC_WEB_SEARCH_GRANT],
      );
      const research = 'browser_research_public_web';
      const prefs = 'get_user_prefs';
      const loader = 'fixture_context_loader';
      const ctx: ToolContext = {
        frozenToolPolicies: new Map([
          [loader, { ...toolDefinition('get_user_prefs'), contextOnly: true }],
        ]),
        ownerId,
        conversationId,
        runId: randomUUID(),
        attemptId: randomUUID(),
        requestId: randomUUID(),
        allowlist: [research, prefs],
        authorizationRevision: 'delegation/1',
        confirmedTimezone: 'Asia/Shanghai',
        anchorReceivedAtUtc: '2026-12-14T00:00:00Z',
        receivedAtUtc: '2026-12-14T00:00:00Z',
        foldChoice: 'none',
        timeContext: loadTimeContext('fixture-v1'),
      };
      const inputMessageId = await insertMessage(db.pool, {
        ownerId,
        conversationId,
        requestId: null,
        role: 'user',
        content: 'Find public release links and read my timezone.',
      });
      await insertRun(db.pool, {
        ...ctx,
        inputMessageId,
        agentRevision: 'test',
        mode: 'chat',
        maxIterations: 8,
        maxTokens: 8000,
        execution: 'harness',
        frozenContext: {
          authorization_revision: 'delegation/1',
          publicWebSearchGrant: CONTEXTUAL_PUBLIC_WEB_SEARCH_GRANT,
        },
      });
      await insertAttempt(db.pool, { ...ctx, attemptNo: 1 });
      // Seed accepted ledger facts to isolate the real terminal consumer from the
      // independent gateway reservation and taint-policy tests.
      let slot = 0;
      async function accepted(invocationId: string, tool: string, result: ToolResult) {
        const outcome = result.status === 'ok' ? 'success' : result.status;
        await db.pool.query(
          `INSERT INTO tool_invocations(invocation_id,owner_id,conversation_id,run_id,call_key,
         first_attempt_id,first_request_id,tool_id,args_hash,args_bytes,execution_kind,frozen_context,
         state,outcome_kind,result_version,accepted_result,accepted_attempt_id,accepted_request_id,accepted_at)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,repeat('a',64),2,'read_only',$9,'completed',$10,1,$11,$6,$7,clock_timestamp())`,
          [
            invocationId,
            ownerId,
            conversationId,
            ctx.runId,
            `harness/${++slot}`,
            ctx.attemptId,
            ctx.requestId,
            tool,
            freezeContext(ctx),
            outcome,
            result,
          ],
        );
      }
      const searchId = randomUUID();
      const readId = randomUUID();
      const prefsId = randomUUID();
      const item = {
        source_id: `${searchId}:1`,
        url: 'https://example.com/releases',
        title: 'Release',
        snippet: 'Release summary',
      };
      const goal = (...receipt_refs: string[]): GoalResult => ({
        status: 'completed',
        clarification: null,
        answer: 'Found release evidence.',
        outcomes: [{ description: 'Release and timezone', status: 'achieved', receipt_refs }],
      });
      const validate = (result: GoalResult) =>
        withTransaction(db.pool, (client) => validateGoalResult(client, ctx, result));
      await accepted(searchId, research, {
        status: 'ok',
        result: {
          kind: research,
          action: 'search',
          provider: 'deepseek',
          purpose: 'find_sources',
          items: [{ ...item, page: null }],
        },
      });
      await expect(validate(goal(searchId))).resolves.toEqual(goal(searchId));
      const loaded: ToolResult = {
        status: 'ok',
        result: {
          kind: 'prefs',
          timezone_id: 'Asia/Shanghai',
          alias_version: 'v1',
          quiet_hours: null,
          locale: null,
        },
      };
      // A synthetic frozen loader is ledger context, not business evidence or a
      // new registered tool. The terminal consumer need not dispatch it.
      await accepted(randomUUID(), loader, loaded);
      await expect(validate(goal(searchId))).resolves.toEqual(goal(searchId));
      await accepted(readId, research, {
        status: 'ok',
        result: {
          kind: research,
          action: 'read',
          provider: 'deepseek',
          items: [
            {
              ...item,
              page: {
                url: item.url,
                title: item.title,
                truncated: false,
                text: 'Release announcement.',
              },
            },
          ],
        },
      });
      await accepted(prefsId, prefs, {
        status: 'ok',
        result: {
          kind: 'prefs',
          timezone_id: 'Asia/Shanghai',
          alias_version: 'v1',
          quiet_hours: null,
          locale: null,
        },
      });
      await expect(validate(goal(prefsId))).rejects.toBeInstanceOf(MissingResearchEvidence);
      await expect(validate(goal(searchId, prefsId))).rejects.toBeInstanceOf(
        MissingResearchEvidence,
      );
      await expect(validate(goal(readId, prefsId))).resolves.toEqual(goal(readId, prefsId));
      const failed: ToolResult = {
        status: 'failed',
        error: { code: 'PROVIDER_UNAVAILABLE', message: 'Provider unavailable' },
      };
      // A failed research attempt is superseded by cited successful evidence;
      // other recoverable read failures still prevent claiming full completion.
      await accepted(randomUUID(), research, failed);
      await expect(validate(goal(readId, prefsId))).resolves.toEqual(goal(readId, prefsId));
      await accepted(randomUUID(), 'browser_search_public_web', failed);
      await expect(validate(goal(readId, prefsId))).rejects.toThrow(
        'unresolved or rejected actions',
      );
      await accepted(randomUUID(), 'fixture_unresolved_ledger_tool', loaded);
      await expect(validate(goal(readId, prefsId))).rejects.toThrow('unresolved tool policy');
    } finally {
      await db.close();
    }
  },
  30_000,
);

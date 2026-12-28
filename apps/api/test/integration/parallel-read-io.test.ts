import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { createHash, randomUUID } from 'node:crypto';
import { createServer, type ServerResponse } from 'node:http';
import type { HarnessModelMessage } from '../../src/platform/harness-contracts';
import type { HarnessServices } from '../../src/agent/execution/contracts.js';
import { startConversationRun } from '../../src/agent/run/admit-message.js';
import { executeRun } from '../../src/agent/run/execute-turn.js';
import { cancelConversationRun } from '../../src/agent/run/run-actions.js';
import { requestConversationPause, continueConversationPause } from '../../src/agent/run/pause.js';
import { createContextPolicy } from '../../src/features/conversations/public.js';
import { loadTimeContext } from '../../src/features/time/context.js';
import { storageKey } from '../../src/platform/object-storage/index.js';
import { seedPersonalBot } from '../helpers/bot-conversation.js';
import { closeHarnessServer, listen } from '../helpers/harness-consumer.js';
import { configureTestModel, controlledModelDeps } from '../helpers/model-selection.js';
import {
  createIntegrationDatabase,
  databaseUrl,
  seedAdmittedSession,
  type IntegrationDatabase,
} from './setup.js';

(databaseUrl ? describe : describe.skip)(
  'parallel reads through the request-bound Harness and object HTTP transport',
  () => {
    let db: IntegrationDatabase;
    beforeAll(async () => {
      db = await createIntegrationDatabase();
    });
    afterAll(async () => {
      await db?.close();
    });

    for (const action of [
      'serial',
      'pause',
      'stop',
      'disconnect',
      'bot-revoked',
      'workspace-revoked',
      'reject',
    ] as const) {
      it(`${action}: actual object GETs, receipt order and model charges`, async () => {
        const { pool } = db;
        const { userId } = await seedAdmittedSession(pool);
        const workspace_id = randomUUID();
        const conversation = randomUUID();
        const file = randomUUID();
        const path = 'memo.txt';
        const content = 'parallel evidence';
        const hash = createHash('sha256').update(content).digest('hex');
        const key = storageKey(userId, 'workspace_file', file);
        const waiting = Promise.withResolvers<void>();
        const drained = Promise.withResolvers<void>();
        const requests: ServerResponse[] = [];
        let closed = 0;
        const server = createServer((req, res) => {
          if (req.method !== 'GET' || req.url !== `/reads/${key}`) {
            res.writeHead(404).end();
            return;
          }
          requests.push(res);
          res.once('close', () => {
            if (++closed === 2) drained.resolve();
          });
          if (requests.length === 2) waiting.resolve();
          if (action === 'serial') res.end(content);
        });
        const config = {
          OBJECT_STORAGE_ENDPOINT: await listen(server),
          OBJECT_STORAGE_BUCKET: 'reads',
          OBJECT_STORAGE_ACCESS_KEY_ID: randomUUID(),
          OBJECT_STORAGE_SECRET_ACCESS_KEY: randomUUID(),
          OBJECT_STORAGE_FORCE_PATH_STYLE: 'true',
          WORKSPACE_BACKEND: 'cloud',
        };
        const previous = Object.keys(config).map((name) => [name, process.env[name]] as const);
        Object.assign(process.env, config);
        const connection = new AbortController();
        let running: Promise<void> | undefined;
        try {
          await pool.query(
            `INSERT INTO cloud_workspaces(id,owner_id,label) VALUES($1,$2,'Reads')`,
            [workspace_id, userId],
          );
          await pool.query(
            `INSERT INTO stored_objects(id,owner_id,category,storage_key,content_type,byte_size,sha256,status,bound)
          VALUES($1,$2,'workspace_file',$3,'text/plain',$4,$5,'committed',true)`,
            [file, userId, key, content.length, hash],
          );
          await pool.query(
            `INSERT INTO cloud_workspace_files(id,workspace_id,owner_id,relative_path,object_id,version_sha256,byte_size)
          VALUES(gen_random_uuid(),$1,$2,$3,$4,$5,$6)`,
            [workspace_id, userId, path, file, hash, content.length],
          );
          const model = 'batch-overlap';
          await configureTestModel(pool, userId, model);
          const bot = await seedPersonalBot(pool, userId, {
            config: { workspace_ids: [workspace_id] },
          });
          await pool.query(
            `INSERT INTO conversations(id,owner_id,bot_id,title) VALUES($1,$2,$3,'Reads')`,
            [conversation, userId, bot],
          );
          const history: HarnessModelMessage[][] = [];
          const calls = [
            { name: 'workspace_read', arguments: JSON.stringify({ workspace_id, path }) },
            {
              name: 'workspace_grep',
              arguments: JSON.stringify({ workspace_id, path: '', literal: 'evidence' }),
            },
            { name: 'list_tasks', arguments: '{}' },
          ];
          const deps = controlledModelDeps({
            pool,
            timeContext: loadTimeContext('fixture-v1'),
            harness: {
              maxIterations: action === 'serial' ? 4 : 2,
              maxTokens: 32000,
              contextPolicy: createContextPolicy({ model, completionCap: 1024 }),
              model: async function* (request) {
                history.push(request.messages);
                const refs = request.messages.flatMap((m) =>
                  m.role === 'tool' ? [JSON.parse(m.content).invocation_id as string] : [],
                );
                const reads =
                  action === 'serial'
                    ? calls.slice(history.length - 1, history.length)
                    : history.length === 1
                      ? calls
                      : [];
                const proposal = reads.length
                  ? reads
                  : [
                      {
                        name: 'finish_goal',
                        arguments: JSON.stringify({
                          status: 'completed',
                          outcomes: [
                            {
                              description: 'Read documents and tasks',
                              status: 'achieved',
                              receipt_refs: refs,
                            },
                          ],
                          clarification: null,
                          answer: 'Read complete.',
                        }),
                      },
                    ];
                yield {
                  type: 'complete',
                  reply: {
                    message: {
                      content: null,
                      tool_calls: proposal.map((fn, i) => ({
                        id: `read-${i}`,
                        type: 'function',
                        function: fn,
                      })),
                    },
                    usage: { total_tokens: 8 },
                  },
                };
              },
            } satisfies HarnessServices,
          });
          const started = await startConversationRun(
            deps,
            userId,
            randomUUID(),
            {
              conversation_id: conversation,
              execution: 'harness',
              authorization_revision: 'delegation/1',
              workspace_ids: [workspace_id],
              raw_text: '读取文件、检索 evidence 并列出任务。',
              idempotency_key: randomUUID(),
            },
            null,
          );
          const run = started.runId;
          const ledger = async () =>
            (
              await pool.query(
                `SELECT call_key,state,accepted_result,invocation_id FROM tool_invocations WHERE run_id=$1 ORDER BY call_key`,
                [run],
              )
            ).rows;
          if (action === 'reject') {
            // An unexpected DB error after the first GET must interrupt the other open socket.
            await pool.query(`CREATE FUNCTION reject_batch_read() RETURNS trigger LANGUAGE plpgsql AS $$
              BEGIN RAISE EXCEPTION 'unexpected acceptance failure'; END $$;
              CREATE TRIGGER reject_batch_read BEFORE UPDATE ON tool_invocations FOR EACH ROW
              WHEN (NEW.run_id='${run}'::uuid AND NEW.tool_id LIKE 'workspace_%')
              EXECUTE FUNCTION reject_batch_read()`);
          }
          running = executeRun(deps, started.context!, async () => true, connection.signal);
          if (action === 'serial') {
            await running;
            await drained.promise;
            expect(requests).toHaveLength(2);
            expect(history).toHaveLength(4);
            const receipts = await ledger();
            expect(receipts.map((r) => r.call_key)).toEqual([
              'harness/1',
              'harness/2',
              'harness/3',
            ]);
            expect(
              history[3]!
                .filter((m) => m.role === 'tool')
                .map((m) => JSON.parse(m.content).invocation_id),
            ).toEqual(receipts.map((row) => row.invocation_id));
            expect(
              (await pool.query('SELECT status FROM agent_runs WHERE id=$1', [run])).rows[0].status,
            ).toBe('done');
            return;
          }
          await Promise.race([
            waiting.promise,
            running.then(() => {
              throw new Error('Run ended before overlapping GETs');
            }),
          ]);
          // Neither held socket can complete yet. The third read must commit independently.
          const deadline = Date.now() + 5000;
          let rows = await ledger();
          while (rows[2]?.state !== 'completed' && Date.now() < deadline) {
            await Bun.sleep(10);
            rows = await ledger();
          }
          expect(rows.map((row) => row.state)).toEqual(['reserved', 'reserved', 'completed']);
          if (action === 'reject') {
            requests[0]!.end(content);
            await drained.promise;
            await running;
            expect(history).toHaveLength(1);
            expect(await ledger()).toEqual(rows);
            expect(
              (await pool.query('SELECT status FROM agent_runs WHERE id=$1', [run])).rows[0].status,
            ).toBe('failed');
            return;
          }
          if (action === 'pause' || action === 'bot-revoked' || action === 'workspace-revoked') {
            const pause = await requestConversationPause(
              deps,
              userId,
              conversation,
              run,
              { reason: 'user', purpose: 'none' },
              randomUUID(),
            );
            expect(pause.status).toBe('pending');
            if (action === 'bot-revoked') {
              // Both GETs target the same object. Revoke both, commit one denial,
              // then restore the grant before the other GET returns.
              const original = (
                await pool.query('SELECT config FROM personal_bots WHERE id=$1', [bot])
              ).rows[0].config;
              await pool.query(
                `UPDATE personal_bots SET config=jsonb_set(config, '{tool_ids}', (config->'tool_ids') - 'workspace_read'::text - 'workspace_grep'::text) WHERE id=$1`,
                [bot],
              );
              requests[0]!.end(content);
              const until = Date.now() + 5000;
              while (
                !(await ledger()).some(
                  (row) => row.accepted_result?.error?.code === 'TOOL_DENIED',
                ) &&
                Date.now() < until
              )
                await Bun.sleep(10);
              expect(
                (await ledger()).filter(
                  (row) => row.accepted_result?.error?.code === 'TOOL_DENIED',
                ),
              ).toHaveLength(1);
              await pool.query('UPDATE personal_bots SET config=$1 WHERE id=$2', [original, bot]);
            } else if (action === 'workspace-revoked') {
              await pool.query(`UPDATE cloud_workspaces SET status='archived' WHERE id=$1`, [
                workspace_id,
              ]);
            }
            for (const response of requests) if (!response.writableEnded) response.end(content);
            await running;
            expect((await ledger()).map((row) => row.state)).toEqual([
              'completed',
              'completed',
              'completed',
            ]);
            const saved = (
              await pool.query('SELECT snapshot FROM harness_pauses WHERE id=$1', [pause.pause_id])
            ).rows[0].snapshot;
            expect(saved).toMatchObject({
              version: 4,
              usage: { iterations: 1, tokens: 8 },
              next_call_no: 4,
              tool_refs: rows.map((r) => r.invocation_id),
            });
            if (action !== 'pause') {
              const settled = await ledger();
              expect(
                settled
                  .slice(0, 2)
                  .map((row) => row.accepted_result.error.code)
                  .sort(),
              ).toEqual([
                action === 'bot-revoked' ? 'TOOL_DENIED' : 'TOOL_FORBIDDEN',
                'TOOL_FORBIDDEN',
              ]);
              expect(saved.native_state.hard_denied).toMatch(/^TOOL_(DENIED|FORBIDDEN)$/);
              expect(
                (await pool.query('SELECT status FROM agent_runs WHERE id=$1', [run])).rows[0]
                  .status,
              ).toBe('paused');
              expect(history).toHaveLength(1);
              return;
            }
            const resumed = await continueConversationPause(
              deps,
              userId,
              conversation,
              run,
              randomUUID(),
              { pause_id: pause.pause_id },
              randomUUID(),
            );
            await executeRun(deps, resumed.context!, async () => true);
            expect(history).toHaveLength(2);
            expect(history[1]!.slice(-4)).toMatchObject([
              { role: 'assistant', tool_calls: calls.map((fn) => ({ function: fn })) },
              ...calls.map((_, i) => ({ role: 'tool', tool_call_id: `read-${i}` })),
            ]);
            expect(history[1]!.slice(-3).map((m) => JSON.parse(m.content).invocation_id)).toEqual(
              rows.map((row) => row.invocation_id),
            );
          } else {
            if (action === 'disconnect') connection.abort();
            else
              await cancelConversationRun(deps, userId, conversation, run, randomUUID(), {
                idempotency_key: randomUUID(),
              });
            // No response is sent: completion requires the transport to cancel both GETs.
            await running;
            expect(history).toHaveLength(1);
            expect(await ledger()).toEqual(rows);
          }
          await drained.promise;
          expect(requests).toHaveLength(2);
          expect(
            (await pool.query('SELECT status FROM agent_runs WHERE id=$1', [run])).rows[0].status,
          ).toBe(action === 'pause' ? 'done' : 'cancelled');
        } finally {
          connection.abort();
          try {
            await closeHarnessServer(server);
            await running;
          } finally {
            for (const [name, value] of previous) {
              if (value === undefined) delete process.env[name];
              else process.env[name] = value;
            }
          }
        }
      }, 15000);
    }
  },
);

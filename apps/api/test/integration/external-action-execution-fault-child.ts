import { Pool, type PoolClient, type QueryResult } from 'pg';
import { request } from 'node:http';
import { isDeepStrictEqual } from 'node:util';
import { fixtureAuthority } from '../helpers/external-action-fixture.js';
import { createExecutorIdentity } from '../../src/features/approvals/external-actions/process-identity.js';
import { executeExternalAction } from '../../src/features/approvals/external-actions/execution.js';
import type {
  BoundUpstreamReceipt,
  ExternalActionOutcome,
  ExternalActionRow,
} from '../../src/features/approvals/external-actions/store.js';

const input = JSON.parse(process.env.ACTION_FAULT_INPUT!) as {
  db: string;
  ownerId: string;
  approvalId: string;
  url: string;
  mode:
    | 'normal'
    | 'before_write'
    | 'timeout'
    | 'partial'
    | 'drained_without_outcome'
    | 'before_commit'
    | 'result_commit'
    | 'before_prepare_return';
};
const notify = (phase: string, data: object = {}) => process.send!({ phase, ...data });
function barrier(phase: string, data: object = {}) {
  const { promise, resolve } = Promise.withResolvers<void>();
  const handler = (message: unknown) => {
    if (message === phase) {
      process.off('message', handler);
      resolve();
    }
  };
  process.on('message', handler);
  notify(phase, data);
  return promise;
}
const pool = new Pool({ connectionString: input.db, max: 2 });
pool.on('error', () => {});
// Barrier exactly at the transaction boundary, using a real backend PID. A
// terminated backend must make the COMMIT fail, not manufacture a rollback.
pool.on('connect', (client: PoolClient) => {
  // The kernel uses promise-returning text queries, not pg's callback/stream overloads.
  const original = client.query.bind(client) as (
    sql: string,
    values?: unknown[],
  ) => Promise<QueryResult>;
  let permit = false,
    result = false,
    end = false;
  client.query = (async (sql: string, values?: unknown[]) => {
    if (sql.includes("effect_state='dispatching'") && /^\s*UPDATE/i.test(sql)) permit = true;
    if (sql.includes('upstream_receipt_id') && /^\s*UPDATE/i.test(sql)) result = true;
    if (sql.includes('dispatch_ended_at=') && /^\s*UPDATE/i.test(sql)) end = true;
    if (sql === 'COMMIT') {
      const pid = (client as PoolClient & { processID: number }).processID;
      if (permit && input.mode === 'before_commit') await barrier('before_commit', { pid });
      if (result && input.mode === 'result_commit') await barrier('result_commit', { pid });
      const committed = await original(sql, values);
      if (permit && input.mode === 'before_write') await barrier('before_write', { pid });
      if (permit) notify('committed', { pid });
      if (end) notify('end_persisted');
      permit = false;
      result = false;
      end = false;
      return committed;
    }
    return original(sql, values);
  }) as typeof client.query;
});
const { config } = fixtureAuthority();
let acceptedReceipt: BoundUpstreamReceipt | undefined;
config.targets!.email_send!.executor = {
  async prepare() {
    if (input.mode === 'before_prepare_return') await barrier('prepared');
    return null;
  },
  executeOnce(row: ExternalActionRow) {
    const { promise: outcome, resolve: complete } = Promise.withResolvers<ExternalActionOutcome>();
    const { promise: ended, resolve: drain } = Promise.withResolvers<Record<string, unknown>>();
    const binding = {
      permit_id: row.permit_id!,
      target_connection_id: row.target_connection_id,
      target_grant_revision: row.target_grant_revision,
      action_kind: row.action_kind,
      presentation_hash: row.presentation_hash,
    };
    const req = request(
      input.url,
      { method: 'POST', headers: { 'content-type': 'application/json' }, agent: false },
      (res) => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          text += chunk;
        });
        res.on('end', () => {
          if (res.statusCode === 200) {
            acceptedReceipt = JSON.parse(text) as BoundUpstreamReceipt;
            const outcome = { kind: 'executed', receipt: acceptedReceipt } as const;
            if (input.mode === 'drained_without_outcome')
              void barrier('outcome_ready').then(() => complete(outcome));
            else complete(outcome);
          } else if (res.statusCode === 422) complete({ kind: 'failed' });
          else complete({ kind: 'unknown' });
        });
      },
    );
    req.once('error', () => complete({ kind: 'unknown' }));
    req.once('socket', (socket) =>
      socket.once('close', () => {
        drain({ fixture: 'socket_closed' });
        notify('closed');
      }),
    );
    const body = JSON.stringify({ action: row.frozen_action, binding });
    if (input.mode === 'partial') req.write(body.slice(0, Math.floor(body.length / 2)));
    else req.end(body);
    if (input.mode === 'timeout')
      void barrier('timeout_ready').then(() => complete({ kind: 'unknown' }));
    return { outcome, ended };
  },
  verifyReceipt(_row, receipt) {
    return isDeepStrictEqual(acceptedReceipt, receipt);
  },
};
const identity = await createExecutorIdentity();
await barrier('identity', { identity });
try {
  const permitted = await executeExternalAction(
    { pool, config },
    identity,
    input.ownerId,
    input.approvalId,
  );
  notify('finished', { permitted });
} catch (error) {
  // Only the explicitly injected result-COMMIT connection loss is expected.
  // Unexpected failures must exit nonzero; never equate them with qualification denial.
  if (
    input.mode !== 'result_commit' ||
    !(error instanceof Error) ||
    !/connection (?:terminated|error)|not queryable|terminating connection/i.test(error.message)
  )
    throw error;
  notify('result_lost');
}
// Remain a real live process, even when the DB transaction or result settled.
await barrier('quit');
await pool.end();
process.disconnect?.();

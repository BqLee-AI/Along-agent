import { randomBytes, randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { withOwnerTransaction } from '../../src/db/transaction.js';
import type { ExternalActionConfig } from '../../src/features/approvals/public.js';
import {
  buildDeliveryIdempotencyKey,
  enqueueChannelDelivery,
  sealWechatIlinkBinding,
} from '../../src/features/channels/public.js';
import { seedPersonalBot } from './bot-conversation.js';

type Queryable = Pick<Pool | PoolClient, 'query'>;

export function installEnvOverrides(overrides: Record<string, string | undefined>): () => void {
  const saved = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(overrides)) {
    saved.set(key, process.env[key]);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  return () => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
}

export function installChannelTestEnv(): () => void {
  return installEnvOverrides({
    MODEL_PROVIDER_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
    BETTER_AUTH_SECRET: randomBytes(32).toString('hex'),
    APP_ORIGIN: 'http://localhost:3000',
  });
}

export async function withCloudWorkspaceEnv<T>(fn: () => Promise<T>): Promise<T> {
  const restore = installEnvOverrides({
    WORKSPACE_BACKEND: 'cloud',
    OBJECT_STORAGE_ENDPOINT: 'http://127.0.0.1:9000',
    OBJECT_STORAGE_BUCKET: 'along-test',
    OBJECT_STORAGE_ACCESS_KEY_ID: 'test-access-key',
    OBJECT_STORAGE_SECRET_ACCESS_KEY: 'test-secret-key',
  });
  try {
    return await fn();
  } finally {
    restore();
  }
}

export async function seedActiveWechatBinding(
  db: Pool,
  ownerId: string,
  options: {
    bindingId?: string;
    platformUserId?: string;
    token?: string;
    botId?: string;
    contextToken?: string;
  } = {},
) {
  const bindingId = options.bindingId ?? randomUUID();
  const platformUserId = options.platformUserId ?? `wx-${randomUUID()}`;
  const ciphertext = sealWechatIlinkBinding(ownerId, bindingId, {
    origin: 'https://ilinkai.weixin.qq.com',
    token: options.token ?? 'tok-test-secret',
    botId: options.botId ?? 'bot-1',
    recipient: platformUserId,
    contextToken: options.contextToken ?? 'ctx-1',
  });
  await withOwnerTransaction(db, ownerId, (client) =>
    client.query(
      `INSERT INTO channel_bindings (id, owner_id, channel_kind, platform_user_id, credential_ciphertext, status)
       VALUES ($1, $2, 'wechat_ilink', $3, $4, 'active')`,
      [bindingId, ownerId, platformUserId, ciphertext],
    ),
  );
  return { bindingId, platformUserId, ciphertext };
}

export async function insertToolInvocationRow(
  client: Queryable,
  input: {
    ownerId: string;
    conversationId: string;
    runId: string;
    invocationId?: string;
    attemptId?: string;
    toolId: string;
    argsHash?: string;
  },
): Promise<string> {
  const invocationId = input.invocationId ?? randomUUID();
  await client.query(
    `INSERT INTO tool_invocations (invocation_id, owner_id, conversation_id, run_id,
       call_key, first_attempt_id, first_request_id, tool_id, args_hash, args_bytes,
       execution_kind, frozen_context)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,2,'local','{}'::jsonb)`,
    [
      invocationId,
      input.ownerId,
      input.conversationId,
      input.runId,
      `k-${invocationId}`,
      input.attemptId ?? randomUUID(),
      `req-${invocationId}`,
      input.toolId,
      input.argsHash ?? 'a'.repeat(64),
    ],
  );
  return invocationId;
}

export async function seedHarnessRunWithInvocations(
  client: Queryable,
  ownerId: string,
  options: {
    conversationId?: string;
    runId?: string;
    attemptId?: string;
    title?: string;
    prompt?: string;
    status?: 'running' | 'done';
    frozenContext?: Record<string, unknown>;
    toolId?: string;
    invocationCount?: number;
    invocationIds?: string[];
    argsHash?: string;
    insertAttempt?: boolean;
  } = {},
) {
  const botId = await seedPersonalBot(client, ownerId);
  const conversationId = options.conversationId ?? randomUUID();
  const runId = options.runId ?? randomUUID();
  const attemptId = options.attemptId ?? randomUUID();
  await client.query(
    `INSERT INTO conversations (id, owner_id, bot_id, title) VALUES ($1, $2, $3, $4)`,
    [conversationId, ownerId, botId, options.title ?? 'Test'],
  );
  await client.query(
    `WITH m AS (
       INSERT INTO messages(id, owner_id, conversation_id, role, content)
       VALUES (gen_random_uuid(), $2, $3, 'user', $4) RETURNING id
     )
     INSERT INTO agent_runs (id, owner_id, conversation_id, agent_revision, mode, budget_max_iterations, budget_max_tokens, status, execution, input_message_id, frozen_context)
     SELECT $1, $2, $3, 'fix', 'chat', 4, 1000, $5, 'harness', id, $6::jsonb FROM m`,
    [
      runId,
      ownerId,
      conversationId,
      options.prompt ?? 'hi',
      options.status ?? 'running',
      JSON.stringify(options.frozenContext ?? { authorization_revision: 'delegation/1' }),
    ],
  );
  if (options.insertAttempt) {
    await client.query(
      `INSERT INTO run_attempts (id, owner_id, run_id, attempt_no, status)
       VALUES ($1, $2, $3, 1, 'running')`,
      [attemptId, ownerId, runId],
    );
  }
  const count = options.invocationIds?.length ?? options.invocationCount ?? 0;
  const invocationIds: string[] = [];
  for (let i = 0; i < count; i++) {
    invocationIds.push(
      await insertToolInvocationRow(client, {
        ownerId,
        conversationId,
        runId,
        invocationId: options.invocationIds?.[i],
        attemptId,
        toolId: options.toolId ?? 'create_reminder',
        argsHash: options.argsHash,
      }),
    );
  }
  return { botId, conversationId, runId, attemptId, invocationIds };
}

export function createFixtureExternalActionConfig(
  options: {
    identityFor?: (input: { source: { kind: string; invocation_id?: string } }) => string;
    delegationId?: string;
    onVerifyOnline?: () => Promise<void> | void;
    onTargetVerifyOnline?: () => Promise<void> | void;
  } = {},
): ExternalActionConfig {
  return {
    source: {
      verifyCreation: async (_client, _owner, input) => ({
        delegation_id: options.delegationId ?? randomUUID(),
        source_evidence: { kind: 'test' },
        correlation_basis: {
          namespace: 'test',
          identity: options.identityFor
            ? options.identityFor(input as { source: { kind: string; invocation_id?: string } })
            : `ext-${randomUUID()}`,
        },
      }),
      lockLocal: async () => true,
      verifyOnline: async () => {
        await options.onVerifyOnline?.();
      },
    },
    targets: {
      email_send: {
        authority: {
          lockLocal: async () => true,
          verifyOnline: async () => {
            await options.onTargetVerifyOnline?.();
          },
        },
        executor: {
          prepare: async () => ({}),
          executeOnce: () => ({
            outcome: Promise.resolve({ kind: 'failed' }),
            ended: Promise.resolve({}),
          }),
          verifyReceipt: () => true,
        },
      },
    },
  };
}

export async function enqueueDocApprovalNotice(
  client: PoolClient,
  input: {
    ownerId: string;
    bindingId: string;
    prefRevision: number;
    conversationId: string;
    runId: string;
    workspaceId: string;
    grant: unknown;
    relativePath: string;
    docId?: string;
    baseVersion?: string;
    newVersion?: string;
    presentationHash?: string;
    preview?: Record<string, unknown>;
  },
): Promise<string> {
  const docId = input.docId ?? randomUUID();
  await client.query(
    `INSERT INTO document_approvals (id, owner_id, conversation_id, run_id, workspace_id,
       workspace_grant, relative_path, base_read_invocation_id, base_version,
       exact_new_content, new_version, presentation_version, presentation_hash, preview)
     VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7,$8,$9,'new',$10,'document_replace.v1',$11,$12::jsonb)`,
    [
      docId,
      input.ownerId,
      input.conversationId,
      input.runId,
      input.workspaceId,
      JSON.stringify(input.grant),
      input.relativePath,
      randomUUID(),
      input.baseVersion ?? '1'.repeat(64),
      input.newVersion ?? '2'.repeat(64),
      input.presentationHash ?? 'b'.repeat(64),
      JSON.stringify(input.preview ?? { before: 'old', after: 'new', body: 'diff' }),
    ],
  );
  await enqueueChannelDelivery(client, {
    ownerId: input.ownerId,
    channelKind: 'wechat_ilink',
    bindingId: input.bindingId,
    sourceKind: 'approval_notice',
    sourceId: docId,
    idempotencyKey: buildDeliveryIdempotencyKey({
      sourceKind: 'approval_notice',
      approvalKind: 'document',
      approvalId: docId,
      channelKind: 'wechat_ilink',
    }),
    payloadText: '',
    metadata: { approval_kind: 'document', pref_revision: input.prefRevision },
  });
  return docId;
}

export async function waitForPgBlocker(
  pool: Pool,
  blockerPid: number,
  blockedPid?: number,
  timeoutMs = 3_000,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res =
      blockedPid !== undefined
        ? await pool.query<{ blockers: number[] }>(`SELECT pg_blocking_pids($1) AS blockers`, [
            blockedPid,
          ])
        : await pool.query<{ pid: number }>(
            `SELECT pid FROM pg_stat_activity
              WHERE datname = current_database()
                AND $1 = ANY(pg_blocking_pids(pid))`,
            [blockerPid],
          );
    if (blockedPid !== undefined) {
      if ((res.rows[0] as { blockers: number[] }).blockers.includes(blockerPid)) return true;
    } else if (res.rowCount && res.rowCount > 0) {
      return true;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return false;
}

export async function seedNewsEditionAndDelivery(
  pool: Pool,
  input: {
    ownerId: string;
    bindingId: string;
    localDate: string;
    topics: string[];
    cutoffOffsetSql?: string;
    eligibleAt?: Date;
  },
): Promise<string> {
  const eid = randomUUID();
  await pool.query(
    `INSERT INTO news_editions(id,owner_id,binding_id,local_date,timezone_id,cutoff_at,topics,claim_id,lease_until,coverage,items)
     VALUES($1,$2,$3,$4::date,'UTC',now()${input.cutoffOffsetSql ?? "-interval '1 hour'"},$5,gen_random_uuid(),now(),'complete','[]'::jsonb)`,
    [eid, input.ownerId, input.bindingId, input.localDate, input.topics],
  );
  await withOwnerTransaction(pool, input.ownerId, (c) =>
    enqueueChannelDelivery(c, {
      ownerId: input.ownerId,
      channelKind: 'wechat_ilink',
      bindingId: input.bindingId,
      sourceKind: 'news',
      sourceId: eid,
      idempotencyKey: `news:${eid}:wechat_ilink`,
      payloadText: '',
      eligibleAt: input.eligibleAt ?? new Date(Date.now() - 30_000),
    }),
  );
  return eid;
}

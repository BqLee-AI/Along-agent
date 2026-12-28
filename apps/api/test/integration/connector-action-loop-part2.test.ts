import { afterAll, beforeAll, expect, spyOn, test } from 'bun:test';
import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { Client, type PoolClient } from 'pg';
import type { ExternalAction } from '@along/contracts';
import type { ThreadEvent } from '@along/stream-protocol';
import { withOwnerTransaction } from '../../src/db/transaction.js';
import {
  createExternalAction,
  executeExternalAction,
  createExecutorIdentity,
  type ExternalActionConfig,
} from '../../src/features/approvals/public.js';
import { decideExternalAction } from '../../src/features/approvals/external-actions/service.js';
import { readExternalAction } from '../../src/features/approvals/external-actions/projection.js';
import { createHostSourceAuthority } from '../../src/bootstrap/external-action-source.js';
import { readAccountInferenceGrant } from '../../src/features/memory/public.js';
import {
  addModel,
  createProvider,
  lockOwner,
  measureSdkContext,
  readModelGrantRevision,
  resolveSelection,
  updateProvider,
  type ModelTransportFactory,
} from '../../src/features/model-providers/public.js';
import { guardHarnessStart } from '../../src/agent/runtime/load.js';
import { authorizePrivateOutput } from '../../src/agent/execution/result/private-output.js';
import { validateGoalResult } from '../../src/agent/execution/result/goal-result.js';
import { assertContextSourcesAuthorized } from '../../src/agent/tools/invocations/context-source.js';
import {
  invokeEmailSearchRead,
  runProposeEmailSend,
} from '../../src/agent/tools/external-actions/handlers.js';
import { reserveInvocation } from '../../src/agent/tools/invocations/reserve.js';
import { prepareRunWechatResult } from '../../src/agent/execution/result/wechat-summary.js';
import {
  evaluateLockedPrivateDisclosure,
  readRunEmailDisclosureRefs,
  verifyEmailReadDisclosure,
} from '../../src/features/conversations/run/private-disclosure.js';
import { writeAuthorizedBatch } from '../../src/features/conversations/run/stream-authorization.js';
import {
  getConversationMessages,
  getConversationRuns,
} from '../../src/features/conversations/history/history-service.js';
import { getConversationDetail } from '../../src/features/conversations/history/conversation-detail.js';
import { runStandingTasksTick } from '../../src/features/standing-tasks/worker.js';
import {
  createStandingAuthority,
  type StandingOffice,
} from '../../src/features/standing-tasks/authority.js';
import { databaseClock } from '../../src/features/standing-tasks/store.js';
import { standingPauseGate } from '../../src/features/standing-tasks/guard.js';
import { loadTimeContext } from '../../src/features/time/public.js';
import {
  assertEmailWriteGrant,
  createEmailProactiveAccess,
  createStandingEmailAccess,
  emailCredentialKey,
  sealEmailCredential,
  type EmailReadProvider,
  type StandingEmailAccess,
  type StandingEmailProof,
} from '../../src/features/email-connectors/public.js';
import * as emailServiceMod from '../../src/features/email-connectors/service.js';
import {
  createIntegrationDatabase,
  seedAdmittedSession,
  type IntegrationDatabase,
} from './setup.js';
import { fixtureAuthority, seedExternalActionSource } from '../helpers/external-action-fixture.js';

const FROZEN_TIME = JSON.stringify({
  confirmedTimezone: 'UTC',
  anchorReceivedAtUtc: '2026-12-24T00:00:00Z',
  receivedAtUtc: '2026-12-24T00:00:00Z',
  foldChoice: 'none',
  rulesetId: 'FIXTURE_V1',
  tzdbVersion: 'fixture-v1',
  aliasVersion: 'fixture-v1',
  available: true,
});

let db: IntegrationDatabase;
let prevModelKey: string | undefined;
beforeAll(async () => {
  prevModelKey = process.env['MODEL_PROVIDER_ENCRYPTION_KEY'];
  // CI database.sh omits MODEL_PROVIDER_ENCRYPTION_KEY; inject a synthetic key only for this file.
  if (!process.env['MODEL_PROVIDER_ENCRYPTION_KEY']) {
    process.env['MODEL_PROVIDER_ENCRYPTION_KEY'] = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=';
  }
  db = await createIntegrationDatabase();
}, 30000);
afterAll(async () => {
  await db?.close();
  if (prevModelKey === undefined) delete process.env['MODEL_PROVIDER_ENCRYPTION_KEY'];
  else process.env['MODEL_PROVIDER_ENCRYPTION_KEY'] = prevModelKey;
});

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}

function makeEmailStandingStub(overrides: Partial<StandingEmailAccess> = {}): StandingEmailAccess {
  return {
    listStandingSources: async () => [],
    freezeStandingSource: async () => {
      throw new Error('unused');
    },
    assertStandingSource: async () => {},
    readStandingSource: async () => {
      throw new Error('unused');
    },
    verifyStandingSource: async () => {},
    lockLocalFolderGrant: async () => true,
    verifyFolderGrantOnline: async () => {},
    hasActiveReadGrant: async () => true,
    freezeActiveReadScope: async () => [],
    searchRead: async () => ({
      lookbackDays: 7,
      maxMessages: 20,
      returnedCount: 0,
      truncatedByLimit: false,
      messages: [],
      folders: [],
    }),
    ...overrides,
  };
}

const noopOffice = {
  listStandingSources: async () => [],
  freezeStandingSource: async () => {
    throw new Error('unused');
  },
  assertStandingSource: async () => {},
  readStandingSource: async () => {
    throw new Error('unused');
  },
  verifyStandingSource: async () => {},
  eligibleLocalEvidence: async () => ({ status: 'ineligible' as const }),
  verifyLocalEvidence: async () => false,
  verifyEvidence: async () => 'ineligible' as const,
} as unknown as StandingOffice;

function spyPositiveEmailProvider(uidValidities: Record<string, number | null> = { INBOX: 7 }) {
  const orig = emailServiceMod.createEmailConnectorService;
  const provider: EmailReadProvider = {
    kind: 'imap',
    probeAndListFolders: async () => ({ folders: [] }),
    readFolders: async () => ({ results: [] }),
    verifyFoldersAccessible: async () => ({ uidValidities }),
  };
  return spyOn(emailServiceMod, 'createEmailConnectorService').mockImplementation((p, deps) =>
    orig(p, { ...deps, provider }),
  );
}

async function seedEmailConn(
  ownerId: string,
  opts: {
    label?: string;
    email?: string;
    host?: string;
    seal?: boolean;
    withWriteGrant?: boolean;
    maxMessages?: number;
  } = {},
) {
  const connId = randomUUID();
  const folderId = randomUUID();
  const connRev = randomUUID();
  const folderRev = randomUUID();
  const writeRev = randomUUID();
  const email = opts.email ?? 'me@example.com';
  const host = opts.host ?? 'imap.example.com';
  const cipher = opts.seal
    ? sealEmailCredential(
        emailCredentialKey(),
        {
          ownerId,
          connectionId: connId,
          emailAddress: email,
          imapHost: host,
          imapPort: 993,
          tlsMode: 'imaps',
        },
        'test-pw',
      )
    : 'cipher';
  await withOwnerTransaction(db.pool, ownerId, async (client) => {
    await client.query(
      `INSERT INTO email_connections(owner_id,id,label,email_address,imap_host,imap_port,tls_mode,credential_ciphertext,status,grant_revision,lookback_days,max_messages_per_read)
       VALUES($1,$2,$3,$4,$5,993,'imaps',$6,'connected',$7,7,$8)`,
      [ownerId, connId, opts.label ?? 'Work', email, host, cipher, connRev, opts.maxMessages ?? 20],
    );
    await client.query(
      `INSERT INTO email_connection_folders(owner_id,id,connection_id,folder_name,display_name,status,grant_revision)
       VALUES($1,$2,$3,'INBOX','收件箱','active',$4)`,
      [ownerId, folderId, connId, folderRev],
    );
    if (opts.withWriteGrant) {
      await client.query(
        `INSERT INTO email_write_grants(owner_id,connection_id,purpose,sender_address,smtp_host,smtp_port,tls_mode,credential_ciphertext,status,revision,write_grant_revision)
         VALUES($1,$2,'email_send','sender@example.com','smtp.example.com',465,'smtps','cipher','connected',gen_random_uuid(),$3)`,
        [ownerId, connId, writeRev],
      );
    }
  });
  return { connId, folderId, connRev, folderRev, writeRev, email };
}

async function seedStandingRun(ownerId: string) {
  const taskId = randomUUID();
  const runId = randomUUID();
  await withOwnerTransaction(db.pool, ownerId, async (client) => {
    await client.query(
      `INSERT INTO standing_tasks(owner_id,id,status,definition,authority) VALUES($1,$2,'paused','{}','{}')`,
      [ownerId, taskId],
    );
    await client.query(
      `INSERT INTO standing_task_runs(owner_id,id,standing_task_id,revision,generation,trigger_kind,slot_end,created_at)
       VALUES($1,$2,$3,1,1,'trial',clock_timestamp()+interval '1 hour',clock_timestamp())`,
      [ownerId, runId, taskId],
    );
  });
  return { taskId, runId };
}

async function seedConversationRun(
  ownerId: string,
  opts: {
    botTools?: string[];
    userText?: string;
    frozenContext?: Record<string, unknown>;
    status?: 'running' | 'done';
    withAttempt?: boolean;
  } = {},
) {
  const botId = randomUUID();
  const convId = randomUUID();
  const msgId = randomUUID();
  const runId = randomUUID();
  const attemptId = randomUUID();
  const tools = opts.botTools ?? ['email_search_read', 'propose_email_send'];
  await withOwnerTransaction(db.pool, ownerId, async (client) => {
    await client.query(
      `INSERT INTO personal_bots(owner_id,id,revision,config) VALUES($1,$2,1,$3::jsonb)`,
      [
        ownerId,
        botId,
        JSON.stringify({
          name: 'TestBot',
          introduction: '',
          role: '',
          instructions: '',
          model_selection: null,
          tool_ids: tools,
          workspace_ids: [],
        }),
      ],
    );
    await client.query(
      `INSERT INTO conversations(owner_id,id,bot_id,status) VALUES($1,$2,$3,'open')`,
      [ownerId, convId, botId],
    );
    await client.query(
      `INSERT INTO messages(owner_id,conversation_id,id,role,content) VALUES($1,$2,$3,'user',$4)`,
      [ownerId, convId, msgId, opts.userText ?? '查邮件'],
    );
    await client.query(
      `INSERT INTO agent_runs(owner_id,conversation_id,id,input_message_id,execution,mode,agent_revision,status,budget_max_iterations,budget_max_tokens,tools_allowlist,frozen_context,goal_result)
       VALUES($1,$2,$3,$4,'harness','chat','v1',$5,10,4096,$6::jsonb,$7::jsonb,$8::jsonb)`,
      [
        ownerId,
        convId,
        runId,
        msgId,
        opts.status ?? 'running',
        JSON.stringify(tools),
        JSON.stringify({
          authorization_revision: 'delegation/1',
          personalBot: { id: botId, revision: 1, role: '', instructions: '' },
          ...(opts.frozenContext ?? {}),
        }),
        opts.status === 'done'
          ? JSON.stringify({
              status: 'completed',
              outcomes: [{ description: 'done', status: 'achieved', receipt_refs: [] }],
              clarification: null,
              answer: '秘密邮件摘要',
            })
          : null,
      ],
    );
    if (opts.withAttempt) {
      await client.query(
        `INSERT INTO run_attempts(id,owner_id,run_id,attempt_no,status) VALUES($1,$2,$3,1,'running')`,
        [attemptId, ownerId, runId],
      );
    }
  });
  return { botId, convId, msgId, runId, attemptId };
}

async function insertEmailObs(
  ownerId: string,
  seeded: { convId: string; runId: string; attemptId: string },
  folders: Array<{
    connection_id: string;
    connection_grant_revision: string;
    folder_id: string;
    folder_grant_revision: string;
    folder_name: string;
    uid_validity: number | null;
  }>,
  opts: { callKey?: string; base64?: boolean; messages?: unknown[] } = {},
) {
  const invId = randomUUID();
  const payload = {
    status: 'ok',
    result: {
      kind: 'email_search_read',
      lookback_days: 7,
      max_messages: 10,
      returned_count: opts.messages?.length ?? 0,
      truncated_by_limit: false,
      messages: opts.messages ?? [],
      folders: folders.map((f) => ({
        ...f,
        total_matched: 0,
        returned_count: 0,
        truncated_by_limit: false,
      })),
    },
  };
  const stored = opts.base64
    ? { encoding: 'json-base64/1', data: Buffer.from(JSON.stringify(payload)).toString('base64') }
    : payload;
  await withOwnerTransaction(db.pool, ownerId, (client) =>
    client.query(
      `INSERT INTO tool_invocations(invocation_id,owner_id,conversation_id,run_id,call_key,first_attempt_id,first_request_id,tool_id,execution_kind,args_hash,args_bytes,state,outcome_kind,result_version,accepted_result,accepted_attempt_id,accepted_request_id,accepted_at,frozen_context)
       VALUES($1,$2,$3,$4,$5,$6,'req-obs','email_search_read','read_only',$7,2,'completed','success',1,$8::jsonb,$6,'req-obs',clock_timestamp(),$9::jsonb)`,
      [
        invId,
        ownerId,
        seeded.convId,
        seeded.runId,
        opts.callKey ?? `harness/${invId.slice(0, 8)}`,
        seeded.attemptId,
        'e'.repeat(64),
        JSON.stringify(stored),
        FROZEN_TIME,
      ],
    ),
  );
  return invId;
}

async function seedProposalInv(
  ownerId: string,
  userText: string,
  config: ExternalActionConfig,
  to = 'bob@example.com',
) {
  const seeded = await seedConversationRun(ownerId, {
    userText,
    botTools: ['propose_email_send'],
    withAttempt: true,
  });
  const invId = randomUUID();
  await withOwnerTransaction(db.pool, ownerId, async (client) => {
    await client.query(
      `INSERT INTO tool_invocations(invocation_id,owner_id,conversation_id,run_id,call_key,first_attempt_id,first_request_id,tool_id,execution_kind,args_hash,args_bytes,state,frozen_context)
       VALUES($1,$2,$3,$4,'harness/1',$5,'req-p','propose_email_send','local',$6,2,'reserved',$7::jsonb)`,
      [invId, ownerId, seeded.convId, seeded.runId, seeded.attemptId, 'a'.repeat(64), FROZEN_TIME],
    );
    const created = await createExternalAction(client, config, ownerId, {
      source: { kind: 'conversation', invocation_id: invId },
      target_connection_id: randomUUID(),
      target_grant_revision: randomUUID(),
      action: {
        kind: 'email_send',
        sender: 'me@example.com',
        envelope_recipients: [to],
        to: [to],
        cc: [],
        bcc: [],
        subject: 'Hi',
        body: 'Hello',
      },
      expires_at: new Date(Date.now() + 3600_000),
      source_claim: { delegation: randomUUID(), matter: randomUUID() },
    });
    const row = (
      await client.query<{ presentation_hash: string; expires_at: Date }>(
        'SELECT presentation_hash, expires_at FROM external_action_approvals WHERE owner_id=$1 AND id=$2',
        [ownerId, created.approval_id],
      )
    ).rows[0]!;
    await client.query(
      `UPDATE tool_invocations SET state='completed', outcome_kind='success', result_version=1,
         accepted_result=$3::jsonb, accepted_attempt_id=$4, accepted_request_id='req-p', accepted_at=clock_timestamp()
       WHERE owner_id=$1 AND invocation_id=$2`,
      [
        ownerId,
        invId,
        JSON.stringify({
          status: 'ok',
          result: {
            kind: 'external_action_proposal',
            approval_kind: 'external_action',
            approval_id: created.approval_id,
            action_kind: 'email_send',
            presentation_hash: row.presentation_hash,
            expires_at: row.expires_at.toISOString(),
          },
        }),
        seeded.attemptId,
      ],
    );
  });
  return { seeded, invId };
}

async function seedStandingEmailTask(
  ownerId: string,
  conn: Awaited<ReturnType<typeof seedEmailConn>>,
) {
  const botId = randomUUID();
  const taskId = randomUUID();
  const runId = randomUUID();
  const { id: providerId } = await createProvider(
    db.pool,
    ownerId,
    `Stub-${randomUUID().slice(0, 6)}`,
  );
  await updateProvider(db.pool, ownerId, providerId, {
    base_url: 'https://inference.example.test/v1',
  });
  await addModel(db.pool, ownerId, providerId, 'stub-model');
  const destination = await withOwnerTransaction(db.pool, ownerId, async (client) => {
    const { version_id } = await resolveSelection(client, ownerId, {
      provider_id: providerId,
      model_id: 'stub-model',
    });
    return { provider_id: providerId, model_id: 'stub-model', version_id };
  });
  await withOwnerTransaction(db.pool, ownerId, async (client) => {
    await client.query(
      `INSERT INTO personal_bots(owner_id,id,revision,config) VALUES($1,$2,1,'{"name":"StandingBot","introduction":"","role":"","instructions":"","model_selection":null,"tool_ids":[],"workspace_ids":[]}'::jsonb)`,
      [ownerId, botId],
    );
    await client.query(
      `INSERT INTO account_memory_settings(owner_id,binding,binding_epoch) VALUES($1,$2,$3)`,
      [ownerId, destination, randomUUID()],
    );
    const grant = await readAccountInferenceGrant(client, ownerId);
    const modelRev = grant ? await readModelGrantRevision(client, ownerId, grant.binding) : null;
    if (!grant || !modelRev) throw new Error('expected account inference grant');
    const policy = {
      enabled: true,
      allowedActions: ['email_send'],
      emailWriteConnectionId: conn.connId,
      emailWriteGrantRevision: conn.writeRev,
    };
    const nextSlot = {
      fireAt: new Date(Date.now() + 3600_000).toISOString(),
      timezone: 'Asia/Shanghai',
      wallTime: '2026-12-25T09:00:00',
      fold: 'none',
    };
    await client.query(
      `INSERT INTO standing_tasks(owner_id,id,status,definition,authority,deliver_only_on_change,next_fire_at,next_slot)
       VALUES($1,$2,'active',$3::jsonb,$4::jsonb,false,$5,$6::jsonb)`,
      [
        ownerId,
        taskId,
        JSON.stringify({
          title: 'Watcher',
          botId,
          scope: '检查报价',
          output: '起草回复',
          sources: [{ kind: 'email', id: conn.folderId }],
          destination,
          cadence: { frequency: 'daily', time: '09:00' },
          timezone: 'Asia/Shanghai',
          fold: 'none',
          delivery: 'brief',
          actionProposalPolicy: policy,
        }),
        JSON.stringify({
          botId,
          botRevision: 1,
          botName: 'StandingBot',
          destination,
          destinationEpoch: grant.epoch,
          modelGrantRevision: modelRev,
          wechatBindingId: null,
          office: [],
          memory: [],
          email: [
            {
              kind: 'email',
              id: conn.folderId,
              connectionId: conn.connId,
              connectionGrantRevision: conn.connRev,
              folderGrantRevision: conn.folderRev,
              folderName: 'INBOX',
              displayName: '收件箱',
              emailAddress: conn.email,
            },
          ],
          actionProposalPolicy: policy,
        }),
        nextSlot.fireAt,
        JSON.stringify(nextSlot),
      ],
    );
    await client.query(
      `INSERT INTO standing_task_runs(owner_id,id,standing_task_id,revision,generation,trigger_kind,slot_end,created_at)
       VALUES($1,$2,$3,1,1,'trial',clock_timestamp()+interval '1 hour',clock_timestamp())`,
      [ownerId, runId, taskId],
    );
  });
  return { taskId, runId };
}

function makeStubEmailReader(
  messages: Array<{ uid: number; messageId: string; text: string }>,
  textOverride?: string,
): StandingEmailAccess {
  return makeEmailStandingStub({
    async readStandingSource(_ownerId, source) {
      const proof: StandingEmailProof = {
        kind: 'email',
        id: source.id,
        connectionId: source.connectionId,
        connectionGrantRevision: source.connectionGrantRevision,
        folderGrantRevision: source.folderGrantRevision,
        folderName: source.folderName,
        uidValidity: 1,
        readAt: new Date().toISOString(),
        messages: messages.map((m) => ({
          connectionId: source.connectionId,
          folderId: source.id,
          folderName: source.folderName,
          uidValidity: 1,
          uid: m.uid,
          emailAddressNormalized: 'me@example.com',
          messageId: m.messageId,
          inReplyTo: [],
          references: [],
          headerStatus: 'valid' as const,
        })),
      };
      return {
        material: {
          source: 'email:INBOX',
          text: textOverride ?? messages.map((m) => m.text).join('\n'),
        },
        proof,
        fetchedCount: messages.length,
        effectiveMaxMessages: 20,
        messages: proof.messages!,
        messageSegments: messages.map((m) => ({ uid: m.uid, text: m.text })),
      };
    },
  });
}

function makeStandingTransport(
  replyObj: Record<string, unknown>,
  onPrompt?: (prompt: string) => void,
): ModelTransportFactory {
  return async () => ({
    measure: measureSdkContext,
    model: async function* (req, _tools, _signal, authorize) {
      onPrompt?.(JSON.stringify(req.messages));
      if (authorize) await authorize(() => {});
      yield {
        type: 'complete' as const,
        reply: {
          message: { content: JSON.stringify(replyObj), tool_calls: [] },
          usage: { total_tokens: 10 },
        },
      };
    },
  });
}

function realEmailTargetConfig(
  source: ReturnType<typeof createHostSourceAuthority>,
): ExternalActionConfig {
  return {
    source,
    targets: {
      email_send: {
        authority: {
          lockLocal: (
            client: PoolClient,
            row: { owner_id: string; target_connection_id: string; target_grant_revision: string },
          ) =>
            assertEmailWriteGrant(
              client,
              row.owner_id,
              row.target_connection_id,
              row.target_grant_revision,
            ),
          verifyOnline: async () => {},
        },
        executor: {
          prepare: async () => null,
          executeOnce: () => ({
            outcome: Promise.resolve({ kind: 'unknown' as const }),
            ended: Promise.resolve({ proof: 'noop' }),
          }),
          verifyReceipt: () => false,
        },
      },
    },
  };
}

function docFixtureAuthority() {
  let writeCount = 0;
  let failUnknown = false;
  let onExecuteBarrier: (() => Promise<void>) | undefined;
  const source = {
    verifyCreation: async (
      _c: unknown,
      _o: string,
      input: Parameters<NonNullable<ExternalActionConfig['source']>['verifyCreation']>[2],
    ) => ({
      delegation_id: String((input.source_claim as { delegation: string }).delegation),
      source_evidence: {},
      correlation_basis: {
        namespace: 'feishu_doc_write',
        identity: `${(input.source_claim as { docId: string }).docId}:${(input.source_claim as { version: string }).version}`,
      },
    }),
    lockLocal: async () => true,
    verifyOnline: async () => {},
  };
  const config: ExternalActionConfig = {
    source,
    targets: {
      feishu_doc_write: {
        authority: { lockLocal: async () => true, verifyOnline: async () => {} },
        executor: {
          prepare: async () => null,
          executeOnce(row) {
            writeCount += 1;
            return {
              outcome: (async () => {
                if (onExecuteBarrier) await onExecuteBarrier();
                if (failUnknown) return { kind: 'unknown' as const };
                return {
                  kind: 'executed' as const,
                  receipt: {
                    permit_id: row.permit_id!,
                    target_connection_id: row.target_connection_id,
                    target_grant_revision: row.target_grant_revision,
                    action_kind: 'feishu_doc_write' as const,
                    presentation_hash: row.presentation_hash,
                    upstream_receipt_id: `receipt-${writeCount}`,
                    evidence: { source: 'stub' },
                  },
                };
              })(),
              ended: Promise.resolve({ proof: 'stub_drained' }),
            };
          },
          verifyReceipt: () => true,
        },
      },
    },
  };
  return {
    config,
    getWriteCount: () => writeCount,
    setFailUnknown: (v: boolean) => (failUnknown = v),
    setBarrier: (fn?: () => Promise<void>) => (onExecuteBarrier = fn),
  };
}

const docAction = (documentId: string, baseVersion: string, after: string): ExternalAction => ({
  kind: 'feishu_doc_write',
  document_id: documentId,
  position: 'append:root',
  base_version: baseVersion,
  before: 'old',
  after,
  visibility_effect: '仅协作者可见',
});

test('0096 standing_task_action_blocks enforces least-privilege roles, RLS, append-only, and nullable CHECKs', async () => {
  const sessionA = await seedAdmittedSession(db.pool);
  const sessionB = await seedAdmittedSession(db.pool);
  const runA = await seedStandingRun(sessionA.userId);
  const runB = await seedStandingRun(sessionB.userId);
  const suffix = randomUUID().replaceAll('-', '').slice(0, 12);
  const appRole = `tmp_app_${suffix}`;
  const workerRole = `tmp_wrk_${suffix}`;
  const admin = new Client({ connectionString: db.connectionString });
  await admin.connect();
  let appClient: Client | undefined;
  let workerClient: Client | undefined;
  const errors: unknown[] = [];
  try {
    // Ensure cluster roles & least-privilege grants exist when this test runs standalone (`api-tests` CI).
    await admin.query(
      await readFile(new URL('../../../../infra/db/init-roles.sql', import.meta.url), 'utf8'),
    );
    await admin.query(`CREATE ROLE ${appRole} LOGIN PASSWORD 'pw' IN ROLE along_app`);
    await admin.query(`CREATE ROLE ${workerRole} LOGIN PASSWORD 'pw' IN ROLE along_worker`);
    const urlFor = (role: string) => {
      const u = new URL(db.connectionString);
      u.username = role;
      u.password = 'pw';
      return u.toString();
    };
    appClient = new Client({ connectionString: urlFor(appRole) });
    workerClient = new Client({ connectionString: urlFor(workerRole) });
    await appClient.connect();
    await workerClient.connect();

    const first = await seedExternalActionSource(db.pool, {
      ownerId: sessionA.userId,
      delegation: randomUUID(),
      matter: randomUUID(),
    });
    const approval = await withOwnerTransaction(db.pool, sessionA.userId, (c) =>
      createExternalAction(c, fixtureAuthority().config, sessionA.userId, first.input),
    );
    const corrKey = (
      await withOwnerTransaction(db.pool, sessionA.userId, (c) =>
        c.query<{ action_correlation_key: string }>(
          'SELECT action_correlation_key FROM external_action_approvals WHERE owner_id=$1 AND id=$2',
          [sessionA.userId, approval.approval_id],
        ),
      )
    ).rows[0]!.action_correlation_key;

    await expect(
      workerClient.query(
        `INSERT INTO standing_task_action_blocks(owner_id,run_id,source_action_ordinal,action_kind,action_correlation_key,blocked_by_approval_id,reason) VALUES($1,$2,0,'email_send',NULL,NULL,'missing_correlation_identity')`,
        [sessionA.userId, runA.runId],
      ),
    ).rejects.toThrow(/row-level security/);

    await workerClient.query('BEGIN');
    await workerClient.query("SELECT set_config('app.current_owner_id', $1, true)", [
      sessionA.userId,
    ]);
    await workerClient.query(
      `INSERT INTO standing_task_action_blocks(owner_id,run_id,source_action_ordinal,action_kind,action_correlation_key,blocked_by_approval_id,reason) VALUES($1,$2,0,'email_send',NULL,NULL,'missing_correlation_identity')`,
      [sessionA.userId, runA.runId],
    );
    await workerClient.query(
      `INSERT INTO standing_task_action_blocks(owner_id,run_id,source_action_ordinal,action_kind,action_correlation_key,blocked_by_approval_id,reason) VALUES($1,$2,1,'email_send',$3,$4,'duplicate_in_batch')`,
      [sessionA.userId, runA.runId, corrKey, approval.approval_id],
    );
    for (const bad of [
      [
        `INSERT INTO standing_task_action_blocks(owner_id,run_id,source_action_ordinal,action_kind,action_correlation_key,blocked_by_approval_id,reason) VALUES($1,$2,2,'email_send',$3,NULL,'missing_correlation_identity')`,
        [sessionA.userId, runA.runId, corrKey],
      ],
      [
        `INSERT INTO standing_task_action_blocks(owner_id,run_id,source_action_ordinal,action_kind,action_correlation_key,blocked_by_approval_id,reason) VALUES($1,$2,3,'email_send',NULL,NULL,'duplicate_in_batch')`,
        [sessionA.userId, runA.runId],
      ],
      [
        `UPDATE standing_task_action_blocks SET reason='ambiguous_correlation_identity' WHERE owner_id=$1 AND run_id=$2 AND source_action_ordinal=0`,
        [sessionA.userId, runA.runId],
      ],
      [
        `DELETE FROM standing_task_action_blocks WHERE owner_id=$1 AND run_id=$2 AND source_action_ordinal=0`,
        [sessionA.userId, runA.runId],
      ],
    ] as const) {
      await workerClient.query('SAVEPOINT sp');
      await expect(workerClient.query(bad[0], [...bad[1]])).rejects.toThrow();
      await workerClient.query('ROLLBACK TO SAVEPOINT sp');
    }
    await workerClient.query('COMMIT');

    await appClient.query('BEGIN');
    await appClient.query("SELECT set_config('app.current_owner_id', $1, true)", [sessionA.userId]);
    expect(
      (
        await appClient.query(
          'SELECT source_action_ordinal FROM standing_task_action_blocks ORDER BY 1',
        )
      ).rows,
    ).toEqual([{ source_action_ordinal: 0 }, { source_action_ordinal: 1 }]);
    await appClient.query("SELECT set_config('app.current_owner_id', $1, true)", [sessionB.userId]);
    expect(
      (await appClient.query('SELECT source_action_ordinal FROM standing_task_action_blocks')).rows,
    ).toEqual([]);
    await appClient.query('ROLLBACK');
    await expect(
      appClient.query(
        `INSERT INTO standing_task_action_blocks(owner_id,run_id,source_action_ordinal,action_kind,action_correlation_key,blocked_by_approval_id,reason) VALUES($1,$2,0,'email_send',NULL,NULL,'missing_correlation_identity')`,
        [sessionB.userId, runB.runId],
      ),
    ).rejects.toThrow();
  } catch (err) {
    errors.push(err);
  } finally {
    for (const c of [appClient, workerClient]) if (c) await c.end().catch((e) => errors.push(e));
    for (const role of [appRole, workerRole])
      await admin.query(`DROP ROLE IF EXISTS ${role}`).catch((e) => errors.push(e));
    await admin.end().catch((e) => errors.push(e));
  }
  if (errors.length === 1) throw errors[0];
  if (errors.length > 1) throw new AggregateError(errors, 'role cleanup failed');
});

test('P0-01: real Runtime entrypoints acquire lockOwner before Bot/email locks (4-way barrier, zero deadlocks)', async () => {
  const session = await seedAdmittedSession(db.pool);
  const seeded = await seedConversationRun(session.userId, {
    botTools: ['email_search_read', 'propose_email_send'],
    withAttempt: true,
    frozenContext: {
      authorization_revision: 'delegation/1',
      execution_profile: 'compact-memory/skills/1',
    },
  });
  const conn = await seedEmailConn(session.userId, {
    label: 'LockMail',
    email: 'lock@example.com',
    seal: true,
  });
  const obsInvId = await insertEmailObs(session.userId, seeded, [
    {
      connection_id: conn.connId,
      connection_grant_revision: conn.connRev,
      folder_id: conn.folderId,
      folder_grant_revision: conn.folderRev,
      folder_name: 'INBOX',
      uid_validity: 7,
    },
  ]);
  const ctx = {
    ownerId: session.userId,
    conversationId: seeded.convId,
    runId: seeded.runId,
    attemptId: seeded.attemptId,
    requestId: randomUUID(),
    execution: 'harness' as const,
    userMessageId: seeded.msgId,
    inputText: '查邮件',
    confirmedTimezone: 'UTC',
    anchorReceivedAtUtc: '2026-12-24T00:00:00Z',
    receivedAtUtc: '2026-12-24T00:00:00Z',
    foldChoice: 'none' as const,
    timeContext: loadTimeContext('fixture-v1'),
    maxIterations: 10,
    maxTokens: 4096,
    allowlist: ['email_search_read', 'propose_email_send'],
    authorizationRevision: 'delegation/1' as const,
    executionProfile: 'compact-memory/skills/1' as const,
    personalBot: { id: seeded.botId, revision: 1, role: '', instructions: '' },
  };
  const spy = spyPositiveEmailProvider({ INBOX: 7 });
  const holder = new Client({ connectionString: db.connectionString });
  await holder.connect();
  try {
    await holder.query('BEGIN');
    const holderPid = Number(
      (await holder.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid,
    );
    await holder.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [session.userId]);
    let transferred = false;
    const pGuard = guardHarnessStart(db.pool, ctx, null, new AbortController().signal, () => {
      transferred = true;
      return undefined;
    });
    const pOut = withOwnerTransaction(db.pool, session.userId, (c) =>
      authorizePrivateOutput(c, ctx),
    );
    const pSrc = withOwnerTransaction(db.pool, session.userId, (c) =>
      assertContextSourcesAuthorized(c, ctx, [obsInvId]),
    );
    const pSub = writeAuthorizedBatch(
      db.pool,
      session.userId,
      async () => true,
      [
        {
          protocol_version: 'v2',
          seq: 1,
          type: 'message.delta',
          payload: { conversation_id: seeded.convId, run_id: seeded.runId, delta: 'hi' },
          request_id: 'req-lock-sub',
        },
      ],
      session.sessionId,
    );
    let waiterPids: number[] = [];
    let heldLocks = 0;
    for (let i = 0; i < 80; i++) {
      // Scope strictly to backends blocked by this test's `holder` advisory lock and to
      // `current_schema()` so parallel CI suites sharing the DB cannot pollute `pg_locks`.
      waiterPids = (
        await db.pool.query<{ pid: number }>(
          `SELECT DISTINCT pid::int AS pid FROM pg_locks
           WHERE locktype = 'advisory'
             AND NOT granted
             AND $1 = ANY(pg_blocking_pids(pid))`,
          [holderPid],
        )
      ).rows.map((r) => r.pid);
      if (waiterPids.length >= 4) {
        heldLocks = Number(
          (
            await db.pool.query<{ n: string }>(
              `SELECT count(*)::text AS n FROM pg_locks l
               JOIN pg_class c ON c.oid = l.relation
               JOIN pg_namespace n ON n.oid = c.relnamespace
               WHERE n.nspname = current_schema()
                 AND l.pid = ANY($1::int[])
                 AND c.relname IN ('personal_bots','email_connections','email_connection_folders')
                 AND l.mode IN ('RowShareLock','RowExclusiveLock','ForUpdate','ShareLock','ExclusiveLock')`,
              [waiterPids],
            )
          ).rows[0]?.n ?? 0,
        );
        break;
      }
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(waiterPids.length).toBeGreaterThanOrEqual(4);
    expect(heldLocks).toBe(0);
    await holder.query('COMMIT');
    await Promise.all([pGuard, pOut, pSrc, pSub]);
    expect(transferred).toBe(true);
  } finally {
    spy.mockRestore();
    await holder.query('ROLLBACK').catch(() => {});
    await holder.end().catch(() => {});
  }
  for (let i = 0; i < 2; i++) {
    await Promise.all([
      guardHarnessStart(db.pool, ctx, null, new AbortController().signal, () => undefined),
      withOwnerTransaction(db.pool, session.userId, async (c) => {
        await lockOwner(c, session.userId);
        await c.query(`UPDATE personal_bots SET revision=revision WHERE owner_id=$1 AND id=$2`, [
          session.userId,
          seeded.botId,
        ]);
      }),
      withOwnerTransaction(db.pool, session.userId, async (c) => {
        await lockOwner(c, session.userId);
        await c.query(`UPDATE email_connections SET label=label WHERE owner_id=$1 AND id=$2`, [
          session.userId,
          conn.connId,
        ]);
      }),
      withOwnerTransaction(db.pool, session.userId, (c) =>
        assertContextSourcesAuthorized(c, ctx, [obsInvId]),
      ),
    ]);
  }
});

test('P0-02, P0-03 & P2-01: email_search_read enforces frozen scope, json-base64/1 unwrapping, and replay revocation', async () => {
  const session = await seedAdmittedSession(db.pool);
  const c1 = await seedEmailConn(session.userId, {
    label: 'C1',
    email: 'a@example.com',
    host: 'imap1.example.com',
  });
  await seedEmailConn(session.userId, {
    label: 'C2',
    email: 'b@example.com',
    host: 'imap2.example.com',
  });
  const seeded = await seedConversationRun(session.userId, {
    botTools: ['email_search_read'],
    withAttempt: true,
  });
  const frozenScope = [
    {
      connectionId: c1.connId,
      connectionGrantRevision: c1.connRev,
      folderId: c1.folderId,
      folderGrantRevision: c1.folderRev,
      folderName: 'INBOX',
      lookbackDays: 7,
      maxMessages: 20,
    },
  ];
  let calls = 0;
  const ctx = {
    ownerId: session.userId,
    conversationId: seeded.convId,
    runId: seeded.runId,
    attemptId: seeded.attemptId,
    requestId: randomUUID(),
    allowlist: ['email_search_read'],
    authorizationRevision: 'delegation/1' as const,
    confirmedTimezone: 'UTC',
    anchorReceivedAtUtc: '2026-12-24T00:00:00Z',
    receivedAtUtc: '2026-12-24T00:00:00Z',
    foldChoice: 'none' as const,
    timeContext: loadTimeContext('fixture-v1'),
    emailReadScope: frozenScope,
    frozenMaxLookbackDays: 7,
    frozenMaxMessages: 20,
    emailStanding: makeEmailStandingStub({
      freezeActiveReadScope: async () => frozenScope,
      async searchRead(input) {
        calls += 1;
        expect(input.frozenScope).toEqual(frozenScope);
        return {
          lookbackDays: 7,
          maxMessages: 10,
          returnedCount: 1,
          truncatedByLimit: false,
          messages: [
            {
              connectionId: c1.connId,
              folderId: c1.folderId,
              folderName: 'INBOX',
              uidValidity: 7,
              uid: 1,
              emailAddressNormalized: 'a@example.com',
              messageId: 'm1@example.com',
              inReplyTo: [],
              references: [],
              headerStatus: 'valid',
              from: 'bob@example.com',
              subject: 'Quote',
              date: '2026-12-24T00:00:00Z',
              unread: true,
              starred: false,
              textExcerpt: 'secret body',
              truncated: false,
            },
          ],
          folders: [
            {
              connectionId: c1.connId,
              connectionGrantRevision: c1.connRev,
              folderId: c1.folderId,
              folderGrantRevision: c1.folderRev,
              folderName: 'INBOX',
              displayName: '收件箱',
              emailAddressNormalized: 'a@example.com',
              uidValidity: 7,
              totalMatched: 1,
              returnedCount: 1,
              truncatedByLimit: false,
            },
          ],
        };
      },
    }),
  };
  const { invocationId } = await reserveInvocation(db.pool, ctx, {
    callKey: 'harness/1',
    toolId: 'email_search_read',
    executionKind: 'read_only',
    args: { lookback_days: 7, max_messages: 10 },
  });
  expect(
    (
      await invokeEmailSearchRead(db.pool, ctx, {
        invocationId,
        toolId: 'email_search_read',
        args: { lookback_days: 7, max_messages: 10 },
      })
    ).status,
  ).toBe('ok');
  expect(calls).toBe(1);
  const encInvId = await insertEmailObs(
    session.userId,
    seeded,
    [
      {
        connection_id: c1.connId,
        connection_grant_revision: c1.connRev,
        folder_id: c1.folderId,
        folder_grant_revision: c1.folderRev,
        folder_name: 'INBOX',
        uid_validity: 7,
      },
    ],
    {
      callKey: 'harness/enc',
      base64: true,
      messages: [
        {
          connection_id: c1.connId,
          folder_id: c1.folderId,
          folder_name: 'INBOX',
          uid_validity: 7,
          uid: 1,
          email_address_normalized: 'a@example.com',
          message_id: 'enc-1@example.com',
          in_reply_to: [],
          references: [],
          header_status: 'valid',
          from: 'bob@example.com',
          subject: 'Enc',
          date: '2026-12-24T00:00:00Z',
          unread: true,
          starred: false,
          text_excerpt: 'x\u0000y',
          truncated: false,
        },
      ],
    },
  );
  await withOwnerTransaction(db.pool, session.userId, async (c) => {
    await assertContextSourcesAuthorized(c, ctx, [invocationId]);
    await assertContextSourcesAuthorized(c, ctx, [encInvId]);
  });
  await withOwnerTransaction(db.pool, session.userId, (c) =>
    c.query(
      `UPDATE email_connection_folders SET status='revoked', revoked_at=clock_timestamp(), grant_revision=gen_random_uuid() WHERE owner_id=$1 AND id=$2`,
      [session.userId, c1.folderId],
    ),
  );
  await expect(
    withOwnerTransaction(db.pool, session.userId, (c) =>
      assertContextSourcesAuthorized(c, ctx, [invocationId]),
    ),
  ).rejects.toMatchObject({ errorCode: 'FORBIDDEN' });
  expect(
    (
      await invokeEmailSearchRead(db.pool, ctx, {
        invocationId,
        toolId: 'email_search_read',
        args: { lookback_days: 7, max_messages: 10 },
      })
    ).status,
  ).toBe('denied');
});

test('P0-04: real 5-entry positive delivery -> revoke masking (incl. replay after natural pending delete, WeChat exclusion, multi-rev, and delivered memory)', async () => {
  const session = await seedAdmittedSession(db.pool);
  const conn = await seedEmailConn(session.userId, { seal: true });
  const seeded = await seedConversationRun(session.userId, {
    botTools: ['email_search_read', 'propose_email_send'],
    status: 'done',
    withAttempt: true,
  });
  const propApprovalId = randomUUID();
  await insertEmailObs(
    session.userId,
    seeded,
    [
      {
        connection_id: conn.connId,
        connection_grant_revision: conn.connRev,
        folder_id: conn.folderId,
        folder_grant_revision: conn.folderRev,
        folder_name: 'INBOX',
        uid_validity: 7,
      },
    ],
    { callKey: 'harness/1' },
  );
  await withOwnerTransaction(db.pool, session.userId, async (c) => {
    await c.query(
      `INSERT INTO tool_invocations(invocation_id,owner_id,conversation_id,run_id,call_key,first_attempt_id,first_request_id,tool_id,execution_kind,args_hash,args_bytes,state,outcome_kind,result_version,accepted_result,accepted_attempt_id,accepted_request_id,accepted_at,frozen_context)
       VALUES($1,$2,$3,$4,'harness/prop',$5,'req-prop','propose_email_send','local',$6,2,'completed','success',1,$7::jsonb,$5,'req-prop',clock_timestamp(),'{}'::jsonb)`,
      [
        randomUUID(),
        session.userId,
        seeded.convId,
        seeded.runId,
        seeded.attemptId,
        'f'.repeat(64),
        JSON.stringify({
          status: 'ok',
          result: {
            kind: 'external_action_proposal',
            approval_kind: 'external_action',
            approval_id: propApprovalId,
            action_kind: 'email_send',
            presentation_hash: 'a'.repeat(64),
            expires_at: '2026-12-25T00:00:00.000Z',
          },
        }),
      ],
    );
    await c.query(
      `INSERT INTO messages(owner_id,conversation_id,id,role,content,source_run_id) VALUES($1,$2,$3,'assistant','秘密邮件正文结论',$4)`,
      [session.userId, seeded.convId, randomUUID(), seeded.runId],
    );
    await c.query(
      `INSERT INTO feishu_pending_disclosures(run_id,event_seq,is_terminal,source_kind) VALUES($1,1,false,'email_read')`,
      [seeded.runId],
    );
    await c.query(
      `INSERT INTO run_checkpoints(id,owner_id,attempt_id,seq,kind,event_seq,stream_protocol_version,payload) VALUES
        ($1,$2,$3,1,'thread.started',1,'v2',$4::jsonb),($5,$2,$3,2,'message.delta',2,'v2',$6::jsonb),($7,$2,$3,3,'card.proposed',3,'v2',$8::jsonb)`,
      [
        randomUUID(),
        session.userId,
        seeded.attemptId,
        JSON.stringify({
          protocol_version: 'v2',
          seq: 1,
          type: 'thread.started',
          payload: {
            conversation_id: seeded.convId,
            run_id: seeded.runId,
            stream_protocol_version: 'v2',
            authorization_revision: 'delegation/1',
            execution_lifecycle: 'server-owned',
            ruleset_id: 'FIXTURE_V1',
            tzdb_version: 'fixture-v1',
          },
          request_id: 'req-e1',
        }),
        randomUUID(),
        JSON.stringify({
          protocol_version: 'v2',
          seq: 2,
          type: 'message.delta',
          payload: { conversation_id: seeded.convId, run_id: seeded.runId, delta: '秘密邮件增量' },
          request_id: 'req-e2',
        }),
        randomUUID(),
        JSON.stringify({
          protocol_version: 'v2',
          seq: 3,
          type: 'card.proposed',
          payload: {
            conversation_id: seeded.convId,
            run_id: seeded.runId,
            card_id: `external-action-proposal:${seeded.runId}`,
            schema_version: 'external_action_proposal/v1',
            approval_kind: 'external_action',
            approval_id: seeded.runId,
            action_kind: 'email_send',
            presentation_hash: 'a'.repeat(64),
            expires_at: '2026-12-25T00:00:00.000Z',
          },
          request_id: 'req-e3',
        }),
      ],
    );
  });

  const event: ThreadEvent = {
    protocol_version: 'v2',
    seq: 1,
    type: 'message.delta',
    payload: { conversation_id: seeded.convId, run_id: seeded.runId, delta: '秘密' },
    request_id: randomUUID(),
  };
  const spy = spyPositiveEmailProvider({ INBOX: 7 });
  try {
    expect(await verifyEmailReadDisclosure(db.pool, session.userId, seeded.runId)).toBe(true);
    expect(
      await withOwnerTransaction(db.pool, session.userId, (c) =>
        evaluateLockedPrivateDisclosure(
          c,
          session.userId,
          session.sessionId,
          seeded.runId,
          undefined,
          false,
          undefined,
          true,
          true,
        ),
      ),
    ).toBe('allowed');
    expect(
      await withOwnerTransaction(db.pool, session.userId, (c) =>
        prepareRunWechatResult(
          c,
          { ownerId: session.userId, conversationId: seeded.convId, runId: seeded.runId },
          'TestBot',
        ),
      ),
    ).toBeNull();
    let delivered = 0;
    await writeAuthorizedBatch(
      db.pool,
      session.userId,
      async (b) => ((delivered += b.length), true),
      [event],
      session.sessionId,
    );
    expect(delivered).toBe(1);
    expect(
      Number(
        (
          await withOwnerTransaction(db.pool, session.userId, (c) =>
            c.query<{ n: string }>(
              `SELECT count(*)::text AS n FROM feishu_pending_disclosures WHERE run_id=$1`,
              [seeded.runId],
            ),
          )
        ).rows[0]?.n,
      ),
    ).toBe(0);
    expect(
      (
        await getConversationMessages({ pool: db.pool }, session.userId, seeded.convId, {
          limit: '20',
        })
      ).items.find((m) => m.role === 'assistant')?.content,
    ).toBe('秘密邮件正文结论');
    expect(
      (
        await getConversationDetail(
          { pool: db.pool, timeContext: loadTimeContext('fixture-v1') },
          session.userId,
          seeded.convId,
          { limit: '20', run_id: seeded.runId },
          false,
          session.sessionId,
        )
      ).events.map((e) => e.type),
    ).toEqual(['thread.started', 'message.delta', 'card.proposed']);
    expect(
      (
        await getConversationRuns(
          { pool: db.pool },
          session.userId,
          seeded.convId,
          { format: 'tools-v1', limit: '20' },
          session.sessionId,
        )
      ).items
        .find((i) => i.run_id === seeded.runId)
        ?.tool_usage?.some(
          (u) => u.kind === 'external_action_proposal' && u.approval_id === propApprovalId,
        ),
    ).toBe(true);

    await withOwnerTransaction(db.pool, session.userId, (c) =>
      c.query(
        `UPDATE email_connection_folders SET status='revoked', revoked_at=clock_timestamp(), grant_revision=gen_random_uuid() WHERE owner_id=$1 AND id=$2`,
        [session.userId, conn.folderId],
      ),
    );
    expect(
      await withOwnerTransaction(db.pool, session.userId, (c) =>
        evaluateLockedPrivateDisclosure(
          c,
          session.userId,
          session.sessionId,
          seeded.runId,
          undefined,
          false,
          undefined,
          true,
          true,
        ),
      ),
    ).toBe('withhold');
    delivered = 0;
    await writeAuthorizedBatch(
      db.pool,
      session.userId,
      async (b) => ((delivered += b.length), true),
      [event],
      session.sessionId,
    );
    expect(delivered).toBe(0);
    expect(
      (
        await getConversationMessages({ pool: db.pool }, session.userId, seeded.convId, {
          limit: '20',
        })
      ).items.find((m) => m.role === 'assistant')?.content,
    ).toBe('相关外部来源授权已变更或撤销，此消息正文已隐藏。');
    const revDetail = await getConversationDetail(
      { pool: db.pool, timeContext: loadTimeContext('fixture-v1') },
      session.userId,
      seeded.convId,
      { limit: '20', run_id: seeded.runId },
      false,
      session.sessionId,
    );
    expect(revDetail.events.map((e) => e.type)).toEqual(['thread.started']);
    expect(revDetail.next_after_seq).toBe(3);
    expect(
      (
        (
          await getConversationRuns(
            { pool: db.pool },
            session.userId,
            seeded.convId,
            { format: 'tools-v1', limit: '20' },
            session.sessionId,
          )
        ).items.find((i) => i.run_id === seeded.runId)?.tool_usage ?? []
      ).some((u) => u.kind === 'external_action_proposal'),
    ).toBe(false);
  } finally {
    spy.mockRestore();
  }

  // Already-delivered pure account_memory answer remains visible.
  const mem = await seedConversationRun(session.userId, {
    botTools: [],
    status: 'done',
    withAttempt: true,
  });
  await withOwnerTransaction(db.pool, session.userId, async (c) => {
    await c.query(
      `INSERT INTO messages(owner_id,conversation_id,id,role,content,source_run_id) VALUES($1,$2,$3,'assistant','已交付的记忆回答',$4)`,
      [session.userId, mem.convId, randomUUID(), mem.runId],
    );
    await c.query(
      `INSERT INTO run_checkpoints(id,owner_id,attempt_id,seq,kind,event_seq,stream_protocol_version,payload) VALUES($1,$2,$3,1,'message.delta',1,'v2',$4::jsonb)`,
      [
        randomUUID(),
        session.userId,
        mem.attemptId,
        JSON.stringify({
          protocol_version: 'v2',
          seq: 1,
          type: 'message.delta',
          payload: { conversation_id: mem.convId, run_id: mem.runId, delta: '已交付的记忆增量' },
          request_id: 'req-m1',
        }),
      ],
    );
  });
  expect(
    (
      await getConversationMessages({ pool: db.pool }, session.userId, mem.convId, { limit: '20' })
    ).items.find((m) => m.role === 'assistant')?.content,
  ).toBe('已交付的记忆回答');
  expect(
    (
      await getConversationDetail(
        { pool: db.pool, timeContext: loadTimeContext('fixture-v1') },
        session.userId,
        mem.convId,
        { limit: '20', run_id: mem.runId },
        false,
        session.sessionId,
      )
    ).events.map((e) => e.type),
  ).toEqual(['message.delta']);

  // Two distinct grant revisions of the SAME folder are both preserved.
  const oldRev = randomUUID();
  await insertEmailObs(
    session.userId,
    seeded,
    [
      {
        connection_id: conn.connId,
        connection_grant_revision: conn.connRev,
        folder_id: conn.folderId,
        folder_grant_revision: oldRev,
        folder_name: 'INBOX',
        uid_validity: 7,
      },
    ],
    { callKey: 'harness/2' },
  );
  await withOwnerTransaction(db.pool, session.userId, async (c) => {
    const state = await readRunEmailDisclosureRefs(c, session.userId, seeded.runId);
    expect(state.corrupt).toBe(false);
    expect(state.refs.map((r) => r.folderGrantRevision).sort()).toEqual(
      [conn.folderRev, oldRev].sort(),
    );
  });
});

test('P0-05: host-authoritative correlation ignores invocation_id & model matter_key, blocks omitted reply_mode', async () => {
  const session = await seedAdmittedSession(db.pool);
  const seeded = await seedConversationRun(session.userId, {
    userText: '帮我发邮件给 Bob',
    botTools: ['propose_email_send'],
  });
  const replyRun = await seedConversationRun(session.userId, {
    userText: '帮我回复这封邮件',
    botTools: ['propose_email_send'],
  });
  const s1 = await seedStandingRun(session.userId);
  const s2 = await seedStandingRun(session.userId);
  const authority = createHostSourceAuthority(db.pool, {});
  const action: ExternalAction = {
    kind: 'email_send',
    sender: 'me@example.com',
    envelope_recipients: ['bob@example.com'],
    to: ['bob@example.com'],
    cc: [],
    bcc: [],
    subject: 'Update',
    body: 'Hello',
  };
  await withOwnerTransaction(db.pool, session.userId, async (c) => {
    const i1 = randomUUID();
    const i2 = randomUUID();
    const a = await authority.verifyCreation(c, session.userId, {
      source: { kind: 'conversation', invocation_id: i1 },
      target_connection_id: randomUUID(),
      target_grant_revision: randomUUID(),
      action,
      expires_at: new Date(Date.now() + 3600_000),
      source_claim: {
        kind: 'conversation',
        conversation_id: seeded.convId,
        run_id: seeded.runId,
        invocation_id: i1,
      },
    });
    const b = await authority.verifyCreation(c, session.userId, {
      source: { kind: 'conversation', invocation_id: i2 },
      target_connection_id: randomUUID(),
      target_grant_revision: randomUUID(),
      action,
      expires_at: new Date(Date.now() + 3600_000),
      source_claim: {
        kind: 'conversation',
        conversation_id: seeded.convId,
        run_id: seeded.runId,
        invocation_id: i2,
      },
    });
    expect(b.correlation_basis).toEqual(a.correlation_basis);

    const sa = await authority.verifyCreation(c, session.userId, {
      source: { kind: 'standing', run_id: s1.runId, ordinal: 0 },
      target_connection_id: randomUUID(),
      target_grant_revision: randomUUID(),
      action,
      expires_at: new Date(Date.now() + 3600_000),
      source_claim: {
        kind: 'standing',
        standing_task_id: s1.taskId,
        standing_task_revision: 1,
        standing_run_id: s1.runId,
        matter_key: 'monday',
        source_kind: 'office',
        source_id: 'doc-123',
      },
    });
    const sb = await authority.verifyCreation(c, session.userId, {
      source: { kind: 'standing', run_id: s2.runId, ordinal: 0 },
      target_connection_id: randomUUID(),
      target_grant_revision: randomUUID(),
      action,
      expires_at: new Date(Date.now() + 3600_000),
      source_claim: {
        kind: 'standing',
        standing_task_id: s1.taskId,
        standing_task_revision: 1,
        standing_run_id: s2.runId,
        matter_key: 'tuesday-renamed',
        source_kind: 'office',
        source_id: 'doc-123',
      },
    });
    expect(sb.correlation_basis).toEqual(sa.correlation_basis);

    const ri = randomUUID();
    await expect(
      authority.verifyCreation(c, session.userId, {
        source: { kind: 'conversation', invocation_id: ri },
        target_connection_id: randomUUID(),
        target_grant_revision: randomUUID(),
        action: { ...action, subject: 'Re: Hi' },
        expires_at: new Date(Date.now() + 3600_000),
        source_claim: {
          kind: 'conversation',
          conversation_id: replyRun.convId,
          run_id: replyRun.runId,
          invocation_id: ri,
        },
      }),
    ).rejects.toMatchObject({ errorCode: 'VALIDATION_ERROR' });
  });
});

test('P1-02: validateGoalResult enforces ledger proposal refs, partial semantics, and verb+object not_done checks', async () => {
  const session = await seedAdmittedSession(db.pool);
  const auth = fixtureAuthority();
  const baseCtx = {
    ownerId: session.userId,
    requestId: randomUUID(),
    allowlist: ['propose_email_send'],
    authorizationRevision: 'delegation/1' as const,
    confirmedTimezone: 'UTC',
    anchorReceivedAtUtc: '2026-12-24T00:00:00Z',
    receivedAtUtc: '2026-12-24T00:00:00Z',
    foldChoice: 'none' as const,
    timeContext: loadTimeContext('fixture-v1'),
  };
  const mixed = await seedProposalInv(session.userId, '先起草邮件，然后发邮件给 Bob', auth.config);
  const ctx = {
    ...baseCtx,
    conversationId: mixed.seeded.convId,
    runId: mixed.seeded.runId,
    attemptId: mixed.seeded.attemptId,
  };

  // Omit receipt, claim completed, or supply unrelated not_done -> all rejected.
  await expect(
    withOwnerTransaction(db.pool, session.userId, (c) =>
      validateGoalResult(c, ctx, {
        status: 'completed',
        outcomes: [{ description: '完成', status: 'achieved', receipt_refs: [] }],
        clarification: null,
        answer: 'ok',
      }),
    ),
  ).rejects.toMatchObject({ errorCode: 'STATE_CONFLICT' });
  await expect(
    withOwnerTransaction(db.pool, session.userId, (c) =>
      validateGoalResult(c, ctx, {
        status: 'completed',
        outcomes: [{ description: '拟案', status: 'achieved', receipt_refs: [mixed.invId] }],
        clarification: null,
        answer: 'ok',
      }),
    ),
  ).rejects.toMatchObject({ errorCode: 'STATE_CONFLICT' });
  await expect(
    withOwnerTransaction(db.pool, session.userId, (c) =>
      validateGoalResult(c, ctx, {
        status: 'partial',
        outcomes: [
          { description: '创建提案', status: 'achieved', receipt_refs: [mixed.invId] },
          { description: '未整理邮件附件', status: 'not_done', receipt_refs: [] },
        ],
        clarification: null,
        answer: 'ok',
      }),
    ),
  ).rejects.toMatchObject({ errorCode: 'STATE_CONFLICT' });
  await expect(
    withOwnerTransaction(db.pool, session.userId, (c) =>
      validateGoalResult(c, ctx, {
        status: 'partial',
        outcomes: [
          { description: '创建提案', status: 'achieved', receipt_refs: [mixed.invId] },
          { description: '未发送短信', status: 'not_done', receipt_refs: [] },
        ],
        clarification: null,
        answer: 'ok',
      }),
    ),
  ).rejects.toMatchObject({ errorCode: 'STATE_CONFLICT' });
  expect(
    (
      await withOwnerTransaction(db.pool, session.userId, (c) =>
        validateGoalResult(c, ctx, {
          status: 'partial',
          outcomes: [
            { description: '创建邮件提案', status: 'achieved', receipt_refs: [mixed.invId] },
            { description: '实际发送邮件', status: 'not_done', receipt_refs: [] },
          ],
          clarification: null,
          answer: 'ok',
        }),
      )
    ).status,
  ).toBe('partial');

  const sendDraft = await seedProposalInv(
    session.userId,
    '先起草邮件，然后发送草稿给小王',
    auth.config,
    'wang@example.com',
  );
  await expect(
    withOwnerTransaction(db.pool, session.userId, (c) =>
      validateGoalResult(
        c,
        {
          ...baseCtx,
          conversationId: sendDraft.seeded.convId,
          runId: sendDraft.seeded.runId,
          attemptId: sendDraft.seeded.attemptId,
        },
        {
          status: 'completed',
          outcomes: [
            { description: '创建提案', status: 'achieved', receipt_refs: [sendDraft.invId] },
          ],
          clarification: null,
          answer: 'ok',
        },
      ),
    ),
  ).rejects.toMatchObject({ errorCode: 'STATE_CONFLICT' });

  const reminder = await seedProposalInv(session.userId, '起草邮件，然后帮我创建提醒', auth.config);
  expect(
    (
      await withOwnerTransaction(db.pool, session.userId, (c) =>
        validateGoalResult(
          c,
          {
            ...baseCtx,
            conversationId: reminder.seeded.convId,
            runId: reminder.seeded.runId,
            attemptId: reminder.seeded.attemptId,
          },
          {
            status: 'completed',
            outcomes: [
              { description: '起草邮件提案', status: 'achieved', receipt_refs: [reminder.invId] },
            ],
            clarification: null,
            answer: 'ok',
          },
        ),
      )
    ).status,
  ).toBe('completed');
});

test('P2-02: document dual-baseline barrier blocks loser permanently even after resolve_not_effective', async () => {
  const session = await seedAdmittedSession(db.pool);
  const viewer = { ownerId: session.userId, sessionId: session.sessionId };
  const docAuth = docFixtureAuthority();
  const deps = { pool: db.pool, config: docAuth.config };
  const identity = await createExecutorIdentity();
  const conn = randomUUID();
  const rev = randomUUID();

  // Case A: Monday unknown rev 10 blocks Tuesday rev 11.
  const docA = `doc-${randomUUID()}`;
  const r1 = await seedStandingRun(session.userId);
  const r2 = await seedStandingRun(session.userId);
  const p1 = await withOwnerTransaction(db.pool, session.userId, (c) =>
    createExternalAction(c, docAuth.config, session.userId, {
      source: { kind: 'standing', run_id: r1.runId, ordinal: 0 },
      target_connection_id: conn,
      target_grant_revision: rev,
      action: docAction(docA, '10', 'mon'),
      expires_at: new Date(Date.now() + 3600_000),
      source_claim: { delegation: randomUUID(), docId: docA, version: '10' },
    }),
  );
  const d1 = await readExternalAction(deps, viewer, p1.approval_id);
  await decideExternalAction(deps, viewer, p1.approval_id, {
    action: 'confirm',
    body: {
      idempotency_key: randomUUID(),
      presentation_hash: d1.presentation_hash!,
      seen_content: d1.preview!.body,
    },
  });
  docAuth.setFailUnknown(true);
  await executeExternalAction(deps, identity, session.userId, p1.approval_id);
  expect((await readExternalAction(deps, viewer, p1.approval_id)).effect.status).toBe('unknown');
  await expect(
    withOwnerTransaction(db.pool, session.userId, (c) =>
      createExternalAction(c, docAuth.config, session.userId, {
        source: { kind: 'standing', run_id: r2.runId, ordinal: 0 },
        target_connection_id: conn,
        target_grant_revision: rev,
        action: docAction(docA, '11', 'tue'),
        expires_at: new Date(Date.now() + 3600_000),
        source_claim: { delegation: randomUUID(), docId: docA, version: '11' },
      }),
    ),
  ).rejects.toMatchObject({ errorCode: 'STATE_CONFLICT' });

  // Case B: Two queued versions race behind a barrier; loser stays permanently blocked after resolve_not_effective.
  const docB = `doc-${randomUUID()}`;
  const qr1 = await seedStandingRun(session.userId);
  const qr2 = await seedStandingRun(session.userId);
  const q1 = await withOwnerTransaction(db.pool, session.userId, (c) =>
    createExternalAction(c, docAuth.config, session.userId, {
      source: { kind: 'standing', run_id: qr1.runId, ordinal: 0 },
      target_connection_id: conn,
      target_grant_revision: rev,
      action: docAction(docB, '10', 'q10'),
      expires_at: new Date(Date.now() + 3600_000),
      source_claim: { delegation: randomUUID(), docId: docB, version: '10' },
    }),
  );
  const q2 = await withOwnerTransaction(db.pool, session.userId, (c) =>
    createExternalAction(c, docAuth.config, session.userId, {
      source: { kind: 'standing', run_id: qr2.runId, ordinal: 0 },
      target_connection_id: conn,
      target_grant_revision: rev,
      action: docAction(docB, '11', 'q11'),
      expires_at: new Date(Date.now() + 3600_000),
      source_claim: { delegation: randomUUID(), docId: docB, version: '11' },
    }),
  );
  const dq1 = await readExternalAction(deps, viewer, q1.approval_id);
  const dq2 = await readExternalAction(deps, viewer, q2.approval_id);
  expect(dq2.action_correlation_key).toBe(dq1.action_correlation_key);
  await decideExternalAction(deps, viewer, q1.approval_id, {
    action: 'confirm',
    body: {
      idempotency_key: randomUUID(),
      presentation_hash: dq1.presentation_hash!,
      seen_content: dq1.preview!.body,
    },
  });
  await decideExternalAction(deps, viewer, q2.approval_id, {
    action: 'confirm',
    body: {
      idempotency_key: randomUUID(),
      presentation_hash: dq2.presentation_hash!,
      seen_content: dq2.preview!.body,
    },
  });
  const entered = deferred();
  const release = deferred();
  docAuth.setBarrier(async () => {
    entered.resolve();
    await release.promise;
  });
  const before = docAuth.getWriteCount();
  const exec1 = executeExternalAction(deps, identity, session.userId, q1.approval_id);
  await entered.promise;
  await executeExternalAction(deps, identity, session.userId, q2.approval_id);
  release.resolve();
  await exec1;
  docAuth.setBarrier(undefined);
  expect(docAuth.getWriteCount() - before).toBe(1);
  expect((await readExternalAction(deps, viewer, q2.approval_id)).blocked_by_approval_id).toBe(
    q1.approval_id,
  );
  const q1After = await readExternalAction(deps, viewer, q1.approval_id);
  await decideExternalAction(deps, viewer, q1.approval_id, {
    action: 'resolve_not_effective',
    body: {
      idempotency_key: randomUUID(),
      permit_id: q1After.effect.permit_id!,
      action_correlation_key: q1After.action_correlation_key!,
      basis: 'Verified',
      confirmed_not_effective: true,
    },
  });
  await executeExternalAction(deps, identity, session.userId, q2.approval_id);
  expect(docAuth.getWriteCount() - before).toBe(1);
  expect((await readExternalAction(deps, viewer, q2.approval_id)).blocked_by_approval_id).toBe(
    q1.approval_id,
  );
});

test('P2-02: standing worker persists draft + duplicate_in_batch + missing_correlation_identity (uses frozen SMTP sender)', async () => {
  const session = await seedAdmittedSession(db.pool);
  const conn = await seedEmailConn(session.userId, { withWriteGrant: true });
  const { runId } = await seedStandingEmailTask(session.userId, conn);
  const emailStub = makeStubEmailReader([
    { uid: 10, messageId: 'msg-10@mail.test', text: '报价确认' },
  ]);
  let capturedPrompt = '';
  await runStandingTasksTick({
    pool: db.pool,
    time: loadTimeContext('fixture-v1'),
    clock: databaseClock,
    gate: standingPauseGate,
    authority: createStandingAuthority(db.pool, noopOffice, emailStub),
    modelTransport: makeStandingTransport(
      {
        reviewed: [0],
        findings: [{ subject: '报价', value: '确认', source: 0, quote: '报价确认' }],
        actionable: true,
        draft: '草稿正文。',
        action_proposals: [
          {
            kind: 'email_send',
            reply_mode: 'single',
            source: 0,
            quote: '报价确认',
            message_uid: 10,
            to: ['vendor@example.com'],
            subject: 'Re: 报价',
            body: '确认',
          },
          {
            kind: 'email_send',
            reply_mode: 'single',
            source: 0,
            quote: '报价确认',
            message_uid: 10,
            to: ['vendor@example.com'],
            subject: 'Re: 报价',
            body: '重复',
          },
          {
            kind: 'email_send',
            reply_mode: 'single',
            source: 0,
            quote: '报价确认',
            message_uid: 999,
            to: ['vendor@example.com'],
            subject: 'Re: 错配',
            body: '缺失',
          },
        ],
      },
      (p) => (capturedPrompt = p),
    ),
    externalActionConfig: realEmailTargetConfig(
      createHostSourceAuthority(db.pool, { emailStanding: emailStub }),
    ),
  });
  expect(capturedPrompt).toContain('action_proposal_policy');
  const persisted = await withOwnerTransaction(db.pool, session.userId, async (c) => ({
    result: (
      await c.query<{ status: string }>(
        'SELECT status FROM standing_task_results WHERE owner_id=$1 AND run_id=$2',
        [session.userId, runId],
      )
    ).rows,
    approvals: (
      await c.query<{ id: string; frozen_action: { sender: string } }>(
        `SELECT id, frozen_action FROM external_action_approvals WHERE owner_id=$1 AND source_kind='standing' AND standing_run_id=$2`,
        [session.userId, runId],
      )
    ).rows,
    blocks: (
      await c.query<{
        source_action_ordinal: number;
        reason: string;
        blocked_by_approval_id: string | null;
        action_correlation_key: string | null;
      }>(
        `SELECT source_action_ordinal, reason, blocked_by_approval_id, action_correlation_key FROM standing_task_action_blocks WHERE owner_id=$1 AND run_id=$2 ORDER BY source_action_ordinal`,
        [session.userId, runId],
      )
    ).rows,
  }));
  expect(persisted.result[0]?.status).toBe('draft');
  expect(persisted.approvals).toHaveLength(1);
  expect(persisted.approvals[0]!.frozen_action.sender).toBe('sender@example.com');
  expect(persisted.blocks).toMatchObject([
    {
      source_action_ordinal: 1,
      reason: 'duplicate_in_batch',
      blocked_by_approval_id: persisted.approvals[0]!.id,
    },
    {
      source_action_ordinal: 2,
      reason: 'missing_correlation_identity',
      blocked_by_approval_id: null,
      action_correlation_key: null,
    },
  ]);
});

test('P1-6 & P2-02 #13: standing worker isolates standalone email, rolls back on mid-batch DB error, and locks grants before approvals', async () => {
  const session = await seedAdmittedSession(db.pool);
  const conn = await seedEmailConn(session.userId, { withWriteGrant: true });
  const { taskId, runId } = await seedStandingEmailTask(session.userId, conn);
  const emailStub = makeStubEmailReader([
    { uid: 10, messageId: 'msg-rb-1@mail.test', text: '报价确认' },
    { uid: 11, messageId: 'msg-rb-2@mail.test', text: '交期确认' },
  ]);
  const depsBase = {
    pool: db.pool,
    time: loadTimeContext('fixture-v1'),
    clock: databaseClock,
    gate: standingPauseGate,
    authority: createStandingAuthority(db.pool, noopOffice, emailStub),
    modelTransport: makeStandingTransport({
      reviewed: [0],
      findings: [{ subject: '报价', value: '确认', source: 0, quote: '报价确认' }],
      actionable: true,
      draft: '草稿正文。',
      action_proposals: [
        {
          kind: 'email_send',
          reply_mode: 'single',
          source: 0,
          quote: '报价确认',
          message_uid: 10,
          to: ['vendor@example.com'],
          subject: 'Re: 报价',
          body: '确认',
        },
        {
          kind: 'email_send',
          reply_mode: 'single',
          source: 0,
          quote: '交期确认',
          message_uid: 11,
          to: ['logistics@example.com'],
          subject: 'Re: 交期',
          body: '确认',
        },
        {
          kind: 'email_send',
          reply_mode: 'standalone',
          source: 0,
          quote: '报价确认',
          to: ['vendor@example.com'],
          subject: 'Re: 尝试绕过',
          body: '不应建案',
        },
      ],
    }),
    externalActionConfig: realEmailTargetConfig(
      createHostSourceAuthority(db.pool, { emailStanding: emailStub }),
    ),
  };
  const fnName = `tmp_fail_block_${randomUUID().replaceAll('-', '').slice(0, 8)}`;
  try {
    await db.pool.query(
      `CREATE FUNCTION ${fnName}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'injected mid-batch block failure'; END; $$; CREATE TRIGGER ${fnName}_trg BEFORE INSERT ON standing_task_action_blocks FOR EACH ROW EXECUTE FUNCTION ${fnName}();`,
    );
    const warnings: unknown[] = [];
    const origWarn = console.warn;
    console.warn = (...args: unknown[]) => warnings.push(args);
    try {
      await runStandingTasksTick(depsBase);
    } finally {
      console.warn = origWarn;
    }
    const rolled = await withOwnerTransaction(db.pool, session.userId, async (c) => ({
      drafts: (
        await c.query<{ status: string; reason: string | null }>(
          `SELECT status, reason FROM standing_task_results WHERE owner_id=$1 AND run_id=$2`,
          [session.userId, runId],
        )
      ).rows,
      approvals: (
        await c.query(
          `SELECT id FROM external_action_approvals WHERE owner_id=$1 AND source_kind='standing' AND standing_run_id=$2`,
          [session.userId, runId],
        )
      ).rows,
      blocks: (
        await c.query(
          `SELECT reason FROM standing_task_action_blocks WHERE owner_id=$1 AND run_id=$2`,
          [session.userId, runId],
        )
      ).rows,
    }));
    expect(rolled.drafts[0]).toMatchObject({ status: 'failed', reason: 'accept_result_failed' });
    expect(JSON.stringify(warnings)).toContain('accept_result');
    expect(rolled.approvals).toHaveLength(0);
    expect(rolled.blocks).toHaveLength(0);

    await db.pool.query(
      `DROP TRIGGER ${fnName}_trg ON standing_task_action_blocks; DROP FUNCTION ${fnName}();`,
    );
    const runId2 = randomUUID();
    await withOwnerTransaction(db.pool, session.userId, (c) =>
      c.query(
        `INSERT INTO standing_task_runs(owner_id,id,standing_task_id,revision,generation,trigger_kind,slot_end,created_at) VALUES($1,$2,$3,1,1,'trial',clock_timestamp()+interval '1 hour',clock_timestamp())`,
        [session.userId, runId2, taskId],
      ),
    );
    const holder = new Client({ connectionString: db.connectionString });
    await holder.connect();
    let tickPromise: Promise<void> | undefined;
    try {
      await holder.query('BEGIN');
      await holder.query(`SELECT set_config('app.current_owner_id', $1, true)`, [session.userId]);
      const holderPid = Number(
        (await holder.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid,
      );
      await holder.query(
        `SELECT 1 FROM email_write_grants WHERE owner_id=$1 AND connection_id=$2 FOR UPDATE`,
        [session.userId, conn.connId],
      );
      tickPromise = runStandingTasksTick(depsBase);
      let waiters = 0;
      let approvalLocks = 0;
      for (let i = 0; i < 80; i++) {
        waiters = Number(
          (
            await db.pool.query<{ n: string }>(
              `SELECT count(*)::text AS n FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))`,
              [holderPid],
            )
          ).rows[0]?.n ?? 0,
        );
        if (waiters >= 1) {
          approvalLocks = Number(
            (
              await db.pool.query<{ n: string }>(
                `SELECT count(*)::text AS n FROM pg_locks l
                  JOIN pg_class c ON c.oid = l.relation
                 WHERE l.database = (SELECT oid FROM pg_database WHERE datname = current_database())
                   AND c.relname = 'external_action_approvals'
                   AND l.mode IN ('RowShareLock','RowExclusiveLock','ForUpdate','ShareLock','ExclusiveLock')`,
              )
            ).rows[0]?.n ?? 0,
          );
          break;
        }
        await new Promise((r) => setTimeout(r, 25));
      }
      expect(waiters).toBeGreaterThanOrEqual(1);
      expect(approvalLocks).toBe(0);
      await holder.query('COMMIT');
      await tickPromise;
      tickPromise = undefined;
    } finally {
      await holder.query('ROLLBACK').catch(() => {});
      await tickPromise?.catch(() => {});
      await holder.end().catch(() => {});
    }
    const iso = await withOwnerTransaction(db.pool, session.userId, async (c) => ({
      results: (
        await c.query<{ status: string }>(
          `SELECT status FROM standing_task_results WHERE owner_id=$1 AND run_id=$2`,
          [session.userId, runId2],
        )
      ).rows,
      approvals: (
        await c.query(
          `SELECT id FROM external_action_approvals WHERE owner_id=$1 AND source_kind='standing' AND standing_run_id=$2`,
          [session.userId, runId2],
        )
      ).rows,
      blocks: (
        await c.query<{ source_action_ordinal: number; reason: string }>(
          `SELECT source_action_ordinal, reason FROM standing_task_action_blocks WHERE owner_id=$1 AND run_id=$2 ORDER BY source_action_ordinal`,
          [session.userId, runId2],
        )
      ).rows,
    }));
    expect(iso.results[0]?.status).toBe('draft');
    expect(iso.approvals).toHaveLength(2);
    expect(iso.blocks).toEqual([
      { source_action_ordinal: 2, reason: 'ambiguous_correlation_identity' },
    ]);
  } finally {
    await db.pool
      .query(
        `DROP TRIGGER IF EXISTS ${fnName}_trg ON standing_task_action_blocks; DROP FUNCTION IF EXISTS ${fnName}();`,
      )
      .catch(() => {});
  }
});

test('P2-01, P1-05 & P1-9: global<=20 budget, proactive email stamps, and SMTP sender conflict check', async () => {
  const session = await seedAdmittedSession(db.pool);
  const c1 = await seedEmailConn(session.userId, {
    label: 'C1',
    email: 'a@example.com',
    host: 'imap1.example.com',
    seal: true,
  });
  const c2 = await seedEmailConn(session.userId, {
    label: 'C2',
    email: 'b@example.com',
    host: 'imap2.example.com',
    seal: true,
  });
  const maxPerCall: number[] = [];
  const standing = createStandingEmailAccess(db.pool, {
    kind: 'imap',
    probeAndListFolders: async () => ({ folders: [] }),
    verifyFoldersAccessible: async () => ({ uidValidities: {} }),
    readFolders: async (target, opts) => {
      maxPerCall.push(opts.maxMessages);
      const count = Math.min(15, opts.maxMessages);
      return {
        results: [
          {
            folder: opts.folders[0]!.name,
            displayName: opts.folders[0]!.displayName,
            uidValidity: 1,
            totalMatched: 15,
            returnedCount: count,
            truncatedByLimit: count < 15,
            messages: Array.from({ length: count }, (_, idx) => ({
              folder: opts.folders[0]!.name,
              uid: idx + 1,
              from: 'bob@example.com',
              subject: `S-${idx}`,
              date: '2026-12-24T00:00:00Z',
              internalDate: '2026-12-24T00:00:00Z',
              unread: true,
              starred: false,
              textExcerpt: 'body',
              truncated: false,
              messageId: `m-${target.emailAddress}-${idx}@mail.test`,
              inReplyTo: [],
              references: [],
              headerStatus: 'valid' as const,
              flags: [],
            })),
          },
        ],
      };
    },
  });
  const res = await standing.searchRead({
    ownerId: session.userId,
    lookbackDays: 7,
    maxMessages: 20,
    frozenScope: [
      {
        connectionId: c1.connId,
        connectionGrantRevision: c1.connRev,
        folderId: c1.folderId,
        folderGrantRevision: c1.folderRev,
        folderName: 'INBOX',
        lookbackDays: 7,
        maxMessages: 20,
      },
      {
        connectionId: c2.connId,
        connectionGrantRevision: c2.connRev,
        folderId: c2.folderId,
        folderGrantRevision: c2.folderRev,
        folderName: 'INBOX',
        lookbackDays: 7,
        maxMessages: 20,
      },
    ],
  });
  expect(maxPerCall).toEqual([20, 5]);
  expect(res.returnedCount).toBe(20);
  expect(res.truncatedByLimit).toBe(true);

  // Proactive email separates change-detection stamp from grant-stability stamp.
  let msgCount = 1;
  const proactive = createEmailProactiveAccess(
    db.pool,
    makeEmailStandingStub({
      searchRead: async () => ({
        lookbackDays: 7,
        maxMessages: 20,
        returnedCount: msgCount,
        truncatedByLimit: false,
        folders: [
          {
            connectionId: c1.connId,
            connectionGrantRevision: c1.connRev,
            folderId: c1.folderId,
            folderGrantRevision: c1.folderRev,
            folderName: 'INBOX',
            displayName: '收件箱',
            emailAddressNormalized: 'a@example.com',
            uidValidity: 1,
            totalMatched: msgCount,
            returnedCount: msgCount,
            truncatedByLimit: false,
          },
        ],
        messages: Array.from({ length: msgCount }, (_, i) => ({
          connectionId: c1.connId,
          folderId: c1.folderId,
          folderName: 'INBOX',
          uidValidity: 1,
          uid: i + 1,
          emailAddressNormalized: 'a@example.com',
          messageId: `m-${i}@mail.test`,
          inReplyTo: [],
          references: [],
          headerStatus: 'valid' as const,
          from: 'bob@example.com',
          subject: `M${i}`,
          date: '2026-12-24T00:00:00Z',
          unread: true,
          starred: false,
          textExcerpt: 'body',
          truncated: false,
        })),
      }),
    }),
  );
  const change1 = await proactive.readSourceStamp(session.userId);
  const grant1 = await proactive.readGrantStamp(session.userId);
  msgCount = 2;
  expect(await proactive.readSourceStamp(session.userId)).not.toBe(change1);
  expect(await proactive.readGrantStamp(session.userId)).toBe(grant1);
  expect(
    await withOwnerTransaction(db.pool, session.userId, (c) =>
      proactive.verifyLocalSourceStamp(c, session.userId, grant1),
    ),
  ).toBe(true);
  await withOwnerTransaction(db.pool, session.userId, (c) =>
    c.query(
      `UPDATE email_connection_folders SET status='revoked', revoked_at=clock_timestamp(), grant_revision=gen_random_uuid() WHERE owner_id=$1 AND id=$2`,
      [session.userId, c1.folderId],
    ),
  );
  expect(
    await withOwnerTransaction(db.pool, session.userId, (c) =>
      proactive.verifyLocalSourceStamp(c, session.userId, grant1),
    ),
  ).toBe(false);

  // runProposeEmailSend rejects conflicting sender vs target_connection_id and resolves unique sender.
  const seeded = await seedConversationRun(session.userId, {
    userText: '帮我起草邮件给 Bob',
    botTools: ['propose_email_send'],
    withAttempt: true,
  });
  const invId = randomUUID();
  const connA = randomUUID();
  const revA = randomUUID();
  const connB = randomUUID();
  const revB = randomUUID();
  await withOwnerTransaction(db.pool, session.userId, (c) =>
    c.query(
      `INSERT INTO tool_invocations(invocation_id,owner_id,conversation_id,run_id,call_key,first_attempt_id,first_request_id,tool_id,execution_kind,args_hash,args_bytes,state,frozen_context) VALUES($1,$2,$3,$4,'harness/1',$5,'req-smtp','propose_email_send','local',$6,2,'reserved',$7::jsonb)`,
      [
        invId,
        session.userId,
        seeded.convId,
        seeded.runId,
        seeded.attemptId,
        'a'.repeat(64),
        FROZEN_TIME,
      ],
    ),
  );
  const smtpCtx = {
    ownerId: session.userId,
    conversationId: seeded.convId,
    runId: seeded.runId,
    attemptId: seeded.attemptId,
    requestId: randomUUID(),
    allowlist: ['propose_email_send'],
    authorizationRevision: 'delegation/1' as const,
    confirmedTimezone: 'UTC',
    anchorReceivedAtUtc: '2026-12-24T00:00:00Z',
    receivedAtUtc: '2026-12-24T00:00:00Z',
    foldChoice: 'none' as const,
    timeContext: loadTimeContext('fixture-v1'),
    externalActionConfig: {
      ...fixtureAuthority().config,
      source: createHostSourceAuthority(db.pool, {}),
    },
    emailWriteTargets: [
      { connectionId: connA, grantRevision: revA, senderAddress: 'alpha@example.com' },
      { connectionId: connB, grantRevision: revB, senderAddress: 'beta@example.com' },
    ],
  };
  await withOwnerTransaction(db.pool, session.userId, async (c) => {
    const conflict = await runProposeEmailSend(
      c,
      smtpCtx,
      {
        target_connection_id: connA,
        sender: 'beta@example.com',
        to: ['bob@example.com'],
        cc: [],
        bcc: [],
        subject: 'Update',
        body: 'Hello',
        reply_mode: 'standalone',
      },
      invId,
    );
    expect(conflict).toMatchObject({ status: 'denied', error: { code: 'TOOL_FORBIDDEN' } });
    const ok = await runProposeEmailSend(
      c,
      smtpCtx,
      {
        sender: 'beta@example.com',
        to: ['bob@example.com'],
        cc: [],
        bcc: [],
        subject: 'Update',
        body: 'Hello',
        reply_mode: 'standalone',
      },
      invId,
    );
    expect(ok.status).toBe('ok');
    if (ok.status === 'ok' && ok.result.kind === 'external_action_proposal') {
      const row = (
        await c.query<{ target_connection_id: string; target_grant_revision: string }>(
          'SELECT target_connection_id, target_grant_revision FROM external_action_approvals WHERE owner_id=$1 AND id=$2',
          [session.userId, ok.result.approval_id],
        )
      ).rows[0]!;
      expect(row).toEqual({ target_connection_id: connB, target_grant_revision: revB });
    }
  });
});

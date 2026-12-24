import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import {
  EnvelopeSchema,
  type LocalBrowserLeaseView,
  type LocalBrowserNextCommandResponse,
} from '@along/contracts';
import { createApp, type App } from '../../src/http/app.js';
import { closeSignalHub, getSignalHub } from '../../src/db/signal-hub.js';
import { withOwnerTransaction } from '../../src/db/transaction.js';
import { createPersonalBot } from '../../src/features/bots/public.js';
import { createBotConversation } from '../../src/features/conversations/public.js';
import {
  createAccountService,
  createInvitedAccountService,
} from '../../src/features/identity/public.js';
import type { SeededSession } from '../../src/features/identity/session/seed.js';
import {
  awaitLocalBrowserCommandResult,
  bindLeaseToRun,
  enqueueLocalBrowserCommand,
  isExtensionTokenBoundLeaseRun,
  readLocalBrowserApprovalDecision,
  revokeLeaseForRun,
  takeEphemeralLocalBrowserScreenshot,
} from '../../src/features/local-browser/public.js';
import {
  createIntegrationDatabase,
  databaseUrl,
  seedAdmittedSession,
  type IntegrationDatabase,
} from './setup.js';

const APP_ORIGIN = process.env.APP_ORIGIN ?? 'http://localhost:3000';
const EXT_ORIGIN = 'chrome-extension://abcdefghijklmnopabcdefghijklmnop';
const DIGEST_A = 'a'.repeat(64);
const DIGEST_WRONG = 'b'.repeat(64);

describe.skipIf(!databaseUrl)('local browser leases and command ledger on PostgreSQL 16', () => {
  let db: IntegrationDatabase;
  let app: App;

  beforeAll(async () => {
    db = await createIntegrationDatabase();
    app = createApp({
      pool: db.pool,
      tzdbVersion: 'fixture-v1',
      apiRateLimitEnabled: false,
      accountService: createAccountService(db.pool, {
        hasOrphanHistory: async () => false,
      }),
      invitedAccountService: createInvitedAccountService(db.pool),
    });
  });

  afterAll(async () => {
    await closeSignalHub(db?.pool);
    await db?.close();
  });

  async function webReq(
    session: SeededSession,
    method: 'GET' | 'POST',
    path: string,
    body?: object,
  ) {
    const headers = new Headers({
      cookie: `better-auth.session_token=${session.token}`,
    });
    if (method === 'POST') {
      headers.set('content-type', 'application/json');
      headers.set('origin', APP_ORIGIN);
      headers.set('x-csrf-token', session.csrfToken);
    }
    const res = await app.handle(
      new Request(`http://localhost${path}`, {
        method,
        headers,
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      }),
    );
    const json = await res.json().catch(() => null);
    return {
      status: res.status,
      headers: res.headers,
      body: json ? EnvelopeSchema.parse(json) : null,
    };
  }

  async function extReq(
    token: string,
    method: 'GET' | 'POST',
    path: string,
    body?: object,
    options: { signal?: AbortSignal } = {},
  ) {
    const headers = new Headers({
      authorization: `Bearer ${token}`,
      origin: EXT_ORIGIN,
    });
    if (body !== undefined) {
      headers.set('content-type', 'application/json');
    }
    const res = await app.handle(
      new Request(`http://localhost${path}`, {
        method,
        headers,
        signal: options.signal,
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      }),
    );
    const json = await res.json().catch(() => null);
    return {
      status: res.status,
      headers: res.headers,
      body: json ? EnvelopeSchema.parse(json) : null,
    };
  }

  async function issueToken(session: SeededSession, name: string) {
    const created = await webReq(session, 'POST', '/api/v1/auth/extension-tokens', { name });
    expect(created.status).toBe(201);
    return created.body?.data as { token: string; item: { id: string; name: string } };
  }

  async function seedRun(session: SeededSession): Promise<string> {
    const actor = {
      ownerId: session.userId,
      sessionId: session.sessionId,
      authKind: 'session' as const,
      displayName: 'Owner',
      timezoneId: 'Asia/Shanghai',
    };
    const bot = await createPersonalBot(db.pool, actor, {
      name: '本地接管测试助手',
      introduction: '测试本机浏览器租约',
      role: 'general',
      instructions: '测试用',
      model_selection: null,
      tool_ids: ['browser_use'],
      workspace_ids: [],
    });
    const conversation = await createBotConversation(db.pool, actor, bot.id, randomUUID());
    const runId = randomUUID();
    await withOwnerTransaction(db.pool, session.userId, async (client) => {
      await client.query(
        `INSERT INTO agent_runs (
           id, owner_id, conversation_id, agent_revision, mode, status,
           budget_max_iterations, budget_max_tokens, execution, tools_allowlist
         )
         VALUES ($1, $2, $3, 'test/1', 'chat', 'running', 40, 8000, 'business', '["browser_use"]'::jsonb)`,
        [runId, session.userId, conversation.conversation_id],
      );
    });
    return runId;
  }

  test('enforces extension-only lease creation, active quota of 5, cross-owner RLS, and cross-token isolation', async () => {
    const ownerA = await seedAdmittedSession(db.pool);
    const ownerB = await seedAdmittedSession(db.pool);
    const tokenA1 = await issueToken(ownerA, 'Chrome Profile 1');
    const tokenA2 = await issueToken(ownerA, 'Chrome Profile 2');
    const tokenB1 = await issueToken(ownerB, 'Owner B Chrome');

    // Web session cannot create a local browser lease (extension_token required).
    const webCreate = await webReq(ownerA, 'POST', '/api/v1/local-browser/leases', {
      url: 'https://shop.example.com/cart',
      tab_title: 'Cart',
    });
    expect(webCreate.status).toBe(403);

    // Extension token A1 creates 5 active leases (allowed up to 5).
    const leases: LocalBrowserLeaseView[] = [];
    for (let i = 0; i < 5; i++) {
      const created = await extReq(tokenA1.token, 'POST', '/api/v1/local-browser/leases', {
        url: `https://shop.example.com/item/${i}`,
        tab_title: `Item ${i}`,
      });
      expect(created.status).toBe(200);
      const lease = created.body?.data as LocalBrowserLeaseView;
      expect(lease.status).toBe('open');
      expect(lease.initial_origin).toBe('https://shop.example.com');
      expect(lease.allowed_origins).toEqual(['https://shop.example.com']);
      expect('extension_token_id' in lease).toBe(false);
      leases.push(lease);
    }

    // 6th active lease for the same owner is rejected with 429 BUDGET_EXCEEDED.
    const sixth = await extReq(tokenA1.token, 'POST', '/api/v1/local-browser/leases', {
      url: 'https://shop.example.com/item/6',
      tab_title: 'Item 6',
    });
    expect(sixth.status).toBe(429);
    expect(sixth.body?.error?.code).toBe('BUDGET_EXCEEDED');

    const lease0 = leases[0]!;

    // Cross-owner RLS isolation: owner B (web & extension) gets 404 and empty list.
    const bGetWeb = await webReq(ownerB, 'GET', `/api/v1/local-browser/leases/${lease0.id}`);
    expect(bGetWeb.status).toBe(404);
    const bGetExt = await extReq(tokenB1.token, 'GET', `/api/v1/local-browser/leases/${lease0.id}`);
    expect(bGetExt.status).toBe(404);
    const bList = await webReq(ownerB, 'GET', '/api/v1/local-browser/leases');
    expect(bList.status).toBe(200);
    expect((bList.body!.data as { items: unknown[] }).items).toEqual([]);

    // Same-owner cross-extension-token isolation: token A2 cannot touch token A1's lease.
    expect(
      (await extReq(tokenA2.token, 'GET', `/api/v1/local-browser/leases/${lease0.id}`)).status,
    ).toBe(403);
    expect(
      (
        await extReq(tokenA2.token, 'POST', `/api/v1/local-browser/leases/${lease0.id}/heartbeat`, {
          url: 'https://shop.example.com/item/0',
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await extReq(
          tokenA2.token,
          'POST',
          `/api/v1/local-browser/leases/${lease0.id}/grant-origin`,
          { origin: 'https://pay.example.com' },
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await extReq(tokenA2.token, 'POST', `/api/v1/local-browser/leases/${lease0.id}/revoke`, {
          reason: 'unauthorized',
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await extReq(
          tokenA2.token,
          'GET',
          `/api/v1/local-browser/leases/${lease0.id}/next-command?wait_ms=0`,
        )
      ).status,
    ).toBe(403);

    // Token A2 sees 0 leases in its list while Owner A's Web session sees all 5.
    const a2List = await extReq(tokenA2.token, 'GET', '/api/v1/local-browser/leases');
    expect(a2List.status).toBe(200);
    expect((a2List.body!.data as { items: unknown[] }).items).toHaveLength(0);
    const aWebList = await webReq(ownerA, 'GET', '/api/v1/local-browser/leases');
    expect(aWebList.status).toBe(200);
    expect((aWebList.body!.data as { items: unknown[] }).items).toHaveLength(5);

    // Revoking one lease frees quota so token A2 can create a lease.
    const revoked = await webReq(
      ownerA,
      'POST',
      `/api/v1/local-browser/leases/${lease0.id}/revoke`,
      {
        reason: 'user_stopped',
      },
    );
    expect(revoked.status).toBe(200);
    expect((revoked.body!.data as LocalBrowserLeaseView).status).toBe('revoked');

    const createdByA2 = await extReq(tokenA2.token, 'POST', '/api/v1/local-browser/leases', {
      url: 'http://intranet.corp.local:8080/portal',
      tab_title: 'Intranet Portal',
    });
    expect(createdByA2.status).toBe(200);
    expect((createdByA2.body!.data as LocalBrowserLeaseView).initial_origin).toBe(
      'http://intranet.corp.local:8080',
    );
  });

  test('supports heartbeat renewal, non-resurrection after revoke/expire, and idempotent grant-origin', async () => {
    const owner = await seedAdmittedSession(db.pool);
    const token = await issueToken(owner, 'Edge');

    const created = await extReq(token.token, 'POST', '/api/v1/local-browser/leases', {
      url: 'https://docs.example.com/a',
      tab_title: 'Doc A',
    });
    const lease = created.body?.data as LocalBrowserLeaseView;

    // Heartbeat extends expires_at and updates URL + title.
    const hb = await extReq(
      token.token,
      'POST',
      `/api/v1/local-browser/leases/${lease.id}/heartbeat`,
      {
        url: 'https://docs.example.com/b',
        tab_title: 'Doc B',
      },
    );
    expect(hb.status).toBe(200);
    const hbLease = hb.body?.data as LocalBrowserLeaseView;
    expect(hbLease.current_url).toBe('https://docs.example.com/b');
    expect(hbLease.tab_title).toBe('Doc B');
    expect(new Date(hbLease.expires_at).getTime()).toBeGreaterThanOrEqual(
      new Date(lease.expires_at).getTime(),
    );

    // Web session idempotently grants a second origin.
    const granted1 = await webReq(
      owner,
      'POST',
      `/api/v1/local-browser/leases/${lease.id}/grant-origin`,
      { origin: 'https://sso.example.com' },
    );
    expect(granted1.status).toBe(200);
    expect((granted1.body!.data as LocalBrowserLeaseView).allowed_origins).toEqual([
      'https://docs.example.com',
      'https://sso.example.com',
    ]);
    const grantedDup = await extReq(
      token.token,
      'POST',
      `/api/v1/local-browser/leases/${lease.id}/grant-origin`,
      { origin: 'https://sso.example.com' },
    );
    expect(grantedDup.status).toBe(200);
    expect((grantedDup.body!.data as LocalBrowserLeaseView).allowed_origins).toEqual([
      'https://docs.example.com',
      'https://sso.example.com',
    ]);

    // Revoked lease must NOT be resurrected by heartbeat.
    await webReq(owner, 'POST', `/api/v1/local-browser/leases/${lease.id}/revoke`, {
      reason: 'done',
    });
    const hbAfterRevoke = await extReq(
      token.token,
      'POST',
      `/api/v1/local-browser/leases/${lease.id}/heartbeat`,
      { url: 'https://docs.example.com/c' },
    );
    expect(hbAfterRevoke.status).toBe(200);
    expect((hbAfterRevoke.body!.data as LocalBrowserLeaseView).status).toBe('revoked');
  });

  test('executes one-shot SKIP LOCKED long-poll claim, zero-base64 PG persistence, approval decision, and instant revoke cancellation', async () => {
    const owner = await seedAdmittedSession(db.pool);
    const token = await issueToken(owner, 'Chrome Main');
    const runId = await seedRun(owner);

    const created = await extReq(token.token, 'POST', '/api/v1/local-browser/leases', {
      url: 'https://shop.example.com/checkout',
      tab_title: 'Checkout',
    });
    const lease = created.body?.data as LocalBrowserLeaseView;

    // Bind lease to run via public P2-3 API.
    const bound = await withOwnerTransaction(db.pool, owner.userId, (client) =>
      bindLeaseToRun(client, {
        ownerId: owner.userId,
        leaseId: lease.id,
        runId,
        extensionTokenId: token.item.id,
      }),
    );
    expect(bound.status).toBe('bound');
    expect(bound.run_id).toBe(runId);
    expect(
      await isExtensionTokenBoundLeaseRun(db.pool, {
        ownerId: owner.userId,
        runId,
        extensionTokenId: token.item.id,
      }),
    ).toBe(true);

    // Park two concurrent next-command long-pollers; enqueue 1 command and verify exactly ONE claims it.
    const poll1 = extReq(
      token.token,
      'GET',
      `/api/v1/local-browser/leases/${lease.id}/next-command?wait_ms=3000`,
    );
    const poll2 = extReq(
      token.token,
      'GET',
      `/api/v1/local-browser/leases/${lease.id}/next-command?wait_ms=150`,
    );

    const inv1 = randomUUID();
    const cmd1 = await enqueueLocalBrowserCommand(db.pool, {
      ownerId: owner.userId,
      leaseId: lease.id,
      runId,
      invocationId: inv1,
      action: { type: 'observe', screenshot: true, mode: 'full' },
    });

    const [r1, r2] = await Promise.all([poll1, poll2]);
    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
    const d1 = r1.body?.data as LocalBrowserNextCommandResponse;
    const d2 = r2.body?.data as LocalBrowserNextCommandResponse;
    const claimedList = [d1.command, d2.command].filter(Boolean);
    expect(claimedList).toHaveLength(1);
    expect(claimedList[0]?.id).toBe(cmd1.id);
    expect(claimedList[0]?.invocation_id).toBe(inv1);

    // Submit snapshot result containing a valid PNG screenshot.
    const validPng = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]),
      Buffer.from('local-browser-test-png-data'),
    ]).toString('base64');

    const awaitPromise = awaitLocalBrowserCommandResult(db.pool, {
      ownerId: owner.userId,
      leaseId: lease.id,
      commandId: cmd1.id,
      timeoutMs: 3_000,
    });

    const submit1 = await extReq(
      token.token,
      'POST',
      `/api/v1/local-browser/leases/${lease.id}/commands/${cmd1.id}/result`,
      {
        status: 'completed',
        result: {
          kind: 'snapshot',
          url: 'https://shop.example.com/checkout',
          title: 'Checkout',
          elements: [{ ref: 'e1', role: 'button', name: '提交订单', mark: 1 }],
          text: '应付 ¥199',
          screenshot: validPng,
          screenshot_media_type: 'image/png',
          screenshot_redacted: true,
          screenshot_som: true,
        },
      },
    );
    expect(submit1.status).toBe(200);

    // Duplicate submission MUST fail with 409 STATE_CONFLICT.
    const dupSubmit = await extReq(
      token.token,
      'POST',
      `/api/v1/local-browser/leases/${lease.id}/commands/${cmd1.id}/result`,
      {
        status: 'failed',
        error_code: 'ACTION_FAILED',
      },
    );
    expect(dupSubmit.status).toBe(409);
    expect(dupSubmit.body?.error?.code).toBe('STATE_CONFLICT');

    // Awaiter received structured result without screenshot base64.
    const awaited1 = await awaitPromise;
    expect(awaited1.outcome).toBe('completed');
    if (awaited1.outcome === 'completed') {
      expect('screenshot' in awaited1.result).toBe(false);
      expect(awaited1.result.screenshot_captured).toBe(true);
    }

    // Hard check in PostgreSQL: local_browser_commands.result MUST NOT contain base64 screenshot.
    const rawPgRow = await withOwnerTransaction(db.pool, owner.userId, async (client) => {
      const { rows } = await client.query<{ result: Record<string, unknown> }>(
        `SELECT result FROM local_browser_commands WHERE id = $1`,
        [cmd1.id],
      );
      return rows[0]?.result;
    });
    expect(rawPgRow).toBeDefined();
    expect('screenshot' in rawPgRow!).toBe(false);
    expect(JSON.stringify(rawPgRow)).not.toContain('iVBORw0KGgo');

    // In-memory ephemeral screenshot is delivered once and immediately burned.
    const img = takeEphemeralLocalBrowserScreenshot(inv1);
    expect(img).toEqual({
      mediaType: 'image/png',
      data: validPng,
      redacted: true,
      som: true,
    });
    expect(takeEphemeralLocalBrowserScreenshot(inv1)).toBeNull();

    // Pending action approval flow: tampered digest -> 409, valid digest -> 200, duplicate -> 409.
    const inv2 = randomUUID();
    const approvalId = randomUUID();
    const cmd2 = await enqueueLocalBrowserCommand(db.pool, {
      ownerId: owner.userId,
      leaseId: lease.id,
      runId,
      invocationId: inv2,
      action: { type: 'click', ref: 'e1' },
    });
    const claimed2 = await extReq(
      token.token,
      'GET',
      `/api/v1/local-browser/leases/${lease.id}/next-command?wait_ms=1000`,
    );
    expect((claimed2.body!.data as LocalBrowserNextCommandResponse).command?.id).toBe(cmd2.id);

    const submitPending = await extReq(
      token.token,
      'POST',
      `/api/v1/local-browser/leases/${lease.id}/commands/${cmd2.id}/result`,
      {
        status: 'completed',
        result: {
          kind: 'pending_action',
          pending_action: {
            approval_id: approvalId,
            digest: DIGEST_A,
            action_type: 'click',
            summary: '点击「提交订单」按钮',
            target_label: '提交订单',
            target_url: 'https://shop.example.com/checkout',
            risk_reason: 'order_submit',
          },
        },
      },
    );
    expect(submitPending.status).toBe(200);
    expect((submitPending.body!.data as { pending_approval_id: string }).pending_approval_id).toBe(
      approvalId,
    );

    const badDigest = await webReq(
      owner,
      'POST',
      `/api/v1/local-browser/leases/${lease.id}/approvals/${approvalId}/decide`,
      { digest: DIGEST_WRONG, decision: 'approve' },
    );
    expect(badDigest.status).toBe(409);
    expect(badDigest.body?.error?.code).toBe('PRESENTATION_MISMATCH');

    const approved = await webReq(
      owner,
      'POST',
      `/api/v1/local-browser/leases/${lease.id}/approvals/${approvalId}/decide`,
      { digest: DIGEST_A, decision: 'approve' },
    );
    expect(approved.status).toBe(200);
    expect((approved.body!.data as { status: string }).status).toBe('approved');

    const duplicateDecision = await webReq(
      owner,
      'POST',
      `/api/v1/local-browser/leases/${lease.id}/approvals/${approvalId}/decide`,
      { digest: DIGEST_A, decision: 'deny' },
    );
    expect(duplicateDecision.status).toBe(409);
    expect(duplicateDecision.body?.error?.code).toBe('STATE_CONFLICT');

    const decisionView = await readLocalBrowserApprovalDecision(db.pool, {
      ownerId: owner.userId,
      leaseId: lease.id,
      approvalId,
    });
    expect(decisionView?.status).toBe('approved');
    expect(decisionView?.pendingAction.digest).toBe(DIGEST_A);

    // Enqueue 2 commands: claim #3 (simulate in-flight unknown effect), leave #4 pending.
    const cmd3 = await enqueueLocalBrowserCommand(db.pool, {
      ownerId: owner.userId,
      leaseId: lease.id,
      runId,
      invocationId: randomUUID(),
      action: { type: 'click', ref: 'e1', approved_digest: DIGEST_A },
    });
    await extReq(
      token.token,
      'GET',
      `/api/v1/local-browser/leases/${lease.id}/next-command?wait_ms=1000`,
    );
    const cmd4 = await enqueueLocalBrowserCommand(db.pool, {
      ownerId: owner.userId,
      leaseId: lease.id,
      runId,
      invocationId: randomUUID(),
      action: { type: 'observe' },
    });

    // Wait on claimed cmd3 while revoking the lease via revokeLeaseForRun -> cmd3 returns 'unknown',
    // cmd4 becomes 'cancelled', and a parked long-poller wakes immediately with command: null.
    const waitCmd3 = awaitLocalBrowserCommandResult(db.pool, {
      ownerId: owner.userId,
      leaseId: lease.id,
      commandId: cmd3.id,
      timeoutMs: 5_000,
    });
    const revokedLease = await revokeLeaseForRun(db.pool, {
      ownerId: owner.userId,
      runId,
      reason: 'user_emergency_stop',
    });
    expect(revokedLease?.status).toBe('revoked');

    expect(await waitCmd3).toEqual({ outcome: 'unknown', reason: 'lease_revoked' });
    const waitCmd4 = await awaitLocalBrowserCommandResult(db.pool, {
      ownerId: owner.userId,
      leaseId: lease.id,
      commandId: cmd4.id,
      timeoutMs: 1_000,
    });
    expect(waitCmd4).toEqual({ outcome: 'cancelled', errorCode: 'LEASE_REVOKED' });

    // Parked long-poll on a revoked lease returns immediately with command: null.
    const afterRevokePoll = await extReq(
      token.token,
      'GET',
      `/api/v1/local-browser/leases/${lease.id}/next-command?wait_ms=10000`,
    );
    expect(afterRevokePoll.status).toBe(200);
    const pollData = afterRevokePoll.body?.data as LocalBrowserNextCommandResponse;
    expect(pollData.command).toBeNull();
    expect(pollData.lease.status).toBe('revoked');

    // Verify SignalHub has zero leaked listeners after long-polls and awaiters complete.
    expect(getSignalHub(db.pool).activeListenerCount).toBe(0);
  });

  test('enforces along_app / along_worker narrow privileges (no DELETE) and PG RLS isolation', async () => {
    const initRolesSql = await readFile(
      new URL('../../../../infra/db/init-roles.sql', import.meta.url),
      'utf8',
    );
    await db.pool.query(initRolesSql);

    const ownerA = await seedAdmittedSession(db.pool);
    const ownerB = await seedAdmittedSession(db.pool);
    const tokenA = await issueToken(ownerA, 'Role Test Chrome');
    const created = await extReq(tokenA.token, 'POST', '/api/v1/local-browser/leases', {
      url: 'https://rls.example.com/app',
      tab_title: 'RLS App',
    });
    expect(created.status).toBe(200);
    const lease = created.body!.data as LocalBrowserLeaseView;

    // Under along_app + owner B RLS context, owner A's lease is invisible, and DELETE is denied.
    const client = await db.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SET LOCAL ROLE along_app');
      await client.query("SELECT set_config('app.current_owner_id', $1, true)", [ownerB.userId]);
      const hidden = await client.query('SELECT id FROM local_browser_leases WHERE id = $1', [
        lease.id,
      ]);
      expect(hidden.rows).toHaveLength(0);

      await client.query("SELECT set_config('app.current_owner_id', $1, true)", [ownerA.userId]);
      const visible = await client.query('SELECT id FROM local_browser_leases WHERE id = $1', [
        lease.id,
      ]);
      expect(visible.rows).toHaveLength(1);

      await expect(
        client.query('DELETE FROM local_browser_leases WHERE id = $1', [lease.id]),
      ).rejects.toMatchObject({ code: '42501' });
      await client.query('ROLLBACK');

      await client.query('BEGIN');
      await client.query('SET LOCAL ROLE along_worker');
      await expect(client.query('DELETE FROM local_browser_commands')).rejects.toMatchObject({
        code: '42501',
      });
      await client.query('ROLLBACK');
    } finally {
      client.release();
    }
  });

  test('enforces strict extension_token /actions/resume gate and cancelConversationRun lease revocation on PG16', async () => {
    const ownerA = await seedAdmittedSession(db.pool);
    const ownerB = await seedAdmittedSession(db.pool);
    const tokenA1 = await issueToken(ownerA, 'Chrome A1');
    const tokenA2 = await issueToken(ownerA, 'Chrome A2');
    const tokenB = await issueToken(ownerB, 'Chrome B');

    const actorA = {
      ownerId: ownerA.userId,
      sessionId: ownerA.sessionId,
      authKind: 'session' as const,
      displayName: 'Owner A',
      timezoneId: 'Asia/Shanghai',
    };
    const bot = await createPersonalBot(db.pool, actorA, {
      name: 'Local Browser Gate Bot',
      introduction: 'test',
      role: 'assistant',
      instructions: '',
      model_selection: null,
      tool_ids: ['browser_use'],
      workspace_ids: [],
    });
    const conv = await createBotConversation(db.pool, actorA, bot.id, randomUUID());

    // Seed three Runs under ownerA:
    // 1) localRunId bound to tokenA1's active local browser lease
    // 2) docRunId (ordinary document approval run, NOT a local browser lease run)
    // 3) cloudRunId (cloud browser_use run, NOT a local browser lease run)
    const leaseRes = await extReq(tokenA1.token, 'POST', '/api/v1/local-browser/leases', {
      url: 'https://shop.example.com/cart',
      tab_title: 'Cart',
    });
    expect(leaseRes.status).toBe(200);
    const lease = leaseRes.body!.data as LocalBrowserLeaseView;

    const localRunId = randomUUID();
    const docRunId = randomUUID();
    const cloudRunId = randomUUID();

    await withOwnerTransaction(db.pool, ownerA.userId, async (client) => {
      for (const [id, allowlist, frozen] of [
        [localRunId, ['browser_use'], { localBrowserLeaseId: lease.id }],
        [docRunId, ['workspace_read', 'workspace_propose_replace'], {}],
        [cloudRunId, ['browser_use'], { browserUse: { url: 'https://example.com/' } }],
      ] as const) {
        await client.query(
          `INSERT INTO agent_runs (
            id, owner_id, conversation_id, agent_revision, mode, status,
            budget_max_iterations, budget_max_tokens, execution, tools_allowlist, frozen_context
          ) VALUES ($1, $2, $3, 'test/1', 'chat', 'running', 40, 8000, 'business', $4::jsonb, $5::jsonb)`,
          [
            id,
            ownerA.userId,
            conv.conversation_id,
            JSON.stringify(allowlist),
            JSON.stringify(frozen),
          ],
        );
        // `withLatest` requires a matching run_attempts row for /actions/cancel and /actions/resume.
        await client.query(
          `INSERT INTO run_attempts (id, owner_id, run_id, attempt_no, status)
           VALUES ($1, $2, $3, 1, 'running')`,
          [randomUUID(), ownerA.userId, id],
        );
      }
      await bindLeaseToRun(client, {
        ownerId: ownerA.userId,
        leaseId: lease.id,
        runId: localRunId,
        extensionTokenId: tokenA1.item.id,
      });
    });

    const resumePayload = {
      checkpoint_id: randomUUID(),
      idempotency_key: randomUUID(),
    };

    // Document approval Run, cloud browser Run, cross-token Run, and cross-owner Run MUST all get 403.
    const docAttempt = await extReq(
      tokenA1.token,
      'POST',
      `/api/v1/conversations/${conv.conversation_id}/runs/${docRunId}/actions/resume`,
      resumePayload,
    );
    expect(docAttempt.status).toBe(403);
    expect(docAttempt.body?.error?.code).toBe('FORBIDDEN');

    const cloudAttempt = await extReq(
      tokenA1.token,
      'POST',
      `/api/v1/conversations/${conv.conversation_id}/runs/${cloudRunId}/actions/resume`,
      resumePayload,
    );
    expect(cloudAttempt.status).toBe(403);
    expect(cloudAttempt.body?.error?.code).toBe('FORBIDDEN');

    const otherTokenAttempt = await extReq(
      tokenA2.token,
      'POST',
      `/api/v1/conversations/${conv.conversation_id}/runs/${localRunId}/actions/resume`,
      resumePayload,
    );
    expect(otherTokenAttempt.status).toBe(403);
    expect(otherTokenAttempt.body?.error?.code).toBe('FORBIDDEN');

    const otherOwnerAttempt = await extReq(
      tokenB.token,
      'POST',
      `/api/v1/conversations/${conv.conversation_id}/runs/${localRunId}/actions/resume`,
      resumePayload,
    );
    expect(otherOwnerAttempt.status).toBe(403);
    expect(otherOwnerAttempt.body?.error?.code).toBe('FORBIDDEN');

    // Same owner + same extension_token_id passes the extension gate (not 403; hits run state 409/404 because run is 'running' not 'suspended_approval').
    const sameTokenAttempt = await extReq(
      tokenA1.token,
      'POST',
      `/api/v1/conversations/${conv.conversation_id}/runs/${localRunId}/actions/resume`,
      resumePayload,
    );
    expect(sameTokenAttempt.status).not.toBe(403);

    // Cancelling the bound local browser Run automatically revokes the lease with reason 'run_cancelled'.
    const cancelRes = await extReq(
      tokenA1.token,
      'POST',
      `/api/v1/conversations/${conv.conversation_id}/runs/${localRunId}/actions/cancel`,
      { idempotency_key: randomUUID(), reason: 'user_cancelled_test' },
    );
    expect(cancelRes.status).toBe(200);

    const leaseAfterCancel = await extReq(
      tokenA1.token,
      'GET',
      `/api/v1/local-browser/leases/${lease.id}`,
    );
    expect(leaseAfterCancel.status).toBe(200);
    const afterView = leaseAfterCancel.body!.data as LocalBrowserLeaseView;
    expect(afterView.status).toBe('revoked');
    expect(afterView.revoke_reason).toBe('run_cancelled');

    // Once revoked, even the original extension token is blocked (403) from resuming that Run.
    const afterRevokeAttempt = await extReq(
      tokenA1.token,
      'POST',
      `/api/v1/conversations/${conv.conversation_id}/runs/${localRunId}/actions/resume`,
      resumePayload,
    );
    expect(afterRevokeAttempt.status).toBe(403);
    expect(afterRevokeAttempt.body?.error?.code).toBe('FORBIDDEN');
  });
});

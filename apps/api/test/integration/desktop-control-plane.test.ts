import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { EnvelopeSchema } from '@along/contracts';
import { createApp, type App } from '../../src/http/app.js';
import { SignalHub } from '../../src/db/signal-hub.js';
import { withOwnerTransaction, withSystemClient } from '../../src/db/transaction.js';
import {
  createAccountService,
  createInvitedAccountService,
} from '../../src/features/identity/public.js';
import {
  appendDesktopActionEvent,
  authenticateDesktopToken,
  claimDesktopApprovalRelease,
  computeDesktopApprovalHash,
  createDesktopAgentHub,
  decideDesktopApproval,
  ensureDesktopTurnSession,
  isDesktopDeviceActive,
  markDesktopSessionHumanTakeover,
  saveDesktopApprovalInTx,
  type DesktopAgentHub,
} from '../../src/features/desktop/public.js';
import {
  createIntegrationDatabase,
  databaseUrl,
  seedAdmittedSession,
  type IntegrationDatabase,
} from './setup.js';
import type { SeededSession } from '../../src/features/identity/session/seed.js';

const APP_ORIGIN = process.env.APP_ORIGIN ?? 'http://localhost:3000';

(databaseUrl ? describe : describe.skip)('desktop control plane on PostgreSQL 16', () => {
  let db: IntegrationDatabase;
  let app: App;
  let hub: DesktopAgentHub;

  beforeAll(async () => {
    db = await createIntegrationDatabase();
    hub = createDesktopAgentHub();
    app = createApp({
      pool: db.pool,
      tzdbVersion: 'fixture-v1',
      accountService: createAccountService(db.pool, { hasOrphanHistory: async () => false }),
      invitedAccountService: createInvitedAccountService(db.pool),
      desktopHub: hub,
      apiRateLimitEnabled: false,
    });
  });

  afterAll(async () => {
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
      body: json ? EnvelopeSchema.parse(json) : null,
    };
  }

  test('enforces signed pairing, FORCE RLS cross-owner isolation, and immediate revocation disconnect', async () => {
    const ownerA = await seedAdmittedSession(db.pool);
    const ownerB = await seedAdmittedSession(db.pool);

    const created = await webReq(ownerA, 'POST', '/api/v1/desktop/devices', {
      name: 'Workstation-Win11',
      platform: 'windows',
    });
    expect(created.status).toBe(200);
    expect(created.body?.code).toBe(0);
    const data =
      created.body?.code === 0
        ? (created.body.data as { token: string; item: { id: string; name: string } })
        : null;
    expect(data?.token).toMatch(/^along_dsk_[A-Za-z0-9_-]{43}$/);
    const deviceId = data!.item.id;
    const rawToken = data!.token;

    // Plaintext token must never be persisted; SHA-256 hash authenticates cleanly.
    const authOk = await authenticateDesktopToken(db.pool, rawToken);
    expect(authOk).toMatchObject({ deviceId, ownerId: ownerA.userId });

    // Owner B cannot see or revoke Owner A's device (FORCE RLS).
    const listB = await webReq(ownerB, 'GET', '/api/v1/desktop/devices');
    expect(listB.status).toBe(200);
    expect(listB.body?.code === 0 && (listB.body.data as { items: unknown[] }).items).toEqual([]);

    const revokeByB = await webReq(
      ownerB,
      'POST',
      `/api/v1/desktop/devices/${deviceId}/actions/revoke`,
      {},
    );
    expect(revokeByB.status).toBe(404);

    // Register a live transport in hub, then revoke as Owner A → disconnects & invalidates token.
    let closedReason: string | undefined;
    hub.registerConnection({
      deviceId,
      ownerId: ownerA.userId,
      send() {},
      close(_code, reason) {
        closedReason = reason;
      },
    });
    expect(hub.isOnline(deviceId)).toBe(true);

    const revoked = await webReq(
      ownerA,
      'POST',
      `/api/v1/desktop/devices/${deviceId}/actions/revoke`,
      {},
    );
    expect(revoked.status).toBe(200);
    expect(closedReason).toBe('revoked');
    expect(hub.isOnline(deviceId)).toBe(false);
    expect(await authenticateDesktopToken(db.pool, rawToken)).toBeNull();
  });

  test('enforces exclusive device lease, D4 append-only audit trigger, and at-most-once frozen approvals', async () => {
    const ownerA = await seedAdmittedSession(db.pool);
    const ownerB = await seedAdmittedSession(db.pool);

    const created = await webReq(ownerA, 'POST', '/api/v1/desktop/devices', {
      name: 'Surface-Pro',
      platform: 'windows',
    });
    expect(created.status).toBe(200);
    const createdData = created.body?.data as { item: { id: string } } | undefined;
    expect(createdData).toBeDefined();
    const deviceId = createdData!.item.id;

    hub.registerConnection({
      deviceId,
      ownerId: ownerA.userId,
      send() {},
      close() {},
    });

    // Seed conversation, bot, user message, and two runs for Owner A so all PG16 constraints hold.
    const {
      conversationId,
      runId1,
      runId2,
      attemptId1,
      resumeAttemptId,
      checkpointId,
      invocationId1,
      releaseInvocationId,
    } = await withOwnerTransaction(db.pool, ownerA.userId, async (client) => {
      const botId = randomUUID();
      await client.query(
        `INSERT INTO personal_bots (id, owner_id, revision, config)
         VALUES ($1, $2, 1, $3::jsonb)`,
        [
          botId,
          ownerA.userId,
          JSON.stringify({
            name: 'Desktop Bot',
            introduction: '',
            role: 'assistant',
            instructions: '',
            model_selection: null,
            tool_ids: ['desktop_use'],
            workspace_ids: [],
          }),
        ],
      );
      const convId = randomUUID();
      await client.query(
        `INSERT INTO conversations (id, owner_id, bot_id, status)
         VALUES ($1, $2, $3, 'open')`,
        [convId, ownerA.userId, botId],
      );
      const msg1 = randomUUID();
      const msg2 = randomUUID();
      for (const mid of [msg1, msg2]) {
        await client.query(
          `INSERT INTO messages (id, owner_id, conversation_id, role, content)
           VALUES ($1, $2, $3, 'user', '操作记事本')`,
          [mid, ownerA.userId, convId],
        );
      }
      const r1 = randomUUID();
      const r2 = randomUUID();
      const att1 = randomUUID();
      const attResume = randomUUID();
      const cpId = randomUUID();
      for (const [rid, aid, mid] of [
        [r1, att1, msg1],
        [r2, randomUUID(), msg2],
      ] as const) {
        await client.query(
          `INSERT INTO agent_runs
             (id, owner_id, conversation_id, agent_revision, mode, execution, status,
              budget_max_iterations, budget_max_tokens, tools_allowlist, frozen_context, input_message_id)
           VALUES ($1, $2, $3, 'assistant/r1', 'chat', 'harness', 'running', 40, 100000,
                   '["desktop_use"]'::jsonb, $4::jsonb, $5)`,
          [
            rid,
            ownerA.userId,
            convId,
            JSON.stringify({ desktopUse: { device_id: deviceId } }),
            mid,
          ],
        );
        await client.query(
          `INSERT INTO run_attempts (id, owner_id, run_id, attempt_no, status)
           VALUES ($1, $2, $3, 1, 'running')`,
          [aid, ownerA.userId, rid],
        );
      }
      await client.query(
        `INSERT INTO run_checkpoints (id, owner_id, attempt_id, seq, kind, payload, stream_protocol_version)
         VALUES ($1, $2, $3, 1, 'harness_snapshot', '{}'::jsonb, 'v2')`,
        [cpId, ownerA.userId, att1],
      );
      await client.query(
        `INSERT INTO run_attempts (id, owner_id, run_id, attempt_no, status)
         VALUES ($1, $2, $3, 2, 'running')`,
        [attResume, ownerA.userId, r1],
      );
      return {
        conversationId: convId,
        runId1: r1,
        runId2: r2,
        attemptId1: att1,
        resumeAttemptId: attResume,
        checkpointId: cpId,
        invocationId1: randomUUID(),
        releaseInvocationId: randomUUID(),
      };
    });

    // 1. Exclusive active lease: first succeeds, concurrent second run on same device fails BUSY.
    const lease1 = await withOwnerTransaction(db.pool, ownerA.userId, (client) =>
      ensureDesktopTurnSession(client, {
        ownerId: ownerA.userId,
        deviceId,
        runId: runId1,
        appScope: ['notepad.exe'],
        hub,
      }),
    );
    expect(lease1.ok).toBe(true);
    if (!lease1.ok) throw new Error('expected lease1');
    const sessionId = lease1.session.sessionId;

    const lease2 = await withOwnerTransaction(db.pool, ownerA.userId, (client) =>
      ensureDesktopTurnSession(client, {
        ownerId: ownerA.userId,
        deviceId,
        runId: runId2,
        appScope: [],
        hub,
      }),
    );
    expect(lease2).toEqual({ ok: false, code: 'DESKTOP_DEVICE_BUSY' });

    // 2. D4 append-only audit: append succeeds (sanitizing raw image/password), UPDATE/DELETE fail!
    const eventView = await withOwnerTransaction(db.pool, ownerA.userId, (client) =>
      appendDesktopActionEvent(client, {
        sessionId,
        ownerId: ownerA.userId,
        kind: 'action',
        foregroundApp: 'notepad.exe',
        summary: {
          action: 'observe',
          screenshot_base64: '/9j/should-be-stripped',
          password: 'secret-value',
        },
        outcome: 'ok',
      }),
    );
    expect(eventView.seq).toBe(1);
    expect(eventView.summary).toEqual({ action: 'observe' });

    await expect(
      withSystemClient(db.pool, (client) =>
        client.query(`UPDATE desktop_action_events SET outcome = 'tampered' WHERE id = $1`, [
          eventView.id,
        ]),
      ),
    ).rejects.toThrow(/desktop_action_events is append-only/u);

    await expect(
      withSystemClient(db.pool, (client) =>
        client.query(`DELETE FROM desktop_action_events WHERE id = $1`, [eventView.id]),
      ),
    ).rejects.toThrow(/desktop_action_events is append-only/u);

    // Owner B cannot read Owner A's audit events (FORCE RLS).
    const eventsByB = await webReq(ownerB, 'GET', `/api/v1/desktop/sessions/${sessionId}/events`);
    expect(eventsByB.status).toBe(200);
    expect(
      eventsByB.body?.code === 0 && (eventsByB.body.data as { items: unknown[] }).items,
    ).toEqual([]);

    // 3. Frozen approval lifecycle: hash mismatch rejected, Owner B rejected, at-most-once claim.
    const approvalId = randomUUID();
    const frozenAction = {
      kind: 'press_key' as const,
      key: 'Delete',
      modifiers: ['shift' as const],
    };
    const presentationHash = computeDesktopApprovalHash({
      ownerId: ownerA.userId,
      runId: runId1,
      sessionId,
      deviceId,
      controlGeneration: 1,
      reason: 'high_risk_action',
      foregroundApp: 'explorer.exe',
      action: frozenAction,
    });

    await withOwnerTransaction(db.pool, ownerA.userId, async (client) => {
      await client.query(
        `INSERT INTO tool_invocations
           (invocation_id, owner_id, conversation_id, run_id, call_key, first_attempt_id, first_request_id,
            tool_id, args_hash, args_bytes, execution_kind, frozen_context, state, outcome_kind, result_version,
            accepted_result, approval_id, accepted_attempt_id, accepted_request_id, accepted_at)
         VALUES ($1, $2, $3, $4, 'harness/1', $5, 'req-1', 'desktop_use', $6, 40, 'read_only', $7::jsonb,
                 'completed', 'approval_pending', 1, $8::jsonb, $9, $5, 'req-1', clock_timestamp())`,
        [
          invocationId1,
          ownerA.userId,
          conversationId,
          runId1,
          attemptId1,
          'c'.repeat(64),
          JSON.stringify({ desktopAction: frozenAction }),
          JSON.stringify({ status: 'ok', result: { kind: 'desktop_approval' } }),
          approvalId,
        ],
      );
      await client.query(
        `UPDATE agent_runs
            SET status = 'suspended_approval',
                waiting_checkpoint_id = $2,
                waiting_approval_id = $3,
                waiting_invocation_id = $4
          WHERE id = $1 AND owner_id = $5`,
        [runId1, checkpointId, approvalId, invocationId1, ownerA.userId],
      );
      await saveDesktopApprovalInTx(client, {
        ownerId: ownerA.userId,
        runId: runId1,
        invocationId: invocationId1,
        actionKind: frozenAction.kind,
        approval: {
          approval_id: approvalId,
          session_id: sessionId,
          presentation_hash: presentationHash,
          control_generation: 1,
          reason: 'high_risk_action',
          foreground_app: 'explorer.exe',
          action_summary: '高风险快捷键: press_key shift+Delete',
        },
      });
    });

    // Wrong presentation hash → 409 PRESENTATION_MISMATCH
    const badHash = await webReq(
      ownerA,
      'POST',
      `/api/v1/desktop/sessions/${sessionId}/approvals/${approvalId}/actions/decide`,
      { presentation_hash: '0'.repeat(64), decision: 'approve' },
    );
    expect(badHash.status).toBe(409);

    // Cross-owner decision → 404 (FORCE RLS)
    const crossOwnerDecide = await webReq(
      ownerB,
      'POST',
      `/api/v1/desktop/sessions/${sessionId}/approvals/${approvalId}/actions/decide`,
      { presentation_hash: presentationHash, decision: 'approve' },
    );
    expect(crossOwnerDecide.status).toBe(404);

    // Valid owner approval succeeds once; duplicate decision rejected with 409.
    const approved = await webReq(
      ownerA,
      'POST',
      `/api/v1/desktop/sessions/${sessionId}/approvals/${approvalId}/actions/decide`,
      { presentation_hash: presentationHash, decision: 'approve' },
    );
    expect(approved.status).toBe(200);
    const duplicate = await webReq(
      ownerA,
      'POST',
      `/api/v1/desktop/sessions/${sessionId}/approvals/${approvalId}/actions/decide`,
      { presentation_hash: presentationHash, decision: 'approve' },
    );
    expect(duplicate.status).toBe(409);

    // Bind resume checkpoint to successor attempt, then verify one-shot claim succeeds ONCE.
    await withOwnerTransaction(db.pool, ownerA.userId, (client) =>
      client.query(
        `INSERT INTO harness_resumes (owner_id, idempotency_key, run_id, checkpoint_id, attempt_id)
         VALUES ($1, $2, $3, $4, $5)`,
        [ownerA.userId, randomUUID(), runId1, checkpointId, resumeAttemptId],
      ),
    );
    const firstClaim = await withOwnerTransaction(db.pool, ownerA.userId, (client) =>
      claimDesktopApprovalRelease(
        client,
        {
          ownerId: ownerA.userId,
          conversationId,
          runId: runId1,
          invocationId: releaseInvocationId,
          attemptId: resumeAttemptId,
        },
        approvalId,
      ),
    );
    expect(firstClaim).not.toBeNull();
    expect(firstClaim?.action).toEqual(frozenAction);

    const secondClaim = await withOwnerTransaction(db.pool, ownerA.userId, (client) =>
      claimDesktopApprovalRelease(
        client,
        {
          ownerId: ownerA.userId,
          conversationId,
          runId: runId1,
          invocationId: randomUUID(),
          attemptId: resumeAttemptId,
        },
        approvalId,
      ),
    );
    expect(secondClaim).toBeNull();

    // 4. Stale generation approval rejected after human takeover bumps control_generation.
    const approval2Id = randomUUID();
    const hash2 = computeDesktopApprovalHash({
      ownerId: ownerA.userId,
      runId: runId1,
      sessionId,
      deviceId,
      controlGeneration: 1,
      reason: 'out_of_scope_app',
      foregroundApp: 'wechat.exe',
      action: frozenAction,
    });
    await withOwnerTransaction(db.pool, ownerA.userId, async (client) => {
      await saveDesktopApprovalInTx(client, {
        ownerId: ownerA.userId,
        runId: runId1,
        invocationId: invocationId1,
        actionKind: frozenAction.kind,
        approval: {
          approval_id: approval2Id,
          session_id: sessionId,
          presentation_hash: hash2,
          control_generation: 1,
          reason: 'out_of_scope_app',
          foreground_app: 'wechat.exe',
          action_summary: '跨应用操作 wechat.exe',
        },
      });
      await markDesktopSessionHumanTakeover(client, {
        ownerId: ownerA.userId,
        sessionId,
        controlGeneration: 2,
        reason: 'human_mouse_move',
      });
    });

    await expect(
      decideDesktopApproval(
        db.pool,
        {
          ownerId: ownerA.userId,
          sessionId: ownerA.sessionId,
          displayName: 'Owner A',
          timezoneId: null,
        },
        sessionId,
        approval2Id,
        { presentation_hash: hash2, decision: 'approve' },
      ),
    ).rejects.toThrow(/控制代次已变更或人工已接管/u);

    // 5. Security audit events recorded on create + cross-replica PG LISTEN/NOTIFY revocation.
    const auditBeforeRevoke = await withOwnerTransaction(db.pool, ownerA.userId, (client) =>
      client.query<{ event_type: string; action: string }>(
        `SELECT event_type, metadata->>'action' AS action
           FROM security_audit_events
          WHERE owner_id = $1 AND event_type = 'auth.desktop_device' AND resource_id = $2
          ORDER BY recorded_at_utc ASC`,
        [ownerA.userId, deviceId],
      ),
    );
    expect(auditBeforeRevoke.rows).toEqual([
      { event_type: 'auth.desktop_device', action: 'create' },
    ]);

    // Isolated SignalHub forces real PostgreSQL LISTEN/NOTIFY delivery across replicas.
    const remoteHub = new SignalHub(db.pool, { isolateLocalBus: true });
    let remoteRevokeFired = 0;
    const unsubRemote = remoteHub.subscribeDesktopDeviceRevocation(ownerA.userId, deviceId, () => {
      remoteRevokeFired++;
    });
    try {
      for (let i = 0; i < 40 && !remoteHub.isConnected(); i++) {
        await new Promise((r) => setTimeout(r, 50));
      }
      expect(remoteHub.isConnected()).toBe(true);
      const baselineCount = remoteRevokeFired;
      expect(await isDesktopDeviceActive(db.pool, ownerA.userId, deviceId)).toBe(true);

      const revoked = await webReq(
        ownerA,
        'POST',
        `/api/v1/desktop/devices/${deviceId}/actions/revoke`,
        {},
      );
      expect(revoked.status).toBe(200);

      for (let i = 0; i < 20 && remoteRevokeFired === baselineCount; i++) {
        await new Promise((r) => setTimeout(r, 50));
      }
      expect(remoteRevokeFired).toBeGreaterThan(baselineCount);
      expect(await isDesktopDeviceActive(db.pool, ownerA.userId, deviceId)).toBe(false);

      const auditAfterRevoke = await withOwnerTransaction(db.pool, ownerA.userId, (client) =>
        client.query<{ event_type: string; action: string }>(
          `SELECT event_type, metadata->>'action' AS action
             FROM security_audit_events
            WHERE owner_id = $1 AND event_type = 'auth.desktop_device' AND resource_id = $2
            ORDER BY recorded_at_utc ASC`,
          [ownerA.userId, deviceId],
        ),
      );
      expect(auditAfterRevoke.rows).toEqual([
        { event_type: 'auth.desktop_device', action: 'create' },
        { event_type: 'auth.desktop_device', action: 'revoke' },
      ]);
    } finally {
      unsubRemote();
      await remoteHub.close();
    }
  });
});

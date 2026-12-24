import { describe, expect, test } from 'bun:test';
import {
  BrowserUsePayloadSchema,
  LOCAL_BROWSER_MAX_SCREENSHOT_BYTES,
  LocalBrowserApprovalDecisionSchema,
  LocalBrowserCommandActionSchema,
  LocalBrowserCommandResultSchema,
  LocalBrowserCommandViewSchema,
  LocalBrowserGrantOriginSchema,
  LocalBrowserHeartbeatSchema,
  LocalBrowserLeaseCreateSchema,
  LocalBrowserLeaseViewSchema,
  LocalBrowserOriginSchema,
  LocalBrowserPendingActionSchema,
  LocalBrowserRevokeSchema,
  LocalBrowserUrlSchema,
  RunViewSchema,
  extractLocalBrowserOrigin,
  isAllowedLocalBrowserOrigin,
  isAllowedLocalBrowserUrl,
} from '../src/index.js';

const UUID_A = '11111111-1111-4111-8111-111111111111';
const UUID_B = '22222222-2222-4222-8222-222222222222';
const UUID_C = '33333333-3333-4333-8333-333333333333';
const UUID_D = '44444444-4444-4444-8444-444444444444';
const DIGEST = 'a'.repeat(64);
const NOW = '2026-12-24T10:00:00.000Z';

describe('local browser URL and origin schemas', () => {
  test('accepts standard public and intranet http/https URLs and canonical origins', () => {
    for (const url of [
      'https://shop.example.com/checkout?item=1#pay',
      'http://intranet.corp.local:8080/oa/approvals',
      'http://127.0.0.1:3000/dashboard',
      'http://localhost:5173/app',
    ]) {
      expect(isAllowedLocalBrowserUrl(url)).toBe(true);
      expect(LocalBrowserUrlSchema.safeParse(url).success).toBe(true);
    }

    expect(extractLocalBrowserOrigin('https://Shop.Example.com:443/path')).toBe(
      'https://shop.example.com',
    );
    expect(extractLocalBrowserOrigin('http://intranet.corp.local:8080/oa')).toBe(
      'http://intranet.corp.local:8080',
    );

    expect(isAllowedLocalBrowserOrigin('https://shop.example.com')).toBe(true);
    expect(isAllowedLocalBrowserOrigin('http://intranet.corp.local:8080')).toBe(true);
    expect(LocalBrowserOriginSchema.safeParse('https://shop.example.com').success).toBe(true);
  });

  test('rejects privileged schemes, userinfo, control chars, and non-canonical origins', () => {
    for (const badUrl of [
      'chrome://settings',
      'edge://extensions',
      'chrome-extension://abcdefghijklmnopabcdefghijklmnop/sidepanel.html',
      'file:///etc/passwd',
      'about:blank',
      'javascript:alert(1)',
      'data:text/html,<h1>hi</h1>',
      'https://user:pass@example.com/admin',
      'http://token@intranet.local/',
      'https://example.com/path\nnewline',
      'https://example.com/has space',
      'https://example.com\\back',
    ]) {
      expect(isAllowedLocalBrowserUrl(badUrl)).toBe(false);
      expect(LocalBrowserUrlSchema.safeParse(badUrl).success).toBe(false);
    }

    for (const badOrigin of [
      'https://shop.example.com/',
      'https://shop.example.com/path',
      'https://Shop.Example.com',
      'https://shop.example.com:443',
      'chrome://extensions',
      'https://user:pass@shop.example.com',
    ]) {
      expect(isAllowedLocalBrowserOrigin(badOrigin)).toBe(false);
      expect(LocalBrowserOriginSchema.safeParse(badOrigin).success).toBe(false);
    }
  });
});

describe('local browser lease, command, pending action, and result DTOs', () => {
  test('validates lease creation, strict view (no secret/internal fields), heartbeat, grant, and revoke', () => {
    expect(
      LocalBrowserLeaseCreateSchema.parse({
        url: 'https://shop.example.com/cart',
        tab_title: '购物车',
      }),
    ).toEqual({
      url: 'https://shop.example.com/cart',
      tab_title: '购物车',
    });

    expect(
      LocalBrowserLeaseCreateSchema.safeParse({
        url: 'https://shop.example.com/cart',
        extra_field: true,
      }).success,
    ).toBe(false);

    const view = {
      id: UUID_A,
      run_id: null,
      initial_origin: 'https://shop.example.com',
      allowed_origins: ['https://shop.example.com'],
      current_url: 'https://shop.example.com/cart',
      tab_title: '购物车',
      approval_mode: 'high_impact',
      status: 'open',
      heartbeat_at: NOW,
      expires_at: NOW,
      revoked_at: null,
      revoke_reason: null,
      created_at: NOW,
      updated_at: NOW,
    };
    expect(LocalBrowserLeaseViewSchema.safeParse(view).success).toBe(true);
    // Strict projection must reject leaked internal token/owner fields.
    expect(
      LocalBrowserLeaseViewSchema.safeParse({ ...view, extension_token_id: UUID_B }).success,
    ).toBe(false);
    expect(LocalBrowserLeaseViewSchema.safeParse({ ...view, owner_id: UUID_B }).success).toBe(
      false,
    );

    expect(
      LocalBrowserHeartbeatSchema.safeParse({ url: 'https://shop.example.com/item/1' }).success,
    ).toBe(true);
    expect(
      LocalBrowserGrantOriginSchema.safeParse({ origin: 'https://pay.example.com' }).success,
    ).toBe(true);
    expect(LocalBrowserRevokeSchema.safeParse({ reason: 'user_clicked_stop' }).success).toBe(true);
    expect(LocalBrowserRevokeSchema.safeParse({}).success).toBe(true);
  });

  test('validates single-tab command view and rejects multi-tab primitives', () => {
    expect(
      LocalBrowserCommandViewSchema.safeParse({
        id: UUID_A,
        lease_id: UUID_B,
        run_id: UUID_C,
        invocation_id: UUID_D,
        action: { type: 'observe', screenshot: true, mode: 'interactive' },
        allowed_origins: ['https://shop.example.com'],
        approval_mode: 'high_impact',
        created_at: NOW,
      }).success,
    ).toBe(true);

    // Multi-tab operations are forbidden in single-tab lease commands.
    expect(LocalBrowserCommandActionSchema.safeParse({ type: 'tabs' }).success).toBe(false);
    expect(
      LocalBrowserCommandActionSchema.safeParse({
        type: 'new_tab',
        url: 'https://shop.example.com',
      }).success,
    ).toBe(false);
    expect(LocalBrowserCommandActionSchema.safeParse({ type: 'wait_for' }).success).toBe(false);
  });

  test('validates pending_action, approval decision, and 800 KiB screenshot boundary on command result', () => {
    const pendingAction = {
      approval_id: UUID_A,
      digest: DIGEST,
      action_type: 'click',
      summary: '点击「提交订单」按钮',
      target_label: '提交订单',
      target_url: 'https://shop.example.com/checkout',
      risk_reason: 'irreversible_order_submission',
    };
    expect(LocalBrowserPendingActionSchema.safeParse(pendingAction).success).toBe(true);
    expect(
      LocalBrowserPendingActionSchema.safeParse({ ...pendingAction, digest: 'A'.repeat(64) })
        .success,
    ).toBe(false);

    expect(
      LocalBrowserApprovalDecisionSchema.safeParse({ digest: DIGEST, decision: 'approve' }).success,
    ).toBe(true);
    expect(
      LocalBrowserApprovalDecisionSchema.safeParse({ digest: 'short', decision: 'deny' }).success,
    ).toBe(false);

    // Valid PNG screenshot at exactly 800 KiB decoded bytes passes (8-byte PNG signature + IHDR length prefix).
    const pngHeader = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
    ]);
    const png800KiB = Buffer.concat([
      pngHeader,
      Buffer.alloc(LOCAL_BROWSER_MAX_SCREENSHOT_BYTES - pngHeader.length, 0x41),
    ]).toString('base64');
    expect(
      LocalBrowserCommandResultSchema.safeParse({
        status: 'completed',
        result: {
          kind: 'snapshot',
          url: 'https://shop.example.com/cart',
          title: 'Cart',
          elements: [{ ref: 'e1', role: 'button', name: 'Checkout', mark: 1 }],
          text: 'Total 100',
          screenshot: png800KiB,
          screenshot_media_type: 'image/png',
          screenshot_redacted: true,
          screenshot_som: true,
        },
      }).success,
    ).toBe(true);

    // Oversized PNG screenshot (800 KiB + 1 byte) must be rejected.
    const pngOver = Buffer.concat([
      pngHeader,
      Buffer.alloc(LOCAL_BROWSER_MAX_SCREENSHOT_BYTES - pngHeader.length + 1, 0x41),
    ]).toString('base64');
    expect(
      LocalBrowserCommandResultSchema.safeParse({
        status: 'completed',
        result: {
          kind: 'snapshot',
          url: 'https://shop.example.com/cart',
          title: 'Cart',
          elements: [],
          text: 'Total 100',
          screenshot: pngOver,
          screenshot_media_type: 'image/png',
        },
      }).success,
    ).toBe(false);

    // Pending action and failed results validate cleanly.
    expect(
      LocalBrowserCommandResultSchema.safeParse({
        status: 'completed',
        result: { kind: 'pending_action', pending_action: pendingAction },
      }).success,
    ).toBe(true);
    expect(
      LocalBrowserCommandResultSchema.safeParse({
        status: 'failed',
        error_code: 'TAB_CLOSED',
        message: 'controlled tab closed by user',
      }).success,
    ).toBe(true);
    expect(
      LocalBrowserCommandResultSchema.safeParse({
        status: 'failed',
        error_code: 'UNLISTED_CODE',
      }).success,
    ).toBe(false);
  });

  test('validates P2-3 release command action, origin_changed BrowserUsePayload, and optional lease view/run fields', () => {
    expect(
      LocalBrowserCommandActionSchema.safeParse({
        type: 'release',
        approval_id: UUID_A,
        digest: DIGEST,
      }).success,
    ).toBe(true);
    expect(
      LocalBrowserCommandActionSchema.safeParse({
        type: 'release',
        approval_id: UUID_A,
        digest: 'bad-digest',
      }).success,
    ).toBe(false);
    expect(
      LocalBrowserCommandActionSchema.safeParse({
        type: 'release',
        approval_id: UUID_A,
        digest: DIGEST,
        extra: true,
      }).success,
    ).toBe(false);

    expect(
      BrowserUsePayloadSchema.safeParse({
        kind: 'browser_use',
        result: {
          kind: 'origin_changed',
          origin: 'https://pay.example.org',
          url: 'https://pay.example.org/checkout',
          title: '支付收银台',
        },
        blocked_origin: 'https://pay.example.org',
      }).success,
    ).toBe(true);

    expect(
      LocalBrowserLeaseViewSchema.safeParse({
        id: UUID_A,
        run_id: UUID_B,
        initial_origin: 'https://shop.example.com',
        allowed_origins: ['https://shop.example.com'],
        current_url: 'https://shop.example.com/cart',
        tab_title: '购物车',
        approval_mode: 'high_impact',
        status: 'bound',
        heartbeat_at: NOW,
        expires_at: NOW,
        revoked_at: null,
        revoke_reason: null,
        created_at: NOW,
        updated_at: NOW,
        blocked_origin: 'https://pay.example.org',
        pending_action: {
          approval_id: UUID_C,
          digest: DIGEST,
          action_type: 'click',
          summary: '点击「提交订单」',
          target_label: '提交订单',
          target_url: 'https://shop.example.com/checkout',
          risk_reason: 'irreversible_submit',
          status: 'pending',
        },
      }).success,
    ).toBe(true);

    const baseRunView = {
      conversation_id: UUID_A,
      run_id: UUID_B,
      attempt_id: UUID_C,
      attempt_no: 1,
      execution: 'harness' as const,
      model_selection: { state: 'not_applicable' as const },
      execution_lifecycle: 'server-owned' as const,
      status: 'running' as const,
      can_resume: false,
      waiting: null,
    };
    expect(RunViewSchema.safeParse(baseRunView).success).toBe(true);
    expect(
      RunViewSchema.safeParse({ ...baseRunView, local_browser_lease_id: UUID_D }).success,
    ).toBe(true);
    expect(
      RunViewSchema.safeParse({ ...baseRunView, local_browser_lease_id: 'not-a-uuid' }).success,
    ).toBe(false);
  });
});

import { afterEach, describe, expect, test } from 'bun:test';
import {
  normalizeLocalBrowserOutcome,
  translateToLocalBrowserAction,
} from '../src/agent/tools/browser-use.js';
import { browserLoopFingerprint } from '../src/agent/runtime/runtime-loop.js';
import { supportsFrozenTools } from '../src/agent/runtime/frozen-tool-eligibility.js';
import {
  clearEphemeralLocalBrowserScreenshots,
  storeEphemeralLocalBrowserScreenshot,
  takeEphemeralLocalBrowserScreenshot,
} from '../src/features/local-browser/ephemeral-screenshots.js';
import { browserRunnerConfigured } from '../src/platform/browser-runner-client.js';

const INVOCATION_ID = '11111111-1111-4111-8111-111111111111';
const APPROVAL_ID = '22222222-2222-4222-8222-222222222222';
const LEASE_ID = '33333333-3333-4333-8333-333333333333';
const DIGEST = 'a'.repeat(64);
const VALID_PNG_BASE64 = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]),
  Buffer.from('local-redacted-som-png'),
]).toString('base64');

afterEach(() => {
  clearEphemeralLocalBrowserScreenshots();
});

describe('P2-3 dual-backend browser_use local tab lease translation and normalization', () => {
  test('translates start -> observe(interactive, screenshot:true), release -> bound approval release, and rejects cloud multi-tab primitives', () => {
    // Works even when cloud browserRunnerConfigured() is false.
    expect(browserRunnerConfigured()).toBe(false);

    expect(translateToLocalBrowserAction({ type: 'start' })).toEqual({
      ok: true,
      action: { type: 'observe', mode: 'interactive', screenshot: true },
    });

    // Release requires an approved browserApproval decision.
    expect(translateToLocalBrowserAction({ type: 'release' })).toEqual({
      ok: false,
      result: {
        status: 'denied',
        error: { code: 'TOOL_FORBIDDEN', message: '本轮没有通用浏览器操作权限。' },
      },
    });
    expect(
      translateToLocalBrowserAction(
        { type: 'release' },
        {
          kind: 'browser',
          approval_id: APPROVAL_ID,
          presentation_hash: DIGEST,
          status: 'pending',
        },
      ),
    ).toMatchObject({ ok: false, result: { status: 'denied' } });
    expect(
      translateToLocalBrowserAction(
        { type: 'release' },
        {
          kind: 'browser',
          approval_id: APPROVAL_ID,
          presentation_hash: DIGEST,
          status: 'approved',
        },
      ),
    ).toEqual({
      ok: true,
      action: { type: 'release', approval_id: APPROVAL_ID, digest: DIGEST },
    });

    // Multi-tab and cloud-only human takeover primitives are rejected cleanly.
    const unsupportedActions = [
      { type: 'tabs' as const },
      { type: 'new_tab' as const, url: 'https://example.com/' },
      { type: 'switch_tab' as const, tab: 'tab-1' },
      { type: 'close_tab' as const, tab: 'tab-1' },
      { type: 'wait_for_user' as const },
    ];
    for (const action of unsupportedActions) {
      const translated = translateToLocalBrowserAction(action);
      expect(translated.ok).toBe(false);
      if (!translated.ok) {
        expect(translated.result.status).toBe('failed');
        if (translated.result.status === 'failed') {
          expect(translated.result.error.code).toBe('BROWSER_ACTION_UNSUPPORTED');
          expect(translated.result.error.message).toContain('本机单标签页受控模式');
        }
      }
    }

    // Standard single-tab primitives pass through untouched.
    expect(translateToLocalBrowserAction({ type: 'click', ref: 'v1:1' })).toEqual({
      ok: true,
      action: { type: 'click', ref: 'v1:1' },
    });
  });

  test('routes snapshot screenshots strictly via in-memory ephemeral slot with zero base64 in persisted ToolResult', () => {
    storeEphemeralLocalBrowserScreenshot(INVOCATION_ID, {
      mediaType: 'image/png',
      data: VALID_PNG_BASE64,
      redacted: true,
      som: true,
    });

    const normalized = normalizeLocalBrowserOutcome(
      {
        outcome: 'completed',
        result: {
          kind: 'snapshot',
          url: 'https://shop.example.com/cart',
          title: '购物车',
          elements: [{ ref: 'v1:1', role: 'button', name: '提交订单', mark: 1 }],
          text: '合计 199 元',
          screenshot_captured: true,
          screenshot_redacted: true,
          screenshot_som: true,
          // Even if a caller accidentally left raw screenshot bytes in result, normalizer strips them.
          screenshot: VALID_PNG_BASE64,
          screenshot_media_type: 'image/png',
        },
        pendingApprovalId: null,
        pendingAction: null,
        approvalStatus: null,
      },
      { type: 'start' },
      INVOCATION_ID,
      undefined,
      takeEphemeralLocalBrowserScreenshot,
    );

    expect(normalized.kind).toBe('result');
    if (normalized.kind !== 'result') return;
    expect(normalized.result.status).toBe('ok');
    expect(JSON.stringify(normalized.result)).not.toContain(VALID_PNG_BASE64);
    expect(JSON.stringify(normalized.result)).not.toContain('"screenshot":');
    expect(normalized.ephemeralImage).toEqual({
      invocationId: INVOCATION_ID,
      mediaType: 'image/png',
      data: VALID_PNG_BASE64,
      redacted: true,
      som: true,
    });
    // Ephemeral slot was burned on read-once.
    expect(takeEphemeralLocalBrowserScreenshot(INVOCATION_ID)).toBeNull();
  });

  test('normalizes pending_action -> browser_approval, trusted release -> released + released_approval_id, origin_changed, unknown, stale, and cancelled', () => {
    // 1. pending_action -> browser_approval
    const pendingNorm = normalizeLocalBrowserOutcome(
      {
        outcome: 'completed',
        result: { kind: 'pending_action' },
        pendingApprovalId: APPROVAL_ID,
        pendingAction: {
          approval_id: APPROVAL_ID,
          digest: DIGEST,
          action_type: 'click',
          summary: '点击「提交订单」',
          target_label: '提交订单',
          target_url: 'https://shop.example.com/checkout',
          risk_reason: 'irreversible_submit',
        },
        approvalStatus: 'pending',
      },
      { type: 'click', ref: 'v1:1' },
      INVOCATION_ID,
      undefined,
    );
    expect(pendingNorm).toEqual({
      kind: 'result',
      ephemeralImage: null,
      result: {
        status: 'ok',
        result: {
          kind: 'browser_approval',
          approval: {
            approval_id: APPROVAL_ID,
            presentation_hash: DIGEST,
          },
        },
      },
    });

    // 2. trusted runtime release -> { kind: 'released', status: 200 } + released_approval_id
    const releaseNorm = normalizeLocalBrowserOutcome(
      {
        outcome: 'completed',
        result: {
          kind: 'action',
          matched: true,
          url: 'https://shop.example.com/done',
          title: '下单成功',
        },
        pendingApprovalId: null,
        pendingAction: null,
        approvalStatus: null,
      },
      { type: 'release' },
      INVOCATION_ID,
      {
        kind: 'browser',
        approval_id: APPROVAL_ID,
        presentation_hash: DIGEST,
        status: 'approved',
      },
    );
    expect(releaseNorm).toEqual({
      kind: 'result',
      ephemeralImage: null,
      result: {
        status: 'ok',
        result: {
          kind: 'browser_use',
          result: { kind: 'released', status: 200 },
          released_approval_id: APPROVAL_ID,
        },
      },
    });

    // 3. origin_changed -> structured BrowserUsePayload + blocked_origin + loop fingerprint
    const originNorm = normalizeLocalBrowserOutcome(
      {
        outcome: 'completed',
        result: {
          kind: 'origin_changed',
          origin: 'https://pay.example.org',
          url: 'https://pay.example.org/checkout',
          title: '收银台',
        },
        pendingApprovalId: null,
        pendingAction: null,
        approvalStatus: null,
      },
      { type: 'click', ref: 'v1:2' },
      INVOCATION_ID,
      undefined,
    );
    expect(originNorm.kind).toBe('result');
    if (originNorm.kind === 'result') {
      expect(originNorm.result).toEqual({
        status: 'ok',
        result: {
          kind: 'browser_use',
          result: {
            kind: 'origin_changed',
            origin: 'https://pay.example.org',
            url: 'https://pay.example.org/checkout',
            title: '收银台',
          },
          blocked_origin: 'https://pay.example.org',
        },
      });
      const fp = browserLoopFingerprint(
        { type: 'click', ref: 'v1:2' },
        { ...originNorm.result, invocationId: INVOCATION_ID, replayed: false },
      );
      expect(fp).toContain('origin_changed:https://pay.example.org');
    }

    // 4. unknown -> zero-resend unknown marker
    expect(
      normalizeLocalBrowserOutcome(
        { outcome: 'unknown', reason: 'timeout' },
        { type: 'click', ref: 'v1:1' },
        INVOCATION_ID,
        undefined,
      ),
    ).toEqual({ kind: 'unknown', reason: 'timeout' });

    // 5. STALE_ELEMENT -> ok stale observation
    expect(
      normalizeLocalBrowserOutcome(
        { outcome: 'failed', errorCode: 'STALE_ELEMENT', message: 'node detached' },
        { type: 'click', ref: 'v1:1' },
        INVOCATION_ID,
        undefined,
      ),
    ).toEqual({
      kind: 'result',
      ephemeralImage: null,
      result: { status: 'ok', result: { kind: 'browser_use', result: { kind: 'stale' } } },
    });

    // 6. cancelled -> structured BROWSER_ACTION_FAILED
    expect(
      normalizeLocalBrowserOutcome(
        { outcome: 'cancelled', errorCode: 'LEASE_REVOKED' },
        { type: 'observe' },
        INVOCATION_ID,
        undefined,
      ),
    ).toEqual({
      kind: 'result',
      ephemeralImage: null,
      result: {
        status: 'failed',
        error: { code: 'BROWSER_ACTION_FAILED', message: 'LEASE_REVOKED' },
      },
    });
  });

  test('supportsFrozenTools authorizes exclusive browser_use for localBrowserLeaseId and blocks skills/MCP', () => {
    const makeRunRow = (frozen: Record<string, unknown>, allowlist: string[] = ['browser_use']) =>
      ({
        tools_allowlist: allowlist,
        input_message_id: INVOCATION_ID,
        frozen_context: {
          execution_profile: 'compact-memory/1',
          authorization_revision: 'delegation/1',
          ...frozen,
        },
      }) as never;

    expect(supportsFrozenTools(makeRunRow({ localBrowserLeaseId: LEASE_ID }))).toBe(true);
    expect(
      supportsFrozenTools(
        makeRunRow({
          execution_profile: 'compact-memory/skills/1',
          localBrowserLeaseId: LEASE_ID,
          skillCatalog: [{ id: APPROVAL_ID, revision: 1, name: 'x', description: 'y' }],
        }),
      ),
    ).toBe(false);
    expect(supportsFrozenTools(makeRunRow({}))).toBe(false);
  });
});

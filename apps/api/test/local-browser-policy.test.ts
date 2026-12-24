import { afterEach, describe, expect, test } from 'bun:test';
import type { Pool } from 'pg';
import { LOCAL_BROWSER_MAX_SCREENSHOT_BYTES } from '@along/contracts';
import { SignalHub } from '../src/db/signal-hub.js';
import {
  isExtensionPreflightPathAllowed,
  isExtensionRouteAllowed,
} from '../src/http/extension-policy.js';
import {
  clearEphemeralLocalBrowserScreenshots,
  ephemeralLocalBrowserScreenshotCount,
  storeEphemeralLocalBrowserScreenshot,
  stripLocalBrowserResultScreenshot,
  takeEphemeralLocalBrowserScreenshot,
} from '../src/features/local-browser/ephemeral-screenshots.js';
import { SendMessageBodySchema } from '../src/features/conversations/schemas.js';
import {
  EXTENSION_MINIMAL_TOOL_ALLOWLIST,
  narrowExtensionAllowlist,
  resolveBrowserAndSearchAllowlist,
} from '../src/agent/run/admission/allowlist.js';
import { requestHashOf } from '../src/agent/run/admission/request-hash.js';
import { DELEGATION_TOOL_IDS } from '../src/agent/tools/contracts.js';
import { bootstrapPrompts } from '../src/agent/runtime/runtime-prompts.js';

const LEASE_ID = '11111111-1111-4111-8111-111111111111';
const CMD_ID = '22222222-2222-4222-8222-222222222222';
const APPROVAL_ID = '33333333-3333-4333-8333-333333333333';

function fakePool(): Pool {
  return {
    options: { host: '127.0.0.1', port: 1 },
  } as unknown as Pool;
}

afterEach(() => {
  clearEphemeralLocalBrowserScreenshots();
});

describe('extension-policy local-browser narrow allowlist', () => {
  test('allows only the declared /api/v1/local-browser/leases endpoints', () => {
    const allowedGets = [
      '/api/v1/local-browser/leases',
      `/api/v1/local-browser/leases/${LEASE_ID}`,
      `/api/v1/local-browser/leases/${LEASE_ID}/next-command`,
    ];
    for (const path of allowedGets) {
      expect(isExtensionRouteAllowed('GET', path)).toBe(true);
      expect(isExtensionPreflightPathAllowed(path)).toBe(true);
    }

    const allowedPosts = [
      '/api/v1/local-browser/leases',
      `/api/v1/local-browser/leases/${LEASE_ID}/heartbeat`,
      `/api/v1/local-browser/leases/${LEASE_ID}/grant-origin`,
      `/api/v1/local-browser/leases/${LEASE_ID}/revoke`,
      `/api/v1/local-browser/leases/${LEASE_ID}/commands/${CMD_ID}/result`,
      `/api/v1/local-browser/leases/${LEASE_ID}/approvals/${APPROVAL_ID}/decide`,
      // Route layer permits POST /actions/resume; controller enforces bound same-token local lease Run.
      `/api/v1/conversations/${LEASE_ID}/runs/${CMD_ID}/actions/resume`,
    ];
    for (const path of allowedPosts) {
      expect(isExtensionRouteAllowed('POST', path)).toBe(true);
      expect(isExtensionPreflightPathAllowed(path)).toBe(true);
    }

    // Wrong HTTP methods and malformed subpaths remain denied.
    expect(isExtensionRouteAllowed('DELETE', `/api/v1/local-browser/leases/${LEASE_ID}`)).toBe(
      false,
    );
    expect(isExtensionRouteAllowed('PUT', `/api/v1/local-browser/leases/${LEASE_ID}`)).toBe(false);
    expect(
      isExtensionRouteAllowed('POST', `/api/v1/local-browser/leases/${LEASE_ID}/next-command`),
    ).toBe(false);
    expect(isExtensionRouteAllowed('GET', `/api/v1/local-browser/leases/${LEASE_ID}/revoke`)).toBe(
      false,
    );
    expect(
      isExtensionRouteAllowed(
        'GET',
        `/api/v1/conversations/${LEASE_ID}/runs/${CMD_ID}/actions/resume`,
      ),
    ).toBe(false);
    expect(isExtensionRouteAllowed('GET', '/api/v1/local-browser/leases/not-a-uuid')).toBe(false);
  });

  test('keeps all existing forbidden privileged routes denied for extension tokens', () => {
    const denied: Array<[string, string]> = [
      ['POST', `/api/v1/approvals/${APPROVAL_ID}/actions/confirm`],
      ['POST', `/api/v1/document-approvals/${APPROVAL_ID}/actions/confirm`],
      ['POST', `/api/v1/external-actions/${APPROVAL_ID}/confirm`],
      ['GET', '/api/v1/workspaces'],
      ['POST', '/api/v1/workspaces'],
      ['GET', '/api/v1/standing-tasks'],
      ['POST', '/api/v1/standing-tasks'],
      ['GET', '/api/v1/auth/extension-tokens'],
      ['POST', '/api/v1/auth/extension-tokens'],
      ['POST', '/api/v1/account/profile'],
      ['POST', '/api/v1/model-providers'],
      ['GET', '/api/v1/connectors/email'],
      ['POST', `/api/v1/bots/${LEASE_ID}`],
    ];
    for (const [method, path] of denied) {
      expect(isExtensionRouteAllowed(method, path)).toBe(false);
    }
  });
});

describe('P2-3 admission schemas, allowlist isolation, and zero ordinary-chat prompt inflation', () => {
  test('enforces local_browser_lease_id mutual exclusions on SendMessageBodySchema and hashes it', () => {
    const base = {
      conversation_id: LEASE_ID,
      raw_text: '帮我操作当前页面',
      execution: 'harness' as const,
      authorization_revision: 'delegation/1' as const,
      local_browser_lease_id: CMD_ID,
    };
    expect(SendMessageBodySchema.safeParse(base).success).toBe(true);

    // Mutually exclusive combinations must be rejected.
    const conflicts: Array<Record<string, unknown>> = [
      { browser_use: { url: 'https://example.com/' } },
      {
        page_context: {
          mode: 'page',
          title: 'Example',
          url: 'https://example.com/',
          content: 'hello',
          truncated: false,
        },
      },
      { files: [{ name: 'a.txt', content_type: 'text/plain', text: 'hi' }] },
      { attachment_ids: [APPROVAL_ID] },
      { workspace_ids: ['ws-1'] },
      { news_edition_id: APPROVAL_ID },
      { skill: { id: APPROVAL_ID, revision: 1 } },
      { card_ref: APPROVAL_ID },
      { clarification_of_run_id: APPROVAL_ID },
    ];
    for (const extra of conflicts) {
      expect(SendMessageBodySchema.safeParse({ ...base, ...extra }).success).toBe(false);
    }

    const hashA = requestHashOf({
      text: 'hi',
      conversationId: LEASE_ID,
      timezone: null,
      fold: '',
      localBrowserLeaseId: CMD_ID,
    });
    const hashB = requestHashOf({
      text: 'hi',
      conversationId: LEASE_ID,
      timezone: null,
      fold: '',
      localBrowserLeaseId: APPROVAL_ID,
    });
    const hashNone = requestHashOf({
      text: 'hi',
      conversationId: LEASE_ID,
      timezone: null,
      fold: '',
    });
    expect(hashA).not.toBe(hashB);
    expect(hashA).not.toBe(hashNone);
  });

  test('narrowExtensionAllowlist isolates unbound extension calls while allowing exclusive browser_use only with bound lease', () => {
    const botAllowlist = ['create_reminder', 'browser_use', 'workspace_read', 'recall_memories'];

    // Without a local browser lease, extension calls remain strictly confined to EXTENSION_MINIMAL_TOOL_ALLOWLIST.
    const unbound = narrowExtensionAllowlist(botAllowlist, {
      fromExtension: true,
      hasPageContext: false,
      explicitReminderIntent: false,
      hasLocalBrowserLease: false,
    });
    for (const tool of unbound) {
      expect(EXTENSION_MINIMAL_TOOL_ALLOWLIST.has(tool)).toBe(true);
    }
    expect(unbound).not.toContain('browser_use');
    expect(unbound).not.toContain('workspace_read');

    // With an active local browser lease, allowlist collapses exclusively to ['browser_use'].
    expect(
      narrowExtensionAllowlist(['browser_use', 'recall_memories'], {
        fromExtension: true,
        hasPageContext: false,
        explicitReminderIntent: false,
        hasLocalBrowserLease: true,
      }),
    ).toEqual(['browser_use']);
    expect(
      narrowExtensionAllowlist(['recall_memories'], {
        fromExtension: true,
        hasPageContext: false,
        explicitReminderIntent: false,
        hasLocalBrowserLease: true,
      }),
    ).toEqual([]);

    const parsedInput = SendMessageBodySchema.parse({
      conversation_id: LEASE_ID,
      raw_text: '帮我点一下提交',
      execution: 'harness',
      authorization_revision: 'delegation/1',
      local_browser_lease_id: CMD_ID,
    });
    const resolved = resolveBrowserAndSearchAllowlist(botAllowlist, {
      text: parsedInput.raw_text,
      input: parsedInput,
      localBrowserLeaseId: CMD_ID,
      serverOwned: true,
      fromExtension: true,
      explicitReminderIntent: false,
      suppliedFeishuUrl: null,
      hasFeishuDocx: false,
      hasTargetContinuation: false,
      reminderSourceKind: 'none',
      hasSkill: false,
      hasWechatTask: false,
      allowedTools: new Set(botAllowlist),
      botConfig: {
        tool_ids: botAllowlist,
        workspace_ids: [],
      },
    });
    expect(resolved.allowlist).toEqual(['browser_use']);
    expect(resolved.browserSearch).toBe(false);
    expect(resolved.hasBrowserLink).toBe(false);
  });

  test('never leaks browser_use into DELEGATION_TOOL_IDS or ordinary chat system prompt (+0 bytes)', () => {
    expect((DELEGATION_TOOL_IDS as readonly string[]).includes('browser_use')).toBe(false);
    const messages = bootstrapPrompts(
      {
        protocol: 'harness/v8',
        trusted_context: {
          now_utc: '2026-12-24T10:00:00.000Z',
          confirmed_timezone: 'Asia/Shanghai',
          authorization_revision: 'delegation/1',
          workspaces: [],
        },
        tools: [],
      } as never,
      new Set(DELEGATION_TOOL_IDS),
    );
    const ordinaryPrompt = messages.map((m) => m.content).join('\n');
    expect(ordinaryPrompt).not.toContain('browser_use');
    expect(ordinaryPrompt).not.toContain('local_browser');
    expect(ordinaryPrompt).not.toContain('origin_changed');
  });
});

describe('SignalHub local_browser topic wakeup and leak-free cleanup', () => {
  test('coalesces local_browser wakeups across UUID casing and cleans up on close', async () => {
    const hub = new SignalHub(fakePool(), { isolateLocalBus: true });
    const sub = hub.subscribeLocalBrowserLease(LEASE_ID.toUpperCase());
    const controller = new AbortController();
    try {
      expect(hub.activeListenerCount).toBe(1);
      // Signal before wait() coalesces into dirty flag so handoff never sleeps.
      hub.dispatch({ k: 'local_browser', id: LEASE_ID.toLowerCase() });
      expect(await sub.wait(controller.signal, 5_000)).toBe('woken');

      // Parked wait wakes immediately on next signal.
      const parked = sub.wait(controller.signal, 5_000);
      hub.dispatch({ k: 'local_browser', id: LEASE_ID });
      expect(await parked).toBe('woken');

      // Unrelated lease IDs do not wake this subscription.
      const unrelated = sub.wait(controller.signal, 30);
      hub.dispatch({ k: 'local_browser', id: CMD_ID });
      expect(await unrelated).toBe('timeout');

      // Disconnecting LISTEN wakes parked lease subscribers immediately.
      const parkedDisconnect = sub.wait(controller.signal, 30_000);
      hub.simulateDisconnect();
      expect(await parkedDisconnect).toBe('woken');
    } finally {
      sub.close();
      expect(hub.activeListenerCount).toBe(0);
      await hub.close();
    }
  });
});

describe('ephemeral local browser screenshot store and stripper', () => {
  test('strips screenshot base64 from snapshot results and enforces read-once-and-burn + TTL + 800 KiB cap', () => {
    const pngHeader = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
    ]);
    const validPng = Buffer.concat([pngHeader, Buffer.from('hello-png-payload')]).toString(
      'base64',
    );

    const { sanitizedResult, ephemeralImage } = stripLocalBrowserResultScreenshot({
      kind: 'snapshot',
      url: 'https://shop.example.com/cart',
      title: 'Cart',
      elements: [],
      text: 'Subtotal',
      screenshot: validPng,
      screenshot_media_type: 'image/png',
      screenshot_redacted: true,
      screenshot_som: true,
    });

    expect('screenshot' in sanitizedResult).toBe(false);
    expect('screenshot_media_type' in sanitizedResult).toBe(false);
    expect(sanitizedResult.screenshot_captured).toBe(true);
    expect(ephemeralImage).toEqual({
      mediaType: 'image/png',
      data: validPng,
      redacted: true,
      som: true,
    });

    // Read-once-and-burn behavior.
    const t0 = 1_700_000_000_000;
    expect(storeEphemeralLocalBrowserScreenshot(CMD_ID, ephemeralImage!, t0, 30_000)).toBe(true);
    expect(ephemeralLocalBrowserScreenshotCount(t0)).toBe(1);
    expect(takeEphemeralLocalBrowserScreenshot(CMD_ID.toUpperCase(), t0 + 1_000)).toEqual(
      ephemeralImage,
    );
    expect(takeEphemeralLocalBrowserScreenshot(CMD_ID, t0 + 1_001)).toBeNull();
    expect(ephemeralLocalBrowserScreenshotCount(t0 + 1_001)).toBe(0);

    // Expiry removes stale screenshots cleanly.
    expect(storeEphemeralLocalBrowserScreenshot(CMD_ID, ephemeralImage!, t0, 30_000)).toBe(true);
    expect(takeEphemeralLocalBrowserScreenshot(CMD_ID, t0 + 30_000)).toBeNull();

    // Oversized image (> 800 KiB) is rejected.
    const oversizedPng = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      Buffer.alloc(LOCAL_BROWSER_MAX_SCREENSHOT_BYTES, 0x42),
    ]).toString('base64');
    expect(
      storeEphemeralLocalBrowserScreenshot(
        CMD_ID,
        { mediaType: 'image/png', data: oversizedPng, redacted: true, som: false },
        t0,
      ),
    ).toBe(false);
  });
});

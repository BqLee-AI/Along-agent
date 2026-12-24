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
      ['POST', `/api/v1/conversations/${LEASE_ID}/runs/${CMD_ID}/actions/resume`],
    ];
    for (const [method, path] of denied) {
      expect(isExtensionRouteAllowed(method, path)).toBe(false);
    }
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

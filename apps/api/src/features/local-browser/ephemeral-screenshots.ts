import {
  LOCAL_BROWSER_MAX_SCREENSHOT_BYTES,
  type LocalBrowserCommandResultPayload,
} from '@along/contracts';

/**
 * In-memory, one-shot ephemeral screenshot channel for local browser observations.
 *
 * Hard boundary (Issue #426 / #424):
 * - Raw screenshot base64 MUST NEVER be persisted to PostgreSQL (`local_browser_commands.result`,
 *   `tool_invocations.accepted_result`, or `snapshot v4`).
 * - In `ROLE=all` deployments, `submitCommandResult` strips `screenshot` / `screenshot_media_type`
 *   before the PG UPDATE and publishes validated bytes here in `onAfterCommit`; `invokeBrowserUse`
 *   consumes them once via `takeEphemeralLocalBrowserScreenshot(invocationId)` (read-once-and-burn,
 *   30 s TTL, 800 KiB decoded cap).
 * - In split `ROLE=api` + `ROLE=worker` deployments, this process-local map is not shared across
 *   processes, so `takeEphemeralLocalBrowserScreenshot` returns `null` and the runtime degrades
 *   gracefully to pure structured DOM/text observation without ever writing base64 into Postgres.
 */
export const EPHEMERAL_SCREENSHOT_TTL_MS = 30_000;
const MAX_EPHEMERAL_SCREENSHOT_ENTRIES = 64;

const PNG_BASE64_RE = /^iVBORw0KGgo[A-Za-z0-9+/]+={0,2}$/u;
const JPEG_BASE64_RE = /^\/9j\/[A-Za-z0-9+/]+={0,2}$/u;

export interface EphemeralLocalBrowserScreenshot {
  mediaType: 'image/png' | 'image/jpeg';
  data: string;
  redacted: boolean;
  som: boolean;
}

interface StoredEntry {
  image: EphemeralLocalBrowserScreenshot;
  expiresAtMs: number;
}

const store = new Map<string, StoredEntry>();

function normalizeKey(invocationId: string): string {
  return invocationId.trim().toLowerCase();
}

function pruneExpired(nowMs: number): void {
  for (const [key, entry] of store) {
    if (entry.expiresAtMs <= nowMs) store.delete(key);
  }
}

export function storeEphemeralLocalBrowserScreenshot(
  invocationId: string,
  image: EphemeralLocalBrowserScreenshot,
  nowMs: number = Date.now(),
  ttlMs: number = EPHEMERAL_SCREENSHOT_TTL_MS,
): boolean {
  if (!image.data || Buffer.byteLength(image.data, 'base64') > LOCAL_BROWSER_MAX_SCREENSHOT_BYTES) {
    return false;
  }
  pruneExpired(nowMs);
  const key = normalizeKey(invocationId);
  // Refresh insertion order on overwrite so eviction remains FIFO by publish time.
  store.delete(key);
  while (store.size >= MAX_EPHEMERAL_SCREENSHOT_ENTRIES) {
    const oldest = store.keys().next().value;
    if (oldest === undefined) break;
    store.delete(oldest);
  }
  store.set(key, { image, expiresAtMs: nowMs + Math.max(1, ttlMs) });
  return true;
}

/** Read-once-and-burn retrieval of an ephemeral local browser screenshot by invocation ID. */
export function takeEphemeralLocalBrowserScreenshot(
  invocationId: string,
  nowMs: number = Date.now(),
): EphemeralLocalBrowserScreenshot | null {
  const key = normalizeKey(invocationId);
  const entry = store.get(key);
  if (!entry) return null;
  store.delete(key);
  if (entry.expiresAtMs <= nowMs) return null;
  return entry.image;
}

/** Test helper to inspect active count or clear entries cleanly. */
export function clearEphemeralLocalBrowserScreenshots(): void {
  store.clear();
}

export function ephemeralLocalBrowserScreenshotCount(nowMs: number = Date.now()): number {
  pruneExpired(nowMs);
  return store.size;
}

/**
 * Strips `screenshot` and `screenshot_media_type` from a command result payload before
 * PostgreSQL persistence so `local_browser_commands.result` stores zero base64.
 */
export function stripLocalBrowserResultScreenshot(result: LocalBrowserCommandResultPayload): {
  sanitizedResult: Record<string, unknown>;
  ephemeralImage: EphemeralLocalBrowserScreenshot | null;
} {
  if (result.kind !== 'snapshot') {
    return { sanitizedResult: { ...result }, ephemeralImage: null };
  }
  const { screenshot, screenshot_media_type, ...rest } = result;
  if (typeof screenshot !== 'string' || screenshot.length === 0) {
    return { sanitizedResult: rest, ephemeralImage: null };
  }
  const mediaType: 'image/png' | 'image/jpeg' | null =
    screenshot_media_type === 'image/jpeg' && JPEG_BASE64_RE.test(screenshot)
      ? 'image/jpeg'
      : (screenshot_media_type === undefined || screenshot_media_type === 'image/png') &&
          PNG_BASE64_RE.test(screenshot)
        ? 'image/png'
        : screenshot_media_type === undefined && JPEG_BASE64_RE.test(screenshot)
          ? 'image/jpeg'
          : null;
  if (!mediaType || Buffer.byteLength(screenshot, 'base64') > LOCAL_BROWSER_MAX_SCREENSHOT_BYTES) {
    return { sanitizedResult: rest, ephemeralImage: null };
  }
  return {
    sanitizedResult: {
      ...rest,
      screenshot_captured: true,
    },
    ephemeralImage: {
      mediaType,
      data: screenshot,
      redacted: result.screenshot_redacted === true,
      som: result.screenshot_som === true,
    },
  };
}

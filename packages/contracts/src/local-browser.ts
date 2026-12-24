import { z } from 'zod';
import {
  BrowserBatchStepSchema,
  BrowserDialogSchema,
  BrowserExtractKindSchema,
  BrowserObserveModeSchema,
  BrowserPressKeySchema,
  BrowserScrollDirectionSchema,
} from './browser-use.js';

export const LOCAL_BROWSER_MAX_URL_LENGTH = 4096;
export const LOCAL_BROWSER_MAX_ORIGIN_LENGTH = 512;
export const LOCAL_BROWSER_MAX_TAB_TITLE_LENGTH = 512;
export const LOCAL_BROWSER_MAX_ALLOWED_ORIGINS = 16;
export const LOCAL_BROWSER_MAX_ACTIVE_LEASES = 5;
export const LOCAL_BROWSER_LEASE_TTL_SECONDS = 90;
/** Decoded binary screenshot ceiling (800 KiB), aligned with Phase 1 ephemeral multimodal channel. */
export const LOCAL_BROWSER_MAX_SCREENSHOT_BYTES = 800 * 1024;
/** Maximum base64 character length for an 800 KiB binary image (4 * ceil(800 KiB / 3)). */
export const LOCAL_BROWSER_MAX_SCREENSHOT_BASE64_CHARS =
  4 * Math.ceil(LOCAL_BROWSER_MAX_SCREENSHOT_BYTES / 3);
/** Streaming HTTP body cap for the command-result endpoint carrying an optional 800 KiB screenshot. */
export const LOCAL_BROWSER_MAX_RESULT_HTTP_BODY_BYTES = 1536 * 1024;

const uuid = z.string().uuid();
const timestamp = z.string().datetime();
const sha256Hex = z.string().regex(/^[a-f0-9]{64}$/u, 'expected 64-char lowercase hex sha256');
const unpairedSurrogate = /[\uD800-\uDFFF]/u;
const PNG_BASE64_RE = /^iVBORw0KGgo[A-Za-z0-9+/]+={0,2}$/u;
const JPEG_BASE64_RE = /^\/9j\/[A-Za-z0-9+/]+={0,2}$/u;

function hasControlCharacters(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function isSafeText(value: string): boolean {
  return !hasControlCharacters(value) && !unpairedSurrogate.test(value);
}

/**
 * Computes exact decoded byte length of a validated base64 string without Node Buffer
 * so `packages/contracts` remains pure Zod (D1 contracts-zod-only rule).
 */
export function estimateBase64DecodedBytes(base64: string): number {
  const padding = base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0;
  return Math.floor((base64.length * 3) / 4) - padding;
}

/**
 * Validates URLs for local Chrome/Edge controlled tabs: allows standard `http://` and `https://`
 * pages (including intranet hosts and explicit ports), while strictly rejecting privileged browser
 * schemes (`chrome://`, `edge://`, `chrome-extension://`, `file://`, `about:`, `javascript:`, `data:`),
 * control characters, backslashes, whitespace, and embedded userinfo (`user:pass@`).
 */
export function isAllowedLocalBrowserUrl(raw: string): boolean {
  if (!raw || raw.length < 8 || raw.length > LOCAL_BROWSER_MAX_URL_LENGTH) return false;
  if (hasControlCharacters(raw) || /[\\\s]/u.test(raw)) return false;
  const schemeMatch = /^(https?):\/\/([^/?#]+)/iu.exec(raw);
  if (!schemeMatch) return false;
  // Reject any userinfo (`@`) in the raw authority before URL normalization can hide it.
  if (schemeMatch[2]?.includes('@')) return false;
  try {
    const parsed = new URL(raw);
    return (
      (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
      Boolean(parsed.hostname) &&
      !parsed.username &&
      !parsed.password &&
      parsed.origin !== 'null'
    );
  } catch {
    return false;
  }
}

/**
 * Validates canonical `http://` or `https://` origins (no path, query, fragment, trailing slash,
 * userinfo, or non-canonical casing/default port).
 */
export function isAllowedLocalBrowserOrigin(raw: string): boolean {
  if (!raw || raw.length < 8 || raw.length > LOCAL_BROWSER_MAX_ORIGIN_LENGTH) return false;
  if (!isAllowedLocalBrowserUrl(raw)) return false;
  try {
    return new URL(raw).origin === raw;
  } catch {
    return false;
  }
}

/** Extracts the canonical origin of a validated local browser URL, or null if invalid/overlong. */
export function extractLocalBrowserOrigin(rawUrl: string): string | null {
  if (!isAllowedLocalBrowserUrl(rawUrl)) return null;
  try {
    const origin = new URL(rawUrl).origin;
    return isAllowedLocalBrowserOrigin(origin) ? origin : null;
  } catch {
    return null;
  }
}

export const LocalBrowserUrlSchema = z
  .string()
  .min(8)
  .max(LOCAL_BROWSER_MAX_URL_LENGTH)
  .refine(isAllowedLocalBrowserUrl, 'only http and https URLs without userinfo are allowed');

export const LocalBrowserOriginSchema = z
  .string()
  .min(8)
  .max(LOCAL_BROWSER_MAX_ORIGIN_LENGTH)
  .refine(isAllowedLocalBrowserOrigin, 'expected a canonical http or https origin');

export const LocalBrowserLeaseStatusSchema = z.enum(['open', 'bound', 'revoked', 'expired']);
export const LocalBrowserApprovalModeSchema = z.enum(['high_impact', 'every_action']);

const LocalBrowserTabTitleSchema = z
  .string()
  .max(LOCAL_BROWSER_MAX_TAB_TITLE_LENGTH)
  .refine(isSafeText, 'tab_title contains invalid characters');

export const LocalBrowserLeaseCreateSchema = z
  .object({
    url: LocalBrowserUrlSchema,
    tab_title: LocalBrowserTabTitleSchema.default(''),
    approval_mode: LocalBrowserApprovalModeSchema.optional(),
  })
  .strict();

export const LocalBrowserPendingActionSchema = z
  .object({
    approval_id: uuid,
    digest: sha256Hex,
    action_type: z.string().min(1).max(64).refine(isSafeText, 'invalid action_type'),
    summary: z.string().min(1).max(512).refine(isSafeText, 'invalid summary'),
    target_label: z.string().max(256).refine(isSafeText, 'invalid target_label'),
    target_url: LocalBrowserUrlSchema,
    risk_reason: z.string().min(1).max(256).refine(isSafeText, 'invalid risk_reason'),
  })
  .strict();

export const LocalBrowserPendingActionStatusSchema = LocalBrowserPendingActionSchema.extend({
  status: z.enum(['pending', 'approved', 'rejected']).optional(),
}).strict();

/**
 * Public lease projection shared by Web and Extension callers.
 * Never exposes `owner_id`, `extension_token_id`, token secrets, or hashes.
 */
export const LocalBrowserLeaseViewSchema = z
  .object({
    id: uuid,
    run_id: uuid.nullable(),
    initial_origin: LocalBrowserOriginSchema,
    allowed_origins: z.array(LocalBrowserOriginSchema).max(LOCAL_BROWSER_MAX_ALLOWED_ORIGINS),
    current_url: LocalBrowserUrlSchema,
    tab_title: LocalBrowserTabTitleSchema,
    approval_mode: LocalBrowserApprovalModeSchema,
    status: LocalBrowserLeaseStatusSchema,
    heartbeat_at: timestamp,
    expires_at: timestamp,
    revoked_at: timestamp.nullable(),
    revoke_reason: z.string().max(128).nullable(),
    created_at: timestamp,
    updated_at: timestamp,
    /** Optional runtime hints projected only when an active pending approval or blocked cross-origin exists. */
    pending_action: LocalBrowserPendingActionStatusSchema.optional(),
    blocked_origin: LocalBrowserOriginSchema.optional(),
  })
  .strict();

export const LocalBrowserLeaseListSchema = z
  .object({
    items: z.array(LocalBrowserLeaseViewSchema),
  })
  .strict();

export const LocalBrowserHeartbeatSchema = z
  .object({
    url: LocalBrowserUrlSchema,
    tab_title: LocalBrowserTabTitleSchema.optional(),
  })
  .strict();

export const LocalBrowserGrantOriginSchema = z
  .object({
    origin: LocalBrowserOriginSchema,
  })
  .strict();

export const LocalBrowserRevokeSchema = z
  .object({
    reason: z
      .string()
      .trim()
      .min(1)
      .max(128)
      .refine(isSafeText, 'revoke reason contains invalid characters')
      .optional(),
  })
  .strict();

const refField = { ref: z.string().min(1).max(80) };
const valueField = { value: z.string().max(2000) };

/**
 * Single-tab action primitives dispatched from the server to the local Chrome/Edge CDP executor.
 * Intentionally excludes multi-tab operations (`tabs`, `new_tab`, `switch_tab`, `close_tab`).
 */
const LocalBrowserCommandActionUnionSchema = z.discriminatedUnion('type', [
  z
    .object({
      type: z.literal('observe'),
      screenshot: z.boolean().optional(),
      mode: BrowserObserveModeSchema.optional(),
      max_elements: z.number().int().min(1).max(140).optional(),
      text_offset: z.number().int().min(0).max(100_000).optional(),
    })
    .strict(),
  z.object({ type: z.literal('navigate'), url: LocalBrowserUrlSchema }).strict(),
  z.object({ type: z.literal('back') }).strict(),
  z.object({ type: z.literal('forward') }).strict(),
  z.object({ type: z.literal('reload') }).strict(),
  z
    .object({
      type: z.literal('click'),
      ...refField,
      approved_digest: sha256Hex.optional(),
    })
    .strict(),
  z.object({ type: z.literal('hover'), ...refField }).strict(),
  z.object({ type: z.literal('fill'), ...refField, ...valueField }).strict(),
  z.object({ type: z.literal('select'), ...refField, ...valueField }).strict(),
  z
    .object({
      type: z.literal('press'),
      key: BrowserPressKeySchema,
      ref: refField.ref.optional(),
      approved_digest: sha256Hex.optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal('scroll'),
      direction: BrowserScrollDirectionSchema,
      ref: refField.ref.optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal('wait_for'),
      text: z.string().min(1).max(200).optional(),
      ref_gone: refField.ref.optional(),
      timeout_ms: z.number().int().min(100).max(10_000).optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal('dialog'),
      accept: z.boolean(),
      prompt_text: z.string().max(500).optional(),
      approved_digest: sha256Hex.optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal('extract'),
      kind: BrowserExtractKindSchema,
      limit: z.number().int().min(1).max(100).optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal('batch'),
      actions: z.array(BrowserBatchStepSchema).min(1).max(4),
    })
    .strict(),
  // One-shot trusted release dispatched solely by the server runtime after explicit approval resume.
  z
    .object({
      type: z.literal('release'),
      approval_id: uuid,
      digest: sha256Hex,
    })
    .strict(),
]);

export const LocalBrowserCommandActionSchema = LocalBrowserCommandActionUnionSchema.superRefine(
  (action, ctx) => {
    if (action.type === 'wait_for' && action.text === undefined && action.ref_gone === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'wait_for requires text or ref_gone',
      });
    }
  },
);

export const LocalBrowserCommandViewSchema = z
  .object({
    id: uuid,
    lease_id: uuid,
    run_id: uuid,
    invocation_id: uuid,
    action: LocalBrowserCommandActionSchema,
    allowed_origins: z.array(LocalBrowserOriginSchema).max(LOCAL_BROWSER_MAX_ALLOWED_ORIGINS),
    approval_mode: LocalBrowserApprovalModeSchema,
    created_at: timestamp,
  })
  .strict();

export const LocalBrowserNextCommandResponseSchema = z
  .object({
    command: LocalBrowserCommandViewSchema.nullable(),
    lease: LocalBrowserLeaseViewSchema,
  })
  .strict();

const LocalBrowserScreenshotBase64Schema = z
  .string()
  .min(16)
  .max(LOCAL_BROWSER_MAX_SCREENSHOT_BASE64_CHARS)
  .refine(
    (value) =>
      value.length % 4 === 0 &&
      (PNG_BASE64_RE.test(value) || JPEG_BASE64_RE.test(value)) &&
      estimateBase64DecodedBytes(value) <= LOCAL_BROWSER_MAX_SCREENSHOT_BYTES,
    'screenshot must be valid PNG or JPEG base64 within 800 KiB',
  );

const LocalBrowserSnapshotResultSchema = z
  .object({
    kind: z.literal('snapshot'),
    url: LocalBrowserUrlSchema,
    title: z.string().max(1024),
    elements: z
      .array(
        z
          .object({
            ...refField,
            role: z.string().max(100),
            name: z.string().max(512),
            options: z.array(z.string().max(120)).max(24).optional(),
            mark: z.number().int().min(1).max(160).optional(),
          })
          .strict(),
      )
      .max(160),
    text: z.string().max(16000),
    truncated: z.boolean().optional(),
    omitted_elements: z.number().int().min(0).max(100_000).optional(),
    text_offset: z.number().int().min(0).max(100_000).optional(),
    text_total: z.number().int().min(0).max(100_000).optional(),
    screenshot_captured: z.boolean().optional(),
    screenshot_redacted: z.boolean().optional(),
    screenshot_som: z.boolean().optional(),
    dialog: BrowserDialogSchema.optional(),
    /** Transport-only ephemeral screenshot bytes; always stripped before PostgreSQL persistence. */
    screenshot: LocalBrowserScreenshotBase64Schema.optional(),
    screenshot_media_type: z.enum(['image/png', 'image/jpeg']).optional(),
  })
  .strict();

const LocalBrowserExtractResultSchema = z
  .object({
    kind: z.literal('extract'),
    extract_kind: BrowserExtractKindSchema,
    url: LocalBrowserUrlSchema,
    title: z.string().max(1024),
    tables: z
      .array(
        z
          .object({
            headers: z.array(z.string().max(256)).max(32).optional(),
            rows: z.array(z.array(z.string().max(512)).max(32)).max(60),
          })
          .strict(),
      )
      .max(12)
      .optional(),
    links: z
      .array(
        z
          .object({
            text: z.string().max(256),
            href: z.string().max(2048),
          })
          .strict(),
      )
      .max(100)
      .optional(),
    lists: z
      .array(z.array(z.string().max(512)).max(60))
      .max(20)
      .optional(),
    truncated: z.boolean(),
    total: z.number().int().min(0).max(100_000),
  })
  .strict();

const LocalBrowserActionResultSchema = z
  .object({
    kind: z.literal('action'),
    matched: z.boolean().optional(),
    url: LocalBrowserUrlSchema.optional(),
    title: z.string().max(1024).optional(),
    dialog: BrowserDialogSchema.optional(),
  })
  .strict();

const LocalBrowserBatchResultSchema = z
  .object({
    kind: z.literal('batch'),
    completed: z.number().int().min(0).max(4),
    total: z.number().int().min(1).max(4),
    stopped_reason: z
      .enum([
        'navigation',
        'dialog',
        'pending',
        'private_document',
        'stale_element',
        'blocked_origin',
        'origin_changed',
        'pending_action',
        'error',
      ])
      .optional(),
    dialog: BrowserDialogSchema.optional(),
    pending_action: LocalBrowserPendingActionSchema.optional(),
    origin_changed: z
      .object({
        origin: LocalBrowserOriginSchema,
        url: LocalBrowserUrlSchema,
      })
      .strict()
      .optional(),
  })
  .strict();

const LocalBrowserPendingActionResultSchema = z
  .object({
    kind: z.literal('pending_action'),
    pending_action: LocalBrowserPendingActionSchema,
  })
  .strict();

const LocalBrowserOriginChangedResultSchema = z
  .object({
    kind: z.literal('origin_changed'),
    origin: LocalBrowserOriginSchema,
    url: LocalBrowserUrlSchema,
    title: z.string().max(1024).optional(),
  })
  .strict();

const LocalBrowserStaleResultSchema = z.object({ kind: z.literal('stale') }).strict();

export const LocalBrowserCommandResultPayloadSchema = z
  .discriminatedUnion('kind', [
    LocalBrowserSnapshotResultSchema,
    LocalBrowserActionResultSchema,
    LocalBrowserExtractResultSchema,
    LocalBrowserBatchResultSchema,
    LocalBrowserPendingActionResultSchema,
    LocalBrowserOriginChangedResultSchema,
    LocalBrowserStaleResultSchema,
  ])
  .superRefine((val, ctx) => {
    if (val.kind !== 'snapshot' || !val.screenshot) return;
    const isJpeg = JPEG_BASE64_RE.test(val.screenshot);
    const isPng = PNG_BASE64_RE.test(val.screenshot);
    if (val.screenshot_media_type === 'image/jpeg' && !isJpeg) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'screenshot_media_type image/jpeg does not match base64 payload',
      });
    }
    if (val.screenshot_media_type === 'image/png' && !isPng) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'screenshot_media_type image/png does not match base64 payload',
      });
    }
  });

export const LocalBrowserCommandErrorCodeSchema = z.enum([
  'TAB_CLOSED',
  'DEBUGGER_DETACHED',
  'ORIGIN_BLOCKED',
  'RESTRICTED_PAGE',
  'STALE_ELEMENT',
  'ELEMENT_NOT_FOUND',
  'TIMEOUT',
  'NAVIGATION_FAILED',
  'REDACTION_FAILED',
  'ACTION_FAILED',
  'LEASE_REVOKED',
  'INTERNAL_ERROR',
]);

export const LocalBrowserCommandResultSchema = z
  .discriminatedUnion('status', [
    z
      .object({
        status: z.literal('completed'),
        result: LocalBrowserCommandResultPayloadSchema,
        pending_action: LocalBrowserPendingActionSchema.optional(),
      })
      .strict(),
    z
      .object({
        status: z.literal('failed'),
        error_code: LocalBrowserCommandErrorCodeSchema,
        message: z.string().max(512).refine(isSafeText, 'invalid error message').optional(),
      })
      .strict(),
  ])
  .superRefine((val, ctx) => {
    if (val.status !== 'completed' || !val.pending_action) return;
    const nested =
      val.result.kind === 'pending_action'
        ? val.result.pending_action
        : val.result.kind === 'batch'
          ? val.result.pending_action
          : undefined;
    if (
      nested &&
      (nested.approval_id !== val.pending_action.approval_id ||
        nested.digest !== val.pending_action.digest)
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'top-level pending_action must match nested result.pending_action',
      });
    }
  });

export const LocalBrowserCommandResultAckSchema = z
  .object({
    command_id: uuid,
    status: z.enum(['completed', 'failed']),
    pending_approval_id: uuid.nullable(),
  })
  .strict();

export const LocalBrowserApprovalDecisionSchema = z
  .object({
    digest: sha256Hex,
    decision: z.enum(['approve', 'deny']),
  })
  .strict();

export const LocalBrowserApprovalDecidedSchema = z
  .object({
    approval_id: uuid,
    command_id: uuid,
    status: z.enum(['approved', 'rejected']),
    decided_at: timestamp,
  })
  .strict();

export type LocalBrowserLeaseStatus = z.infer<typeof LocalBrowserLeaseStatusSchema>;
export type LocalBrowserApprovalMode = z.infer<typeof LocalBrowserApprovalModeSchema>;
export type LocalBrowserLeaseCreateInput = z.infer<typeof LocalBrowserLeaseCreateSchema>;
export type LocalBrowserLeaseView = z.infer<typeof LocalBrowserLeaseViewSchema>;
export type LocalBrowserLeaseList = z.infer<typeof LocalBrowserLeaseListSchema>;
export type LocalBrowserHeartbeatInput = z.infer<typeof LocalBrowserHeartbeatSchema>;
export type LocalBrowserGrantOriginInput = z.infer<typeof LocalBrowserGrantOriginSchema>;
export type LocalBrowserRevokeInput = z.infer<typeof LocalBrowserRevokeSchema>;
export type LocalBrowserPendingAction = z.infer<typeof LocalBrowserPendingActionSchema>;
export type LocalBrowserCommandAction = z.infer<typeof LocalBrowserCommandActionSchema>;
export type LocalBrowserCommandView = z.infer<typeof LocalBrowserCommandViewSchema>;
export type LocalBrowserNextCommandResponse = z.infer<typeof LocalBrowserNextCommandResponseSchema>;
export type LocalBrowserCommandResultPayload = z.infer<
  typeof LocalBrowserCommandResultPayloadSchema
>;
export type LocalBrowserCommandErrorCode = z.infer<typeof LocalBrowserCommandErrorCodeSchema>;
export type LocalBrowserCommandResultInput = z.infer<typeof LocalBrowserCommandResultSchema>;
export type LocalBrowserCommandResultAck = z.infer<typeof LocalBrowserCommandResultAckSchema>;
export type LocalBrowserApprovalDecisionInput = z.infer<typeof LocalBrowserApprovalDecisionSchema>;
export type LocalBrowserApprovalDecided = z.infer<typeof LocalBrowserApprovalDecidedSchema>;

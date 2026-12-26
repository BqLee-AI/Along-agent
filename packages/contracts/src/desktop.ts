import { z } from 'zod';

const uuid = z.string().uuid();
const timestamp = z.string().datetime();

/**
 * Distinct token prefix for Windows/desktop companion agents so desktop
 * credentials are physically separated from browser extension tokens (`along_ext_`).
 */
export const DESKTOP_TOKEN_PREFIX = 'along_dsk_';
export const DESKTOP_TOKEN_PATTERN = /^along_dsk_[A-Za-z0-9_-]{43}$/;

export const DesktopPlatformSchema = z.enum(['windows']);
export const DesktopDeviceStatusSchema = z.enum(['active', 'revoked']);
export const DesktopSessionModeSchema = z.enum(['turn_based', 'skydive_guide', 'skydive_act']);
export const DesktopSessionStatusSchema = z.enum(['active', 'paused_by_human', 'ended', 'revoked']);

export const DesktopDeviceNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(80)
  .regex(/^[^\p{Cc}]+$/u, 'desktop device name cannot contain control characters');

export const DesktopDeviceCreateSchema = z
  .object({
    name: DesktopDeviceNameSchema,
    platform: DesktopPlatformSchema.default('windows'),
  })
  .strict();

export const DesktopDeviceRevokeBodySchema = z.object({}).strict();

/**
 * Normalized 0–1000 display coordinate bound to an explicit display_id.
 * Avoids physical-pixel drift across multi-monitor mixed-DPI setups.
 */
export const DesktopNormalizedCoordSchema = z
  .object({
    display_id: z.string().trim().min(1).max(64),
    x_norm: z.number().min(0).max(1000),
    y_norm: z.number().min(0).max(1000),
  })
  .strict();

export const DesktopDeviceViewSchema = z
  .object({
    id: uuid,
    name: z.string(),
    platform: DesktopPlatformSchema,
    app_version: z.string().nullable(),
    status: DesktopDeviceStatusSchema,
    online: z.boolean(),
    created_at: timestamp,
    last_seen_at: timestamp.nullable(),
    revoked_at: timestamp.nullable(),
  })
  .strict();

/** Plaintext token is returned exactly once on issuance with Cache-Control: no-store. */
export const DesktopDeviceCreatedSchema = z
  .object({
    token: z.string().regex(DESKTOP_TOKEN_PATTERN),
    item: DesktopDeviceViewSchema,
  })
  .strict();

export const DesktopDeviceListSchema = z
  .object({
    items: z.array(DesktopDeviceViewSchema),
  })
  .strict();

export const DesktopDeviceRevokedSchema = z
  .object({
    revoked: z.literal(true),
    item: DesktopDeviceViewSchema,
  })
  .strict();

export const DesktopUiElementSchema = z
  .object({
    id: z.number().int().min(1).max(200),
    role: z.string().trim().min(1).max(32),
    name: z.string().max(128),
    x_norm: z.number().min(0).max(1000),
    y_norm: z.number().min(0).max(1000),
    width_norm: z.number().min(0).max(1000).optional(),
    height_norm: z.number().min(0).max(1000).optional(),
  })
  .strict();

export const DesktopVisibleWindowSchema = z
  .object({
    process: z.string().max(256),
    title: z.string().max(256),
    foreground: z.boolean(),
    minimized: z.boolean(),
  })
  .strict();

export const DesktopCropRegionSchema = z
  .object({
    x_norm: z.number().min(0).max(1000),
    y_norm: z.number().min(0).max(1000),
    width_norm: z.number().min(20).max(1000),
    height_norm: z.number().min(20).max(1000),
  })
  .strict();

export const DesktopActionKindSchema = z.enum([
  'click',
  'double_click',
  'right_click',
  'click_element',
  'double_click_element',
  'move',
  'drag',
  'scroll',
  'type_text',
  'press_key',
  'wait',
  'open_url',
  'launch_app',
  'list_windows',
  'focus_window',
  'batch',
]);

/**
 * Shared field shapes for desktop pointer/keyboard/wait/OS-shortcut actions so both the
 * agent WS wire schema (`kind`) and tool invocation schema (`type`) stay in sync.
 */
export const DesktopPointerActionFields = {
  display_id: z.string().trim().min(1).max(64).default('DISPLAY1'),
  x_norm: z.number().min(0).max(1000),
  y_norm: z.number().min(0).max(1000),
  capture_id: z.string().trim().min(1).max(128).optional(),
} as const;

export const DesktopElementActionFields = {
  element_id: z.number().int().min(1).max(200),
  capture_id: z.string().trim().min(1).max(128).optional(),
} as const;

export const DesktopDragActionFields = {
  display_id: z.string().trim().min(1).max(64).default('DISPLAY1'),
  from_x_norm: z.number().min(0).max(1000),
  from_y_norm: z.number().min(0).max(1000),
  to_x_norm: z.number().min(0).max(1000),
  to_y_norm: z.number().min(0).max(1000),
  capture_id: z.string().trim().min(1).max(128).optional(),
} as const;

export const DesktopScrollActionFields = {
  display_id: z.string().trim().min(1).max(64).default('DISPLAY1'),
  x_norm: z.number().min(0).max(1000),
  y_norm: z.number().min(0).max(1000),
  delta_x: z.number().int().min(-5000).max(5000).default(0),
  delta_y: z.number().int().min(-5000).max(5000),
} as const;

export const DesktopTypeTextActionFields = {
  text: z.string().min(1).max(2000),
} as const;

export const DesktopPressKeyActionFields = {
  key: z.string().trim().min(1).max(64),
  modifiers: z
    .array(z.enum(['ctrl', 'alt', 'shift', 'win']))
    .max(4)
    .default([]),
} as const;

export const DesktopWaitActionFields = {
  ms: z.number().int().min(50).max(10_000),
} as const;

export const DesktopOpenUrlActionFields = {
  url: z.string().trim().min(8).max(2048),
} as const;

export const DesktopLaunchAppActionFields = {
  app: z.string().trim().min(1).max(128),
} as const;

export const DesktopFocusWindowActionFields = {
  process: z.string().trim().min(1).max(128).optional(),
  title: z.string().trim().min(1).max(160).optional(),
} as const;

export const DesktopSingleActionPayloadSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.enum(['click', 'double_click', 'right_click', 'move']),
      ...DesktopPointerActionFields,
    })
    .strict(),
  z
    .object({
      kind: z.enum(['click_element', 'double_click_element']),
      ...DesktopElementActionFields,
    })
    .strict(),
  z
    .object({
      kind: z.literal('drag'),
      ...DesktopDragActionFields,
    })
    .strict(),
  z
    .object({
      kind: z.literal('scroll'),
      ...DesktopScrollActionFields,
    })
    .strict(),
  z
    .object({
      kind: z.literal('type_text'),
      ...DesktopTypeTextActionFields,
    })
    .strict(),
  z
    .object({
      kind: z.literal('press_key'),
      ...DesktopPressKeyActionFields,
    })
    .strict(),
  z
    .object({
      kind: z.literal('wait'),
      ...DesktopWaitActionFields,
    })
    .strict(),
  z
    .object({
      kind: z.literal('open_url'),
      ...DesktopOpenUrlActionFields,
    })
    .strict(),
  z
    .object({
      kind: z.literal('launch_app'),
      ...DesktopLaunchAppActionFields,
    })
    .strict(),
  z
    .object({
      kind: z.literal('list_windows'),
    })
    .strict(),
  z
    .object({
      kind: z.literal('focus_window'),
      ...DesktopFocusWindowActionFields,
    })
    .strict(),
]);

export const DesktopActionPayloadSchema = z.discriminatedUnion('kind', [
  ...DesktopSingleActionPayloadSchema.options,
  z
    .object({
      kind: z.literal('batch'),
      steps: z.array(DesktopSingleActionPayloadSchema).min(1).max(6),
    })
    .strict(),
]);

export const DesktopOverlayColorSchema = z.enum(['accent', 'warning', 'danger', 'success']);

const overlayDisplayId = z.string().trim().min(1).max(64);
const overlayId = z.string().trim().min(1).max(64).optional();
const overlayTtlMs = z.number().int().min(200).max(30_000).default(2500);
const overlayColor = DesktopOverlayColorSchema.default('accent');
const overlayNorm = z.number().min(0).max(1000);

/**
 * Five declarative transparent click-through overlay primitives using 0–1000
 * normalized display coordinates so mixed-DPI monitors stay aligned.
 */
export const DesktopOverlayPrimitiveSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('highlight_box'),
      id: overlayId,
      display_id: overlayDisplayId,
      x_norm: overlayNorm,
      y_norm: overlayNorm,
      width_norm: z.number().min(1).max(1000),
      height_norm: z.number().min(1).max(1000),
      label: z.string().trim().min(1).max(120).optional(),
      color: overlayColor,
      ttl_ms: overlayTtlMs,
    })
    .strict(),
  z
    .object({
      kind: z.literal('pulse_ring'),
      id: overlayId,
      display_id: overlayDisplayId,
      x_norm: overlayNorm,
      y_norm: overlayNorm,
      radius_norm: z.number().min(4).max(200).default(24),
      label: z.string().trim().min(1).max(120).optional(),
      color: overlayColor,
      ttl_ms: overlayTtlMs,
    })
    .strict(),
  z
    .object({
      kind: z.literal('arrow'),
      id: overlayId,
      display_id: overlayDisplayId,
      from_x_norm: overlayNorm,
      from_y_norm: overlayNorm,
      to_x_norm: overlayNorm,
      to_y_norm: overlayNorm,
      label: z.string().trim().min(1).max(120).optional(),
      color: overlayColor,
      ttl_ms: overlayTtlMs,
    })
    .strict(),
  z
    .object({
      kind: z.literal('callout'),
      id: overlayId,
      display_id: overlayDisplayId,
      x_norm: overlayNorm,
      y_norm: overlayNorm,
      text: z.string().trim().min(1).max(240),
      color: overlayColor,
      ttl_ms: overlayTtlMs,
    })
    .strict(),
  z
    .object({
      kind: z.literal('clear'),
      display_id: overlayDisplayId.optional(),
    })
    .strict(),
]);

export const DesktopServerMessageSchema = z.discriminatedUnion('type', [
  z
    .object({
      type: z.literal('session_lease'),
      session_id: z.string().min(1).max(128),
      mode: DesktopSessionModeSchema,
      control_generation: z.number().int().min(1),
    })
    .strict(),
  z
    .object({
      type: z.literal('session_end'),
      session_id: z.string().min(1).max(128),
      reason: z.string().min(1).max(128),
    })
    .strict(),
  z
    .object({
      type: z.literal('observe_request'),
      request_id: z.string().min(1).max(128),
      display_id: z.string().trim().min(1).max(64).optional(),
      annotate: z.boolean().optional(),
      crop: DesktopCropRegionSchema.optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal('action_request'),
      request_id: z.string().min(1).max(128),
      control_generation: z.number().int().min(1),
      action: DesktopActionPayloadSchema,
    })
    .strict(),
  z
    .object({
      type: z.literal('overlay_command'),
      request_id: z.string().min(1).max(128),
      primitives: z.array(DesktopOverlayPrimitiveSchema).min(1).max(16),
    })
    .strict(),
  z
    .object({
      type: z.literal('skydive_audio_out'),
      session_id: z.string().min(1).max(128),
      pcm16_base64: z.string().min(1).max(512_000),
      sample_rate: z.union([z.literal(16000), z.literal(24000)]),
    })
    .strict(),
  z
    .object({
      type: z.literal('skydive_transcript'),
      session_id: z.string().min(1).max(128),
      role: z.enum(['user', 'assistant']),
      text: z.string().min(1).max(4000),
      final: z.boolean(),
    })
    .strict(),
  z
    .object({
      type: z.literal('skydive_status'),
      session_id: z.string().min(1).max(128),
      state: z.enum(['connecting', 'live', 'reconnecting', 'ended']),
      active_sec: z.number().int().min(0),
      max_duration_sec: z.number().int().min(1),
      remaining_daily_sec: z.number().int().min(0),
      message: z.string().max(256).optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal('skydive_barge_in_ack'),
      session_id: z.string().min(1).max(128),
    })
    .strict(),
  z
    .object({
      type: z.literal('skydive_confirm_request'),
      session_id: z.string().min(1).max(128),
      approval_id: uuid,
      presentation_hash: z.string().regex(/^[a-f0-9]{64}$/u),
      control_generation: z.number().int().min(1),
      reason: z.enum(['high_risk_action', 'out_of_scope_app']),
      foreground_app: z.string().max(256).nullable(),
      action_summary: z.string().min(1).max(256),
    })
    .strict(),
  z
    .object({
      type: z.literal('skydive_confirm_cleared'),
      session_id: z.string().min(1).max(128),
      approval_id: uuid,
      status: z.enum(['approved', 'rejected', 'cancelled']),
    })
    .strict(),
  z
    .object({
      type: z.literal('skydive_control_resumed'),
      session_id: z.string().min(1).max(128),
      control_generation: z.number().int().min(1),
    })
    .strict(),
]);

export const DesktopAgentErrorCodeSchema = z.enum([
  'DESKTOP_CONTROL_TAKEN_OVER',
  'DESKTOP_ELEVATED_WINDOW_BLOCKED',
  'DESKTOP_APP_BLOCKED',
  'DESKTOP_MODE_ACTION_FORBIDDEN',
  'DESKTOP_STALE_CAPTURE',
  'DESKTOP_ACTION_FAILED',
]);

export const DesktopWireObservationSchema = z
  .object({
    capture_id: z.string().min(1).max(128),
    display_id: z.string().min(1).max(64),
    width: z.number().int().min(1).max(8192),
    height: z.number().int().min(1).max(8192),
    scale_factor: z.number().positive().max(8),
    foreground_app: z.string().max(256),
    foreground_title: z.string().max(512),
    screenshot_base64: z.string().max(5_500_000),
    elements: z.array(DesktopUiElementSchema).max(80).optional(),
  })
  .strict();

export const DesktopAgentMessageSchema = z.discriminatedUnion('type', [
  z
    .object({
      type: z.literal('hello'),
      platform: DesktopPlatformSchema,
      app_version: z.string().trim().min(1).max(64),
      capabilities: z.array(z.string().trim().min(1).max(64)).max(32).default([]),
    })
    .strict(),
  z
    .object({
      type: z.literal('heartbeat'),
      control_generation: z.number().int().min(1).optional(),
    })
    .strict(),
  DesktopWireObservationSchema.extend({
    type: z.literal('observe_result'),
    request_id: z.string().min(1).max(128),
  }).strict(),
  z
    .object({
      type: z.literal('action_result'),
      request_id: z.string().min(1).max(128),
      ok: z.boolean(),
      error_code: DesktopAgentErrorCodeSchema.optional(),
      message: z.string().max(512).optional(),
      control_generation: z.number().int().min(1).optional(),
      foreground_app: z.string().max(256).optional(),
      observation: DesktopWireObservationSchema.optional(),
      windows: z.array(DesktopVisibleWindowSchema).max(40).optional(),
      completed_steps: z.number().int().min(0).max(6).optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal('human_takeover'),
      reason: z.string().trim().min(1).max(128),
      control_generation: z.number().int().min(1),
    })
    .strict(),
  z
    .object({
      type: z.literal('hotkey_kill'),
      control_generation: z.number().int().min(1),
    })
    .strict(),
  z
    .object({
      type: z.literal('overlay_ack'),
      request_id: z.string().min(1).max(128),
      ok: z.boolean(),
      rendered_count: z.number().int().min(0).max(64),
      cleared: z.boolean().optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal('skydive_audio_in'),
      session_id: z.string().min(1).max(128),
      pcm16_base64: z.string().min(1).max(256_000),
      sample_rate: z.union([z.literal(16000), z.literal(24000)]),
    })
    .strict(),
  z
    .object({
      type: z.literal('skydive_audio_end'),
      session_id: z.string().min(1).max(128),
    })
    .strict(),
  z
    .object({
      type: z.literal('skydive_video_frame'),
      session_id: z.string().min(1).max(128),
      display_id: z.string().trim().min(1).max(64),
      width: z.number().int().min(1).max(2560),
      height: z.number().int().min(1).max(2560),
      foreground_app: z.string().max(256),
      jpeg_base64: z.string().min(1).max(1_500_000),
    })
    .strict(),
  z
    .object({
      type: z.literal('skydive_barge_in'),
      session_id: z.string().min(1).max(128),
    })
    .strict(),
  z
    .object({
      type: z.literal('skydive_blocked'),
      session_id: z.string().min(1).max(128),
      error_code: z.enum(['DESKTOP_APP_BLOCKED', 'DESKTOP_ELEVATED_WINDOW_BLOCKED']),
      foreground_app: z.string().max(256),
    })
    .strict(),
  z
    .object({
      type: z.literal('skydive_confirm_decision'),
      session_id: z.string().min(1).max(128),
      approval_id: uuid,
      presentation_hash: z.string().regex(/^[a-f0-9]{64}$/u),
      decision: z.enum(['approve', 'deny']),
    })
    .strict(),
  z
    .object({
      type: z.literal('skydive_resume_control'),
      session_id: z.string().min(1).max(128),
      control_generation: z.number().int().min(1),
    })
    .strict(),
]);

export const DesktopActionEventKindSchema = z.enum([
  'action',
  'overlay',
  'approval_wait',
  'human_takeover',
  'blocked',
  'session_end',
]);

export const DesktopActionEventViewSchema = z
  .object({
    id: uuid,
    session_id: uuid,
    seq: z.number().int().min(1),
    kind: DesktopActionEventKindSchema,
    foreground_app: z.string().nullable(),
    summary: z.record(z.string(), z.unknown()),
    outcome: z.string(),
    created_at: timestamp,
  })
  .strict();

export const DesktopAuditListSchema = z
  .object({
    items: z.array(DesktopActionEventViewSchema),
  })
  .strict();

export const DesktopSessionViewSchema = z
  .object({
    id: uuid,
    device_id: uuid,
    run_id: uuid.nullable(),
    mode: DesktopSessionModeSchema,
    control_generation: z.number().int().min(1),
    status: DesktopSessionStatusSchema,
    started_at: timestamp,
    ended_at: timestamp.nullable(),
  })
  .strict();

export const DesktopSessionListSchema = z
  .object({
    items: z.array(DesktopSessionViewSchema),
  })
  .strict();

export const DesktopSkydiveStartSchema = z
  .object({
    device_id: uuid,
    provider_id: uuid,
    mode: z.enum(['skydive_guide', 'skydive_act']).default('skydive_guide'),
    app_scope: z.array(z.string().trim().min(1).max(128)).max(32).optional(),
    max_duration_sec: z.number().int().min(30).max(7200).default(600),
  })
  .strict();

export const DesktopSkydiveBudgetSchema = z
  .object({
    max_duration_sec: z.number().int().min(1),
    daily_limit_sec: z.number().int().min(1),
    daily_used_sec: z.number().int().min(0),
    remaining_daily_sec: z.number().int().min(0),
  })
  .strict();

export const DesktopSkydiveSessionResponseSchema = z
  .object({
    session: DesktopSessionViewSchema,
    budget: DesktopSkydiveBudgetSchema,
    protocol: z.enum(['openai_realtime_ws', 'gemini_live_ws']),
    model: z.string().min(1).max(512),
  })
  .strict();

export const DesktopSessionEndBodySchema = z
  .object({
    reason: z.string().trim().min(1).max(128).optional(),
  })
  .strict();

export const DesktopSessionEndResponseSchema = z
  .object({
    ended: z.literal(true),
    session: DesktopSessionViewSchema,
  })
  .strict();

const sha256Digest = z.string().regex(/^[a-f0-9]{64}$/u);

/**
 * Standalone per-message input for initiating a turn-based `desktop_use` Run.
 * Always bound to one paired device and an optional list of permitted process names.
 */
export const DesktopUseRunInputSchema = z
  .object({
    device_id: uuid,
    app_scope: z.array(z.string().trim().min(1).max(128)).max(32).optional(),
  })
  .strict();

const DesktopToolRiskFields = {
  target_label: z.string().trim().min(1).max(160).optional(),
  risk_hint: z.enum(['normal', 'high']).optional(),
} as const;

export const DesktopUseBatchStepSchema = z.discriminatedUnion('type', [
  z
    .object({
      type: z.enum(['click', 'double_click', 'right_click', 'move']),
      ...DesktopPointerActionFields,
      ...DesktopToolRiskFields,
    })
    .strict(),
  z
    .object({
      type: z.enum(['click_element', 'double_click_element']),
      ...DesktopElementActionFields,
      ...DesktopToolRiskFields,
    })
    .strict(),
  z
    .object({
      type: z.literal('drag'),
      ...DesktopDragActionFields,
      ...DesktopToolRiskFields,
    })
    .strict(),
  z
    .object({
      type: z.literal('scroll'),
      ...DesktopScrollActionFields,
    })
    .strict(),
  z
    .object({
      type: z.literal('type_text'),
      ...DesktopTypeTextActionFields,
      ...DesktopToolRiskFields,
    })
    .strict(),
  z
    .object({
      type: z.literal('press_key'),
      ...DesktopPressKeyActionFields,
      ...DesktopToolRiskFields,
    })
    .strict(),
  z
    .object({
      type: z.literal('wait'),
      ...DesktopWaitActionFields,
    })
    .strict(),
  z
    .object({
      type: z.literal('open_url'),
      ...DesktopOpenUrlActionFields,
      risk_hint: DesktopToolRiskFields.risk_hint,
    })
    .strict(),
  z
    .object({
      type: z.literal('launch_app'),
      ...DesktopLaunchAppActionFields,
      risk_hint: DesktopToolRiskFields.risk_hint,
    })
    .strict(),
  z
    .object({
      type: z.literal('focus_window'),
      ...DesktopFocusWindowActionFields,
    })
    .strict(),
]);

/**
 * Model-facing tool input contract for turn-based `desktop_use`.
 * Uses 0–1000 normalized display coordinates, Set-of-Mark element_id, and OS shortcuts.
 */
export const DesktopUseActionSchema = z.discriminatedUnion('type', [
  z
    .object({
      type: z.literal('observe'),
      display_id: z.string().trim().min(1).max(64).optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal('zoom'),
      display_id: z.string().trim().min(1).max(64).optional(),
      x_norm: z.number().min(0).max(1000),
      y_norm: z.number().min(0).max(1000),
      width_norm: z.number().min(20).max(1000),
      height_norm: z.number().min(20).max(1000),
    })
    .strict(),
  z
    .object({
      type: z.literal('list_windows'),
    })
    .strict(),
  ...DesktopUseBatchStepSchema.options,
  z
    .object({
      type: z.literal('batch'),
      steps: z.array(DesktopUseBatchStepSchema).min(1).max(6),
    })
    .strict(),
  z.object({ type: z.literal('release') }).strict(),
]);

export const DesktopApprovalReasonSchema = z.enum(['high_risk_action', 'out_of_scope_app']);

export const DesktopApprovalReferenceSchema = z
  .object({
    approval_id: uuid,
    session_id: uuid,
    presentation_hash: sha256Digest,
    control_generation: z.number().int().min(1),
    reason: DesktopApprovalReasonSchema,
    foreground_app: z.string().max(256).nullable(),
    action_summary: z.string().min(1).max(256),
  })
  .strict();

export const DesktopApprovalDecisionSchema = DesktopApprovalReferenceSchema.extend({
  kind: z.literal('desktop'),
  status: z.enum(['pending', 'approved', 'rejected']),
});

export const DesktopApprovalPayloadSchema = z
  .object({
    kind: z.literal('desktop_approval'),
    approval: DesktopApprovalReferenceSchema,
  })
  .strict();

export const DesktopApprovalDecideBodySchema = z
  .object({
    presentation_hash: sha256Digest,
    decision: z.enum(['approve', 'deny']),
  })
  .strict();

export const DesktopApprovalDecideResponseSchema = z
  .object({
    approval_id: uuid,
    session_id: uuid,
    status: z.enum(['approved', 'rejected']),
    control_generation: z.number().int().min(1),
  })
  .strict();

export const DesktopSanitizedObservationFields = {
  capture_id: z.string().min(1).max(128),
  display_id: z.string().min(1).max(64),
  width: z.number().int().min(1).max(8192),
  height: z.number().int().min(1).max(8192),
  scale_factor: z.number().positive().max(8),
  foreground_app: z.string().max(256),
  foreground_title: z.string().max(512),
  screenshot_captured: z.boolean(),
  elements: z.array(DesktopUiElementSchema).max(80).optional(),
} as const;

export const DesktopSanitizedObservationSchema = z
  .object(DesktopSanitizedObservationFields)
  .strict();

/**
 * Accepted immutable `desktop_use` tool payload persisted in `tool_invocations`.
 * Raw screenshot base64 bytes are explicitly excluded so PG and snapshot v4 stay image-free.
 */
export const DesktopUsePayloadSchema = z
  .object({
    kind: z.literal('desktop_use'),
    session_id: uuid,
    control_generation: z.number().int().min(1),
    result: z.discriminatedUnion('kind', [
      z
        .object({
          kind: z.literal('observation'),
          ...DesktopSanitizedObservationFields,
        })
        .strict(),
      z
        .object({
          kind: z.literal('action'),
          action: DesktopActionKindSchema,
          foreground_app: z.string().max(256).optional(),
          observation: DesktopSanitizedObservationSchema.optional(),
          windows: z.array(DesktopVisibleWindowSchema).max(40).optional(),
          completed_steps: z.number().int().min(0).max(6).optional(),
        })
        .strict(),
      z
        .object({
          kind: z.literal('stale'),
          reason: z.string().max(128).optional(),
        })
        .strict(),
      z
        .object({
          kind: z.literal('human_takeover'),
          control_generation: z.number().int().min(1),
        })
        .strict(),
      z
        .object({
          kind: z.literal('blocked'),
          code: z.enum(['DESKTOP_ELEVATED_WINDOW_BLOCKED', 'DESKTOP_APP_BLOCKED']),
          foreground_app: z.string().max(256).optional(),
          message: z.string().max(512).optional(),
        })
        .strict(),
      z
        .object({
          kind: z.literal('released'),
          action: DesktopActionKindSchema,
          foreground_app: z.string().max(256).optional(),
          observation: DesktopSanitizedObservationSchema.optional(),
          completed_steps: z.number().int().min(0).max(6).optional(),
        })
        .strict(),
    ]),
    released_approval_id: uuid.optional(),
  })
  .strict();

export type DesktopUiElement = z.infer<typeof DesktopUiElementSchema>;
export type DesktopVisibleWindow = z.infer<typeof DesktopVisibleWindowSchema>;
export type DesktopCropRegion = z.infer<typeof DesktopCropRegionSchema>;
export type DesktopSingleActionPayload = z.infer<typeof DesktopSingleActionPayloadSchema>;
export type DesktopWireObservation = z.infer<typeof DesktopWireObservationSchema>;
export type DesktopUseBatchStep = z.infer<typeof DesktopUseBatchStepSchema>;

export type DesktopPlatform = z.infer<typeof DesktopPlatformSchema>;
export type DesktopDeviceStatus = z.infer<typeof DesktopDeviceStatusSchema>;
export type DesktopSessionMode = z.infer<typeof DesktopSessionModeSchema>;
export type DesktopSessionStatus = z.infer<typeof DesktopSessionStatusSchema>;
export type DesktopDeviceCreateInput = z.infer<typeof DesktopDeviceCreateSchema>;
export type DesktopDeviceView = z.infer<typeof DesktopDeviceViewSchema>;
export type DesktopDeviceCreated = z.infer<typeof DesktopDeviceCreatedSchema>;
export type DesktopDeviceList = z.infer<typeof DesktopDeviceListSchema>;
export type DesktopDeviceRevoked = z.infer<typeof DesktopDeviceRevokedSchema>;
export type DesktopActionPayload = z.infer<typeof DesktopActionPayloadSchema>;
export type DesktopOverlayColor = z.infer<typeof DesktopOverlayColorSchema>;
export type DesktopOverlayPrimitive = z.infer<typeof DesktopOverlayPrimitiveSchema>;
export type DesktopServerMessage = z.infer<typeof DesktopServerMessageSchema>;
export type DesktopAgentMessage = z.infer<typeof DesktopAgentMessageSchema>;
export type DesktopActionEventKind = z.infer<typeof DesktopActionEventKindSchema>;
export type DesktopActionEventView = z.infer<typeof DesktopActionEventViewSchema>;
export type DesktopAuditList = z.infer<typeof DesktopAuditListSchema>;
export type DesktopSessionView = z.infer<typeof DesktopSessionViewSchema>;
export type DesktopSessionList = z.infer<typeof DesktopSessionListSchema>;
export type DesktopSkydiveStartInput = z.infer<typeof DesktopSkydiveStartSchema>;
export type DesktopSkydiveBudget = z.infer<typeof DesktopSkydiveBudgetSchema>;
export type DesktopSkydiveSessionResponse = z.infer<typeof DesktopSkydiveSessionResponseSchema>;
export type DesktopSessionEndBody = z.infer<typeof DesktopSessionEndBodySchema>;
export type DesktopSessionEndResponse = z.infer<typeof DesktopSessionEndResponseSchema>;
export type DesktopUseRunInput = z.infer<typeof DesktopUseRunInputSchema>;
export type DesktopUseAction = z.infer<typeof DesktopUseActionSchema>;
export type DesktopApprovalReason = z.infer<typeof DesktopApprovalReasonSchema>;
export type DesktopApprovalReference = z.infer<typeof DesktopApprovalReferenceSchema>;
export type DesktopApprovalDecision = z.infer<typeof DesktopApprovalDecisionSchema>;
export type DesktopApprovalPayload = z.infer<typeof DesktopApprovalPayloadSchema>;
export type DesktopApprovalDecideBody = z.infer<typeof DesktopApprovalDecideBodySchema>;
export type DesktopApprovalDecideResponse = z.infer<typeof DesktopApprovalDecideResponseSchema>;
export type DesktopUsePayload = z.infer<typeof DesktopUsePayloadSchema>;

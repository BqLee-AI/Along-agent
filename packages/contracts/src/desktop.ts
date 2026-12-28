import { z } from 'zod';

const uuid = z.string().uuid();
const timestamp = z.string().datetime();
const sha256Digest = z.string().regex(/^[a-f0-9]{64}$/u);

/**
 * Distinct token prefix for Windows/desktop companion agents so desktop
 * credentials are physically separated from browser extension tokens (`along_ext_`).
 */
export const DESKTOP_TOKEN_PREFIX = 'along_dsk_';
export const DESKTOP_TOKEN_PATTERN = /^along_dsk_[A-Za-z0-9_-]{43}$/;

const DesktopPlatformSchema = z.enum(['windows']);
const DesktopDeviceStatusSchema = z.enum(['active', 'revoked']);
const DesktopSessionModeSchema = z.enum(['turn_based', 'skydive_guide', 'skydive_act']);
const DesktopSessionStatusSchema = z.enum(['active', 'paused_by_human', 'ended', 'revoked']);

const DesktopDeviceNameSchema = z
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

const DesktopDeviceViewSchema = z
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

const DesktopCropRegionSchema = z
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
 * agent WS wire schema (`kind`) and API tool invocation schema (`type`) stay in sync.
 */
export const DesktopActionFieldShapes = {
  pointer: {
    display_id: z.string().trim().min(1).max(64).default('DISPLAY1'),
    x_norm: z.number().min(0).max(1000),
    y_norm: z.number().min(0).max(1000),
    capture_id: z.string().trim().min(1).max(128).optional(),
  },
  element: {
    element_id: z.number().int().min(1).max(200),
    capture_id: z.string().trim().min(1).max(128).optional(),
  },
  drag: {
    display_id: z.string().trim().min(1).max(64).default('DISPLAY1'),
    from_x_norm: z.number().min(0).max(1000),
    from_y_norm: z.number().min(0).max(1000),
    to_x_norm: z.number().min(0).max(1000),
    to_y_norm: z.number().min(0).max(1000),
    capture_id: z.string().trim().min(1).max(128).optional(),
  },
  scroll: {
    display_id: z.string().trim().min(1).max(64).default('DISPLAY1'),
    x_norm: z.number().min(0).max(1000),
    y_norm: z.number().min(0).max(1000),
    delta_x: z.number().int().min(-5000).max(5000).default(0),
    delta_y: z.number().int().min(-5000).max(5000),
  },
  typeText: {
    text: z.string().min(1).max(2000),
  },
  pressKey: {
    key: z.string().trim().min(1).max(64),
    modifiers: z
      .array(z.enum(['ctrl', 'alt', 'shift', 'win']))
      .max(4)
      .default([]),
  },
  wait: {
    ms: z.number().int().min(50).max(10_000),
  },
  openUrl: {
    url: z.string().trim().min(8).max(2048),
  },
  launchApp: {
    app: z.string().trim().min(1).max(128),
  },
  focusWindow: {
    process: z.string().trim().min(1).max(128).optional(),
    title: z.string().trim().min(1).max(160).optional(),
  },
} as const;

const DesktopSingleActionPayloadSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.enum(['click', 'double_click', 'right_click', 'move']),
      ...DesktopActionFieldShapes.pointer,
    })
    .strict(),
  z
    .object({
      kind: z.enum(['click_element', 'double_click_element']),
      ...DesktopActionFieldShapes.element,
    })
    .strict(),
  z
    .object({
      kind: z.literal('drag'),
      ...DesktopActionFieldShapes.drag,
    })
    .strict(),
  z
    .object({
      kind: z.literal('scroll'),
      ...DesktopActionFieldShapes.scroll,
    })
    .strict(),
  z
    .object({
      kind: z.literal('type_text'),
      ...DesktopActionFieldShapes.typeText,
    })
    .strict(),
  z
    .object({
      kind: z.literal('press_key'),
      ...DesktopActionFieldShapes.pressKey,
    })
    .strict(),
  z
    .object({
      kind: z.literal('wait'),
      ...DesktopActionFieldShapes.wait,
    })
    .strict(),
  z
    .object({
      kind: z.literal('open_url'),
      ...DesktopActionFieldShapes.openUrl,
    })
    .strict(),
  z
    .object({
      kind: z.literal('launch_app'),
      ...DesktopActionFieldShapes.launchApp,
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
      ...DesktopActionFieldShapes.focusWindow,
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

const DesktopOverlayColorSchema = z.enum(['accent', 'warning', 'danger', 'success']);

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
      presentation_hash: sha256Digest,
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

const DesktopAgentErrorCodeSchema = z.enum([
  'DESKTOP_CONTROL_TAKEN_OVER',
  'DESKTOP_ELEVATED_WINDOW_BLOCKED',
  'DESKTOP_APP_BLOCKED',
  'DESKTOP_MODE_ACTION_FORBIDDEN',
  'DESKTOP_STALE_CAPTURE',
  'DESKTOP_ACTION_FAILED',
]);

const DesktopWireObservationSchema = z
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
      presentation_hash: sha256Digest,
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

const DesktopActionEventKindSchema = z.enum([
  'action',
  'overlay',
  'approval_wait',
  'human_takeover',
  'blocked',
  'session_end',
]);

const DesktopActionEventViewSchema = z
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

const DesktopSessionViewSchema = z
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

const DesktopSkydiveBudgetSchema = z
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

export type DesktopUiElement = z.infer<typeof DesktopUiElementSchema>;
export type DesktopSingleActionPayload = z.infer<typeof DesktopSingleActionPayloadSchema>;
export type DesktopWireObservation = z.infer<typeof DesktopWireObservationSchema>;
export type DesktopPlatform = z.infer<typeof DesktopPlatformSchema>;
export type DesktopSessionMode = z.infer<typeof DesktopSessionModeSchema>;
export type DesktopSessionStatus = z.infer<typeof DesktopSessionStatusSchema>;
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
export type DesktopSessionView = z.infer<typeof DesktopSessionViewSchema>;
export type DesktopSessionList = z.infer<typeof DesktopSessionListSchema>;
export type DesktopSkydiveSessionResponse = z.infer<typeof DesktopSkydiveSessionResponseSchema>;
export type DesktopSessionEndResponse = z.infer<typeof DesktopSessionEndResponseSchema>;
export type DesktopApprovalDecideResponse = z.infer<typeof DesktopApprovalDecideResponseSchema>;

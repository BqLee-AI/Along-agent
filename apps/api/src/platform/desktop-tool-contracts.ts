import { z } from 'zod';
import {
  DesktopActionFieldShapes,
  DesktopActionKindSchema,
  DesktopUiElementSchema,
  DesktopVisibleWindowSchema,
} from '@along/contracts';

const uuid = z.string().uuid();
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
      ...DesktopActionFieldShapes.pointer,
      ...DesktopToolRiskFields,
    })
    .strict(),
  z
    .object({
      type: z.enum(['click_element', 'double_click_element']),
      ...DesktopActionFieldShapes.element,
      ...DesktopToolRiskFields,
    })
    .strict(),
  z
    .object({
      type: z.literal('drag'),
      ...DesktopActionFieldShapes.drag,
      ...DesktopToolRiskFields,
    })
    .strict(),
  z
    .object({
      type: z.literal('scroll'),
      ...DesktopActionFieldShapes.scroll,
    })
    .strict(),
  z
    .object({
      type: z.literal('type_text'),
      ...DesktopActionFieldShapes.typeText,
      ...DesktopToolRiskFields,
    })
    .strict(),
  z
    .object({
      type: z.literal('press_key'),
      ...DesktopActionFieldShapes.pressKey,
      ...DesktopToolRiskFields,
    })
    .strict(),
  z
    .object({
      type: z.literal('wait'),
      ...DesktopActionFieldShapes.wait,
    })
    .strict(),
  z
    .object({
      type: z.literal('open_url'),
      ...DesktopActionFieldShapes.openUrl,
      risk_hint: DesktopToolRiskFields.risk_hint,
    })
    .strict(),
  z
    .object({
      type: z.literal('launch_app'),
      ...DesktopActionFieldShapes.launchApp,
      risk_hint: DesktopToolRiskFields.risk_hint,
    })
    .strict(),
  z
    .object({
      type: z.literal('focus_window'),
      ...DesktopActionFieldShapes.focusWindow,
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

const DesktopSanitizedObservationFields = {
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

const DesktopSanitizedObservationSchema = z.object(DesktopSanitizedObservationFields).strict();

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

export type DesktopUseBatchStep = z.infer<typeof DesktopUseBatchStepSchema>;
export type DesktopUseAction = z.infer<typeof DesktopUseActionSchema>;
export type DesktopApprovalReason = z.infer<typeof DesktopApprovalReasonSchema>;
export type DesktopApprovalReference = z.infer<typeof DesktopApprovalReferenceSchema>;
export type DesktopApprovalDecision = z.infer<typeof DesktopApprovalDecisionSchema>;
export type DesktopApprovalPayload = z.infer<typeof DesktopApprovalPayloadSchema>;
export type DesktopUsePayload = z.infer<typeof DesktopUsePayloadSchema>;

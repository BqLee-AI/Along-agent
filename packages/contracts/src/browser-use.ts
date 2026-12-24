import { z } from 'zod';

const uuid = z.string().uuid();
const digest = z.string().regex(/^[a-f0-9]{64}$/u);
export const BrowserUseUrlSchema = z
  .string()
  .max(2048)
  .refine((value) => {
    if (!/^https:\/\/[^/]+/iu.test(value) || /[\\\s]/u.test(value)) return false;
    const authority = /^https:\/\/([^/?#]+)/iu.exec(value)?.[1];
    const url = URL.parse(value);
    return url?.protocol === 'https:' && !url.port && !authority?.includes('@');
  }, 'expected a public HTTPS address');
export const BrowserOriginSchema = BrowserUseUrlSchema.refine(
  (url) => URL.parse(url)?.origin === url,
  'expected a public HTTPS origin',
);
export const BrowserResourceTypeSchema = z.enum(['Image', 'Font', 'Stylesheet', 'Script', 'Media']);
export const BrowserBlockedResourceSchema = z
  .object({
    origin: BrowserOriginSchema,
    url: BrowserUseUrlSchema,
    type: BrowserResourceTypeSchema,
  })
  .strict()
  .refine((item) => URL.parse(item.url)?.origin === item.origin, 'resource origin mismatch');
export type BrowserBlockedResource = z.infer<typeof BrowserBlockedResourceSchema>;
export const BrowserResourceGrantItemSchema = z
  .object({
    origin: BrowserOriginSchema,
    url: BrowserUseUrlSchema,
  })
  .strict()
  .refine((item) => URL.parse(item.url)?.origin === item.origin, 'resource origin mismatch');
export type BrowserResourceGrantItem = z.infer<typeof BrowserResourceGrantItemSchema>;

const target = { ref: z.string().min(1).max(80) };
// Chromium returns an opaque target ID, not a UUID.
const tab = { tab: z.string().min(1).max(36) };
const value = { value: z.string().max(2000) };

export const BrowserPressKeySchema = z.enum([
  'Enter',
  'Tab',
  'Escape',
  'Space',
  'ArrowDown',
  'ArrowUp',
  'ArrowLeft',
  'ArrowRight',
  'Backspace',
  'Delete',
  'Home',
  'End',
  'PageUp',
  'PageDown',
  'Control+a',
  'Meta+a',
  'Shift+Tab',
]);
export const BrowserScrollDirectionSchema = z.enum(['up', 'down', 'left', 'right']);
export const BrowserObserveModeSchema = z.enum(['full', 'interactive', 'text']);
export const BrowserExtractKindSchema = z.enum(['tables', 'links', 'lists']);
export const BrowserDialogSchema = z
  .object({
    type: z.enum(['alert', 'confirm', 'prompt', 'beforeunload']),
    message: z.string().max(512),
  })
  .strict();

export const BrowserBatchStepSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('click'), ...target }).strict(),
  z.object({ type: z.literal('hover'), ...target }).strict(),
  z.object({ type: z.literal('fill'), ...target, ...value }).strict(),
  z.object({ type: z.literal('select'), ...target, ...value }).strict(),
  z
    .object({
      type: z.literal('press'),
      key: BrowserPressKeySchema,
      ref: target.ref.optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal('scroll'),
      direction: BrowserScrollDirectionSchema,
      ref: target.ref.optional(),
    })
    .strict(),
]);
export type BrowserBatchStep = z.infer<typeof BrowserBatchStepSchema>;

const BrowserUseActionUnionSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('start') }).strict(),
  z
    .object({
      type: z.literal('observe'),
      screenshot: z.boolean().optional(),
      mode: BrowserObserveModeSchema.optional(),
      max_elements: z.number().int().min(1).max(140).optional(),
      text_offset: z.number().int().min(0).max(100_000).optional(),
    })
    .strict(),
  z.object({ type: z.literal('navigate'), url: BrowserUseUrlSchema }).strict(),
  z.object({ type: z.literal('back') }).strict(),
  z.object({ type: z.literal('forward') }).strict(),
  z.object({ type: z.literal('reload') }).strict(),
  z.object({ type: z.literal('tabs') }).strict(),
  z.object({ type: z.literal('new_tab'), url: BrowserUseUrlSchema.optional() }).strict(),
  z.object({ type: z.literal('wait_for_user') }).strict(),
  z.object({ type: z.literal('switch_tab'), ...tab }).strict(),
  z.object({ type: z.literal('close_tab'), ...tab }).strict(),
  z.object({ type: z.literal('click'), ...target }).strict(),
  z.object({ type: z.literal('hover'), ...target }).strict(),
  z.object({ type: z.literal('fill'), ...target, ...value }).strict(),
  z.object({ type: z.literal('select'), ...target, ...value }).strict(),
  z
    .object({
      type: z.literal('press'),
      key: BrowserPressKeySchema,
      ref: target.ref.optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal('scroll'),
      direction: BrowserScrollDirectionSchema,
      ref: target.ref.optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal('wait_for'),
      text: z.string().min(1).max(200).optional(),
      ref_gone: target.ref.optional(),
      timeout_ms: z.number().int().min(100).max(10_000).optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal('dialog'),
      accept: z.boolean(),
      prompt_text: z.string().max(500).optional(),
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
  z.object({ type: z.literal('release') }).strict(),
]);

export const BrowserUseActionSchema = BrowserUseActionUnionSchema.superRefine((action, ctx) => {
  if (action.type === 'wait_for' && action.text === undefined && action.ref_gone === undefined) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'wait_for requires text or ref_gone',
    });
  }
});
export type BrowserUseAction = z.infer<typeof BrowserUseActionSchema>;

export const BrowserApprovalReferenceSchema = z
  .object({ approval_id: uuid, presentation_hash: digest })
  .strict();
export const BrowserApprovalDecisionSchema = BrowserApprovalReferenceSchema.extend({
  kind: z.literal('browser'),
  status: z.enum(['pending', 'approved', 'rejected']),
});
export const BrowserApprovalPayloadSchema = z
  .object({ kind: z.literal('browser_approval'), approval: BrowserApprovalReferenceSchema })
  .strict();

export const BrowserUsePayloadSchema = z
  .object({
    kind: z.literal('browser_use'),
    result: z.discriminatedUnion('kind', [
      z
        .object({
          kind: z.literal('snapshot'),
          url: z.string().max(2048),
          title: z.string().max(1024),
          elements: z
            .array(
              z
                .object({
                  ...target,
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
          // Legacy decode-only field for historical rows; new observations strip base64 before PG/snapshot persistence.
          screenshot: z
            .string()
            .max(160000)
            .regex(/^iVBORw0KGgo[A-Za-z0-9+/]+={0,2}$/u)
            .optional(),
        })
        .strict(),
      z
        .object({
          kind: z.literal('extract'),
          extract_kind: BrowserExtractKindSchema,
          url: z.string().max(2048),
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
        .strict(),
      z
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
              'error',
            ])
            .optional(),
          dialog: BrowserDialogSchema.optional(),
        })
        .strict(),
      z
        .object({
          kind: z.literal('tabs'),
          tabs: z
            .array(
              z
                .object({
                  ...tab,
                  url: z.string().max(2048),
                  title: z.string().max(1024),
                  active: z.boolean(),
                })
                .strict(),
            )
            .max(12),
        })
        .strict(),
      z
        .object({
          kind: z.literal('action'),
          matched: z.boolean().optional(),
          dialog: BrowserDialogSchema.optional(),
        })
        .strict(),
      z.object({ kind: z.literal('stale') }).strict(),
      z.object({ kind: z.literal('private_document') }).strict(),
      // Local single-tab lease stopped because the controlled tab navigated to an unauthorized origin.
      z
        .object({
          kind: z.literal('origin_changed'),
          origin: z.string().max(512),
          url: z.string().max(4096),
          title: z.string().max(1024).optional(),
        })
        .strict(),
      z
        .object({ kind: z.literal('released'), status: z.number().int().min(100).max(599) })
        .strict(),
    ]),
    released_approval_id: uuid.optional(),
    blocked_origin: z.string().max(2048).optional(),
    file: z
      .object({ id: uuid, name: z.string().min(1).max(255) })
      .strict()
      .optional(),
  })
  .strict();
export type BrowserUsePayload = z.infer<typeof BrowserUsePayloadSchema>;
export type BrowserApprovalPayload = z.infer<typeof BrowserApprovalPayloadSchema>;

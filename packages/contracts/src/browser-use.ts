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
export const BrowserUseActionSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('start') }).strict(),
  z.object({ type: z.literal('observe'), screenshot: z.boolean().optional() }).strict(),
  z.object({ type: z.literal('navigate'), url: BrowserUseUrlSchema }).strict(),
  z.object({ type: z.literal('back') }).strict(),
  z.object({ type: z.literal('tabs') }).strict(),
  z.object({ type: z.literal('new_tab'), url: BrowserUseUrlSchema.optional() }).strict(),
  z.object({ type: z.literal('wait_for_user') }).strict(),
  z.object({ type: z.literal('switch_tab'), ...tab }).strict(),
  z.object({ type: z.literal('close_tab'), ...tab }).strict(),
  z.object({ type: z.literal('click'), ...target }).strict(),
  z.object({ type: z.literal('fill'), ...target, ...value }).strict(),
  z.object({ type: z.literal('select'), ...target, ...value }).strict(),
  z
    .object({
      type: z.literal('press'),
      key: z.enum([
        'Enter',
        'Tab',
        'Escape',
        'Space',
        'ArrowDown',
        'ArrowUp',
        'ArrowLeft',
        'ArrowRight',
      ]),
      ref: target.ref.optional(),
    })
    .strict(),
  z.object({ type: z.literal('scroll'), direction: z.enum(['up', 'down']) }).strict(),
  z.object({ type: z.literal('release') }).strict(),
]);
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
                })
                .strict(),
            )
            .max(160),
          text: z.string().max(16000),
          screenshot: z
            .string()
            .max(160000)
            .regex(/^iVBORw0KGgo[A-Za-z0-9+/]+={0,2}$/u)
            .optional(),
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
      z.object({ kind: z.literal('action') }).strict(),
      z.object({ kind: z.literal('stale') }).strict(),
      z.object({ kind: z.literal('private_document') }).strict(),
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

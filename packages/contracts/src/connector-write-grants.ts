import { z } from 'zod';

export const EmailWriteTlsModeSchema = z.enum(['smtps', 'starttls']);
export type EmailWriteTlsMode = z.infer<typeof EmailWriteTlsModeSchema>;

export const EmailWriteGrantErrorCodeSchema = z.enum([
  'authentication',
  'timeout',
  'tls',
  'connection',
  'blocked_address',
  'protocol',
]);
export type EmailWriteGrantErrorCode = z.infer<typeof EmailWriteGrantErrorCodeSchema>;

/** Read-only view of an independent SMTP write grant. Never exposes credentials or ciphertext. */
export const EmailWriteGrantViewSchema = z.strictObject({
  connectionId: z.string().uuid(),
  purpose: z.literal('email_send'),
  senderAddress: z.string().min(3).max(320),
  smtpHost: z.string().min(1).max(255),
  smtpPort: z.number().int().min(1).max(65535),
  tlsMode: EmailWriteTlsModeSchema,
  hasCredential: z.boolean(),
  status: z.enum(['connected', 'revoked']),
  revision: z.string().uuid(),
  writeGrantRevision: z.string().uuid(),
  lastVerifiedAt: z.string().datetime().nullable(),
  lastErrorCode: EmailWriteGrantErrorCodeSchema.nullable(),
  updatedAt: z.string().datetime(),
});
export type EmailWriteGrantView = z.infer<typeof EmailWriteGrantViewSchema>;

export const OfficeWritePurposeSchema = z.enum(['calendar_write', 'document_write']);
export type OfficeWritePurpose = z.infer<typeof OfficeWritePurposeSchema>;

export const OfficeWriteGrantStatusSchema = z.enum([
  'disconnected',
  'connected',
  'reconnect',
  'permission_denied',
]);
export type OfficeWriteGrantStatus = z.infer<typeof OfficeWriteGrantStatusSchema>;

/** Read-only status view for an isolated Feishu write authorization purpose. */
export const OfficeWritePurposeStatusSchema = z.strictObject({
  purpose: OfficeWritePurposeSchema,
  status: OfficeWriteGrantStatusSchema,
  connectionId: z.string().uuid().nullable(),
  grantRevision: z.string().uuid().nullable(),
  displayName: z.string().nullable(),
  scopes: z.array(z.string()),
  updatedAt: z.string().datetime().nullable(),
});
export type OfficeWritePurposeStatus = z.infer<typeof OfficeWritePurposeStatusSchema>;

export const OfficeWriteStatusResponseSchema = z.strictObject({
  ownerId: z.string().uuid(),
  configured: z.boolean(),
  purposes: z.array(OfficeWritePurposeStatusSchema),
});
export type OfficeWriteStatusResponse = z.infer<typeof OfficeWriteStatusResponseSchema>;

import { z } from 'zod';

const uuid = z.string().uuid();

export const McpServerAuthKindSchema = z.enum(['none', 'bearer', 'header']);
export type McpServerAuthKind = z.infer<typeof McpServerAuthKindSchema>;

export const McpServerStatusSchema = z.enum(['active', 'disabled', 'deleted']);
export type McpServerStatus = z.infer<typeof McpServerStatusSchema>;

/** Stable per-owner identifier used in `mcp__<slug>__<tool>` names; never contains `__`. */
export const McpServerSlugSchema = z
  .string()
  .regex(/^[a-z0-9](?:[a-z0-9_-]{0,30}[a-z0-9])?$/, 'invalid mcp server slug')
  .refine((value) => !value.includes('__'), 'slug must not contain double underscores');

const credentialValueSchema = z
  .string()
  .min(1, 'credential must not be empty')
  .max(4096, 'credential exceeds maximum length')
  .refine((value) => !/[\r\n\0]/.test(value), 'credential contains forbidden control characters');

const authHeaderNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(128)
  .refine((value) => /^[A-Za-z0-9-]+$/.test(value), 'invalid auth header name');

export const McpServerCreateSchema = z.strictObject({
  slug: McpServerSlugSchema,
  display_name: z
    .string()
    .trim()
    .min(1)
    .max(120)
    .refine((value) => !/[\r\n\0]/.test(value), 'invalid display name'),
  endpoint_url: z.string().trim().min(8).max(2048),
  auth_kind: McpServerAuthKindSchema,
  auth_header_name: authHeaderNameSchema.nullable().optional(),
  credential: credentialValueSchema.optional(),
});
export type McpServerCreateInput = z.infer<typeof McpServerCreateSchema>;

export const McpServerCredentialUpdateSchema = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('keep') }),
  z.strictObject({ action: z.literal('replace'), value: credentialValueSchema }),
  z.strictObject({ action: z.literal('clear') }),
]);
export type McpServerCredentialUpdate = z.infer<typeof McpServerCredentialUpdateSchema>;

export const McpServerUpdateSchema = z.strictObject({
  expected_revision: z.number().int().positive(),
  display_name: z
    .string()
    .trim()
    .min(1)
    .max(120)
    .refine((value) => !/[\r\n\0]/.test(value), 'invalid display name')
    .optional(),
  endpoint_url: z.string().trim().min(8).max(2048).optional(),
  auth_kind: McpServerAuthKindSchema.optional(),
  auth_header_name: authHeaderNameSchema.nullable().optional(),
  credential: McpServerCredentialUpdateSchema.default({ action: 'keep' }),
});
export type McpServerUpdateInput = z.infer<typeof McpServerUpdateSchema>;

export const McpServerRevisionActionSchema = z.strictObject({
  expected_revision: z.number().int().positive(),
});
export type McpServerRevisionActionInput = z.infer<typeof McpServerRevisionActionSchema>;

export const McpServerSyncInputSchema = z.strictObject({
  expected_revision: z.number().int().positive().optional(),
});
export type McpServerSyncInput = z.infer<typeof McpServerSyncInputSchema>;

export const McpToolUnselectableReasonSchema = z.enum([
  'not_read_only',
  'destructive',
  'unsupported_schema',
  'invalid_model_name',
]);
export type McpToolUnselectableReason = z.infer<typeof McpToolUnselectableReasonSchema>;

const unpairedSurrogatePattern =
  /(?:^|[^\uD800-\uDBFF])[\uDC00-\uDFFF]|[\uD800-\uDBFF](?:$|[^\uDC00-\uDFFF])/;

export const McpOriginalToolNameSchema = z
  .string()
  .min(1)
  .max(256)
  .refine(
    (value) => !/[\r\n\0]/.test(value) && !unpairedSurrogatePattern.test(value),
    'invalid mcp tool name',
  );

export const McpSnapshotToolSchema = z.strictObject({
  original_name: McpOriginalToolNameSchema,
  model_name: z.string().min(1).max(64).nullable(),
  description: z.string().max(8192),
  input_schema: z.record(z.unknown()),
  annotations: z.strictObject({
    read_only_hint: z.boolean().nullable(),
    destructive_hint: z.boolean().nullable(),
    idempotent_hint: z.boolean().nullable(),
    open_world_hint: z.boolean().nullable(),
  }),
  selectable: z.boolean(),
  unselectable_reasons: z.array(McpToolUnselectableReasonSchema),
});
export type McpSnapshotTool = z.infer<typeof McpSnapshotToolSchema>;

export const McpToolSnapshotViewSchema = z.strictObject({
  id: uuid,
  server_id: uuid,
  catalog_revision: z.number().int().positive(),
  grant_revision: z.number().int().positive(),
  catalog_sha256: z.string().regex(/^[a-f0-9]{64}$/),
  synced_at: z.string().datetime({ offset: true }),
  tools: z.array(McpSnapshotToolSchema).max(32),
});
export type McpToolSnapshotView = z.infer<typeof McpToolSnapshotViewSchema>;

export const McpServerViewSchema = z.strictObject({
  id: uuid,
  slug: McpServerSlugSchema,
  display_name: z.string(),
  endpoint_url: z.string(),
  auth_kind: McpServerAuthKindSchema,
  auth_header_name: z.string().nullable(),
  has_credential: z.boolean(),
  status: McpServerStatusSchema,
  revision: z.number().int().positive(),
  grant_revision: z.number().int().positive(),
  latest_catalog_revision: z.number().int().nonnegative(),
  last_synced_at: z.string().datetime({ offset: true }).nullable(),
  last_sync_error_code: z.string().nullable(),
  created_at: z.string().datetime({ offset: true }),
  updated_at: z.string().datetime({ offset: true }),
  latest_snapshot: McpToolSnapshotViewSchema.nullable(),
});
export type McpServerView = z.infer<typeof McpServerViewSchema>;

export const McpServerListSchema = z.strictObject({
  items: z.array(McpServerViewSchema),
});
export type McpServerList = z.infer<typeof McpServerListSchema>;

export const McpServerSyncResultSchema = z.strictObject({
  server: McpServerViewSchema,
  snapshot: McpToolSnapshotViewSchema,
});
export type McpServerSyncResult = z.infer<typeof McpServerSyncResultSchema>;

export const REMOTE_MCP_MAX_BOUND_TOOLS_PER_BOT = 32;

export const PersonalBotMcpBindingSchema = z.strictObject({
  server_id: uuid.transform((id) => id.toLowerCase()),
  catalog_revision: z.number().int().positive().max(2_147_483_647),
  allowed_tools: z
    .array(McpOriginalToolNameSchema)
    .min(1)
    .max(REMOTE_MCP_MAX_BOUND_TOOLS_PER_BOT)
    .refine((names) => new Set(names).size === names.length, 'duplicate allowed mcp tool'),
});
export type PersonalBotMcpBinding = z.infer<typeof PersonalBotMcpBindingSchema>;

export const PersonalBotMcpBindingsSchema = z
  .array(PersonalBotMcpBindingSchema)
  .max(REMOTE_MCP_MAX_BOUND_TOOLS_PER_BOT)
  .refine(
    (bindings) => new Set(bindings.map((binding) => binding.server_id)).size === bindings.length,
    'duplicate mcp server binding',
  );

export const McpModelToolNameSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(/^mcp__[a-z0-9](?:[a-z0-9_-]{0,30}[a-z0-9])?__[a-z0-9_-]+$/);

export const FrozenMcpToolSchema = z.strictObject({
  model_name: McpModelToolNameSchema,
  server_id: uuid,
  server_slug: McpServerSlugSchema,
  grant_revision: z.number().int().positive(),
  catalog_revision: z.number().int().positive(),
  catalog_sha256: z.string().regex(/^[a-f0-9]{64}$/),
  original_name: McpOriginalToolNameSchema,
  description: z.string().max(8192),
  classification: z.literal('read_only'),
  input_schema: z.record(z.unknown()),
});
export type FrozenMcpTool = z.infer<typeof FrozenMcpToolSchema>;

import { z } from 'zod';
import {
  isAllowedPageContextUrl,
  PAGE_CONTEXT_TITLE_MAX_CHARS,
  PAGE_CONTEXT_URL_MAX_CHARS,
} from './page-context.js';

const uuid = z.string().uuid();
const timestamp = z.string().datetime();
export const EXTENSION_PREFILL_REF_PATTERN = /^along_prefill_[A-Za-z0-9_-]{32}$/;

/**
 * Browser extension pairing token names are short, single-line human labels
 * shown in `/devices` and `/activity` (never secret material).
 */
export const ExtensionTokenNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(80)
  .regex(/^[^\p{Cc}]+$/u, 'extension name cannot contain control characters');

export const ExtensionTokenStatusSchema = z.enum(['active', 'revoked']);

export const ExtensionTokenCreateSchema = z
  .object({
    name: ExtensionTokenNameSchema,
  })
  .strict();

export const ExtensionTokenRevokeBodySchema = z.object({}).strict();

/**
 * Minimal read-only metadata returned for paired browser extensions.
 * Plaintext tokens and cryptographic hashes are never exposed in views.
 */
export const ExtensionTokenViewSchema = z
  .object({
    id: uuid,
    name: z.string(),
    status: ExtensionTokenStatusSchema,
    created_at: timestamp,
    last_used_at: timestamp.nullable(),
    revoked_at: timestamp.nullable(),
  })
  .strict();

/** Plaintext token is returned exactly once on issuance with Cache-Control: no-store. */
export const ExtensionTokenCreatedSchema = z
  .object({
    token: z.string().min(1),
    item: ExtensionTokenViewSchema,
  })
  .strict();

export const ExtensionTokenListSchema = z
  .object({
    items: z.array(ExtensionTokenViewSchema),
  })
  .strict();

export const ExtensionTokenRevokedSchema = z
  .object({
    revoked: z.literal(true),
    item: ExtensionTokenViewSchema,
  })
  .strict();

export const ExtensionStandingPrefillCreateSchema = z
  .object({
    botId: uuid,
    title: z.string().trim().min(1).max(PAGE_CONTEXT_TITLE_MAX_CHARS),
    url: z
      .string()
      .trim()
      .min(1)
      .max(PAGE_CONTEXT_URL_MAX_CHARS)
      .refine(isAllowedPageContextUrl, 'standing prefill url must be http or https'),
    output: z.string().trim().max(2000).default(''),
  })
  .strict();

export const ExtensionStandingPrefillCreatedSchema = z
  .object({
    ref: z.string().regex(EXTENSION_PREFILL_REF_PATTERN),
    expiresAt: timestamp,
  })
  .strict();

export type ExtensionTokenStatus = z.infer<typeof ExtensionTokenStatusSchema>;
export type ExtensionTokenCreateInput = z.infer<typeof ExtensionTokenCreateSchema>;
export type ExtensionTokenView = z.infer<typeof ExtensionTokenViewSchema>;
export type ExtensionTokenCreated = z.infer<typeof ExtensionTokenCreatedSchema>;
export type ExtensionTokenList = z.infer<typeof ExtensionTokenListSchema>;
export type ExtensionTokenRevoked = z.infer<typeof ExtensionTokenRevokedSchema>;
export type ExtensionStandingPrefillCreateInput = z.infer<
  typeof ExtensionStandingPrefillCreateSchema
>;
export type ExtensionStandingPrefillCreated = z.infer<typeof ExtensionStandingPrefillCreatedSchema>;

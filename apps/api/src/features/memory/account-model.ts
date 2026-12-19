import {
  isAllowedPageContextUrl,
  ModelSelectionSchema,
  PAGE_CONTEXT_TITLE_MAX_CHARS,
  PAGE_CONTEXT_URL_MAX_CHARS,
} from '@along/contracts';
import { z } from 'zod';
import {
  accountMemoryCategory,
  accountMemoryDisclosureScope,
  accountMemoryFields,
} from './account-store.js';

const id = z.string().uuid();
const revision = z.number().int().positive().safe();
const status = z.enum(['available', 'withdrawn', 'unavailable']);
export const AccountMemoryRefSchema = z.object({ id, revision });
export const AccountMemoryDetailSchema = AccountMemoryRefSchema.extend({
  revisions: z.array(
    z.object({
      revision,
      createdAt: z.string(),
      status,
      disclosureScope: accountMemoryDisclosureScope,
      fields: accountMemoryFields.nullable(),
      evidence: z.array(
        z.discriminatedUnion('kind', [
          z.object({
            kind: z.literal('chat'),
            conversationId: id,
            messageId: id,
            observedAt: z.string(),
          }),
          z.object({
            kind: z.literal('office'),
            sourceId: z.string(),
            version: z.string(),
            paragraphIds: z.array(z.string()),
            observedAt: z.string(),
            document: z.object({ title: z.string(), url: z.string().nullable() }).nullable(),
          }),
          z.object({
            kind: z.literal('webpage'),
            title: z.string(),
            url: z.string(),
            observedAt: z.string(),
          }),
        ]),
      ),
    }),
  ),
});
export const AccountMemoryPageSchema = z.object({
  items: z.array(
    AccountMemoryRefSchema.extend({
      status,
      topic: z.object({ title: z.string(), category: accountMemoryCategory }).nullable(),
    }),
  ),
  nextCursor: id.nullable(),
});
export const AccountMemoryQuerySchema = z.object({ cursor: id.optional() }).strict();
export const AccountMemoryManualSourceSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('chat'),
      conversationId: id,
      messageId: id,
    })
    .strict(),
  z
    .object({
      kind: z.literal('webpage'),
      title: z.string().trim().min(1).max(PAGE_CONTEXT_TITLE_MAX_CHARS),
      url: z
        .string()
        .trim()
        .min(1)
        .max(PAGE_CONTEXT_URL_MAX_CHARS)
        .refine(isAllowedPageContextUrl, 'invalid webpage url'),
    })
    .strict(),
]);
export const AccountMemoryCreateSchema = accountMemoryFields.extend({
  requestId: id,
  source: AccountMemoryManualSourceSchema.optional(),
  disclosureScope: accountMemoryDisclosureScope.optional(),
});
export const AccountMemoryCorrectSchema = accountMemoryFields.extend({
  expectedRevision: revision,
  disclosureScope: accountMemoryDisclosureScope.optional(),
});
export const AccountMemoryForgetSchema = z.object({ expectedRevision: revision }).strict();
export const AccountMemorySettingsSchema = z.object({
  revision: z.number().int().nonnegative(),
  office: z.boolean(),
  chat: z.boolean(),
  binding: ModelSelectionSchema.extend({ version_id: id }).nullable(),
});
export const AccountMemorySaveSettingsSchema = AccountMemorySettingsSchema.omit({
  revision: true,
  binding: true,
})
  .extend({
    expectedRevision: z.number().int().nonnegative().safe(),
    model: ModelSelectionSchema.nullable(),
  })
  .strict();

export const UnifiedMemorySearchResponseSchema = z.object({
  items: z.array(
    z.object({
      ref: z.object({ store: z.enum(['note', 'account']), id, revision }),
      refs: z.array(z.object({ store: z.enum(['note', 'account']), id, revision })),
      matchKind: z.enum(['exact_id', 'literal', 'semantic', 'recent_context']),
      rankTier: z.union([z.literal(0), z.literal(1), z.literal(2)]),
      score: z.number(),
      title: z.string().nullable(),
      scope: z.string().nullable(),
      content: z.string(),
      updatedAt: z.string(),
      disclosureScope: accountMemoryDisclosureScope,
      sourceSummary: z.object({
        kind: z.enum([
          'manual',
          'explicit_chat',
          'compact',
          'learned_chat',
          'learned_office',
          'webpage',
        ]),
        readable: z.boolean(),
      }),
    }),
  ),
  recentBackground: z.array(
    z.object({
      ref: z.object({ store: z.enum(['note', 'account']), id, revision }),
      refs: z.array(z.object({ store: z.enum(['note', 'account']), id, revision })),
      matchKind: z.enum(['exact_id', 'literal', 'semantic', 'recent_context']),
      rankTier: z.union([z.literal(0), z.literal(1), z.literal(2)]),
      score: z.number(),
      title: z.string().nullable(),
      scope: z.string().nullable(),
      content: z.string(),
      updatedAt: z.string(),
      disclosureScope: accountMemoryDisclosureScope,
      sourceSummary: z.object({
        kind: z.enum([
          'manual',
          'explicit_chat',
          'compact',
          'learned_chat',
          'learned_office',
          'webpage',
        ]),
        readable: z.boolean(),
      }),
    }),
  ),
  completeness: z.enum(['complete', 'degraded', 'incomplete']),
  omittedStores: z.array(
    z.object({
      store: z.enum(['note', 'account']),
      reason: z.enum(['policy_blocked', 'binding_mismatch', 'unavailable']),
    }),
  ),
});

export type AccountMemoryPage = z.infer<typeof AccountMemoryPageSchema>;
export type AccountMemoryDetail = z.infer<typeof AccountMemoryDetailSchema>;
export type AccountMemorySettings = z.infer<typeof AccountMemorySettingsSchema>;
export type AccountMemorySaveSettings = z.infer<typeof AccountMemorySaveSettingsSchema>;

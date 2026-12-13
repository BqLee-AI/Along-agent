import { ModelSelectionSchema } from '@along/contracts';
import { z } from 'zod';
import { accountMemoryCategory, accountMemoryFields } from './account-store.js';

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
export const AccountMemoryCreateSchema = accountMemoryFields.extend({ requestId: id });
export const AccountMemoryCorrectSchema = accountMemoryFields.extend({
  expectedRevision: revision,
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

export type AccountMemoryPage = z.infer<typeof AccountMemoryPageSchema>;
export type AccountMemoryDetail = z.infer<typeof AccountMemoryDetailSchema>;
export type AccountMemorySettings = z.infer<typeof AccountMemorySettingsSchema>;
export type AccountMemorySaveSettings = z.infer<typeof AccountMemorySaveSettingsSchema>;

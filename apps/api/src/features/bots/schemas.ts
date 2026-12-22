import {
  AvatarDataUrlSchema,
  ModelSelectionSchema,
  PersonalBotMcpBindingsSchema,
  ReadOnlyHistorySchema,
  workspaceSummarySchema,
} from '@along/contracts';
import { z } from 'zod';
const revision = z.number().int().positive().max(2_147_483_647);

export const PersonalBotConfigSchema = z
  .object({
    name: z.string().trim().min(1).max(200),
    avatar: AvatarDataUrlSchema.optional(),
    introduction: z.string().max(2000),
    role: z.string().max(4000),
    instructions: z.string().max(16000),
    model_selection: ModelSelectionSchema.nullable(),
    tool_ids: z
      .array(
        z
          .string()
          .min(1)
          .max(128)
          .regex(/^[a-z][a-z0-9_]*$/)
          .refine(
            (id) => !id.startsWith('mcp__') && id !== 'load_skill' && id !== 'finish_goal',
            'reserved tool identifier cannot be granted via tool_ids',
          ),
      )
      .refine((ids) => new Set(ids).size === ids.length),
    workspace_ids: z
      .array(workspaceSummarySchema.shape.workspace_id)
      .refine((ids) => new Set(ids).size === ids.length),
    skill_ids: z
      .array(
        z
          .string()
          .uuid()
          .transform((id) => id.toLowerCase()),
      )
      .refine((ids) => new Set(ids).size === ids.length)
      .optional(),
    mcp_bindings: PersonalBotMcpBindingsSchema.optional(),
  })
  .strict();
export const UpdatePersonalBotSchema = PersonalBotConfigSchema.extend({ revision });
export const PersonalBotSchema = z
  .object({
    id: z.string().uuid(),
    revision,
    config: PersonalBotConfigSchema,
    read_only: ReadOnlyHistorySchema,
  })
  .strict();

const avatarFormat = z.literal('avatars-v1');
export const PersonalBotFormatQuerySchema = z.object({ format: avatarFormat.optional() }).strict();
export const PersonalBotListQuerySchema = PersonalBotFormatQuerySchema.extend({
  cursor: z.string().uuid().optional(),
}).refine(({ cursor, format }) => cursor === undefined || format !== undefined);

export const LegacyPersonalBotSchema = PersonalBotSchema.extend({
  config: PersonalBotConfigSchema.omit({ avatar: true }),
});
export const FormattedPersonalBotSchema = PersonalBotSchema.extend({ format: avatarFormat });
export const LegacyPersonalBotListSchema = z
  .object({ items: z.array(LegacyPersonalBotSchema) })
  .strict();
export const PersonalBotListSchema = z
  .object({
    format: avatarFormat,
    items: z.array(PersonalBotSchema),
    next_cursor: z.string().uuid().optional(),
  })
  .strict();

export type PersonalBotConfig = z.infer<typeof PersonalBotConfigSchema>;
export type PersonalBot = z.infer<typeof PersonalBotSchema>;
export type PersonalBotFormat = z.infer<typeof avatarFormat>;

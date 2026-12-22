import { z } from 'zod';
import { AvatarDataUrlSchema } from '@along/contracts';

export const MeSchema = z.object({
  user: z.object({
    id: z.string().uuid(),
    display_name: z.string(),
    avatar: AvatarDataUrlSchema.nullable().optional(),
  }),
  csrf_token: z.string().nullable(),
  confirmed_timezone: z.string().nullable(),
  interactive_browser_enabled: z.literal(true).optional(),
  storage_enabled: z.literal(true).optional(),
});
export type Me = z.infer<typeof MeSchema>;

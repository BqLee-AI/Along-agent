import { z } from 'zod';

export const FollowupNoticesSchema = z
  .object({
    notices: z.array(
      z
        .object({
          notice_id: z.string().uuid(),
          conversation_id: z.string().uuid(),
          condition: z.string().min(1),
          accepted_at: z.string().datetime(),
        })
        .strict(),
    ),
  })
  .strict();

export type FollowupNotices = z.infer<typeof FollowupNoticesSchema>;

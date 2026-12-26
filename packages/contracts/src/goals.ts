import { z } from 'zod';
import { workspaceSummarySchema } from './workspaces';

const uuid = z.string().uuid();
const text = z.string().min(1).max(8192);
export const ExecutionLifecycleSchema = z.enum(['request-bound', 'server-owned']);

export const ElapsedTimeBasisSchema = z
  .object({
    kind: z.literal('elapsed'),
    anchor_utc: z.string().datetime({ precision: 0 }),
    duration_seconds: z.number().int().positive().safe(),
    source_message_id: uuid,
    revision: z.literal('elapsed/1'),
  })
  .strict();
export type ElapsedTimeBasis = z.infer<typeof ElapsedTimeBasisSchema>;

export const GoalResultSchema = z
  .object({
    status: z.enum(['completed', 'partial', 'blocked', 'cancelled', 'unknown']),
    outcomes: z
      .array(
        z
          .object({
            description: text,
            status: z.enum(['achieved', 'not_done', 'blocked', 'unknown']),
            receipt_refs: z
              .array(uuid)
              .max(64)
              .refine((refs) => new Set(refs).size === refs.length),
            create_resolution: z
              .object({
                source_message_id: uuid,
                source_quote: text,
                zero_write_invocation_ids: z
                  .array(uuid)
                  .min(1)
                  .max(64)
                  .refine((refs) => new Set(refs).size === refs.length),
                created_invocation_id: uuid,
                read_invocation_id: uuid,
              })
              .strict()
              .optional(),
          })
          .strict(),
      )
      .min(1)
      .max(64),
    clarification: z
      .object({
        kind: z.enum(['time', 'timezone', 'target_selection', 'destination']),
        question: text,
      })
      .strict()
      .nullable(),
    answer: z
      .string()
      .min(1)
      .max(1024 * 1024),
  })
  .strict()
  .superRefine((goal, ctx) => {
    const achieved = goal.outcomes.some((item) => item.status === 'achieved');
    const unknown = goal.outcomes.some((item) => item.status === 'unknown');
    if (
      (goal.status === 'completed' &&
        (goal.outcomes.some((item) => item.status !== 'achieved') ||
          goal.clarification !== null)) ||
      (goal.status === 'partial' &&
        (!achieved || unknown || goal.outcomes.every((item) => item.status === 'achieved'))) ||
      (goal.status === 'blocked' && (achieved || unknown)) ||
      (unknown && goal.status !== 'unknown' && goal.status !== 'cancelled')
    )
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'goal status contradicts its outcomes',
      });
    if (
      (goal.status === 'unknown' && !unknown) ||
      (goal.clarification !== null && goal.status !== 'partial' && goal.status !== 'blocked')
    )
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'goal clarification or unknown status contradicts outcomes',
      });
  });
const continuationResultSchema = z
  .object({
    invocation_id: uuid,
    tool_id: z.string().min(1).max(128),
    result: z.record(z.unknown()),
  })
  .strict();

export const MissingBotPermissionSchema = z
  .object({
    tool_id: z.string().min(1).max(128),
    label: z.string().min(1).max(64),
  })
  .strict();
export type MissingBotPermission = z.infer<typeof MissingBotPermissionSchema>;

export const TrustedExecutionContextSchema = z
  .object({
    version: z.literal(1),
    authorization_revision: z.literal('delegation/1'),
    execution_lifecycle: ExecutionLifecycleSchema,
    create_resolution_revision: z.enum(['create-resolution/1', 'create-resolution/2']).optional(),
    input_message_id: uuid,
    received_at_utc: z.string().datetime({ precision: 0 }),
    request_anchor_utc: z.string().datetime({ precision: 0 }),
    continuation: z
      .union([
        z.object({ run_id: uuid, invocation_id: uuid.nullable() }).strict(),
        z
          .object({
            run_id: uuid,
            invocation_id: uuid.nullable(),
            original_input_message_id: uuid,
            original_text: z.string().min(1).max(20000),
            goal_result: GoalResultSchema.nullable(),
            receipts: z.array(continuationResultSchema).max(4096),
            source_result: continuationResultSchema.nullable(),
          })
          .strict(),
      ])
      .nullable(),
    timezone: z
      .object({
        timezone_id: z.string().min(1).max(512),
        source: z.enum(['explicit', 'preference']),
        reference: z.string().min(1).max(128),
      })
      .strict()
      .nullable(),
    time_capabilities: z
      .object({
        elapsed_revision: z.literal('elapsed/1').nullable(),
        wall_rules: z
          .object({
            ruleset_id: z.string().min(1).max(128),
            tzdb_version: z.string().min(1).max(128),
            alias_version: z.string().min(1).max(128),
          })
          .strict()
          .nullable(),
      })
      .strict(),
    workspaces: z.array(workspaceSummarySchema),
    // Present ONLY when admission detected requested capabilities missing on this Bot;
    // omitted on ordinary runs to keep serialized context and prompt budgets at +0 bytes.
    missing_permissions: z.array(MissingBotPermissionSchema).min(1).max(8).optional(),
    // Present ONLY when Bot has `desktop_use` enabled and the user asked for local desktop
    // control, but the companion is offline or the bound model lacks vision (`image_input`).
    desktop_unavailable_reason: z.enum(['device_offline', 'unsupported_modality']).optional(),
  })
  .strict();
export type GoalResult = z.infer<typeof GoalResultSchema>;
export type TrustedExecutionContext = z.infer<typeof TrustedExecutionContextSchema>;

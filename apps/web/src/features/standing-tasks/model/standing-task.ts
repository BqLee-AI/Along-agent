import { StandingActionBlockSchema, StandingActionProposalPolicySchema } from '@along/contracts';
import { z } from 'zod';
import { ApiReadError, postWithCsrf, readEnvelope } from '@/shared/http/client';

const source = z.object({
  kind: z.enum(['document', 'calendar', 'memory', 'email']),
  id: z.string(),
});
const sourceOption = source.extend({ label: z.string(), url: z.string().optional() });
const destination = z.object({
  provider_id: z.string(),
  model_id: z.string(),
  version_id: z.string(),
});
const cadence = z.discriminatedUnion('frequency', [
  z.object({ frequency: z.literal('daily'), time: z.string() }),
  z.object({ frequency: z.literal('weekly'), time: z.string(), weekday: z.number() }),
  z.object({ frequency: z.literal('monthly'), time: z.string(), day: z.number() }),
]);
const fold = z.enum(['none', 'first', 'second']);
const channel = z.enum(['conversation', 'brief', 'wechat']);
const definition = z.object({
  title: z.string(),
  botId: z.string(),
  scope: z.string(),
  output: z.string(),
  sources: z.array(source),
  destination,
  cadence,
  timezone: z.string(),
  fold,
  delivery: channel,
  deliverOnlyOnChange: z.boolean(),
  actionProposalPolicy: StandingActionProposalPolicySchema.optional(),
});
const task = definition.extend({
  id: z.string(),
  revision: z.number(),
  botName: z.string(),
  status: z.enum(['active', 'paused', 'stopped']),
  next: z.object({ display: z.string(), fireAt: z.string() }).nullable(),
  scheduleError: z
    .object({ code: z.string(), message: z.string(), details: z.unknown() })
    .nullable(),
});
const options = z.object({
  timezone: z.string().nullable(),
  timezones: z.array(z.string()),
  bots: z.array(z.object({ id: z.string(), name: z.string() })),
  sources: z.array(sourceOption),
  destination: destination.extend({ providerName: z.string().nullish() }).nullable(),
  wechatAvailable: z.boolean(),
  writeGrants: z
    .object({
      emailSend: z.array(
        z.object({
          connectionId: z.string(),
          grantRevision: z.string(),
          senderAddress: z.string(),
        }),
      ),
      calendarWrite: z
        .object({
          connectionId: z.string(),
          grantRevision: z.string(),
          displayName: z.string().nullable(),
        })
        .nullable(),
    })
    .optional(),
});
const prefill = definition
  .pick({ botId: true, scope: true, output: true })
  .extend({ sources: z.array(source).optional() });
const run = z.object({
  id: z.string(),
  trigger: z.enum(['scheduled', 'trial']),
  slotAt: z.string().nullable(),
  slotDisplay: z.string().nullable(),
  startedAt: z.string(),
  recordedAt: z.string(),
  status: z.enum([
    'queued',
    'running',
    'silent',
    'draft',
    'blocked',
    'budget',
    'failed',
    'interrupted',
    'missed',
  ]),
  reason: z.string().nullable(),
  draftAvailable: z.boolean(),
  delivery: z
    .object({
      channel,
      status: z.enum([
        'pending',
        'sending',
        'accepted',
        'failed',
        'unknown',
        'skipped',
        'recorded',
      ]),
      reason: z.string().nullable(),
      dueAt: z.string(),
      permittedAt: z.string().nullable(),
      recordedAt: z.string(),
      conversationId: z.string().nullish(),
    })
    .nullable(),
  actionBlocks: z.array(StandingActionBlockSchema).optional(),
  actionProposals: z
    .array(
      z.object({
        approval_id: z.string().uuid(),
        ordinal: z.number().int().nonnegative(),
        action_kind: z.enum(['email_send', 'feishu_calendar_upsert', 'feishu_doc_write']),
        state: z.string(),
        effect_state: z.string(),
        blocked_by_approval_id: z.string().uuid().nullable(),
      }),
    )
    .optional(),
});
const brief = z.object({
  taskId: z.string(),
  runId: z.string(),
  title: z.string(),
  availableAt: z.string(),
});
const trial = z.object({ runId: z.string() });
const candidates = z.object({
  candidates: z.array(
    z.object({
      fold_choice: z.enum(['first', 'second']),
      offset_seconds: z.number(),
      fire_at_utc: z.string(),
      display: z.string(),
    }),
  ),
});

export type StandingTask = z.infer<typeof task>;
export type StandingOptions = z.infer<typeof options>;
export type StandingDefinition = z.infer<typeof definition>;
export type StandingRun = z.infer<typeof run>;
export type FoldChoice = z.infer<typeof candidates>['candidates'][number];
export type StandingPrefill = z.infer<typeof prefill>;
export type ReplyReference = { conversationId: string; messageId: string };
export type StandingAction = 'trial' | 'pause' | 'resume' | 'stop';

const base = '/api/v1/standing-tasks';
const path = (id: string) => `${base}/${encodeURIComponent(id)}`;
async function get<T>(url: string, schema: z.ZodType<T>, signal?: AbortSignal) {
  return schema.parse(await readEnvelope(await fetch(url, { cache: 'no-store', signal })));
}

export const listStandingTasks = async (signal?: AbortSignal) =>
  (await get(base, z.object({ items: z.array(task) }), signal)).items;
export const getStandingOptions = (signal?: AbortSignal) => get(`${base}/options`, options, signal);
export const getStandingRuns = async (id: string, signal?: AbortSignal, focusRunId?: string) =>
  (
    await get(
      `${path(id)}/runs${focusRunId ? `?${new URLSearchParams({ runId: focusRunId })}` : ''}`,
      z.object({ items: z.array(run) }),
      signal,
    )
  ).items;
export const getStandingBrief = async (signal?: AbortSignal) =>
  (await get(`${base}/brief`, z.object({ items: z.array(brief) }), signal)).items;
export const draftHref = (id: string, runId: string) =>
  `${path(id)}/runs/${encodeURIComponent(runId)}/draft`;
export const getStandingPrefill = async (reference: ReplyReference, signal?: AbortSignal) =>
  prefill.parse(await postWithCsrf(`${base}/prefill`, reference, signal));
export const getExtensionStandingPrefill = (ref: string, signal?: AbortSignal) =>
  get(`${base}/extension-prefill/${encodeURIComponent(ref)}`, prefill, signal);
export async function saveStandingTask(
  input: StandingDefinition,
  requestId: string,
  edit?: { id: string; revision: number },
) {
  return task.parse(
    await postWithCsrf(edit ? `${path(edit.id)}/edit` : base, {
      ...input,
      requestId,
      ...(edit ? { revision: edit.revision } : {}),
    }),
  );
}
export async function actOnStandingTask(id: string, action: StandingAction, requestId: string) {
  const response = await postWithCsrf(`${path(id)}/${action}`, { requestId });
  return action === 'trial' ? trial.parse(response) : task.parse(response);
}

export function foldChoices(details: unknown) {
  const parsed = candidates.safeParse(details);
  return parsed.success ? parsed.data.candidates : [];
}

export function standingError(error: unknown) {
  return error instanceof ApiReadError
    ? error.publicMessage
    : '未能确认请求结果。请重试或刷新记录。';
}

export function standingHref(taskId?: string, runId?: string, reminderStatus?: string) {
  const query = new URLSearchParams({ tab: 'standing' });
  if (taskId) query.set('taskId', taskId);
  if (taskId && runId) query.set('runId', runId);
  if (reminderStatus) query.set('status', reminderStatus);
  return `/tasks?${query}`;
}

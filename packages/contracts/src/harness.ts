import { z } from 'zod';
import {
  BrowserApprovalDecisionSchema,
  BrowserApprovalPayloadSchema,
  BrowserUsePayloadSchema,
} from './browser-use.js';
import { workspaceSummarySchema, workspaceResultSchema } from './workspaces.js';
import {
  DocumentApprovalDecisionSchema,
  DocumentApprovalReceiptSchema,
} from './document-approvals.js';
import { RoutingPolicySchema, RoutingIntentSchema } from './routing.js';
import {
  ExecutionLifecycleSchema,
  ElapsedTimeBasisSchema,
  GoalResultSchema,
  TrustedExecutionContextSchema,
} from './goals.js';
import { MessagePageContextSchema, PageContextSchema } from './page-context.js';

export const HARNESS_PROTOCOL_VERSION = 'harness/v6' as const;
export const HARNESS_R3_PROTOCOL_VERSION = 'harness/v7' as const;
export const HARNESS_CONTEXT_PROTOCOL_VERSION = 'harness/v8' as const;
export const HARNESS_MAX_FRAME_BYTES = 1024 * 1024;

const uuid = z.string().uuid();
const reference = z.string().min(1).max(128);
const text = z.string().max(HARNESS_MAX_FRAME_BYTES);
const args = z.record(z.unknown());
const safe = z.number().int().nonnegative().safe();
const positive = z.number().int().positive().safe();
const meterQuality = z.enum(['verified', 'estimated', 'unavailable']);
const failure = z.object({ code: reference, message: z.string().max(8192) }).strict();
export const ContextPolicySchema = z
  .object({
    revision: z.literal('r2a/1'),
    completion_cap: positive,
    model_window_tokens: positive.nullable(),
    input_meter: meterQuality,
    meter_revision: z.string().min(1),
    reserve_tokens: safe,
    model_binding: z
      .object({ model: z.string().min(1), adapter_revision: z.string().min(1) })
      .strict(),
  })
  .strict()
  .refine(
    (policy) => policy.input_meter === 'unavailable' || policy.meter_revision !== 'unavailable/1',
    {
      message: 'a usable input meter requires its capability revision',
    },
  );
export const HarnessContextMeasurementSchema = z
  .object({
    wire_bytes: safe,
    http_bytes: safe,
    input_meter: z
      .object({
        quality: meterQuality,
        input_tokens: safe.nullable(),
        meter_revision: z.string().min(1),
      })
      .strict()
      .refine((meter) =>
        meter.quality === 'unavailable' ? meter.input_tokens === null : meter.input_tokens !== null,
      ),
    output_ceiling: safe,
    limit_reason: z.enum(['budget', 'context']).nullable(),
  })
  .strict();

// Shared accepted-result validation: the tool ledger and native observations
// consume exactly the same closed payload union, never a synthetic summary kind.
const small = z.string().max(512);
const payloadText = z.string().max(8192);
const toolFailure = z.object({ code: small, message: payloadText }).strict();
const timeFailure = z
  .object({
    code: z.enum([
      'NONEXISTENT_LOCAL_TIME',
      'AMBIGUOUS_LOCAL_TIME',
      'TZDB_UNAVAILABLE',
      'UNKNOWN_TIMEZONE',
    ]),
    message: payloadText,
    http_status: z.union([z.literal(422), z.literal(503)]),
    details: z
      .object({
        wall_time: small,
        timezone_id: small,
        ruleset_id: small,
        candidates: z
          .array(
            z
              .object({
                fold_choice: z.enum(['first', 'second']),
                offset_seconds: z.number().int(),
                fire_at_utc: small,
              })
              .strict(),
          )
          .max(2)
          .optional(),
      })
      .strict()
      .optional(),
  })
  .strict();
const taskCreatedSchema = z
  .object({
    kind: z.literal('task_created'),
    task_id: uuid,
    state: z.literal('saved'),
    wall_time: small,
    timezone_id: small,
    fold: z.union([z.literal(0), z.literal(1)]),
    resolved_utc_offset_seconds: z.number().int(),
    tzdb_version: small.nullable(),
    fire_at_utc: small,
    original_note: payloadText.nullable(),
    time_basis: ElapsedTimeBasisSchema.optional(),
    display_version: z.literal('elapsed/1').optional(),
  })
  .strict()
  .refine((task) =>
    task.time_basis
      ? task.display_version === 'elapsed/1' &&
        (task.tzdb_version !== null ||
          (task.timezone_id === 'UTC' && task.fold === 0 && task.resolved_utc_offset_seconds === 0))
      : task.display_version === undefined && task.tzdb_version !== null,
  );

export const ReadMemorySourceInputSchema = z
  .object({
    recall_invocation_id: uuid,
    memory_id: uuid,
    message_id: uuid,
    offset: safe,
    limit: positive.max(4096),
  })
  .strict();
export const HarnessMemorySourceSchema = z
  .object({
    kind: z.literal('memory_source'),
    recall_invocation_id: uuid,
    memory_id: uuid,
    conversation_id: uuid,
    message_id: uuid,
    role: z.enum(['user', 'assistant']),
    content: z.string().max(8192),
    offset: safe,
    end: safe,
    total: safe,
    has_more: z.boolean(),
  })
  .strict()
  .refine(
    (source) => {
      const length = Array.from(source.content).length;
      return (
        length <= 4096 &&
        source.offset <= source.end &&
        source.end <= source.total &&
        source.end - source.offset === length &&
        source.has_more === source.end < source.total
      );
    },
    { message: 'invalid memory source slice' },
  );

const feishuDocxPayloadLimit = 240_000;
const utf8 = new TextEncoder();
const feishuDocxReadSchema = z
  .object({
    kind: z.literal('feishu_docx_read'),
    source: z
      .object({
        type: z.literal('feishu_docx'),
        url: z
          .string()
          .max(512)
          .regex(/^https:\/\/[a-z0-9-]+\.feishu\.cn\/docx\/[A-Za-z0-9]{27}$/u),
        title: z.string().max(8192),
        // The omitted identity decodes historical receipts only; new reads require a bot.
        identity: z.literal('bot').optional(),
      })
      .strict(),
    revision: z.object({ before: positive, after: positive }).strict(),
    fetched_at: z.string().datetime({ precision: 3 }),
    content_hash: z.string().regex(/^[a-f0-9]{64}$/u),
    representation: z.literal('plain_text'),
    completeness: z.literal('complete_plain_text'),
    content: z.string().max(feishuDocxPayloadLimit),
  })
  .strict()
  .refine(
    (read) =>
      read.revision.before === read.revision.after &&
      !/[\uD800-\uDFFF]/u.test(read.source.title) &&
      !/[\uD800-\uDFFF]/u.test(read.content) &&
      utf8.encode(read.source.title).byteLength <= 8192 &&
      utf8.encode(JSON.stringify(read)).byteLength <= feishuDocxPayloadLimit,
    { message: 'invalid Feishu Docx revision or text bounds' },
  );

const unpairedSurrogate = /[\uD800-\uDFFF]/u;
const boundedUtf8 = (max: number) =>
  z
    .string()
    .max(max)
    .refine((value) => !unpairedSurrogate.test(value) && utf8.encode(value).byteLength <= max, {
      message: `expected at most ${max} UTF-8 bytes of Unicode text`,
    });

const learnSourceUrl = boundedUtf8(2048).refine(
  (value) => {
    // Match the raw authority so normalization cannot hide empty userinfo.
    if (!/^https:\/\/learn\.microsoft\.com(?::0*443)?(?=[/?#]|$)/i.test(value)) return false;
    if (/[\\\s]/u.test(value)) return false;
    for (let i = 0; i < value.length; i++) {
      const code = value.charCodeAt(i);
      if (code < 0x20 || code === 0x7f) return false;
    }
    return true;
  },
  { message: 'expected an official Microsoft Learn HTTPS source URL' },
);

export const LearnDocsQuerySchema = z.string().refine(
  (value) => {
    let length = 0;
    for (const rune of value) {
      if (unpairedSurrogate.test(rune) || ++length > 500) return false;
    }
    return /\S/u.test(value);
  },
  { message: 'expected a nonblank Unicode query of at most 500 code points' },
);

export const LearnDocsSearchPayloadSchema = z
  .object({
    kind: z.literal('learn_docs_search'),
    query: LearnDocsQuerySchema,
    fetched_at: z.string().length(24).datetime({ precision: 3 }),
    representation: z.literal('search_excerpts'),
    items: z
      .array(
        z
          .object({
            title: boundedUtf8(512),
            url: learnSourceUrl,
            content: boundedUtf8(4096),
          })
          .strict(),
      )
      .max(10),
  })
  .strict()
  .refine((payload) => utf8.encode(JSON.stringify(payload)).byteLength <= 65536, {
    message: 'Microsoft Learn search payload exceeds 65536 UTF-8 bytes',
  });
export type LearnDocsSearchPayload = z.infer<typeof LearnDocsSearchPayloadSchema>;

const PublicWebPageSchema = z
  .object({
    url: boundedUtf8(2048).refine((value) => {
      try {
        const url = new URL(value);
        return url.protocol === 'https:' && !url.username && !url.password && !url.port;
      } catch {
        return false;
      }
    }),
    title: boundedUtf8(512),
    text: boundedUtf8(12000).refine((value) => value.length > 0),
    truncated: z.boolean(),
  })
  .strict();

export const BrowserReadPublicPagePayloadSchema = PublicWebPageSchema.extend({
  kind: z.literal('browser_read_public_page'),
});
export type BrowserReadPublicPagePayload = z.infer<typeof BrowserReadPublicPagePayloadSchema>;

export const BrowserReportSchema = z
  .object({
    source_url: PublicWebPageSchema.shape.url,
    cutoff: z.string().date(),
    total: z.number().int().min(0).max(5000),
    overdue: z.number().int().min(0).max(5000),
  })
  .strict();
export type BrowserReport = z.infer<typeof BrowserReportSchema>;

export const BrowserDownloadPublicCsvPayloadSchema = BrowserReportSchema.extend({
  kind: z.literal('browser_download_public_csv'),
  run_id: uuid,
});
export type BrowserDownloadPublicCsvPayload = z.infer<typeof BrowserDownloadPublicCsvPayloadSchema>;

export const CONTEXTUAL_PUBLIC_WEB_SEARCH_GRANT = 'browser_search_public_web_contextual';

export const PublicWebSearchQuerySchema = z
  .string()
  .regex(
    /^[^\p{Cc}\p{Cs}\p{Zl}\p{Zp}\u061C\u200B\u200E\u200F\u202A-\u202E\u2060\u2066-\u2069\uFEFF]*$/u,
  )
  .trim()
  .regex(/^.{1,128}$/u)
  .refine(
    (value) =>
      !/(?:[a-z][a-z\d+.-]*:[\\/]{2}|\b(?:data|file|javascript|mailto):|\bwww\.)/i.test(value) &&
      !/\b(?:[\w-]+\.)+[a-z]{2,}(?=[:/?#])/i.test(value) &&
      !/^(?:[\w-]+\.)+(?:[a-z]{2,}|xn--[\w-]+)\.?$/i.test(value) &&
      !/[\w.+-]+@[\w.-]+\.[a-z]{2,}/i.test(value),
  );
export const BrowserSearchPublicWebPayloadSchema = z
  .object({
    kind: z.literal('browser_search_public_web'),
    baidu_quota: z.enum(['personal_limit', 'platform_limit']).optional(),
    items: z
      .array(
        z
          .object({
            url: PublicWebPageSchema.shape.url,
            title: PublicWebPageSchema.shape.title,
            snippet: boundedUtf8(1024),
            page: PublicWebPageSchema.nullable(),
          })
          .strict(),
      )
      .max(3),
  })
  .strict();
export type BrowserSearchPublicWebPayload = z.infer<typeof BrowserSearchPublicWebPayloadSchema>;

export const ResearchSourceIdSchema = z
  .string()
  .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}:(?:[1-9]|10)$/);
export const WebResearchPurposeSchema = z.enum(['find_sources', 'verify_facts']);
const researchSource = BrowserSearchPublicWebPayloadSchema.shape.items.element.extend({
  source_id: ResearchSourceIdSchema,
});
export const BrowserResearchPublicWebPayloadSchema = z
  .object({
    kind: z.literal('browser_research_public_web'),
    provider: z.literal('deepseek'),
    action: z.enum(['search', 'read']),
    purpose: WebResearchPurposeSchema.optional(),
    items: z.array(researchSource).max(10),
  })
  .strict()
  .refine(({ action, items, purpose }) =>
    action === 'search'
      ? items.every((item) => item.page === null)
      : purpose === undefined &&
        items.length > 0 &&
        items.length <= 6 &&
        new Set(items.map(({ source_id }) => source_id)).size === items.length &&
        items.every(({ page }) => page === null || page.text.trim().length > 0),
  );
export type BrowserResearchPublicWebPayload = z.infer<typeof BrowserResearchPublicWebPayloadSchema>;

const followupReceipt = {
  followup_id: uuid,
  due_at: z.string().datetime({ precision: 0 }),
  expires_at: z.string().datetime({ precision: 0 }),
};
const followupView = z
  .object({
    ...followupReceipt,
    status: z.enum([
      'scheduled',
      'queued',
      'expired',
      'rejected',
      'running',
      'paused',
      'suspended_approval',
      'done',
      'failed',
      'cancelled',
    ]),
    reason: small.nullable(),
    run_id: uuid.nullable(),
    path: z.string().min(1).max(2048),
    condition: z.string().min(1).max(1000),
    outcome: z.enum(['condition_met', 'condition_not_met', 'needs_input', 'failed']).nullable(),
    delivery_status: z.enum(['pending', 'unknown', 'accepted']).nullable(),
    receipt_id: reference.nullable(),
  })
  .strict();
const validFollowupDelivery = (row: z.infer<typeof followupView>) =>
  (row.delivery_status === null || row.outcome === 'condition_met') &&
  (row.delivery_status === 'accepted' ? row.receipt_id !== null : row.receipt_id === null);
export const FollowupViewSchema = followupView.refine(validFollowupDelivery);
const followupRegistered = z
  .object({ kind: z.literal('followup_registered'), ...followupReceipt })
  .strict();
const followupListed = z
  .object({
    kind: z.literal('followups_listed'),
    followups: z.array(FollowupViewSchema).max(20),
    next_cursor: uuid.nullable(),
  })
  .strict();
const followupCancelled = z
  .object({
    kind: z.literal('followup_cancelled'),
    followup: followupView.extend({
      status: z.literal('cancelled'),
      run_id: z.null(),
      outcome: z.null(),
      delivery_status: z.null(),
      receipt_id: z.null(),
    }),
  })
  .strict();
export type FollowupRegisteredPayload = z.infer<typeof followupRegistered>;
export type FollowupListedPayload = z.infer<typeof followupListed>;
export type FollowupCancelledPayload = z.infer<typeof followupCancelled>;
export { followupListed as FollowupPageSchema };

export const HarnessToolPayloadSchema = z.union([
  followupRegistered,
  followupListed,
  followupCancelled,
  z
    .object({
      kind: z.literal('approval'),
      approval: z
        .object({
          approvalId: uuid,
          originalText: payloadText,
          presentationHash: small,
          presentationVersion: small,
          expiresAt: small,
          wallTime: small,
          timezoneId: small,
          fold: z.union([z.literal(0), z.literal(1)]),
          offsetSeconds: z.number().int(),
          fireAtUtc: small,
        })
        .strict(),
      echo_text: payloadText,
      card_id: small,
      original_text: payloadText,
    })
    .strict(),
  z
    .object({ kind: z.literal('clarify'), reason: small, phrase_key: small, text: payloadText })
    .strict(),
  z.object({ kind: z.literal('time_error'), error: timeFailure }).strict(),
  z
    .object({
      kind: z.literal('list_tasks'),
      tasks: z
        .array(
          z
            .object({
              task_id: uuid,
              note_preview: z.string().max(30),
              fire_at_local_text: small,
              timezone_id: small,
              state: small,
            })
            .strict(),
        )
        .max(50),
      has_more: z.boolean(),
      next_cursor: uuid.nullable().optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('task_detail'),
      task: z
        .object({
          task_id: uuid,
          note: payloadText.nullable(),
          fire_at_local_text: small,
          timezone_id: small,
          state: small,
        })
        .strict(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('reminder_cancelled'),
      task_id: uuid,
      state: z.enum(['cancel_pending', 'cancelled']),
      duplicate: z.boolean(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('brief'),
      brief_id: small,
      date: small,
      timezone_id: small.optional(),
      cards: z
        .array(
          z
            .object({
              card_id: small,
              kind: small,
              title: z.string().max(30),
              body_text: payloadText,
              source_refs: z.array(small).max(10),
              presentation_version: small,
            })
            .strict(),
        )
        .max(50),
    })
    .strict(),
  z
    .object({
      kind: z.literal('prefs'),
      timezone_id: small.nullable(),
      alias_version: small,
      quiet_hours: z.null(),
      locale: z.null(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('timezone_setting'),
      timezone_id: small.nullable(),
      previous_timezone_id: small.nullable(),
      alias_version: small,
    })
    .strict(),
  z
    .object({
      kind: z.literal('memory_saved'),
      memory_id: uuid,
      content: z.string().min(1).max(12000),
    })
    .strict(),
  z
    .object({
      kind: z.literal('memory_recall'),
      items: z
        .array(
          z
            .object({
              memory_id: uuid,
              content: z.string().min(1).max(12000),
              match: z.enum(['literal', 'semantic', 'unfiltered']).optional(),
              conversation_id: uuid.nullable(),
              message_ids: z
                .array(uuid)
                .max(128)
                .refine((ids) => new Set(ids).size === ids.length),
              created_at: z.string().datetime({ offset: true }),
              updated_at: z.string().datetime({ offset: true }),
            })
            .strict()
            .refine((item) => (item.conversation_id === null) === (item.message_ids.length === 0)),
        )
        .max(50),
      completeness: z.enum(['degraded', 'incomplete']),
    })
    .strict(),
  HarnessMemorySourceSchema,
  feishuDocxReadSchema,
  LearnDocsSearchPayloadSchema,
  BrowserReadPublicPagePayloadSchema,
  BrowserDownloadPublicCsvPayloadSchema,
  BrowserUsePayloadSchema,
  BrowserApprovalPayloadSchema,
  BrowserSearchPublicWebPayloadSchema,
  BrowserResearchPublicWebPayloadSchema,
  taskCreatedSchema,
  z.object({ kind: z.literal('effect_evidence'), evidence_ref: small }).strict(),
  z
    .object({ kind: z.literal('document_approval'), approval: DocumentApprovalReceiptSchema })
    .strict(),
  workspaceResultSchema,
]);
export const HarnessToolResultSchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('ok'), result: HarnessToolPayloadSchema }).strict(),
  z.object({ status: z.literal('denied'), error: toolFailure }).strict(),
  z.object({ status: z.literal('failed'), error: toolFailure }).strict(),
  z.object({ status: z.literal('unknown'), error: toolFailure }).strict(),
]);
const source = {
  result_version: z.literal(1),
  omitted: z.literal(true),
  workspace_id: z.string().min(1).optional(),
};
const sourceVersion = z.string().regex(/^[a-f0-9]{64}$/);
const projectedSource = z
  .discriminatedUnion('kind', [
    z
      .object({
        ...source,
        kind: z.literal('read'),
        path: z.string(),
        version: sourceVersion,
        byte_length: safe,
        content_total: safe,
      })
      .strict(),
    z
      .object({
        ...source,
        kind: z.literal('list'),
        path: z.string(),
        entries_total: safe,
        failures_total: safe,
      })
      .strict(),
    z
      .object({
        ...source,
        kind: z.literal('search'),
        path: z.string(),
        matches_total: safe,
        failures_total: safe,
      })
      .strict(),
    z
      .object({
        ...source,
        kind: z.literal('context_slice'),
        source_invocation_id: uuid,
        source_tool_id: reference,
        source_result_version: z.literal(1),
        source_kind: z.enum(['read', 'list', 'search']),
        field: z.enum(['content', 'matches', 'entries', 'failures']),
        unit: z.enum(['unicode_scalar', 'items']),
        offset: safe,
        end: safe,
        total: safe,
        has_more: z.boolean(),
        path: z.string().optional(),
        version: sourceVersion.optional(),
        byte_length: safe.optional(),
      })
      .strict(),
  ])
  .refine(
    (value) => {
      if (value.kind !== 'context_slice') return true;
      const read = value.source_kind === 'read';
      const metadata = read
        ? value.path !== undefined && value.version !== undefined && value.byte_length !== undefined
        : value.path === undefined &&
          value.version === undefined &&
          value.byte_length === undefined;
      const fieldValid = read
        ? value.field === 'content'
        : value.source_kind === 'search'
          ? value.field === 'matches' || value.field === 'failures'
          : value.field === 'entries' || value.field === 'failures';
      return (
        metadata &&
        fieldValid &&
        value.unit === (read ? 'unicode_scalar' : 'items') &&
        value.end >= value.offset &&
        (value.offset >= value.total ? value.end === value.offset : value.end <= value.total) &&
        value.has_more === value.end < value.total
      );
    },
    { message: 'invalid projected source range or provenance' },
  );
export const HarnessObservationSchema = z.discriminatedUnion('view', [
  z
    .object({
      view: z.literal('full'),
      invocation_id: uuid,
      tool_id: reference,
      result: HarnessToolResultSchema,
    })
    .strict(),
  z
    .object({
      view: z.literal('projected'),
      invocation_id: uuid,
      tool_id: reference,
      outcome: z.literal('ok'),
      source: projectedSource,
    })
    .strict(),
]);
export const ExecutionKindSchema = z.enum(['business', 'harness']);
export const RunStatusSchema = z.enum([
  'running',
  'paused',
  'suspended_approval',
  'done',
  'failed',
  'cancelled',
]);
export const HarnessUsageSchema = z
  .object({
    iterations: z.number().int().nonnegative(),
    tokens: z.number().int().nonnegative().nullable(),
  })
  .strict();
const snapshotFields = {
  message_refs: z.array(uuid).max(64),
  tool_refs: z.array(uuid).max(64),
  next_call_no: z.number().int().positive(),
  usage: HarnessUsageSchema,
  waiting: z.object({ invocation_id: uuid, approval_id: uuid }).strict().nullable(),
};
export const HarnessSnapshotSchema = z
  .object({ version: z.literal(2), ...snapshotFields })
  .strict();

// Historical facts are readable, but only v2 may be written or executed. The
// caller must verify legacy references are task receipts before bootstrapping.
export const HistoricalHarnessSnapshotSchema = z.union([
  HarnessSnapshotSchema,
  z.object({ version: z.literal(1), ...snapshotFields }).strict(),
]);
export const HarnessToolSchema = z
  .object({
    name: reference,
    description: z.string().max(8192),
    parameters: args,
    risk: z.enum(['low', 'medium', 'high']),
  })
  .strict();
const modelToolCallSchema = z
  .object({
    id: reference,
    type: z.literal('function'),
    function: z.object({ name: reference, arguments: text }).strict(),
  })
  .strict();
export const HarnessModelMessageSchema = z.union([
  z.object({ role: z.enum(['system', 'user', 'assistant']), content: text }).strict(),
  z
    .object({
      role: z.literal('assistant'),
      content: text,
      tool_calls: z.array(modelToolCallSchema).length(1),
    })
    .strict(),
  z.object({ role: z.literal('tool'), tool_call_id: reference, content: text }).strict(),
]);
export const HarnessPauseSnapshotSchema = z
  .object({
    version: z.literal(3),
    ...snapshotFields,
    waiting: z.null(),
    native_state: z
      .object({
        protected_messages: z.array(HarnessModelMessageSchema).max(256),
        units: z
          .array(
            z
              .object({
                entries: z.array(HarnessModelMessageSchema).max(256),
                observation: HarnessObservationSchema,
                seen: z.boolean(),
                projected: z.boolean(),
              })
              .strict(),
          )
          .max(64),
        hard_denied: z.string().max(128),
        closing_goal: z.boolean(),
        pending_model: z
          .object({
            content: text.nullable(),
            tool_calls: z.array(modelToolCallSchema).max(1),
          })
          .strict()
          .nullable(),
      })
      .strict(),
  })
  .strict();

const r3Manifest = z.object({ message_ids: z.array(uuid).max(4096) }).strict();
const r3SummaryRef = z
  .object({
    id: uuid,
    revision: z
      .string()
      .regex(/^[1-9][0-9]*$/)
      .max(128),
  })
  .strict();
const r3Message = z
  .object({
    message_id: uuid,
    role: z.enum(['user', 'assistant']),
    content: text,
    page_context: MessagePageContextSchema.optional(),
  })
  .strict();
const r3Summary = r3SummaryRef.extend({ text, message_ids: z.array(uuid).max(4096) }).strict();
export const HarnessR3ContextSchema = z
  .object({
    manifest: r3Manifest,
    summary: r3Summary.nullable(),
    messages: z.array(r3Message).max(4096),
    input: z.discriminatedUnion('type', [
      z
        .object({
          type: z.literal('user'),
          message_id: uuid,
          content: text,
          page_context: PageContextSchema.optional(),
        })
        .strict(),
      z.object({ type: z.literal('compact_control') }).strict(),
    ]),
  })
  .strict()
  .superRefine((value, ctx) => {
    const ids = value.manifest.message_ids;
    const positions = new Map(ids.map((id, index) => [id, index]));
    const seen = new Set<string>();
    const check = (part: string[]) => {
      let previous = -1;
      for (const id of part) {
        const index = positions.get(id);
        if (index === undefined || index <= previous || seen.has(id)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: 'invalid ordered context partition',
          });
          return;
        }
        seen.add(id);
        previous = index;
      }
    };
    if (positions.size !== ids.length)
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'duplicate manifest ID' });
    check(value.summary?.message_ids ?? []);
    check(value.messages.map((message) => message.message_id));
    if (seen.size !== ids.length)
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'incomplete context partition' });
    if (value.input.type === 'user' && positions.has(value.input.message_id)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'current input is not history' });
    }
  });
export const HarnessR3SnapshotSchema = z
  .object({
    version: z.literal(4),
    original_manifest: r3Manifest,
    original_summary: r3SummaryRef.nullable(),
    context: HarnessR3ContextSchema,
    tool_refs: z
      .array(uuid)
      .max(64)
      .refine((ids) => new Set(ids).size === ids.length),
    next_call_no: positive,
    usage: z.object({ iterations: safe, tokens: safe.nullable() }).strict(),
    waiting: snapshotFields.waiting,
    native_state: HarnessPauseSnapshotSchema.shape.native_state
      .extend({ history_index: safe })
      .strict(),
  })
  .strict()
  .superRefine((snapshot, ctx) => {
    if (JSON.stringify(snapshot.original_manifest) !== JSON.stringify(snapshot.context.manifest)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'original manifest changed' });
    }
    if (snapshot.native_state.history_index > snapshot.native_state.protected_messages.length) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'invalid protected history boundary' });
    }
  });
export const HarnessModelReplySchema = z
  .object({
    message: z
      .object({
        content: text.nullable(),
        tool_calls: z.array(modelToolCallSchema).max(64),
      })
      .strict(),
    usage: z.object({ total_tokens: z.number().int().nonnegative() }).strict().nullable(),
  })
  .strict();
export const HarnessModelStepSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('delta'), delta: z.string().min(1).max(4000) }).strict(),
  z.object({ type: z.literal('complete'), reply: HarnessModelReplySchema }).strict(),
  z
    .object({
      type: z.literal('failed'),
      error: failure,
      usage: z.object({ total_tokens: safe }).strict().nullable(),
    })
    .strict(),
]);
const request = {
  protocol: z.enum([
    HARNESS_PROTOCOL_VERSION,
    HARNESS_R3_PROTOCOL_VERSION,
    HARNESS_CONTEXT_PROTOCOL_VERSION,
  ]),
  request_ref: reference,
};
export const HarnessRequestSchema = z
  .discriminatedUnion('type', [
    z
      .object({
        ...request,
        type: z.literal('route_probe'),
        stage: z.enum(['facts', 'embedding']),
        facts_ref: uuid.nullable(),
      })
      .strict(),
    z
      .object({
        ...request,
        type: z.literal('route_decide'),
        decision: z.enum(['direct', 'fallback']),
        facts_ref: uuid,
        candidate_intent: RoutingIntentSchema.nullable(),
        reason: reference,
      })
      .strict(),
    z
      .object({
        ...request,
        type: z.literal('render_route_result'),
        decision_ref: uuid,
        invocation_ref: uuid,
        template_revision: reference,
      })
      .strict(),
    z
      .object({
        ...request,
        type: z.literal('model'),
        messages: z.array(HarnessModelMessageSchema).min(1).max(256),
        remaining_tokens: safe.nullable(),
        max_output_tokens: positive,
      })
      .strict(),
    z
      .object({
        ...request,
        type: z.literal('measure_context'),
        messages: z.array(HarnessModelMessageSchema).min(1).max(256),
        remaining_tokens: safe.nullable(),
        max_output_tokens: positive,
      })
      .strict(),
    z
      .object({
        ...request,
        type: z.literal('context_preview'),
        messages: z.array(HarnessModelMessageSchema).min(1).max(256),
        remaining_tokens: safe.nullable(),
        max_output_tokens: safe,
        pending_model: z.boolean(),
      })
      .strict(),
    z.object({ ...request, type: z.literal('model_next'), model_ref: reference }).strict(),
    z
      .object({
        ...request,
        type: z.literal('context_source'),
        invocation_id: uuid,
        view: z.enum(['full', 'projected']),
      })
      .strict(),
    z
      .object({
        ...request,
        type: z.literal('reserve'),
        call_key: reference,
        tool_id: reference,
        args,
      })
      .strict(),
    z
      .object({
        ...request,
        type: z.literal('invoke'),
        invocation_id: uuid,
        tool_id: reference,
        args,
      })
      .strict(),
    z
      .object({
        ...request,
        type: z.literal('snapshot'),
        context: z.union([HarnessSnapshotSchema, HarnessR3SnapshotSchema]),
      })
      .strict(),
    z
      .object({
        ...request,
        type: z.literal('pause_probe'),
        auto_compact: z.literal(true).optional(),
      })
      .strict(),
    z
      .object({
        ...request,
        type: z.literal('pause_point'),
        context: z.union([HarnessPauseSnapshotSchema, HarnessR3SnapshotSchema]),
      })
      .strict(),
    z
      .object({
        ...request,
        type: z.literal('suspend'),
        checkpoint_ref: uuid,
        invocation_id: uuid,
        approval_id: uuid,
      })
      .strict(),
    z
      .object({ ...request, type: z.literal('answer'), delta: z.string().min(1).max(4000) })
      .strict(),
    z
      .object({
        ...request,
        type: z.literal('finish_goal'),
        goal_result: GoalResultSchema,
        usage: HarnessUsageSchema,
      })
      .strict(),
    z
      .object({
        ...request,
        type: z.literal('finish'),
        outcome: z.enum(['done', 'failed', 'cancelled']),
        usage: HarnessUsageSchema,
        error: z
          .object({ code: reference, message: z.string().max(8192) })
          .strict()
          .optional(),
      })
      .strict(),
  ])
  .superRefine((value, context) => {
    if (value.type === 'context_preview' && value.protocol !== HARNESS_CONTEXT_PROTOCOL_VERSION) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'context preview requires harness/v8',
      });
    }
    if (
      (value.type === 'pause_point' || value.type === 'pause_probe') &&
      value.protocol === HARNESS_PROTOCOL_VERSION
    ) {
      context.addIssue({ code: z.ZodIssueCode.custom, message: 'pause requires harness/v7 or v8' });
    }
    if (
      value.type === 'pause_probe' &&
      value.auto_compact &&
      value.protocol !== HARNESS_CONTEXT_PROTOCOL_VERSION
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'automatic compact proposal requires harness/v8',
      });
    }
    if (
      (value.type === 'snapshot' || value.type === 'pause_point') &&
      (value.protocol === HARNESS_CONTEXT_PROTOCOL_VERSION) !== (value.context.version === 4)
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'snapshot version does not match protocol',
      });
    }
    if (value.type === 'route_probe' && (value.stage === 'facts') !== (value.facts_ref === null)) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'probe stage requires its exact facts reference',
      });
    }
    if (
      value.type === 'route_decide' &&
      (value.decision === 'direct') !== (value.candidate_intent !== null)
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'only direct may authorize a candidate intent',
      });
    }
  });
export const HarnessTaskApprovalDecisionSchema = z
  .object({
    kind: z.literal('task'),
    approval_id: uuid,
    status: z.enum(['pending', 'consumed', 'rejected', 'expired', 'superseded']),
    task_id: uuid.nullable(),
    successor_id: uuid.nullable(),
  })
  .strict()
  .refine((decision) => decision.status !== 'consumed' || decision.task_id !== null, {
    message: 'consumed task approval requires its real task result',
    path: ['task_id'],
  });
export const HarnessDocumentApprovalDecisionSchema = DocumentApprovalDecisionSchema.omit({
  run_id: true,
});
export const HarnessApprovalDecisionSchema = z.union([
  HarnessTaskApprovalDecisionSchema,
  HarnessDocumentApprovalDecisionSchema,
  BrowserApprovalDecisionSchema,
]);
export const HarnessStartSchema = z
  .object({
    protocol: z.enum([HARNESS_PROTOCOL_VERSION, HARNESS_R3_PROTOCOL_VERSION]),
    type: z.literal('start'),
    trusted_context: TrustedExecutionContextSchema.nullable(),
    messages: z
      .array(
        z
          .object({
            message_id: uuid,
            role: z.enum(['user', 'assistant']),
            content: text,
            page_context: z.union([PageContextSchema, MessagePageContextSchema]).optional(),
          })
          .strict(),
      )
      .min(1)
      .max(64),
    tools: z.array(HarnessToolSchema).max(64),
    context_policy: ContextPolicySchema,
    routing_policy: RoutingPolicySchema.nullable(),
    eligible_phase: z.enum(['fresh_first_step', 'disabled']),
    budget: z
      .object({
        max_iterations: z.number().int().positive(),
        max_tokens: z.number().int().positive(),
      })
      .strict(),
    snapshot: z.union([HarnessSnapshotSchema, HarnessPauseSnapshotSchema]).nullable(),
    observations: z.array(HarnessObservationSchema).max(64),
    approval: HarnessApprovalDecisionSchema.nullable(),
    workspace: workspaceSummarySchema.nullable().optional(),
  })
  .strict()
  .refine(
    (start) => start.protocol === HARNESS_R3_PROTOCOL_VERSION || start.snapshot?.version !== 3,
    { message: 'pause snapshot requires harness/v7' },
  )
  .refine(
    (start) =>
      start.tools.every((tool) => tool.name !== 'read_memory_source') &&
      start.observations.every(
        (observation) =>
          observation.view !== 'full' ||
          observation.result.status !== 'ok' ||
          observation.result.result.kind !== 'memory_source',
      ) &&
      (start.protocol === HARNESS_R3_PROTOCOL_VERSION ||
        (start.tools.every(
          (tool) => tool.name !== 'remember_memory' && tool.name !== 'recall_memories',
        ) &&
          start.observations.every(
            (observation) =>
              observation.view !== 'full' ||
              observation.result.status !== 'ok' ||
              (observation.result.result.kind !== 'memory_saved' &&
                observation.result.result.kind !== 'memory_recall'),
          ))),
    { message: 'memory tools and observations require harness/v7; source lookup is unavailable' },
  );
export const HarnessR3ContextStartSchema = z
  .object({
    protocol: z.literal(HARNESS_CONTEXT_PROTOCOL_VERSION),
    type: z.literal('start'),
    mode: z.literal('measure_only').optional(),
    trusted_context: TrustedExecutionContextSchema.nullable(),
    r3_context: z
      .union([HarnessR3ContextSchema, z.object({ compact_summary: r3Summary }).strict()])
      .nullable(),
    compact_preview: z
      .object({
        summary: r3Summary,
        used_tokens: safe,
      })
      .strict()
      .optional(),
    auto_compact: z
      .object({
        window_tokens: positive,
        trigger_ratio: z.number().finite().positive().max(1),
        input_reserve: positive,
        output_reserve: positive,
        continuation_tokens: positive,
        continuation_iterations: positive,
      })
      .strict()
      .optional(),
    tools: z.array(HarnessToolSchema).max(64),
    context_policy: ContextPolicySchema,
    routing_policy: RoutingPolicySchema.nullable(),
    eligible_phase: z.enum(['fresh_first_step', 'disabled']),
    budget: z.object({ max_iterations: positive, max_tokens: positive }).strict(),
    snapshot: HarnessR3SnapshotSchema.nullable(),
    observations: z.array(HarnessObservationSchema).max(64),
    approval: HarnessApprovalDecisionSchema.nullable(),
    workspace: workspaceSummarySchema.nullable().optional(),
  })
  .strict()
  .superRefine((start, ctx) => {
    const supplied = start.r3_context;
    const full = supplied && 'manifest' in supplied ? supplied : null;
    const replacement = supplied !== null && full === null;
    const current = full ?? start.snapshot?.context;
    if (
      replacement &&
      (!start.snapshot || start.snapshot.waiting || start.approval || start.mode)
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'compact summary requires an unblocked v4 continuation',
      });
    }
    if (start.auto_compact && (start.mode || current?.input.type !== 'user')) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'automatic compact requires an execution with user input',
      });
    }
    if (
      start.mode === 'measure_only' &&
      (!start.snapshot || start.snapshot.waiting !== null || start.approval !== null)
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'measurement requires an unblocked v4 snapshot',
      });
    }
    if (start.compact_preview) {
      if (start.mode !== 'measure_only' || start.r3_context !== null) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message:
            'compact preview requires measure_only and derives its context from the snapshot',
        });
      }
    } else if (!start.r3_context && (!start.snapshot || start.mode)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'current context is required' });
    }
    if (!current) return;
    if (
      start.trusted_context &&
      current.input.type === 'user' &&
      start.trusted_context.input_message_id !== current.input.message_id
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'trusted input does not match current input',
      });
    }
    if (
      start.snapshot &&
      (JSON.stringify(start.snapshot.original_manifest) !== JSON.stringify(current.manifest) ||
        JSON.stringify(start.snapshot.context.input) !== JSON.stringify(current.input))
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'resume must retain original manifest and input',
      });
    }
    if (start.snapshot && full) {
      const previous = start.snapshot.context;
      const covered = new Set(current.summary?.message_ids ?? []);
      if (previous.summary?.message_ids.some((id) => !covered.has(id))) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'summary coverage cannot retreat' });
      }
      const priorMessages = new Map(
        previous.messages.map((message) => [message.message_id, message]),
      );
      for (const message of current.messages) {
        const prior = priorMessages.get(message.message_id);
        if (!prior || prior.role !== message.role || prior.content !== message.content) {
          ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'uncovered history changed' });
        }
      }
      if (
        previous.summary &&
        current.summary &&
        previous.summary.id === current.summary.id &&
        JSON.stringify(previous.summary) !== JSON.stringify(current.summary)
      ) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'immutable summary changed' });
      }
    }
  });
export const HarnessReplySchema = z.union([
  z
    .object({
      protocol: z.enum([
        HARNESS_PROTOCOL_VERSION,
        HARNESS_R3_PROTOCOL_VERSION,
        HARNESS_CONTEXT_PROTOCOL_VERSION,
      ]),
      type: z.literal('reply'),
      reply_to: reference,
      value: z.unknown(),
    })
    .strict(),
  z
    .object({
      protocol: z.enum([
        HARNESS_PROTOCOL_VERSION,
        HARNESS_R3_PROTOCOL_VERSION,
        HARNESS_CONTEXT_PROTOCOL_VERSION,
      ]),
      type: z.literal('reply'),
      reply_to: reference,
      error: z.object({ code: reference, message: z.string().max(8192) }).strict(),
    })
    .strict(),
]);
export const HarnessCancelSchema = z
  .object({
    protocol: z.enum([
      HARNESS_PROTOCOL_VERSION,
      HARNESS_R3_PROTOCOL_VERSION,
      HARNESS_CONTEXT_PROTOCOL_VERSION,
    ]),
    type: z.literal('cancel'),
    reason: z.string().max(512),
  })
  .strict();
export const RunModelSelectionSchema = z.discriminatedUnion('state', [
  z
    .object({
      state: z.literal('available'),
      provider_id: uuid,
      provider_name: z.string(),
      model_id: z.string().min(1),
    })
    .strict(),
  z.object({ state: z.literal('legacy_unavailable') }).strict(),
  z.object({ state: z.literal('not_applicable') }).strict(),
]);

export const RunViewSchema = z
  .object({
    run_id: uuid,
    conversation_id: uuid,
    execution: ExecutionKindSchema,
    model_selection: RunModelSelectionSchema,
    status: RunStatusSchema,
    browser_report: BrowserReportSchema.optional(),
    browser_use: z.literal(true).optional(),
    wechat_delivery: z
      .enum(['pending', 'unbound', 'sending', 'accepted', 'failed', 'unknown', 'skipped'])
      .optional(),
    attempt_id: uuid,
    attempt_no: z.number().int().positive(),
    waiting: z
      .union([
        z.object({ checkpoint_id: uuid, invocation_id: uuid, approval_id: uuid }).strict(),
        z
          .object({
            checkpoint_id: uuid,
            invocation_id: uuid,
            approval_id: uuid,
            approval_kind: z.enum(['document', 'browser']),
          })
          .strict(),
      ])
      .nullable(),
    pause: z
      .object({
        pause_id: uuid,
        reason: z.enum(['user', 'runtime']),
        purpose: z.enum(['none', 'manual_compact', 'automatic_compact']),
        status: z.enum(['pending', 'paused']),
      })
      .strict()
      .nullable()
      .optional(),
    can_pause: z.boolean().optional(),
    workspace: workspaceSummarySchema.optional(),
    workspaces: z.array(workspaceSummarySchema).optional(),
    can_resume: z.boolean(),
    authorization_revision: z.literal('delegation/1').optional(),
    execution_lifecycle: ExecutionLifecycleSchema.optional(),
    goal_result: GoalResultSchema.nullable().optional(),
    document_effects: z
      .array(
        z
          .object({
            workspace_id: z.string().min(1),
            path: z.string(),
            invocation_id: uuid,
            read_invocation_id: uuid.nullable(),
            version: z.string().nullable(),
            operation: z.enum(['create', 'replace']).optional(),
            status: z.enum(['applied', 'verified', 'conflict', 'failed', 'unknown']),
          })
          .strict(),
      )
      .optional(),
    created_reminders: z
      .array(
        taskCreatedSchema
          .innerType()
          .extend({ invocation_id: uuid })
          .refine((task) =>
            task.time_basis
              ? task.display_version === 'elapsed/1' &&
                (task.tzdb_version !== null ||
                  (task.timezone_id === 'UTC' &&
                    task.fold === 0 &&
                    task.resolved_utc_offset_seconds === 0))
              : task.display_version === undefined && task.tzdb_version !== null,
          ),
      )
      .max(64)
      .optional(),
    reminder_time_errors: z
      .array(z.object({ invocation_id: uuid, error: timeFailure }).strict())
      .max(64)
      .optional(),
  })
  .strict();

export type ExecutionKind = z.infer<typeof ExecutionKindSchema>;
export type HarnessUsage = z.infer<typeof HarnessUsageSchema>;
export type HarnessSnapshot = z.infer<typeof HarnessSnapshotSchema>;
export type HarnessPauseSnapshot = z.infer<typeof HarnessPauseSnapshotSchema>;
export type HarnessR3Context = z.infer<typeof HarnessR3ContextSchema>;
export type HarnessR3Snapshot = z.infer<typeof HarnessR3SnapshotSchema>;
export type HarnessR3ContextStart = z.infer<typeof HarnessR3ContextStartSchema>;
export type HarnessTool = z.infer<typeof HarnessToolSchema>;
export type HarnessModelReply = z.infer<typeof HarnessModelReplySchema>;
export type HarnessRequest = z.infer<typeof HarnessRequestSchema>;
export type HarnessStart = z.infer<typeof HarnessStartSchema>;
export type HarnessReply = z.infer<typeof HarnessReplySchema>;
export type HarnessApprovalDecision = z.infer<typeof HarnessApprovalDecisionSchema>;
export type RunView = z.infer<typeof RunViewSchema>;
export type ContextPolicy = z.infer<typeof ContextPolicySchema>;
export type HarnessContextMeasurement = z.infer<typeof HarnessContextMeasurementSchema>;
export type HarnessModelStep = z.infer<typeof HarnessModelStepSchema>;
export type HarnessObservation = z.infer<typeof HarnessObservationSchema>;

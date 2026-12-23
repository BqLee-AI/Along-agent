// Shared contracts and bounds for the network-isolated code sandbox (#399 Phase 2).
// Postgres, R3 freezes, and v4 snapshots store only immutable artifact metadata and
// bounded sanitized execution summaries — never code payloads, raw stdout dumps, or image base64.
import { z } from 'zod';

export const SANDBOX_MAX_CODE_BYTES = 64 * 1024;
export const SANDBOX_MAX_INPUT_BYTES = 32 * 1024 * 1024;
export const SANDBOX_MAX_OUTPUT_BYTES = 20 * 1024 * 1024;
export const SANDBOX_MAX_OUTPUT_FILES = 10;
export const SANDBOX_MAX_REQUEST_BYTES = 48 * 1024 * 1024;
export const SANDBOX_MAX_RESPONSE_BYTES = 32 * 1024 * 1024;
export const SANDBOX_MAX_STREAM_BYTES = 32 * 1024;
export const SANDBOX_DEFAULT_TIMEOUT_SECONDS = 30;
export const SANDBOX_MAX_TIMEOUT_SECONDS = 60;
export const SANDBOX_MAX_CALLS_PER_RUN = 6;
export const SANDBOX_MAX_CONCURRENT_PER_OWNER = 1;
export const SANDBOX_SLOT_WAIT_TIMEOUT_MS = 10_000;

export const SANDBOX_ALLOWED_ARTIFACT_MIMES = [
  'image/png',
  'image/jpeg',
  'text/csv',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/pdf',
  'application/json',
  'text/markdown',
  'text/plain',
] as const;
export type SandboxAllowedArtifactMime = (typeof SANDBOX_ALLOWED_ARTIFACT_MIMES)[number];

export const SandboxArtifactKindSchema = z.enum([
  'image',
  'spreadsheet',
  'document',
  'data',
  'text',
]);
export type SandboxArtifactKind = z.infer<typeof SandboxArtifactKindSchema>;

export const SandboxRuntimeSchema = z.enum(['python', 'node']);
export type SandboxRuntime = z.infer<typeof SandboxRuntimeSchema>;

export const SandboxRunStatusSchema = z.enum([
  'ok',
  'timeout',
  'oom',
  'runtime_error',
  'output_limit_exceeded',
]);
export type SandboxRunStatus = z.infer<typeof SandboxRunStatusSchema>;

const uuid = z.string().uuid();
const sha256 = z.string().regex(/^[a-f0-9]{64}$/u);
const safe = z.number().int().nonnegative().safe();
const utf8 = new TextEncoder();
const unpairedSurrogate = /[\uD800-\uDFFF]/u;

const boundedUtf8 = (max: number) =>
  z
    .string()
    .max(max)
    .refine((value) => !unpairedSurrogate.test(value) && utf8.encode(value).byteLength <= max, {
      message: `expected at most ${max} UTF-8 bytes of Unicode text`,
    });

export const SandboxMountNameSchema = z
  .string()
  .min(1)
  .max(128)
  .refine(
    (name) =>
      name !== '.' &&
      name !== '..' &&
      name === name.trim() &&
      !/[\\/\p{Cc}\p{Cs}:*?"<>|]/u.test(name),
    'invalid sandbox mount_name',
  );

export const SandboxInputFileSchema = z.discriminatedUnion('source', [
  z
    .object({
      source: z.literal('attachment'),
      attachment_id: uuid,
      mount_name: SandboxMountNameSchema.optional(),
    })
    .strict(),
  z
    .object({
      source: z.literal('workspace'),
      workspace_id: z.string().min(1).max(128),
      relative_path: z.string().min(1).max(1024),
      mount_name: SandboxMountNameSchema.optional(),
    })
    .strict(),
]);
export type SandboxInputFile = z.infer<typeof SandboxInputFileSchema>;

export const SandboxRunInputSchema = z
  .object({
    runtime: SandboxRuntimeSchema,
    code: z
      .string()
      .min(1)
      .max(SANDBOX_MAX_CODE_BYTES)
      .refine((value) => utf8.encode(value).byteLength <= SANDBOX_MAX_CODE_BYTES, {
        message: `code exceeds ${SANDBOX_MAX_CODE_BYTES} UTF-8 bytes`,
      }),
    input_files: z.array(SandboxInputFileSchema).max(16).optional(),
    timeout_seconds: z.number().int().min(1).max(SANDBOX_MAX_TIMEOUT_SECONDS).optional(),
  })
  .strict();
export type SandboxRunInput = z.infer<typeof SandboxRunInputSchema>;

/** Safe owner-scoped artifact metadata exposed to the model and Web UI (never storage_key/base64). */
export const SandboxArtifactViewSchema = z
  .object({
    artifact_id: uuid,
    invocation_id: uuid,
    filename: z.string().min(1).max(255),
    content_type: z.enum(SANDBOX_ALLOWED_ARTIFACT_MIMES),
    byte_size: safe,
    sha256,
    kind: SandboxArtifactKindSchema,
    created_at: z.string().min(1).max(64).optional(),
  })
  .strict();
export type SandboxArtifactView = z.infer<typeof SandboxArtifactViewSchema>;

/** Accepted successful `sandbox_run` payload stored in `tool_invocations.accepted_result`. */
export const SandboxRunPayloadSchema = z
  .object({
    kind: z.literal('sandbox_run'),
    runtime: SandboxRuntimeSchema,
    status: z.literal('ok'),
    exit_code: z.literal(0),
    duration_ms: safe,
    stdout: boundedUtf8(SANDBOX_MAX_STREAM_BYTES),
    stderr: boundedUtf8(SANDBOX_MAX_STREAM_BYTES),
    stdout_truncated: z.boolean(),
    stderr_truncated: z.boolean(),
    artifacts: z.array(SandboxArtifactViewSchema).max(SANDBOX_MAX_OUTPUT_FILES),
    rejected_outputs: z
      .array(
        z
          .object({
            filename: boundedUtf8(255),
            reason: z.enum([
              'disallowed_type',
              'magic_mismatch',
              'invalid_utf8',
              'symlink_or_special',
              'size_limit',
            ]),
          })
          .strict(),
      )
      .max(32)
      .optional(),
    untrusted_source: z.literal('sandbox_output'),
  })
  .strict();
export type SandboxRunPayload = z.infer<typeof SandboxRunPayloadSchema>;

/** Single-use durable receipt tracking which chart artifact was already inspected by a vision model. */
export const SandboxChartInspectionSchema = z
  .object({
    artifact_id: uuid,
    invocation_id: uuid,
  })
  .strict();
export type SandboxChartInspection = z.infer<typeof SandboxChartInspectionSchema>;

// L0 read-only paginated reader for document attachments bound to the current Run (#399 Phase 1).
import { httpStatusForError, ReadAttachmentSliceInputSchema } from '@along/contracts';
import type { Pool } from 'pg';
import {
  hasRunBoundDocumentAttachment,
  readRunAttachmentSlice,
} from '../../features/conversations/public.js';
import { ApplicationError } from '../../platform/errors.js';
import type { ToolContext, ToolOutcome } from './contracts.js';
import { executeReadOnlyInvocation } from './invocations/invocations.js';

const attachmentDenied = {
  status: 'denied' as const,
  error: { code: 'TOOL_FORBIDDEN', message: 'attachment slice access rejected' },
};

export function invokeAttachmentSlice(
  pool: Pool,
  ctx: ToolContext,
  input: { invocationId: string; toolId: string; args: unknown },
): Promise<ToolOutcome> {
  return executeReadOnlyInvocation(
    pool,
    ctx,
    input,
    async (frozen) => {
      const parsed = ReadAttachmentSliceInputSchema.safeParse(input.args);
      if (!parsed.success) return attachmentDenied;
      const result = await readRunAttachmentSlice(pool, {
        ownerId: frozen.ownerId,
        conversationId: frozen.conversationId,
        runId: frozen.runId,
        input: parsed.data,
      });
      if (result.status === 'denied') return attachmentDenied;
      if (result.status === 'failed') {
        return {
          status: 'failed',
          error: { code: result.code, message: result.message },
        };
      }
      return { status: 'ok', result: result.payload };
    },
    async (client, observed) => {
      // Re-verify attachment ownership & Run binding inside the acceptance short transaction.
      if (observed.status === 'ok' && observed.result.kind === 'attachment_slice') {
        const ok = await hasRunBoundDocumentAttachment(client, {
          ownerId: ctx.ownerId,
          conversationId: ctx.conversationId,
          runId: ctx.runId,
          attachmentId: observed.result.attachment_id,
          expectedSha256: observed.result.sha256,
        });
        if (!ok) return attachmentDenied;
      }
      return undefined;
    },
    async (client, accepted) => {
      if (accepted.status === 'ok' && accepted.result.kind === 'attachment_slice') {
        return hasRunBoundDocumentAttachment(client, {
          ownerId: ctx.ownerId,
          conversationId: ctx.conversationId,
          runId: ctx.runId,
          attachmentId: accepted.result.attachment_id,
          expectedSha256: accepted.result.sha256,
        });
      }
      return true;
    },
  ).catch((error: unknown) => {
    if (error instanceof ApplicationError && httpStatusForError(error.code) === 403) {
      return { ...attachmentDenied, invocationId: input.invocationId, replayed: false };
    }
    throw error;
  });
}

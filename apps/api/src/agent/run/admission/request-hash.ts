import { createHash } from 'node:crypto';
import type { PageContext, SkillSelection } from '@along/contracts';
import type { SendMessageBody } from '../../../features/conversations/public.js';
import { validationError } from '../../../platform/errors.js';

export function pgErrorOf(err: unknown): { code?: string; constraint?: string } | null {
  if (!err || typeof err !== 'object') return null;
  const code = 'code' in err ? err.code : undefined;
  const constraint = 'constraint' in err ? err.constraint : undefined;
  return {
    code: typeof code === 'string' ? code : undefined,
    constraint: typeof constraint === 'string' ? constraint : undefined,
  };
}

export function requestHashOf(input: {
  conversationId: string | undefined;
  text: string;
  hasFiles?: boolean;
  attachmentIds?: string[];
  timezone: string | null;
  fold: string;
  workspaceIds?: string[];
  clarificationOfRunId?: string;
  modelSelection?: { provider_id: string; model_id: string };
  newsEditionId?: string;
  skill?: SkillSelection;
  browserUse?: { url: string };
  localBrowserLeaseId?: string;
  pageContext?: PageContext;
}): string {
  const material: unknown[] = [
    input.conversationId ?? null,
    input.text,
    input.timezone,
    input.fold,
  ];
  if (input.hasFiles) material.push({ files: true });
  // Preserve submitted attachment order: reordering images/documents changes user intent,
  // so reusing an Idempotency-Key with reordered attachment_ids must return 409 STATE_CONFLICT.
  if (input.attachmentIds !== undefined)
    material.push({ attachment_ids: [...input.attachmentIds] });
  if (input.pageContext)
    material.push({
      page_context: [
        input.pageContext.mode,
        input.pageContext.title,
        input.pageContext.url,
        input.pageContext.content,
        input.pageContext.truncated,
      ],
    });
  if (input.workspaceIds !== undefined) material.push([...input.workspaceIds].sort());
  if (input.clarificationOfRunId !== undefined) material.push(input.clarificationOfRunId);
  if (input.newsEditionId) material.push({ news_edition_id: input.newsEditionId });
  if (input.skill) material.push({ skill: [input.skill.id, input.skill.revision] });
  if (input.browserUse) material.push({ browser_use: input.browserUse.url });
  if (input.localBrowserLeaseId) {
    material.push({ local_browser_lease_id: input.localBrowserLeaseId });
  }
  material.push('delegation/1');
  if (input.modelSelection !== undefined)
    material.push({
      model_selection: [input.modelSelection.provider_id, input.modelSelection.model_id],
    });
  const canonical = JSON.stringify(material);
  return createHash('sha256')
    .update(input.workspaceIds !== undefined ? 'harness/workspace-set/v1\0' : 'harness/v1\0')
    .update(canonical, 'utf8')
    .digest('hex');
}

export function payloadHashOf(requestHash: string, cardRef: SendMessageBody['card_ref']): string {
  return cardRef === undefined
    ? requestHash
    : createHash('sha256')
        .update(JSON.stringify([requestHash, cardRef]))
        .digest('hex');
}

export function textOf(body: SendMessageBody): string {
  if (!body.raw_text) throw validationError('raw_text is required');
  return body.raw_text;
}

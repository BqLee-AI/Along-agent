import { createHash } from 'node:crypto';
import type { ExecutionKind, PageContext, SkillSelection } from '@along/contracts';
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
  timezone: string | null;
  fold: string;
  execution: ExecutionKind;
  workspaceId?: string;
  workspaceIds?: string[];
  clarificationOfRunId?: string;
  authorizationRevision?: 'delegation/1';
  modelSelection?: { provider_id: string; model_id: string };
  newsEditionId?: string;
  skill?: SkillSelection;
  browserUse?: { url: string };
  pageContext?: PageContext;
}): string {
  const material: unknown[] = [
    input.conversationId ?? null,
    input.text,
    input.timezone,
    input.fold,
  ];
  if (input.hasFiles) material.push({ files: true });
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
  if (input.workspaceId !== undefined) material.push(input.workspaceId);
  if (input.workspaceIds !== undefined) material.push([...input.workspaceIds].sort());
  if (input.clarificationOfRunId !== undefined) material.push(input.clarificationOfRunId);
  if (input.newsEditionId) material.push({ news_edition_id: input.newsEditionId });
  if (input.skill) material.push({ skill: [input.skill.id, input.skill.revision] });
  if (input.browserUse) material.push({ browser_use: input.browserUse.url });
  if (input.authorizationRevision) material.push(input.authorizationRevision);
  if (input.modelSelection !== undefined)
    material.push({
      model_selection: [input.modelSelection.provider_id, input.modelSelection.model_id],
    });
  const canonical = JSON.stringify(material);
  return createHash('sha256')
    .update(
      input.workspaceIds !== undefined
        ? 'harness/workspace-set/v1\0'
        : input.workspaceId !== undefined
          ? 'harness/workspace/v2\0'
          : input.execution === 'harness'
            ? 'harness/v1\0'
            : '',
    )
    .update(canonical, 'utf8')
    .digest('hex');
}

export function payloadHashOf(requestHash: string, cardRef: SendMessageBody['card_ref']): string {
  // Card binding affects routing eligibility but was absent from the legacy ledger.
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

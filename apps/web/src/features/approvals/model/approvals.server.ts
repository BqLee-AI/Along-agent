import 'server-only';

import {
  ApprovalDetailSchema,
  DocumentApprovalDetailSchema,
  ExternalActionApprovalDetailSchema,
} from '@along/contracts';
import { readServerEnvelope } from '@/shared/http/server';
import { pageReturnTo, type PageQuery } from '@/shared/session/navigation';
import { MeSchema } from '@/shared/session/identity';
import { ApprovalPageSchema, approvalFilter } from './approval';

export async function readApprovals(query: PageQuery) {
  const status = approvalFilter(query.status);
  const result = await readServerEnvelope(
    (api) => api.api.v1.approvals.get({ query: { status, limit: '50' } }),
    {
      returnTo: pageReturnTo('/approvals', query),
      schema: ApprovalPageSchema,
      invalidMessage: '提醒确认响应无法核验，未将错误当作空列表。',
    },
  );
  return {
    status,
    initial: result.ok ? result.data : null,
    initialError: result.ok ? null : result.message,
  };
}

async function readApprovalPage<T extends { approval_id: string }>(
  path: string,
  id: string,
  query: PageQuery,
  call: Parameters<typeof readServerEnvelope>[0],
  schema: { safeParse(input: unknown): { success: true; data: T } | { success: false } },
  invalidMessage: string,
) {
  const returnTo = pageReturnTo(`${path}/${encodeURIComponent(id)}`, query);
  const [result, identity] = await Promise.all([
    readServerEnvelope<T>(call, {
      returnTo,
      schema,
      validate: (d) => d.approval_id === id,
      invalidMessage,
    }),
    readServerEnvelope((api) => api.api.v1.me.get(), {
      returnTo,
      schema: MeSchema,
      invalidMessage: '身份响应无法核验。',
    }),
  ]);
  return {
    returnTo,
    detail: result.ok ? result.data : null,
    error: result.ok ? null : result.message,
    me: identity.ok ? identity.data : null,
    identityError: identity.ok ? null : identity.message,
  };
}

export const readReminderApproval = (id: string, query: PageQuery) =>
  readApprovalPage(
    '/approvals',
    id,
    query,
    (api) => api.api.v1.approvals({ id: encodeURIComponent(id) }).get(),
    ApprovalDetailSchema,
    '冻结确认内容无法核验，未开放任何决议操作。',
  );

export async function readExternalActionApproval(id: string, query: PageQuery) {
  const page = await readApprovalPage(
    '/external-action-approvals',
    id,
    query,
    (api) => api.api.v1['external-action-approvals']({ id: encodeURIComponent(id) }).get(),
    ExternalActionApprovalDetailSchema,
    '身份或冻结内容无法核验，未开放决议操作。',
  );
  return {
    returnTo: page.returnTo,
    detail: page.detail && page.me ? page.detail : null,
    me: page.me,
    error: page.error ?? page.identityError,
  };
}

export const readDocumentApproval = (id: string, query: PageQuery) =>
  readApprovalPage(
    '/document-approvals',
    id,
    query,
    (api) => api.api.v1['document-approvals']({ id: encodeURIComponent(id) }).get(),
    DocumentApprovalDetailSchema,
    '冻结文档正文无法核验，因此不能批准。',
  );

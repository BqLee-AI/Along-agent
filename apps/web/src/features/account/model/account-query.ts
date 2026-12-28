import 'server-only';

import { AccountViewSchema, authStatusSchema, workspaceSummarySchema } from '@along/contracts';
import { z } from 'zod';
import { readServerEnvelope } from '@/shared/http/server';
import { MeSchema } from '@/shared/session/identity';
import type { AccountRead } from './account';

const readAccount = async <T>(
  call: Parameters<typeof readServerEnvelope>[0],
  schema: { safeParse(input: unknown): { success: true; data: T } | { success: false } },
  returnTo?: string,
): Promise<AccountRead<T>> => {
  const res = await readServerEnvelope<T>(call, { schema, returnTo, invalidCode: null });
  return res.ok ? { ok: true, data: res.data } : { ok: false, failure: res };
};

export const readAccountStatus = () =>
  readAccount((api) => api.api.v1.auth.status.get(), authStatusSchema);

export const readAccountIdentity = () => readAccount((api) => api.api.v1.me.get(), MeSchema);

/** Owner-scoped account read; a 401 here is a protected-page boundary and redirects to login. */
export const readAccountProfile = () =>
  readAccount((api) => api.api.v1.auth.account.get(), AccountViewSchema, '/account');

const workspaceListSchema = z.object({ items: z.array(workspaceSummarySchema) }).strict();

export const readAccountWorkspaces = () =>
  readAccount((api) => api.api.v1.workspaces.get(), workspaceListSchema);

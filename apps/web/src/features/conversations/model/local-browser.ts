import {
  LocalBrowserApprovalDecidedSchema,
  LocalBrowserLeaseListSchema,
  LocalBrowserLeaseViewSchema,
  type LocalBrowserApprovalDecided,
  type LocalBrowserApprovalDecisionInput,
  type LocalBrowserLeaseView,
} from '@along/contracts';
import { readEnvelope } from '@/shared/http/client';
import { writeOptions } from '@/shared/http/eden';

const LEASES_BASE = '/api/v1/local-browser/leases';

function leasePath(leaseId: string): string {
  return `${LEASES_BASE}/${encodeURIComponent(leaseId)}`;
}

export async function listLocalBrowserLeases(
  signal: AbortSignal,
): Promise<LocalBrowserLeaseView[]> {
  const data = await readEnvelope(
    await fetch(LEASES_BASE, {
      cache: 'no-store',
      credentials: 'same-origin',
      signal,
    }),
  );
  return LocalBrowserLeaseListSchema.parse(data).items;
}

export async function readLocalBrowserLease(
  leaseId: string,
  signal: AbortSignal,
): Promise<LocalBrowserLeaseView> {
  const data = await readEnvelope(
    await fetch(leasePath(leaseId), {
      cache: 'no-store',
      credentials: 'same-origin',
      signal,
    }),
  );
  return LocalBrowserLeaseViewSchema.parse(data);
}

export async function grantLocalBrowserOriginRequest(
  leaseId: string,
  origin: string,
  csrf: string | null,
  signal: AbortSignal,
): Promise<LocalBrowserLeaseView> {
  const data = await readEnvelope(
    await fetch(`${leasePath(leaseId)}/grant-origin`, {
      method: 'POST',
      cache: 'no-store',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json', ...writeOptions(csrf).headers },
      body: JSON.stringify({ origin }),
      signal,
    }),
  );
  return LocalBrowserLeaseViewSchema.parse(data);
}

export async function decideLocalBrowserApprovalRequest(
  leaseId: string,
  approvalId: string,
  input: LocalBrowserApprovalDecisionInput,
  csrf: string | null,
  signal: AbortSignal,
): Promise<LocalBrowserApprovalDecided> {
  const data = await readEnvelope(
    await fetch(`${leasePath(leaseId)}/approvals/${encodeURIComponent(approvalId)}/decide`, {
      method: 'POST',
      cache: 'no-store',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json', ...writeOptions(csrf).headers },
      body: JSON.stringify(input),
      signal,
    }),
  );
  return LocalBrowserApprovalDecidedSchema.parse(data);
}

export async function revokeLocalBrowserLeaseRequest(
  leaseId: string,
  reason: string | undefined,
  csrf: string | null,
  signal: AbortSignal,
): Promise<LocalBrowserLeaseView> {
  const data = await readEnvelope(
    await fetch(`${leasePath(leaseId)}/revoke`, {
      method: 'POST',
      cache: 'no-store',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json', ...writeOptions(csrf).headers },
      body: JSON.stringify(reason ? { reason } : {}),
      signal,
    }),
  );
  return LocalBrowserLeaseViewSchema.parse(data);
}

export function formatLocalBrowserHost(originOrUrl: string): string {
  const parsed = URL.parse(originOrUrl);
  return parsed?.host || originOrUrl;
}

export function localBrowserLeaseStatusLabel(
  lease: Pick<LocalBrowserLeaseView, 'status' | 'pending_action' | 'blocked_origin'>,
): string {
  if (lease.status === 'revoked') return '已停止';
  if (lease.status === 'expired') return '已过期';
  if (lease.pending_action && lease.pending_action.status !== 'rejected') {
    return lease.pending_action.status === 'approved' ? '已批准，待继续' : '等待确认';
  }
  if (lease.blocked_origin) return '等待跨站放行';
  return lease.status === 'bound' ? '运行中' : '已就绪';
}

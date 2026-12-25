import {
  DesktopApprovalDecideResponseSchema,
  DesktopAuditListSchema,
  DesktopDeviceCreatedSchema,
  DesktopDeviceListSchema,
  DesktopDeviceRevokedSchema,
  DesktopSessionEndResponseSchema,
  DesktopSessionListSchema,
  DesktopSkydiveSessionResponseSchema,
  ProviderListSchema,
  type DesktopActionEventView,
  type DesktopApprovalDecideResponse,
  type DesktopDeviceCreated,
  type DesktopDeviceRevoked,
  type DesktopDeviceView,
  type DesktopSessionEndResponse,
  type DesktopSessionView,
  type DesktopSkydiveSessionResponse,
  type ProviderView,
} from '@along/contracts';
import { ApiReadError, postWithCsrf, readEnvelope } from '@/shared/http/client';

const DEVICES_PATH = '/api/v1/desktop/devices';
const SESSIONS_PATH = '/api/v1/desktop/sessions';
const SKYDIVE_SESSIONS_PATH = '/api/v1/desktop/skydive/sessions';
const MODEL_PROVIDERS_PATH = '/api/v1/model-providers';

export async function listDesktopDevices(signal?: AbortSignal): Promise<DesktopDeviceView[]> {
  const response = await fetch(DEVICES_PATH, { cache: 'no-store', signal });
  return DesktopDeviceListSchema.parse(await readEnvelope(response)).items;
}

export async function createDesktopDevice(
  name: string,
  signal?: AbortSignal,
): Promise<DesktopDeviceCreated> {
  const data = await postWithCsrf(DEVICES_PATH, { name, platform: 'windows' }, signal);
  return DesktopDeviceCreatedSchema.parse(data);
}

export async function revokeDesktopDevice(
  deviceId: string,
  signal?: AbortSignal,
): Promise<DesktopDeviceRevoked> {
  const data = await postWithCsrf(
    `${DEVICES_PATH}/${encodeURIComponent(deviceId)}/actions/revoke`,
    {},
    signal,
  );
  return DesktopDeviceRevokedSchema.parse(data);
}

export async function listDesktopSessions(signal?: AbortSignal): Promise<DesktopSessionView[]> {
  const response = await fetch(SESSIONS_PATH, { cache: 'no-store', signal });
  return DesktopSessionListSchema.parse(await readEnvelope(response)).items;
}

export async function listDesktopSessionEvents(
  sessionId: string,
  signal?: AbortSignal,
): Promise<DesktopActionEventView[]> {
  const response = await fetch(`${SESSIONS_PATH}/${encodeURIComponent(sessionId)}/events`, {
    cache: 'no-store',
    signal,
  });
  return DesktopAuditListSchema.parse(await readEnvelope(response)).items;
}

export async function decideDesktopApproval(
  sessionId: string,
  approvalId: string,
  input: { presentation_hash: string; decision: 'approve' | 'deny' },
  signal?: AbortSignal,
): Promise<DesktopApprovalDecideResponse> {
  const data = await postWithCsrf(
    `${SESSIONS_PATH}/${encodeURIComponent(sessionId)}/approvals/${encodeURIComponent(approvalId)}/actions/decide`,
    input,
    signal,
  );
  return DesktopApprovalDecideResponseSchema.parse(data);
}

export function filterRealtimeDesktopProviders(items: readonly ProviderView[]): ProviderView[] {
  return items.filter(
    (item) =>
      item.enabled && item.realtime_protocol !== undefined && item.realtime_protocol !== 'none',
  );
}

export async function listRealtimeDesktopProviders(signal?: AbortSignal): Promise<ProviderView[]> {
  const response = await fetch(MODEL_PROVIDERS_PATH, { cache: 'no-store', signal });
  return filterRealtimeDesktopProviders(
    ProviderListSchema.parse(await readEnvelope(response)).items,
  );
}

export async function startSkydiveSession(
  input: {
    device_id: string;
    provider_id: string;
    mode?: 'skydive_guide' | 'skydive_act';
    app_scope?: string[];
    max_duration_sec?: number;
  },
  signal?: AbortSignal,
): Promise<DesktopSkydiveSessionResponse> {
  const data = await postWithCsrf(
    SKYDIVE_SESSIONS_PATH,
    { mode: 'skydive_guide', ...input },
    signal,
  );
  return DesktopSkydiveSessionResponseSchema.parse(data);
}

export function parseAppScopeInput(raw: string): string[] {
  return raw
    .split(/[,，\s]+/u)
    .map((item) => item.trim())
    .filter((item) => item.length > 0)
    .slice(0, 32);
}

export async function endDesktopSession(
  sessionId: string,
  reason?: string,
  signal?: AbortSignal,
): Promise<DesktopSessionEndResponse> {
  const data = await postWithCsrf(
    `${SESSIONS_PATH}/${encodeURIComponent(sessionId)}/actions/end`,
    reason ? { reason } : {},
    signal,
  );
  return DesktopSessionEndResponseSchema.parse(data);
}

export interface PendingDesktopApprovalItem {
  approvalId: string;
  sessionId: string;
  presentationHash: string;
  controlGeneration: number;
  reason: string;
  foregroundApp: string | null;
  actionSummary: string;
  createdAt: string;
}

/**
 * Derives still-pending frozen desktop approvals from the append-only audit stream.
 * Any approval that already has an `approved`, `rejected`, or `claimed` record is excluded.
 */
export function extractPendingDesktopApprovals(
  events: readonly DesktopActionEventView[],
): PendingDesktopApprovalItem[] {
  const settled = new Set<string>();
  for (const event of events) {
    if (event.kind !== 'approval_wait') continue;
    const id = typeof event.summary.approval_id === 'string' ? event.summary.approval_id : null;
    if (
      id &&
      (event.outcome === 'approved' || event.outcome === 'rejected' || event.outcome === 'claimed')
    ) {
      settled.add(id);
    }
  }
  const pending: PendingDesktopApprovalItem[] = [];
  for (const event of events) {
    if (event.kind !== 'approval_wait' || event.outcome !== 'pending') continue;
    const approvalId =
      typeof event.summary.approval_id === 'string' ? event.summary.approval_id : null;
    const presentationHash =
      typeof event.summary.presentation_hash === 'string' ? event.summary.presentation_hash : null;
    if (!approvalId || !presentationHash || settled.has(approvalId)) continue;
    pending.push({
      approvalId,
      sessionId: event.session_id,
      presentationHash,
      controlGeneration: Number(event.summary.control_generation ?? 1),
      reason: String(event.summary.reason ?? 'high_risk_action'),
      foregroundApp: event.foreground_app,
      actionSummary: String(event.summary.action_summary ?? '高风险桌面操作'),
      createdAt: event.created_at,
    });
  }
  return pending;
}

export function formatFrozenUtc(iso: string): string {
  return `${iso.slice(0, 16).replace('T', ' ')} UTC`;
}

export function desktopDeviceError(error: unknown): string {
  if (error instanceof ApiReadError) return error.publicMessage;
  if (error instanceof Error && error.message) return error.message;
  return '未能确认桌面设备或审计状态，请稍后刷新重试。';
}

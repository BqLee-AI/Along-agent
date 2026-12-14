import { z } from 'zod';
import { ApiReadError, readEnvelope } from '@/shared/http/client';
import { api } from '@/shared/http/eden';
import { MeSchema } from '@/shared/session/identity';

const base = '/api/v1/connectors/email';

const tlsMode = z.enum(['imaps', 'starttls']);
const folderView = z.object({
  id: z.string(),
  name: z.string(),
  displayName: z.string(),
});
const discoveredFolder = z.object({
  name: z.string(),
  displayName: z.string(),
  delimiter: z.string().nullable(),
  selectable: z.boolean(),
});
const connectionView = z.object({
  id: z.string(),
  providerKind: z.literal('imap'),
  label: z.string(),
  emailAddress: z.string(),
  imapHost: z.string(),
  imapPort: z.number().int(),
  tlsMode,
  hasCredential: z.boolean(),
  folders: z.array(folderView),
  lookbackDays: z.number().int(),
  maxMessagesPerRead: z.number().int(),
  status: z.literal('connected'),
  revision: z.string(),
  lastVerifiedAt: z.string().nullable(),
  lastErrorCode: z.string().nullable(),
  updatedAt: z.string(),
});
const listResponse = z.object({
  ownerId: z.string().uuid(),
  items: z.array(connectionView),
});
const probeResponse = z.object({
  ok: z.literal(true),
  folders: z.array(discoveredFolder),
});
const disconnectResponse = z.object({
  disconnected: z.literal(true),
  id: z.string(),
});

export type EmailTlsMode = z.infer<typeof tlsMode>;
export type EmailFolderView = z.infer<typeof folderView>;
export type EmailDiscoveredFolder = z.infer<typeof discoveredFolder>;
export type EmailConnectionView = z.infer<typeof connectionView>;
export type EmailConnectionList = z.infer<typeof listResponse>;

export interface EmailProviderPreset {
  id: string;
  label: string;
  imapHost: string;
  imapPort: number;
  tlsMode: EmailTlsMode;
  hint: string;
}

export const EMAIL_PROVIDER_PRESETS: readonly EmailProviderPreset[] = [
  {
    id: 'qq',
    label: 'QQ 邮箱',
    imapHost: 'imap.qq.com',
    imapPort: 993,
    tlsMode: 'imaps',
    hint: '需在 QQ 邮箱设置中开启 IMAP 服务并生成 16 位授权码。',
  },
  {
    id: '163',
    label: '网易 163 邮箱',
    imapHost: 'imap.163.com',
    imapPort: 993,
    tlsMode: 'imaps',
    hint: '需在 163 邮箱开启 IMAP/SMTP 服务并使用客户端授权密码。',
  },
  {
    id: 'gmail',
    label: 'Gmail',
    imapHost: 'imap.gmail.com',
    imapPort: 993,
    tlsMode: 'imaps',
    hint: '开启两步验证后，在 Google 账户安全页生成应用专用密码。',
  },
  {
    id: 'outlook',
    label: 'Outlook / Microsoft 365',
    imapHost: 'outlook.office365.com',
    imapPort: 993,
    tlsMode: 'imaps',
    hint: '使用支持 IMAP 的应用专用密码或企业邮箱 IMAP 授权凭据。',
  },
  {
    id: 'custom',
    label: '标准企业 / 自定义 IMAP',
    imapHost: '',
    imapPort: 993,
    tlsMode: 'imaps',
    hint: '支持 IMAPS（通常 993）或强制 STARTTLS（通常 143/587），拒绝明文降级。',
  },
];

export const EMAIL_ERROR_CODE_LABELS: Readonly<Record<string, string>> = {
  authentication: '上次读取认证失败，请检查授权码是否失效',
  timeout: '上次连接或读取超时',
  tls: '上次 TLS 证书校验失败',
  folder_unavailable: '部分已确认文件夹不存在或不可读',
  connection: '上次无法连接到 IMAP 服务器',
  blocked_address: '主机地址未通过公网安全校验',
  protocol: '上次 IMAP 协议响应异常',
};

function apiReason(error: ApiReadError): string | null {
  const details = error.details;
  if (
    details &&
    typeof details === 'object' &&
    'reason' in details &&
    typeof details.reason === 'string'
  ) {
    return details.reason;
  }
  return null;
}

class EmailSessionChanged extends Error {}

export function isEmailSessionChanged(error: unknown): boolean {
  return (
    error instanceof EmailSessionChanged ||
    (error instanceof ApiReadError && error.status === 403 && apiReason(error) === 'CSRF_MISMATCH')
  );
}

export function emailConnectorError(error: unknown, fallback: string): string {
  if (error instanceof EmailSessionChanged) return error.message;
  if (error instanceof ApiReadError) {
    const reason = apiReason(error);
    if (reason === 'EMAIL_BLOCKED_ADDRESS')
      return '邮箱主机地址未通过公网安全校验（禁止连接回环、内网或保留地址）。';
    if (reason === 'EMAIL_AUTH_FAILED')
      return '邮箱登录认证失败。请确认邮箱地址正确，并使用 IMAP 授权码或应用专用密码。';
    if (reason === 'EMAIL_TLS_FAILED')
      return 'IMAP TLS 证书或加密升级校验失败。服务端拒绝降级明文传输。';
    if (reason === 'EMAIL_TIMEOUT')
      return '连接 IMAP 服务器超时，请检查主机、端口或网络状态后重试。';
    if (reason === 'EMAIL_FOLDER_UNAVAILABLE')
      return '所选文件夹不存在或无只读打开权限，请重新读取文件夹列表后再确认。';
    if (reason === 'EMAIL_TARGET_CHANGE_REQUIRES_CREDENTIAL')
      return '修改邮箱地址、主机、端口或加密模式时，必须显式提供新的授权码。';
    if (reason === 'EMAIL_CONNECTION_CHANGED')
      return '邮箱连接配置已变更，请刷新当前状态后再操作。';
    if (error.publicMessage) return error.publicMessage;
  }
  return fallback;
}

function requireSignedResponse(response: Response) {
  if (response.status === 401) throw new EmailSessionChanged('请先登录 Along。');
}

async function csrfForOwner(ownerId: string, signal?: AbortSignal): Promise<string> {
  const result = await api.api.v1.me.get({ fetch: { signal } });
  requireSignedResponse(result.response);
  const { user, csrf_token } = MeSchema.parse(await readEnvelope(result));
  if (!csrf_token) throw new EmailSessionChanged('请先登录 Along。');
  if (user.id !== ownerId)
    throw new EmailSessionChanged('Along 登录账号已切换，请刷新页面后重新操作。');
  return csrf_token;
}

async function postJson(path: string, body: object, csrf: string, signal?: AbortSignal) {
  const response = await fetch(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-csrf-token': csrf },
    body: JSON.stringify(body),
    cache: 'no-store',
    redirect: 'error',
    signal,
  });
  requireSignedResponse(response);
  return readEnvelope(response);
}

export const emailConnectorApi = {
  csrfForOwner,
  async list(signal?: AbortSignal): Promise<EmailConnectionList> {
    const response = await fetch(base, { cache: 'no-store', signal });
    requireSignedResponse(response);
    return listResponse.parse(await readEnvelope(response));
  },
  async probeCredentials(
    input: {
      emailAddress: string;
      imapHost: string;
      imapPort: number;
      tlsMode: EmailTlsMode;
      password: string;
    },
    csrf: string,
    signal?: AbortSignal,
  ) {
    return probeResponse.parse(
      await postJson(`${base}/probe`, { mode: 'credentials', ...input }, csrf, signal),
    );
  },
  async probeSaved(connectionId: string, revision: string, csrf: string, signal?: AbortSignal) {
    return probeResponse.parse(
      await postJson(`${base}/probe`, { mode: 'saved', connectionId, revision }, csrf, signal),
    );
  },
  async create(
    input: {
      label?: string;
      emailAddress: string;
      imapHost: string;
      imapPort: number;
      tlsMode: EmailTlsMode;
      password: string;
      folders: { name: string; displayName?: string }[];
      lookbackDays: number;
      maxMessagesPerRead: number;
    },
    csrf: string,
    signal?: AbortSignal,
  ) {
    return connectionView.parse(await postJson(base, input, csrf, signal));
  },
  async update(
    id: string,
    input: {
      revision: string;
      label?: string;
      emailAddress?: string;
      imapHost?: string;
      imapPort?: number;
      tlsMode?: EmailTlsMode;
      credential: { action: 'keep' } | { action: 'replace'; password: string };
      folders?: { name: string; displayName?: string }[];
      lookbackDays?: number;
      maxMessagesPerRead?: number;
    },
    csrf: string,
    signal?: AbortSignal,
  ) {
    return connectionView.parse(
      await postJson(`${base}/${encodeURIComponent(id)}/update`, input, csrf, signal),
    );
  },
  async disconnect(id: string, revision: string, csrf: string, signal?: AbortSignal) {
    return disconnectResponse.parse(
      await postJson(`${base}/${encodeURIComponent(id)}/disconnect`, { revision }, csrf, signal),
    );
  },
};

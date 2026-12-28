import {
  EmailWriteGrantViewSchema,
  type EmailWriteGrantView,
  type EmailWriteTlsMode,
} from '@along/contracts';
import { ApiReadError, getEnvelope, requireOwnerCsrf, sendEnvelope } from '@/shared/http/client';
import type { ApiClient, EdenData } from '@/shared/http/eden';

const base = '/api/v1/connectors/email';

type EmailRoutes = ApiClient['api']['v1']['connectors']['email'];
export type EmailConnectionList = EdenData<EmailRoutes['get']>;
export type EmailConnectionView = EmailConnectionList['items'][number];
export type EmailTlsMode = EmailConnectionView['tlsMode'];
export type EmailFolderView = EmailConnectionView['folders'][number];
export type EmailDiscoveredFolder = EdenData<EmailRoutes['probe']['post']>['folders'][number];
export type { EmailWriteTlsMode, EmailWriteGrantView };

export type EmailProviderPresetId = 'qq' | '163' | 'gmail' | 'custom';

export interface EmailProviderPreset {
  id: EmailProviderPresetId;
  label: string;
  subtitle: string;
  emailPlaceholder: string;
  passwordLabel: string;
  passwordPlaceholder: string;
  imapHost: string;
  imapPort: number;
  tlsMode: EmailTlsMode;
  hint: string;
  guideLead: string;
  guideTrigger: string;
  guideTail: string;
  guideUrl: string | null;
  guideUrlLabel: string | null;
  guideSteps: readonly string[];
  authTip: string;
  showAdvancedByDefault: boolean;
}

export const EMAIL_LOOKBACK_PRESETS = [3, 7, 14, 30] as const;
export const EMAIL_MAX_MESSAGES_PRESETS = [5, 10, 20] as const;

export const EMAIL_PROVIDER_PRESETS: readonly EmailProviderPreset[] = [
  {
    id: 'qq',
    label: 'QQ 邮箱',
    subtitle: '查找邮件，梳理重点',
    emailPlaceholder: 'you@qq.com',
    passwordLabel: '客户端授权码',
    passwordPlaceholder: '输入 16 位客户端授权码',
    imapHost: 'imap.qq.com',
    imapPort: 993,
    tlsMode: 'imaps',
    hint: '需在 QQ 邮箱设置中开启 IMAP 服务并生成 16 位授权码。',
    guideLead: '请先在 QQ 邮箱设置中',
    guideTrigger: '开启 IMAP',
    guideTail: '，然后填写完整邮箱地址和客户端授权码。',
    guideUrl: 'https://mail.qq.com/',
    guideUrlLabel: '前往 QQ 邮箱网页版',
    guideSteps: [
      '用电脑浏览器登录 QQ 邮箱网页版，点击顶部「设置」→「账号与安全」→「安全设置」。',
      '在「POP3/IMAP/SMTP/Exchange/CardDAV 服务」区域开启「IMAP/SMTP 服务」。',
      '按页面提示完成微信或短信验证，复制生成的 16 位授权码填到下方（注意不是 QQ 登录密码）。',
    ],
    authTip: '提示：请填写 16 位客户端授权码，而不是 QQ 登录密码；若刚开启服务，可稍等几秒重试。',
    showAdvancedByDefault: false,
  },
  {
    id: '163',
    label: '网易邮箱',
    subtitle: '查找邮件，梳理重点',
    emailPlaceholder: 'you@163.com',
    passwordLabel: '客户端授权密码',
    passwordPlaceholder: '输入客户端授权密码',
    imapHost: 'imap.163.com',
    imapPort: 993,
    tlsMode: 'imaps',
    hint: '支持 163 / 126 邮箱，需开启 IMAP/SMTP 服务并使用客户端授权密码。',
    guideLead: '请先在网易邮箱设置中',
    guideTrigger: '开启 IMAP',
    guideTail: '，然后填写完整邮箱地址和客户端授权密码（支持 163 与 126）。',
    guideUrl: 'https://mail.163.com/',
    guideUrlLabel: '前往网易邮箱网页版',
    guideSteps: [
      '登录网易邮箱网页版（163 或 126），点击顶部「设置」→「POP3/SMTP/IMAP」。',
      '开启「IMAP/SMTP 服务」并完成手机安全验证。',
      '点击「新增授权密码」，复制生成的客户端授权密码填到下方（不是网页登录密码）。',
    ],
    authTip: '提示：网易邮箱必须使用「客户端授权密码」，而不是邮箱登录密码。',
    showAdvancedByDefault: false,
  },
  {
    id: 'gmail',
    label: 'Gmail',
    subtitle: '查找邮件，梳理重点',
    emailPlaceholder: 'you@gmail.com',
    passwordLabel: '应用专用密码',
    passwordPlaceholder: '输入 16 位应用专用密码',
    imapHost: 'imap.gmail.com',
    imapPort: 993,
    tlsMode: 'imaps',
    hint: '开启两步验证后，在 Google 账户安全页生成 16 位应用专用密码。',
    guideLead: '请先在 Google 账号中',
    guideTrigger: '生成应用专用密码',
    guideTail: '，然后填写 Gmail 地址和 16 位专用密码。',
    guideUrl: 'https://myaccount.google.com/apppasswords',
    guideUrlLabel: '打开 Google 应用专用密码页面',
    guideSteps: [
      '打开 Google 账号「安全性」页面，确认已开启「两步验证」。',
      '进入「应用专用密码」页面，输入应用名称（例如 Along）并点击创建。',
      '复制生成的 16 位应用专用密码填到下方（不是 Google 账号登录密码）。',
    ],
    authTip: '提示：Gmail 必须使用 16 位「应用专用密码」，普通账号密码会被拒绝。',
    showAdvancedByDefault: false,
  },
  {
    id: 'custom',
    label: '其他邮箱',
    subtitle: '支持企业邮箱与标准只读 IMAP',
    emailPlaceholder: 'name@company.com',
    passwordLabel: '授权码 / 专用密码',
    passwordPlaceholder: '输入邮箱授权码或专用密码',
    imapHost: '',
    imapPort: 993,
    tlsMode: 'imaps',
    hint: '支持 IMAPS（通常 993）或强制 STARTTLS（通常 143/587），拒绝明文降级。注：个人 Outlook.com / Microsoft 365 已禁用密码基本认证，需 OAuth2（暂不支持）。',
    guideLead: '填写企业邮箱或自定义邮件服务的 IMAP 参数，',
    guideTrigger: '查看配置说明',
    guideTail: '。',
    guideUrl: null,
    guideUrlLabel: null,
    guideSteps: [
      '在你的邮箱服务商设置页开启 IMAP 访问，并记录 IMAP 服务器域名与端口（常见为 993）。',
      '若服务商要求使用客户端专用密码或授权码，请先在服务商后台生成后再填入下方。',
      '仅支持 IMAPS 或强制 STARTTLS 加密连接；个人 Outlook.com / Microsoft 365 需 OAuth2，当前暂不支持。',
    ],
    authTip: '提示：请确认服务商已开启 IMAP，且使用专用授权码而非已禁用的普通登录密码。',
    showAdvancedByDefault: true,
  },
];

export function findEmailProviderPreset(id: EmailProviderPresetId): EmailProviderPreset {
  return EMAIL_PROVIDER_PRESETS.find((p) => p.id === id) ?? EMAIL_PROVIDER_PRESETS[0]!;
}

export function matchEmailProviderPresetId(
  conn: Pick<EmailConnectionView, 'imapHost' | 'emailAddress'>,
): EmailProviderPresetId {
  const host = conn.imapHost.trim().toLowerCase();
  const domain = conn.emailAddress.trim().toLowerCase().split('@')[1] ?? '';
  if (host === 'imap.qq.com' || domain === 'qq.com' || domain === 'foxmail.com') return 'qq';
  if (
    host === 'imap.163.com' ||
    host === 'imap.126.com' ||
    domain === '163.com' ||
    domain === '126.com'
  )
    return '163';
  if (host === 'imap.gmail.com' || domain === 'gmail.com' || domain === 'googlemail.com')
    return 'gmail';
  return 'custom';
}

export function formatEmailFolderLabel(folder: { name: string; displayName: string }): {
  primary: string;
  secondary: string | null;
} {
  if (folder.name.toUpperCase() === 'INBOX' && folder.displayName.toUpperCase() === 'INBOX') {
    return { primary: '收件箱', secondary: 'INBOX' };
  }
  // Hide raw IMAP Modified UTF-7 wire tokens (e.g. "&XfJT0ZAB-") when a readable displayName exists.
  const looksLikeModifiedUtf7 = /&[A-Za-z0-9+,]+-/.test(folder.name);
  if (folder.displayName !== folder.name && !looksLikeModifiedUtf7) {
    return { primary: folder.displayName, secondary: folder.name };
  }
  return { primary: folder.displayName, secondary: null };
}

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
      return (
        error.publicMessage ||
        '邮箱登录认证失败。请确认邮箱地址正确，并使用 IMAP 授权码或应用专用密码。'
      );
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
    if (reason === 'EMAIL_WRITE_GRANT_CHANGED')
      return 'SMTP 发信配置已变更，请刷新当前状态后再操作。';
    if (reason === 'SMTP_IDENTITY_MISMATCH') return '发件身份必须与所属邮箱连接的地址一致。';
    if (reason === 'SMTP_AUTH_FAILED') return 'SMTP 认证失败，请检查发件身份和授权码。';
    if (reason === 'SMTP_TLS_FAILED') return 'SMTP TLS 证书或加密升级校验失败，已拒绝明文降级。';
    if (reason === 'SMTP_TIMEOUT')
      return '连接 SMTP 服务器超时，请检查主机、端口或网络状态后重试。';
    if (reason === 'SMTP_CONNECTION_FAILED') return '无法连接到 SMTP 服务器，请检查配置后重试。';
    if (error.publicMessage) return error.publicMessage;
  }
  return fallback;
}

const onUnauthorized = (): never => {
  throw new EmailSessionChanged('请先登录 Along。');
};

function csrfForOwner(ownerId: string, signal?: AbortSignal): Promise<string> {
  return requireOwnerCsrf(ownerId, signal, (msg) => new EmailSessionChanged(msg));
}

function postJson<T>(path: string, body: object, csrf: string, signal?: AbortSignal) {
  return sendEnvelope<T>(path, {
    method: 'POST',
    csrf,
    body,
    signal,
    redirect: 'error',
    onUnauthorized,
  });
}

export const emailConnectorApi = {
  csrfForOwner,
  list(signal?: AbortSignal): Promise<EmailConnectionList> {
    return getEnvelope<EmailConnectionList>(base, signal, { onUnauthorized });
  },
  probeCredentials(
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
    return postJson<{ ok: true; folders: EmailDiscoveredFolder[] }>(
      `${base}/probe`,
      { mode: 'credentials', ...input },
      csrf,
      signal,
    );
  },
  probeSaved(connectionId: string, revision: string, csrf: string, signal?: AbortSignal) {
    return postJson<{ ok: true; folders: EmailDiscoveredFolder[] }>(
      `${base}/probe`,
      { mode: 'saved', connectionId, revision },
      csrf,
      signal,
    );
  },
  create(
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
    return postJson<EmailConnectionView>(base, input, csrf, signal);
  },
  update(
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
    return postJson<EmailConnectionView>(
      `${base}/${encodeURIComponent(id)}/update`,
      input,
      csrf,
      signal,
    );
  },
  disableRead(id: string, revision: string, csrf: string, signal?: AbortSignal) {
    return postJson<{ disabled: true; id: string }>(
      `${base}/${encodeURIComponent(id)}/disable-read`,
      { revision },
      csrf,
      signal,
    );
  },
  probeWriteCredentials(
    id: string,
    input: {
      senderAddress: string;
      smtpHost: string;
      smtpPort: number;
      tlsMode: EmailWriteTlsMode;
      password: string;
    },
    csrf: string,
    signal?: AbortSignal,
  ) {
    return postJson<{ ok: true }>(
      `${base}/${encodeURIComponent(id)}/write/probe`,
      { mode: 'credentials', ...input },
      csrf,
      signal,
    );
  },
  probeWriteSaved(id: string, revision: string, csrf: string, signal?: AbortSignal) {
    return postJson<{ ok: true }>(
      `${base}/${encodeURIComponent(id)}/write/probe`,
      { mode: 'saved', revision },
      csrf,
      signal,
    );
  },
  async saveWrite(
    id: string,
    input: {
      revision?: string;
      senderAddress: string;
      smtpHost: string;
      smtpPort: number;
      tlsMode: EmailWriteTlsMode;
      credential: { action: 'keep' } | { action: 'replace'; password: string };
    },
    csrf: string,
    signal?: AbortSignal,
  ) {
    return EmailWriteGrantViewSchema.parse(
      await postJson(`${base}/${encodeURIComponent(id)}/write`, input, csrf, signal),
    );
  },
  revokeWrite(id: string, revision: string, csrf: string, signal?: AbortSignal) {
    return postJson<{ revoked: true; connectionId: string }>(
      `${base}/${encodeURIComponent(id)}/write/revoke`,
      { revision },
      csrf,
      signal,
    );
  },
  disconnect(id: string, revision: string, csrf: string, signal?: AbortSignal) {
    return postJson<{ disconnected: true; id: string }>(
      `${base}/${encodeURIComponent(id)}/disconnect`,
      { revision },
      csrf,
      signal,
    );
  },
};

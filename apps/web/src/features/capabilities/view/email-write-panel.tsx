'use client';

import { useEffect, useId, useRef, useState } from 'react';
import { Button } from '@lorelum/lumen-ui/components/button';
import { Input } from '@lorelum/lumen-ui/components/input';
import { Label } from '@lorelum/lumen-ui/components/label';
import { Badge } from '@lorelum/lumen-ui/components/badge';
import { ErrorNotice } from '@/shared/ui/page';
import {
  emailConnectorApi,
  emailConnectorError,
  type EmailConnectionView,
  type EmailWriteTlsMode,
} from '../model/email-connector';

const SMTP_TLS_OPTIONS: { value: EmailWriteTlsMode; label: string }[] = [
  { value: 'smtps', label: 'SMTPS（465，隐式 TLS）' },
  { value: 'starttls', label: 'STARTTLS（587，强制加密升级）' },
];

export function EmailWritePanel({
  ownerId,
  conn,
  disabled,
  onSaved,
  onRequestRevoke,
}: {
  ownerId: string;
  conn: EmailConnectionView;
  disabled: boolean;
  onSaved: () => Promise<void>;
  onRequestRevoke: () => void;
}) {
  const id = useId();
  const grant = conn.writeGrant ?? null;
  const connected = grant?.status === 'connected';
  const [open, setOpen] = useState(false);
  const [smtpHost, setSmtpHost] = useState(grant?.smtpHost ?? '');
  const [smtpPort, setSmtpPort] = useState(grant?.smtpPort ?? 465);
  const [tlsMode, setTlsMode] = useState<EmailWriteTlsMode>(grant?.tlsMode ?? 'smtps');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const passwordInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    function clearPassword() {
      setPassword('');
      if (passwordInputRef.current) passwordInputRef.current.value = '';
    }
    window.addEventListener('pagehide', clearPassword);
    return () => window.removeEventListener('pagehide', clearPassword);
  }, []);

  function openEditor() {
    setSmtpHost(grant?.smtpHost ?? '');
    setSmtpPort(grant?.smtpPort ?? 465);
    setTlsMode(grant?.tlsMode ?? 'smtps');
    setPassword('');
    setError(null);
    setNotice(null);
    setOpen(true);
  }

  function closeEditor() {
    setPassword('');
    if (passwordInputRef.current) passwordInputRef.current.value = '';
    setOpen(false);
    setError(null);
  }

  async function probe() {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const csrf = await emailConnectorApi.csrfForOwner(ownerId);
      if (password) {
        await emailConnectorApi.probeWriteCredentials(
          conn.id,
          {
            senderAddress: conn.emailAddress,
            smtpHost,
            smtpPort,
            tlsMode,
            password,
          },
          csrf,
        );
      } else if (connected && grant) {
        await emailConnectorApi.probeWriteSaved(conn.id, grant.revision, csrf);
      } else {
        setError('请先填写 SMTP 授权码后再探测。');
        return;
      }
      setNotice('SMTP 连接与认证探测通过。');
    } catch (err) {
      setError(emailConnectorError(err, 'SMTP 探测失败。'));
    } finally {
      setBusy(false);
    }
  }

  async function save() {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const csrf = await emailConnectorApi.csrfForOwner(ownerId);
      await emailConnectorApi.saveWrite(
        conn.id,
        {
          ...(grant ? { revision: grant.revision } : {}),
          senderAddress: conn.emailAddress,
          smtpHost,
          smtpPort,
          tlsMode,
          credential: password ? { action: 'replace', password } : { action: 'keep' },
        },
        csrf,
      );
      setPassword('');
      if (passwordInputRef.current) passwordInputRef.current.value = '';
      setOpen(false);
      setNotice('SMTP 发信通道已加密保存（与只读 IMAP 独立）。');
      await onSaved();
    } catch (err) {
      setError(emailConnectorError(err, '保存 SMTP 发信配置失败。'));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-3 border-t border-separator pt-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="type-label-md text-foreground">发信通道（SMTP）</span>
            <Badge variant="glass">{connected ? '发信已启用' : '未启用发信'}</Badge>
          </div>
          <p className="type-body-sm text-muted-foreground">
            {connected && grant
              ? `${grant.smtpHost}:${grant.smtpPort}（${grant.tlsMode === 'smtps' ? 'SMTPS' : '强制 STARTTLS'}）· 仅在本人逐项审批后单次发送，凭据只写不回显。`
              : '与只读 IMAP 凭据和授权代次完全独立，未启用前无法执行任何外部发信。'}
          </p>
          {connected && grant?.lastVerifiedAt && (
            <p className="type-body-sm text-muted-foreground">
              最近验证：<time dateTime={grant.lastVerifiedAt}>{grant.lastVerifiedAt}</time>
            </p>
          )}
        </div>
        {!open && (
          <div className="flex flex-wrap gap-2">
            <Button
              type="button"
              variant="glass"
              size="sm"
              className="min-h-9"
              disabled={disabled || busy}
              onClick={openEditor}
            >
              {connected ? '更新发信设置' : '启用 SMTP 发信'}
            </Button>
            {connected && (
              <Button
                type="button"
                variant="clear"
                size="sm"
                className="min-h-9 text-danger"
                disabled={disabled || busy}
                onClick={onRequestRevoke}
              >
                撤销发信
              </Button>
            )}
          </div>
        )}
      </div>

      {error && <ErrorNotice message={error} />}
      {notice && (
        <p className="type-body-sm text-foreground" role="status">
          {notice}
        </p>
      )}

      {open && (
        <form
          className="space-y-3 rounded-2xl border border-separator bg-muted/30 p-4"
          onSubmit={(event) => {
            event.preventDefault();
            void save();
          }}
        >
          <div className="space-y-1">
            <Label htmlFor={`${id}-sender`}>发件身份（与所属邮箱绑定）</Label>
            <Input id={`${id}-sender`} value={conn.emailAddress} readOnly disabled />
          </div>
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1">
              <Label htmlFor={`${id}-host`}>SMTP 主机</Label>
              <Input
                id={`${id}-host`}
                value={smtpHost}
                onChange={(e) => setSmtpHost(e.target.value)}
                placeholder="smtp.qq.com"
                required
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor={`${id}-port`}>端口</Label>
              <Input
                id={`${id}-port`}
                type="number"
                min={1}
                max={65535}
                value={smtpPort}
                onChange={(e) => setSmtpPort(Number(e.target.value))}
                required
              />
            </div>
          </div>
          <div className="space-y-1">
            <Label htmlFor={`${id}-tls`}>TLS 模式</Label>
            <select
              id={`${id}-tls`}
              value={tlsMode}
              onChange={(e) => setTlsMode(e.target.value as EmailWriteTlsMode)}
              className="min-h-10 w-full rounded-control border border-separator bg-surface px-3 type-body-sm text-foreground"
            >
              {SMTP_TLS_OPTIONS.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </select>
          </div>
          <div className="space-y-1">
            <Label htmlFor={`${id}-pw`}>
              {connected ? '新 SMTP 授权码（留空保留原目标凭据）' : 'SMTP 授权码 / 应用专用密码'}
            </Label>
            <Input
              ref={passwordInputRef}
              id={`${id}-pw`}
              type="password"
              autoComplete="new-password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              required={!connected}
            />
          </div>
          <div className="flex flex-wrap gap-2">
            <Button
              type="button"
              variant="glass"
              size="sm"
              disabled={busy}
              onClick={() => void probe()}
            >
              探测连接
            </Button>
            <Button type="submit" variant="solid" size="sm" disabled={busy}>
              保存发信通道
            </Button>
            <Button type="button" variant="clear" size="sm" disabled={busy} onClick={closeEditor}>
              取消
            </Button>
          </div>
        </form>
      )}
    </div>
  );
}

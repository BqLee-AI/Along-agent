'use client';

import { useEffect, useId, useRef } from 'react';
import { Button } from '@lorelum/lumen-ui/components/button';
import { Input } from '@lorelum/lumen-ui/components/input';
import { Label } from '@lorelum/lumen-ui/components/label';
import { Badge } from '@lorelum/lumen-ui/components/badge';
import WorkspaceLink from '@/shell/view/workspace-link';
import { ErrorNotice, PageHeading } from '@/shared/ui/page';
import {
  EMAIL_ERROR_CODE_LABELS,
  EMAIL_PROVIDER_PRESETS,
  type EmailTlsMode,
} from '../model/email-connector';
import { useEmailConnector } from '../viewmodel/use-email-connector';

const section = 'along-settings-surface space-y-4 p-4';
const heading = 'type-title-md';
const help = 'type-body-sm text-muted-foreground';
const touch = 'min-h-11';

const pendingText = {
  load: '正在查看个人邮箱连接状态…',
  probe: '正在进行只读 IMAP 探测并读取文件夹列表…',
  save: '正在核验文件夹并加密保存只读范围…',
  update: '正在更新个人邮箱只读设置…',
  disconnect: '正在断开连接并撤销授权…',
} as const;

export function EmailConnectionScreen() {
  const vm = useEmailConnector();
  const id = useId();
  const createPasswordRef = useRef<HTMLInputElement>(null);
  const editPasswordRef = useRef<HTMLInputElement>(null);
  const busy = vm.pending !== null;
  const connectedItems = vm.items ?? [];
  const showCreateForm = vm.items !== null && (connectedItems.length === 0 || vm.addingAnother);

  useEffect(() => {
    function clearSecretInputs() {
      if (createPasswordRef.current) createPasswordRef.current.value = '';
      if (editPasswordRef.current) editPasswordRef.current.value = '';
    }
    window.addEventListener('pagehide', clearSecretInputs);
    return () => window.removeEventListener('pagehide', clearSecretInputs);
  }, []);

  return (
    <div className="w-full min-w-0 max-w-2xl space-y-5">
      <PageHeading
        title="个人邮箱（只读 IMAP）"
        description="接入标准只读 IMAP 邮箱，仅按确认的文件夹与时间窗口核对重要邮件，供「常事」生成私人草稿。"
      />
      <Button
        render={<WorkspaceLink href="/connectors" />}
        nativeButton={false}
        role="link"
        variant="clear"
        size="sm"
        className={touch}
      >
        返回连接应用
      </Button>

      <section aria-label="只读安全边界说明" className="along-settings-surface space-y-1 p-4">
        <p className="type-label-md">严格只读边界</p>
        <p className={help}>
          仅使用只读 IMAP（EXAMINE 与
          BODY.PEEK），绝不发信、不创建或修改远端草稿、不改变未读或星标状态、不移动或删除邮件。授权码加密存储且保存后绝不明文回传；连接本身不开启记忆学习或模型出站。
        </p>
      </section>

      {vm.error && <ErrorNotice message={vm.error} />}
      {vm.notice && (
        <p className="along-settings-surface type-body-sm px-4 py-3" role="status">
          {vm.notice}
        </p>
      )}
      {vm.pending && (
        <p className={help} role="status">
          {pendingText[vm.pending]}
        </p>
      )}

      {vm.items === null && !busy && (
        <Button type="button" variant="glass" className={touch} onClick={() => void vm.load()}>
          重新查看连接状态
        </Button>
      )}

      {connectedItems.map((conn) => {
        const isEditing = vm.editing?.id === conn.id;
        const confirmingDisconnect = vm.confirmDisconnectId === conn.id;
        const errorLabel = conn.lastErrorCode
          ? (EMAIL_ERROR_CODE_LABELS[conn.lastErrorCode] ?? '上次读取发生异常')
          : null;
        return (
          <section key={conn.id} aria-label={`个人邮箱 ${conn.emailAddress}`} className={section}>
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="min-w-0 space-y-1">
                <div className="flex flex-wrap items-center gap-2">
                  <h2 className="type-title-md min-w-0 [overflow-wrap:anywhere]">
                    {conn.label ? `${conn.label} · ${conn.emailAddress}` : conn.emailAddress}
                  </h2>
                  <Badge variant="glass">只读已连接</Badge>
                </div>
                <p className={help}>
                  {conn.imapHost}:{conn.imapPort}（
                  {conn.tlsMode === 'imaps' ? 'IMAPS 隐式 TLS' : 'STARTTLS 强制加密'}） · 回看最近{' '}
                  {conn.lookbackDays} 天 · 单次最多 {conn.maxMessagesPerRead} 封
                </p>
                <p className="type-body-sm">
                  已确认读取范围：
                  {conn.folders.map((f) => f.displayName).join('、') || '无'}
                </p>
                {errorLabel && <ErrorNotice message={errorLabel} />}
              </div>
              {!isEditing && (
                <div className="flex flex-wrap gap-2">
                  <Button
                    type="button"
                    variant="glass"
                    size="sm"
                    className={touch}
                    disabled={busy}
                    onClick={() => vm.startEdit(conn)}
                  >
                    编辑范围与设置
                  </Button>
                  {!confirmingDisconnect && (
                    <Button
                      type="button"
                      variant="clear"
                      size="sm"
                      className={touch}
                      disabled={busy}
                      onClick={() => vm.setConfirmDisconnectId(conn.id)}
                    >
                      断开连接
                    </Button>
                  )}
                </div>
              )}
            </div>

            {confirmingDisconnect && (
              <div
                role="alertdialog"
                aria-label="确认断开个人邮箱"
                className="space-y-3 rounded-lg border border-separator p-3"
              >
                <p className="type-body-sm">
                  断开后将立即清除已加密保存的授权码并撤销全部文件夹范围。关联「常事」将停止读取，已生成的邮箱私人草稿也会停止披露。
                </p>
                <div className="flex flex-wrap gap-2">
                  <Button
                    type="button"
                    variant="solid"
                    size="sm"
                    className={touch}
                    disabled={busy}
                    onClick={() => void vm.disconnect(conn)}
                  >
                    确认断开并撤销授权
                  </Button>
                  <Button
                    type="button"
                    variant="glass"
                    size="sm"
                    className={touch}
                    disabled={busy}
                    onClick={() => vm.setConfirmDisconnectId(null)}
                  >
                    取消
                  </Button>
                </div>
              </div>
            )}

            {isEditing && vm.editing && (
              <form
                className="space-y-4 border-t border-separator pt-4"
                onSubmit={(event) => {
                  event.preventDefault();
                  void vm.saveEdit();
                }}
              >
                <div className="grid gap-3 sm:grid-cols-2">
                  <div className="grid gap-1.5">
                    <Label htmlFor={`${id}-edit-label`}>备注名称（可选）</Label>
                    <Input
                      id={`${id}-edit-label`}
                      variant="glass"
                      className={touch}
                      maxLength={120}
                      disabled={busy}
                      value={vm.editing.label}
                      onChange={(e) =>
                        vm.setEditing((prev) => (prev ? { ...prev, label: e.target.value } : prev))
                      }
                    />
                  </div>
                  <div className="grid gap-1.5">
                    <Label htmlFor={`${id}-edit-email`}>邮箱地址</Label>
                    <Input
                      id={`${id}-edit-email`}
                      variant="glass"
                      className={touch}
                      required
                      disabled={busy}
                      value={vm.editing.emailAddress}
                      onChange={(e) =>
                        vm.setEditing((prev) =>
                          prev ? { ...prev, emailAddress: e.target.value } : prev,
                        )
                      }
                    />
                  </div>
                  <div className="grid gap-1.5">
                    <Label htmlFor={`${id}-edit-host`}>IMAP 主机</Label>
                    <Input
                      id={`${id}-edit-host`}
                      variant="glass"
                      className={touch}
                      required
                      disabled={busy}
                      value={vm.editing.imapHost}
                      onChange={(e) =>
                        vm.setEditing((prev) =>
                          prev ? { ...prev, imapHost: e.target.value } : prev,
                        )
                      }
                    />
                  </div>
                  <div className="grid grid-cols-2 gap-2">
                    <div className="grid gap-1.5">
                      <Label htmlFor={`${id}-edit-port`}>端口</Label>
                      <Input
                        id={`${id}-edit-port`}
                        type="number"
                        min={1}
                        max={65535}
                        variant="glass"
                        className={touch}
                        required
                        disabled={busy}
                        value={vm.editing.imapPort}
                        onChange={(e) =>
                          vm.setEditing((prev) =>
                            prev ? { ...prev, imapPort: Number(e.target.value) || 993 } : prev,
                          )
                        }
                      />
                    </div>
                    <div className="grid gap-1.5">
                      <Label htmlFor={`${id}-edit-tls`}>加密模式</Label>
                      <select
                        id={`${id}-edit-tls`}
                        className={`${touch} rounded-control border border-separator bg-transparent px-3 text-sm`}
                        disabled={busy}
                        value={vm.editing.tlsMode}
                        onChange={(e) =>
                          vm.setEditing((prev) =>
                            prev ? { ...prev, tlsMode: e.target.value as EmailTlsMode } : prev,
                          )
                        }
                      >
                        <option value="imaps">IMAPS (993)</option>
                        <option value="starttls">STARTTLS (143/587)</option>
                      </select>
                    </div>
                  </div>
                </div>

                <fieldset className="space-y-2">
                  <legend className="type-label-md">授权码更新策略</legend>
                  <div className="flex flex-wrap gap-4">
                    <label className="flex min-h-11 items-center gap-2 text-sm">
                      <input
                        type="radio"
                        name={`${id}-edit-cred`}
                        checked={vm.editing.credentialAction === 'keep'}
                        onChange={() =>
                          vm.setEditing((prev) =>
                            prev ? { ...prev, credentialAction: 'keep', password: '' } : prev,
                          )
                        }
                      />
                      保留现有已加密授权码
                    </label>
                    <label className="flex min-h-11 items-center gap-2 text-sm">
                      <input
                        type="radio"
                        name={`${id}-edit-cred`}
                        checked={vm.editing.credentialAction === 'replace'}
                        onChange={() =>
                          vm.setEditing((prev) =>
                            prev ? { ...prev, credentialAction: 'replace' } : prev,
                          )
                        }
                      />
                      替换为新授权码
                    </label>
                  </div>
                  {vm.editing.credentialAction === 'replace' && (
                    <div className="grid gap-1.5">
                      <Label htmlFor={`${id}-edit-password`}>新的授权码 / 应用专用密码</Label>
                      <Input
                        id={`${id}-edit-password`}
                        ref={editPasswordRef}
                        type="password"
                        autoComplete="off"
                        spellCheck={false}
                        required
                        disabled={busy}
                        variant="glass"
                        className={touch}
                        value={vm.editing.password}
                        onChange={(e) =>
                          vm.setEditing((prev) =>
                            prev ? { ...prev, password: e.target.value } : prev,
                          )
                        }
                      />
                    </div>
                  )}
                </fieldset>

                <fieldset className="space-y-2">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <legend className="type-label-md">允许读取的文件夹范围</legend>
                    <Button
                      type="button"
                      variant="glass"
                      size="sm"
                      className={touch}
                      disabled={busy}
                      onClick={() => void vm.refreshEditFolders()}
                    >
                      重新读取文件夹
                    </Button>
                  </div>
                  <div className="space-y-1.5">
                    {vm.editing.discoveredFolders
                      .filter((f) => f.selectable)
                      .map((folder) => {
                        const checked = vm.editing!.selectedFolders.includes(folder.name);
                        return (
                          <label
                            key={folder.name}
                            className="flex min-h-11 items-center gap-3 rounded-lg border border-separator px-3 py-2 text-sm"
                          >
                            <input
                              type="checkbox"
                              className="size-4 shrink-0"
                              disabled={busy}
                              checked={checked}
                              onChange={() =>
                                vm.setEditing((prev) =>
                                  prev
                                    ? {
                                        ...prev,
                                        selectedFolders: checked
                                          ? prev.selectedFolders.filter((n) => n !== folder.name)
                                          : [...prev.selectedFolders, folder.name],
                                      }
                                    : prev,
                                )
                              }
                            />
                            <span className="min-w-0 [overflow-wrap:anywhere]">
                              {folder.displayName}
                              {folder.displayName !== folder.name ? ` (${folder.name})` : ''}
                            </span>
                          </label>
                        );
                      })}
                  </div>
                </fieldset>

                <div className="grid gap-3 sm:grid-cols-2">
                  <div className="grid gap-1.5">
                    <Label htmlFor={`${id}-edit-days`}>回看时间窗口（1–30 天）</Label>
                    <Input
                      id={`${id}-edit-days`}
                      type="number"
                      min={1}
                      max={30}
                      variant="glass"
                      className={touch}
                      disabled={busy}
                      value={vm.editing.lookbackDays}
                      onChange={(e) =>
                        vm.setEditing((prev) =>
                          prev
                            ? {
                                ...prev,
                                lookbackDays: Math.min(
                                  30,
                                  Math.max(1, Number(e.target.value) || 7),
                                ),
                              }
                            : prev,
                        )
                      }
                    />
                  </div>
                  <div className="grid gap-1.5">
                    <Label htmlFor={`${id}-edit-max`}>单次最多读取封数（1–20 封）</Label>
                    <Input
                      id={`${id}-edit-max`}
                      type="number"
                      min={1}
                      max={20}
                      variant="glass"
                      className={touch}
                      disabled={busy}
                      value={vm.editing.maxMessagesPerRead}
                      onChange={(e) =>
                        vm.setEditing((prev) =>
                          prev
                            ? {
                                ...prev,
                                maxMessagesPerRead: Math.min(
                                  20,
                                  Math.max(1, Number(e.target.value) || 20),
                                ),
                              }
                            : prev,
                        )
                      }
                    />
                  </div>
                </div>

                <div className="flex flex-wrap gap-2">
                  <Button type="submit" variant="solid" className={touch} disabled={busy}>
                    保存更新
                  </Button>
                  <Button
                    type="button"
                    variant="clear"
                    className={touch}
                    disabled={busy}
                    onClick={() => vm.setEditing(null)}
                  >
                    取消
                  </Button>
                </div>
              </form>
            )}
          </section>
        );
      })}

      {connectedItems.length > 0 && !vm.addingAnother && (
        <Button
          type="button"
          variant="glass"
          className={touch}
          disabled={busy}
          onClick={() => vm.setAddingAnother(true)}
        >
          添加另一个个人邮箱
        </Button>
      )}

      {showCreateForm && (
        <section className={section} aria-labelledby={`${id}-new-heading`}>
          <h2 id={`${id}-new-heading`} className={heading}>
            连接个人邮箱（标准 IMAP）
          </h2>

          <div className="space-y-2">
            <p className="type-label-sm text-muted-foreground">常用邮箱快速填入主机与端口</p>
            <div className="flex flex-wrap gap-2">
              {EMAIL_PROVIDER_PRESETS.map((preset) => (
                <Button
                  key={preset.id}
                  type="button"
                  variant="glass"
                  size="sm"
                  className={touch}
                  disabled={busy}
                  onClick={() => vm.applyPreset(preset)}
                >
                  {preset.label}
                </Button>
              ))}
            </div>
            <p className={help}>
              QQ 邮箱：imap.qq.com:993 · 163 邮箱：imap.163.com:993 · Gmail：imap.gmail.com:993 ·
              Outlook：outlook.office365.com:993
            </p>
          </div>

          <form
            className="space-y-4"
            onSubmit={(event) => {
              event.preventDefault();
              void vm.probeNew();
            }}
          >
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="grid gap-1.5">
                <Label htmlFor={`${id}-label`}>备注名称（可选）</Label>
                <Input
                  id={`${id}-label`}
                  placeholder="例如：个人主邮箱"
                  variant="glass"
                  className={touch}
                  maxLength={120}
                  disabled={busy}
                  value={vm.createForm.label}
                  onChange={(e) => vm.updateCreateField('label', e.target.value)}
                />
              </div>
              <div className="grid gap-1.5">
                <Label htmlFor={`${id}-email`}>邮箱地址</Label>
                <Input
                  id={`${id}-email`}
                  type="email"
                  placeholder="name@example.com"
                  required
                  variant="glass"
                  className={touch}
                  disabled={busy}
                  value={vm.createForm.emailAddress}
                  onChange={(e) => vm.updateCreateField('emailAddress', e.target.value)}
                />
              </div>
              <div className="grid gap-1.5">
                <Label htmlFor={`${id}-host`}>IMAP 主机</Label>
                <Input
                  id={`${id}-host`}
                  placeholder="imap.qq.com"
                  required
                  variant="glass"
                  className={touch}
                  disabled={busy}
                  value={vm.createForm.imapHost}
                  onChange={(e) => vm.updateCreateField('imapHost', e.target.value)}
                />
              </div>
              <div className="grid grid-cols-2 gap-2">
                <div className="grid gap-1.5">
                  <Label htmlFor={`${id}-port`}>端口</Label>
                  <Input
                    id={`${id}-port`}
                    type="number"
                    min={1}
                    max={65535}
                    required
                    variant="glass"
                    className={touch}
                    disabled={busy}
                    value={vm.createForm.imapPort}
                    onChange={(e) =>
                      vm.updateCreateField('imapPort', Number(e.target.value) || 993)
                    }
                  />
                </div>
                <div className="grid gap-1.5">
                  <Label htmlFor={`${id}-tls`}>加密模式</Label>
                  <select
                    id={`${id}-tls`}
                    className={`${touch} rounded-control border border-separator bg-transparent px-3 text-sm`}
                    disabled={busy}
                    value={vm.createForm.tlsMode}
                    onChange={(e) =>
                      vm.updateCreateField('tlsMode', e.target.value as EmailTlsMode)
                    }
                  >
                    <option value="imaps">IMAPS (隐式 TLS)</option>
                    <option value="starttls">STARTTLS (强制 TLS)</option>
                  </select>
                </div>
              </div>
            </div>

            <div className="grid gap-1.5">
              <Label htmlFor={`${id}-password`}>授权码 / 应用专用密码</Label>
              <Input
                id={`${id}-password`}
                ref={createPasswordRef}
                type="password"
                autoComplete="off"
                autoCapitalize="none"
                spellCheck={false}
                required
                maxLength={1024}
                disabled={busy}
                variant="glass"
                className={touch}
                value={vm.createForm.password}
                onChange={(e) => vm.updateCreateField('password', e.target.value)}
              />
              <p className={help}>
                请填写邮箱服务商颁发的 IMAP 授权码或应用专用密码，保存后绝不明文回显。
              </p>
            </div>

            <div className="flex flex-wrap gap-2">
              <Button
                type="submit"
                variant="glass"
                className={touch}
                disabled={
                  busy ||
                  !vm.createForm.emailAddress.trim() ||
                  !vm.createForm.imapHost.trim() ||
                  !vm.createForm.password
                }
              >
                测试连接并读取文件夹
              </Button>
              {vm.addingAnother && (
                <Button
                  type="button"
                  variant="clear"
                  className={touch}
                  disabled={busy}
                  onClick={() => vm.setAddingAnother(false)}
                >
                  取消
                </Button>
              )}
            </div>
          </form>

          {vm.probedFolders && (
            <div className="space-y-4 border-t border-separator pt-4">
              <fieldset disabled={busy} className="space-y-2">
                <legend className="type-label-md">确认允许读取的文件夹范围（必选）</legend>
                <p className={help}>未勾选的文件夹绝不会被扫描或读取。后续可随时收窄或断开撤权。</p>
                {vm.probedFolders
                  .filter((f) => f.selectable)
                  .map((folder) => {
                    const checked = vm.selectedCreateFolders.includes(folder.name);
                    return (
                      <label
                        key={folder.name}
                        className="flex min-h-11 items-center gap-3 rounded-lg border border-separator px-3 py-2 text-sm"
                      >
                        <input
                          type="checkbox"
                          className="size-4 shrink-0"
                          checked={checked}
                          onChange={() => vm.toggleCreateFolder(folder.name)}
                        />
                        <span className="min-w-0 [overflow-wrap:anywhere]">
                          {folder.displayName}
                          {folder.displayName !== folder.name ? ` (${folder.name})` : ''}
                        </span>
                      </label>
                    );
                  })}
              </fieldset>

              <div className="grid gap-3 sm:grid-cols-2">
                <div className="grid gap-1.5">
                  <Label htmlFor={`${id}-days`}>回看时间窗口（1–30 天）</Label>
                  <Input
                    id={`${id}-days`}
                    type="number"
                    min={1}
                    max={30}
                    variant="glass"
                    className={touch}
                    disabled={busy}
                    value={vm.createForm.lookbackDays}
                    onChange={(e) =>
                      vm.updateCreateField(
                        'lookbackDays',
                        Math.min(30, Math.max(1, Number(e.target.value) || 7)),
                      )
                    }
                  />
                </div>
                <div className="grid gap-1.5">
                  <Label htmlFor={`${id}-max`}>单次最多读取封数（1–20 封）</Label>
                  <Input
                    id={`${id}-max`}
                    type="number"
                    min={1}
                    max={20}
                    variant="glass"
                    className={touch}
                    disabled={busy}
                    value={vm.createForm.maxMessagesPerRead}
                    onChange={(e) =>
                      vm.updateCreateField(
                        'maxMessagesPerRead',
                        Math.min(20, Math.max(1, Number(e.target.value) || 20)),
                      )
                    }
                  />
                </div>
              </div>

              <Button
                type="button"
                variant="solid"
                className={touch}
                disabled={busy || vm.selectedCreateFolders.length === 0}
                onClick={() => void vm.saveNew()}
              >
                确认保存只读范围
              </Button>
            </div>
          )}
        </section>
      )}
    </div>
  );
}

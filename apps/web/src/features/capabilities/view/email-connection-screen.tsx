'use client';

import { useEffect, useId, useRef, useState } from 'react';
import { ChevronDown, Plus, RefreshCw, ShieldCheck } from 'lucide-react';
import { Badge } from '@lorelum/lumen-ui/components/badge';
import { Button } from '@lorelum/lumen-ui/components/button';
import { Input } from '@lorelum/lumen-ui/components/input';
import { Label } from '@lorelum/lumen-ui/components/label';
import { ProactiveEmailToggle } from '@/features/proactive-service/view/proactive-email-toggle';
import { ErrorNotice } from '@/shared/ui/page';
import WorkspaceLink from '@/shell/view/workspace-link';
import {
  EMAIL_ERROR_CODE_LABELS,
  EMAIL_PROVIDER_PRESETS,
  formatEmailFolderLabel,
  matchEmailProviderPresetId,
  type EmailProviderPreset,
  type EmailProviderPresetId,
} from '../model/email-connector';
import { useEmailConnector } from '../viewmodel/use-email-connector';
import {
  CollapsibleSection,
  ConnectorPageShell,
  InlineConfirmBar,
  SecretPasswordInput,
} from './connector-shell';
import { EmailOnboardingDialog, EmailScopeLimits, EmailTlsSelect } from './email-onboarding-dialog';
import { EmailProviderIcon } from './email-provider-icon';
import { EmailWritePanel } from './email-write-panel';

const cardSurface = 'rounded-2xl border border-separator bg-surface p-5 space-y-4';
const help = 'type-body-sm text-muted-foreground';
const touch = 'min-h-10';

const pendingText = {
  load: '正在查看个人邮箱连接状态…',
  probe: '正在验证邮箱并读取文件夹列表…',
  save: '正在核验文件夹并加密保存只读范围…',
  update: '正在更新个人邮箱只读设置…',
  disableRead: '正在停用只读读取并撤销 IMAP 范围…',
  revokeWrite: '正在撤销 SMTP 发信授权…',
  disconnect: '正在断开整个连接并撤销读写授权…',
} as const;

export function EmailConnectionScreen() {
  const vm = useEmailConnector();
  const id = useId();
  const editPasswordRef = useRef<HTMLInputElement>(null);
  const providerRefs = useRef<Partial<Record<EmailProviderPresetId, HTMLButtonElement | null>>>({});
  const lastOpenedPresetRef = useRef<EmailProviderPresetId>('qq');
  const [dialogMounted, setDialogMounted] = useState(false);
  const [dialogOpen, setDialogOpen] = useState(false);
  const [editAdvancedOpen, setEditAdvancedOpen] = useState(false);

  const busy = vm.pending !== null;
  const emailReady = vm.items !== null && vm.ownerId !== null;
  const connectedItems = vm.items ?? [];

  const { clearSecrets } = vm;
  useEffect(() => {
    function clearSecretInputs() {
      if (editPasswordRef.current) editPasswordRef.current.value = '';
      clearSecrets();
    }
    window.addEventListener('pagehide', clearSecretInputs);
    return () => window.removeEventListener('pagehide', clearSecretInputs);
  }, [clearSecrets]);

  function openOnboarding(preset: EmailProviderPreset) {
    if (!emailReady || busy) return;
    if (editPasswordRef.current) editPasswordRef.current.value = '';
    if (vm.editing) vm.cancelEdit();
    lastOpenedPresetRef.current = preset.id;
    vm.resetCreateFlow(preset);
    setDialogMounted(true);
    setDialogOpen(true);
  }

  function handleSelectPreset(preset: EmailProviderPreset) {
    lastOpenedPresetRef.current = preset.id;
    vm.applyPreset(preset);
  }

  return (
    <ConnectorPageShell
      title="个人邮箱"
      description="按你确认的只读范围查找邮件、梳理重点，不改动未读状态、不代发邮件，随时可收窄或断开。"
      showBack
      error={!dialogOpen ? vm.error : null}
      notice={!dialogOpen ? vm.notice : null}
      noticeStyle="card"
      pendingText={!dialogOpen && vm.pending ? pendingText[vm.pending] : null}
    >
      {vm.items === null && !busy && (
        <Button type="button" variant="glass" className={touch} onClick={() => void vm.load()}>
          重新查看连接状态
        </Button>
      )}

      {connectedItems.length > 0 && (
        <div className="space-y-4">
          <h2 className="type-label-sm text-muted-foreground">已连接的邮箱</h2>
          {connectedItems.map((conn) => {
            const isEditing = vm.editing?.id === conn.id;
            const readConnected = conn.status === 'connected';
            const providerId = matchEmailProviderPresetId(conn);
            const errorLabel = conn.lastErrorCode
              ? (EMAIL_ERROR_CODE_LABELS[conn.lastErrorCode] ?? '上次读取发生异常')
              : null;

            return (
              <section
                key={conn.id}
                aria-label={`个人邮箱 ${conn.emailAddress}`}
                className={cardSurface}
              >
                <div className="flex flex-wrap items-start justify-between gap-4">
                  <div className="flex min-w-0 flex-1 items-start gap-3.5">
                    <EmailProviderIcon presetId={providerId} size="md" />
                    <div className="min-w-0 flex-1 space-y-1.5">
                      <div className="flex flex-wrap items-center gap-2">
                        <h3 className="type-title-md min-w-0 [overflow-wrap:anywhere]">
                          {conn.label ? `${conn.label} · ${conn.emailAddress}` : conn.emailAddress}
                        </h3>
                        <Badge variant="glass">{readConnected ? '只读已连接' : '读取已停用'}</Badge>
                      </div>
                      <p className={help}>
                        回看近 {conn.lookbackDays} 天 · 单次最多 {conn.maxMessagesPerRead} 封 ·{' '}
                        {conn.imapHost}:{conn.imapPort}
                      </p>
                      <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                        <span className="type-label-sm text-muted-foreground">只读范围：</span>
                        {conn.folders.map((folder) => (
                          <span
                            key={folder.id}
                            className="inline-flex items-center rounded-full bg-muted px-2.5 py-0.5 text-xs font-medium text-foreground"
                          >
                            {formatEmailFolderLabel(folder).primary}
                          </span>
                        ))}
                      </div>
                      {errorLabel && <ErrorNotice message={errorLabel} />}
                    </div>
                  </div>

                  {!isEditing && (
                    <div className="flex flex-wrap items-center gap-2">
                      <Button
                        render={<WorkspaceLink href="/tasks?tab=standing" />}
                        nativeButton={false}
                        role="link"
                        variant="solid"
                        size="sm"
                        className="along-brand-action min-h-9 rounded-control!"
                      >
                        去「常事」设置巡检
                      </Button>
                      {readConnected && (
                        <Button
                          type="button"
                          variant="glass"
                          size="sm"
                          className={touch}
                          disabled={busy}
                          onClick={() => {
                            setEditAdvancedOpen(providerId === 'custom');
                            vm.startEdit(conn);
                          }}
                        >
                          编辑范围与设置
                        </Button>
                      )}
                      {readConnected && vm.confirmDisableReadId !== conn.id && (
                        <Button
                          type="button"
                          variant="clear"
                          size="sm"
                          className={touch}
                          disabled={busy}
                          onClick={() => vm.setConfirmDisableReadId(conn.id)}
                        >
                          停用读取
                        </Button>
                      )}
                      {vm.confirmDisconnectId !== conn.id && (
                        <Button
                          type="button"
                          variant="clear"
                          size="sm"
                          className={touch}
                          disabled={busy}
                          onClick={() => vm.setConfirmDisconnectId(conn.id)}
                        >
                          断开整个连接
                        </Button>
                      )}
                    </div>
                  )}
                </div>

                {vm.confirmDisableReadId === conn.id && (
                  <InlineConfirmBar
                    ariaLabel="确认停用邮箱读取"
                    message="停用读取将清除 IMAP 凭据并撤销全部文件夹范围，关联「常事」将停止读取；已独立配置的 SMTP 发信授权不受影响。"
                    confirmLabel="确认停用读取"
                    busy={busy}
                    onConfirm={() => void vm.disableRead(conn)}
                    onCancel={() => vm.setConfirmDisableReadId(null)}
                  />
                )}

                {vm.confirmRevokeWriteId === conn.id && (
                  <InlineConfirmBar
                    ariaLabel="确认撤销 SMTP 发信授权"
                    message="撤销发信将清除 SMTP 凭据并换代，旧批准将无法继续发送；原有的只读 IMAP 范围仍可继续使用。"
                    confirmLabel="确认撤销发信"
                    busy={busy}
                    onConfirm={() => void vm.revokeWrite(conn)}
                    onCancel={() => vm.setConfirmRevokeWriteId(null)}
                  />
                )}

                {vm.confirmDisconnectId === conn.id && (
                  <InlineConfirmBar
                    ariaLabel="确认断开整个邮箱连接"
                    message="断开整个连接将在同一事务中撤销只读 IMAP 与独立 SMTP 发信全部授权并清除两类凭据。关联「常事」将停止读取，已生成的邮箱私人草稿也会停止披露。"
                    confirmLabel="确认断开并撤销全部授权"
                    busy={busy}
                    onConfirm={() => void vm.disconnect(conn)}
                    onCancel={() => vm.setConfirmDisconnectId(null)}
                  />
                )}

                {!isEditing && (
                  <EmailWritePanel
                    ownerId={vm.ownerId!}
                    conn={conn}
                    disabled={busy}
                    onSaved={vm.load}
                    onRequestRevoke={() => vm.setConfirmRevokeWriteId(conn.id)}
                  />
                )}

                {isEditing && vm.editing && (
                  <form
                    className="space-y-5 border-t border-separator pt-5"
                    onSubmit={(event) => {
                      event.preventDefault();
                      void vm.saveEdit();
                    }}
                  >
                    <fieldset className="space-y-2.5">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <legend className="type-label-md">允许读取的文件夹范围</legend>
                        <Button
                          type="button"
                          variant="glass"
                          size="sm"
                          className="min-h-9 gap-1.5"
                          disabled={busy}
                          onClick={() => void vm.refreshEditFolders()}
                        >
                          <RefreshCw className="size-3.5" aria-hidden="true" />
                          重新读取文件夹
                        </Button>
                      </div>
                      <div className="grid gap-2 sm:grid-cols-2">
                        {vm.editing.discoveredFolders
                          .filter((f) => f.selectable)
                          .map((folder) => {
                            const checked = vm.editing!.selectedFolders.includes(folder.name);
                            const display = formatEmailFolderLabel(folder);
                            return (
                              <label
                                key={folder.name}
                                className={`along-control flex min-h-11 cursor-pointer items-center gap-2.5 rounded-2xl border px-3.5 py-2 text-sm ${
                                  folder.unavailable
                                    ? 'border-destructive/40 bg-destructive/5'
                                    : checked
                                      ? 'border-brand/50 bg-(--along-selection)'
                                      : 'border-separator bg-surface hover:bg-muted/40'
                                }`}
                              >
                                <input
                                  type="checkbox"
                                  className="size-4 shrink-0 accent-(--brand)"
                                  disabled={busy}
                                  checked={checked}
                                  onChange={() =>
                                    vm.setEditing((prev) =>
                                      prev
                                        ? {
                                            ...prev,
                                            selectedFolders: checked
                                              ? prev.selectedFolders.filter(
                                                  (n) => n !== folder.name,
                                                )
                                              : [...prev.selectedFolders, folder.name],
                                          }
                                        : prev,
                                    )
                                  }
                                />
                                <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
                                  <span className="font-medium">{display.primary}</span>
                                  {display.secondary && (
                                    <span className="ml-1.5 text-xs text-muted-foreground">
                                      {display.secondary}
                                    </span>
                                  )}
                                  {folder.unavailable && (
                                    <span className="block text-xs text-destructive">
                                      当前不可用（远端已移除，建议取消勾选）
                                    </span>
                                  )}
                                </span>
                              </label>
                            );
                          })}
                      </div>
                    </fieldset>

                    <EmailScopeLimits
                      idPrefix={`${id}-edit`}
                      lookbackDays={vm.editing.lookbackDays}
                      maxMessagesPerRead={vm.editing.maxMessagesPerRead}
                      disabled={busy}
                      showNumericInputs
                      onLookbackChange={(days) =>
                        vm.setEditing((prev) => (prev ? { ...prev, lookbackDays: days } : prev))
                      }
                      onMaxMessagesChange={(cap) =>
                        vm.setEditing((prev) =>
                          prev ? { ...prev, maxMessagesPerRead: cap } : prev,
                        )
                      }
                    />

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
                            vm.setEditing((prev) =>
                              prev ? { ...prev, label: e.target.value } : prev,
                            )
                          }
                        />
                      </div>
                    </div>

                    <fieldset className="space-y-2">
                      <legend className="type-label-md">授权码更新策略</legend>
                      <div className="flex flex-wrap gap-4">
                        <label className="flex min-h-10 cursor-pointer items-center gap-2 text-sm">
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
                        <label className="flex min-h-10 cursor-pointer items-center gap-2 text-sm">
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
                        <div className="max-w-md">
                          <Label htmlFor={`${id}-edit-password`} className="mb-1.5 block">
                            新的授权码 / 应用专用密码
                          </Label>
                          <SecretPasswordInput
                            id={`${id}-edit-password`}
                            inputRef={editPasswordRef}
                            required
                            disabled={busy}
                            value={vm.editing.password}
                            onChange={(val) =>
                              vm.setEditing((prev) => (prev ? { ...prev, password: val } : prev))
                            }
                            showLabel="显示授权码"
                            hideLabel="隐藏授权码"
                            inputClassName="h-11 w-full rounded-xl border border-separator bg-muted px-3.5 pr-11 text-sm text-foreground focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-50"
                          />
                        </div>
                      )}
                    </fieldset>

                    <div>
                      <button
                        type="button"
                        aria-expanded={editAdvancedOpen}
                        onClick={() => setEditAdvancedOpen((prev) => !prev)}
                        className="along-control inline-flex items-center gap-1.5 text-xs font-medium text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
                      >
                        高级服务器参数（{vm.editing.imapHost}:{vm.editing.imapPort}）
                        <ChevronDown
                          className={`along-control size-3.5 ${editAdvancedOpen ? 'rotate-180' : ''}`}
                          aria-hidden="true"
                        />
                      </button>

                      <CollapsibleSection open={editAdvancedOpen} motionKey="edit-advanced">
                        <div className="mt-2.5 grid gap-3 rounded-2xl border border-separator bg-muted/40 p-3.5 sm:grid-cols-2">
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
                                vm.updateEditTargetField({ emailAddress: e.target.value })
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
                                vm.updateEditTargetField({ imapHost: e.target.value })
                              }
                            />
                          </div>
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
                                vm.updateEditTargetField({
                                  imapPort: Number(e.target.value) || 993,
                                })
                              }
                            />
                          </div>
                          <div className="grid gap-1.5">
                            <Label htmlFor={`${id}-edit-tls`}>加密方式</Label>
                            <EmailTlsSelect
                              id={`${id}-edit-tls`}
                              value={vm.editing.tlsMode}
                              disabled={busy}
                              triggerClassName={`${touch} w-full rounded-control! border-border! bg-surface! px-3 text-sm`}
                              onChange={(next) => vm.updateEditTargetField({ tlsMode: next })}
                            />
                          </div>
                        </div>
                      </CollapsibleSection>
                    </div>

                    <div className="flex flex-wrap gap-2">
                      <Button
                        type="submit"
                        variant="solid"
                        className="along-brand-action min-h-10 rounded-control! px-5!"
                        disabled={busy}
                      >
                        保存更新
                      </Button>
                      <Button
                        type="button"
                        variant="clear"
                        className={touch}
                        disabled={busy}
                        onClick={vm.cancelEdit}
                      >
                        取消
                      </Button>
                    </div>
                  </form>
                )}
              </section>
            );
          })}
        </div>
      )}

      <section aria-labelledby={`${id}-providers-heading`} className="space-y-3">
        <h2 id={`${id}-providers-heading`} className="type-label-sm text-muted-foreground">
          {connectedItems.length > 0 ? '添加其他邮箱' : '选择你的邮箱服务商'}
        </h2>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          {EMAIL_PROVIDER_PRESETS.map((preset) => (
            <button
              key={preset.id}
              ref={(node) => {
                providerRefs.current[preset.id] = node;
              }}
              type="button"
              disabled={!emailReady || busy}
              onClick={() => openOnboarding(preset)}
              className="along-control flex w-full items-center gap-3.5 rounded-2xl border border-separator bg-surface px-4 py-3.5 text-left hover:border-brand/35 hover:bg-(--along-sidebar)/60 focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-50"
            >
              <EmailProviderIcon presetId={preset.id} size="md" />
              <span className="min-w-0 flex-1 space-y-0.5">
                <span className="flex items-center gap-1.5">
                  <span className="type-title-sm truncate text-foreground">{preset.label}</span>
                  <span className="inline-flex shrink-0 items-center rounded-md bg-(--along-selection) px-1.5 py-0.5 text-[11px] font-medium text-brand-ink">
                    只读
                  </span>
                </span>
                <span className="type-body-sm block truncate text-muted-foreground">
                  {preset.subtitle}
                </span>
              </span>
              <span
                aria-hidden="true"
                className="grid size-9 shrink-0 place-items-center rounded-control bg-(--along-selection) text-brand-ink"
              >
                <Plus className="size-4" strokeWidth={2.2} />
              </span>
            </button>
          ))}
        </div>
      </section>

      <ProactiveEmailToggle />

      <section
        aria-label="只读安全边界说明"
        className="flex items-start gap-3 rounded-2xl border border-separator bg-muted/40 px-4 py-3.5"
      >
        <span className="mt-0.5 grid size-7 shrink-0 place-items-center rounded-lg bg-surface text-brand-ink">
          <ShieldCheck className="size-4" aria-hidden="true" />
        </span>
        <div className="min-w-0 space-y-1">
          <p className="type-label-md text-foreground">严格只读，数据由你掌控</p>
          <p className={help}>
            Along
            仅按你勾选的文件夹只读查看邮件，绝不发信、不修改未读或星标状态、不移动或删除邮件。授权码加密保存且不再明文显示；连接本身不开启自动记忆学习。个人
            Outlook.com / Microsoft 365 需 OAuth2，当前暂不支持。
          </p>
        </div>
      </section>

      {dialogMounted && (
        <EmailOnboardingDialog
          open={dialogOpen}
          vm={vm}
          showProviderSwitcher
          finalFocus={() => providerRefs.current[lastOpenedPresetRef.current] ?? undefined}
          onOpenChange={setDialogOpen}
          onSelectPreset={handleSelectPreset}
        />
      )}
    </ConnectorPageShell>
  );
}

'use client';

import { useEffect, useId, useRef, useState } from 'react';
import { ArrowLeft, ChevronDown, Eye, EyeOff, Plus, RefreshCw, ShieldCheck } from 'lucide-react';
import { AnimatePresence, motion } from 'motion/react';
import { Button } from '@lorelum/lumen-ui/components/button';
import { Input } from '@lorelum/lumen-ui/components/input';
import { Label } from '@lorelum/lumen-ui/components/label';
import { Badge } from '@lorelum/lumen-ui/components/badge';
import { Select } from '@lorelum/lumen-ui/components/select';
import { instant, useReducedContentMotion } from '@/shared/ui/content-motion';
import WorkspaceLink from '@/shell/view/workspace-link';
import { ErrorNotice, PageHeading } from '@/shared/ui/page';
import {
  EMAIL_ERROR_CODE_LABELS,
  EMAIL_LOOKBACK_PRESETS,
  EMAIL_MAX_MESSAGES_PRESETS,
  EMAIL_PROVIDER_PRESETS,
  formatEmailFolderLabel,
  matchEmailProviderPresetId,
  type EmailProviderPreset,
  type EmailProviderPresetId,
  type EmailTlsMode,
} from '../model/email-connector';
import { useEmailConnector } from '../viewmodel/use-email-connector';
import { EmailOnboardingDialog } from './email-onboarding-dialog';
import { EmailProviderIcon } from './email-provider-icon';
import { EmailWritePanel } from './email-write-panel';
import { ProactiveEmailToggle } from '@/features/proactive-service/view/proactive-email-toggle';

const cardSurface = 'rounded-2xl border border-separator bg-surface p-5 space-y-4';
const help = 'type-body-sm text-muted-foreground';
const touch = 'min-h-10';
const TLS_MODE_ITEMS: { value: EmailTlsMode; label: string }[] = [
  { value: 'imaps', label: 'IMAPS (993)' },
  { value: 'starttls', label: 'STARTTLS (143/587)' },
];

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
  const [showEditPassword, setShowEditPassword] = useState(false);
  const reduced = useReducedContentMotion();

  const busy = vm.pending !== null;
  const emailReady = vm.items !== null && vm.ownerId !== null;
  const connectedItems = vm.items ?? [];

  const { clearSecrets } = vm;
  useEffect(() => {
    function clearSecretInputs() {
      if (editPasswordRef.current) editPasswordRef.current.value = '';
      setShowEditPassword(false);
      clearSecrets();
    }
    window.addEventListener('pagehide', clearSecretInputs);
    return () => window.removeEventListener('pagehide', clearSecretInputs);
  }, [clearSecrets]);

  function openOnboarding(preset: EmailProviderPreset) {
    if (!emailReady || busy) return;
    // Keep create and edit credential flows mutually exclusive so no edit password lingers.
    if (editPasswordRef.current) editPasswordRef.current.value = '';
    setShowEditPassword(false);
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
    <div className="w-full min-w-0 max-w-3xl space-y-5">
      <div className="space-y-3">
        <Button
          render={<WorkspaceLink href="/connectors" />}
          nativeButton={false}
          role="link"
          variant="clear"
          size="sm"
          className="-ml-2 min-h-9 gap-1.5 text-muted-foreground hover:text-foreground"
        >
          <ArrowLeft className="size-4" aria-hidden="true" />
          返回连接应用
        </Button>

        <PageHeading
          title="个人邮箱"
          description="按你确认的只读范围查找邮件、梳理重点，不改动未读状态、不代发邮件，随时可收窄或断开。"
        />
      </div>

      {!dialogOpen && vm.error && <ErrorNotice message={vm.error} />}
      {!dialogOpen && vm.notice && (
        <p
          className="rounded-2xl border border-separator bg-surface px-4 py-3 type-body-sm text-foreground"
          role="status"
        >
          {vm.notice}
        </p>
      )}
      {!dialogOpen && vm.pending && (
        <p className={help} role="status">
          {pendingText[vm.pending]}
        </p>
      )}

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
            const confirmingDisableRead = vm.confirmDisableReadId === conn.id;
            const confirmingRevokeWrite = vm.confirmRevokeWriteId === conn.id;
            const confirmingDisconnect = vm.confirmDisconnectId === conn.id;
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
                        {conn.folders.map((folder) => {
                          const display = formatEmailFolderLabel(folder);
                          return (
                            <span
                              key={folder.id}
                              className="inline-flex items-center rounded-full bg-muted px-2.5 py-0.5 text-xs font-medium text-foreground"
                            >
                              {display.primary}
                            </span>
                          );
                        })}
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
                            setShowEditPassword(false);
                            vm.startEdit(conn);
                          }}
                        >
                          编辑范围与设置
                        </Button>
                      )}
                      {readConnected && !confirmingDisableRead && (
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
                      {!confirmingDisconnect && (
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

                {confirmingDisableRead && (
                  <div
                    role="alertdialog"
                    aria-label="确认停用邮箱读取"
                    className="space-y-3 rounded-2xl border border-separator bg-muted/40 p-4"
                  >
                    <p className="type-body-sm text-foreground">
                      停用读取将清除 IMAP
                      凭据并撤销全部文件夹范围，关联「常事」将停止读取；已独立配置的 SMTP
                      发信授权不受影响。
                    </p>
                    <div className="flex flex-wrap gap-2">
                      <Button
                        type="button"
                        color="danger"
                        size="sm"
                        className={touch}
                        disabled={busy}
                        onClick={() => void vm.disableRead(conn)}
                      >
                        确认停用读取
                      </Button>
                      <Button
                        type="button"
                        variant="glass"
                        size="sm"
                        className={touch}
                        disabled={busy}
                        onClick={() => vm.setConfirmDisableReadId(null)}
                      >
                        取消
                      </Button>
                    </div>
                  </div>
                )}

                {confirmingRevokeWrite && (
                  <div
                    role="alertdialog"
                    aria-label="确认撤销 SMTP 发信授权"
                    className="space-y-3 rounded-2xl border border-separator bg-muted/40 p-4"
                  >
                    <p className="type-body-sm text-foreground">
                      撤销发信将清除 SMTP 凭据并换代，旧批准将无法继续发送；原有的只读 IMAP
                      范围仍可继续使用。
                    </p>
                    <div className="flex flex-wrap gap-2">
                      <Button
                        type="button"
                        color="danger"
                        size="sm"
                        className={touch}
                        disabled={busy}
                        onClick={() => void vm.revokeWrite(conn)}
                      >
                        确认撤销发信
                      </Button>
                      <Button
                        type="button"
                        variant="glass"
                        size="sm"
                        className={touch}
                        disabled={busy}
                        onClick={() => vm.setConfirmRevokeWriteId(null)}
                      >
                        取消
                      </Button>
                    </div>
                  </div>
                )}

                {confirmingDisconnect && (
                  <div
                    role="alertdialog"
                    aria-label="确认断开整个邮箱连接"
                    className="space-y-3 rounded-2xl border border-separator bg-muted/40 p-4"
                  >
                    <p className="type-body-sm text-foreground">
                      断开整个连接将在同一事务中撤销只读 IMAP 与独立 SMTP
                      发信全部授权并清除两类凭据。关联「常事」将停止读取，已生成的邮箱私人草稿也会停止披露。
                    </p>
                    <div className="flex flex-wrap gap-2">
                      <Button
                        type="button"
                        color="danger"
                        size="sm"
                        className={touch}
                        disabled={busy}
                        onClick={() => void vm.disconnect(conn)}
                      >
                        确认断开并撤销全部授权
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

                    <div className="grid gap-4 sm:grid-cols-2">
                      <div className="space-y-2">
                        <div className="flex items-center justify-between gap-2">
                          <Label
                            htmlFor={`${id}-edit-days`}
                            className="type-label-sm text-muted-foreground"
                          >
                            回看时间窗口（1–30 天）
                          </Label>
                          <div className="flex items-center gap-1.5">
                            <input
                              id={`${id}-edit-days`}
                              type="number"
                              min={1}
                              max={30}
                              disabled={busy}
                              value={vm.editing.lookbackDays}
                              onChange={(e) =>
                                vm.setEditing((prev) =>
                                  prev
                                    ? {
                                        ...prev,
                                        lookbackDays: Math.min(
                                          30,
                                          Math.max(1, Number(e.target.value) || 1),
                                        ),
                                      }
                                    : prev,
                                )
                              }
                              className="h-8 w-16 rounded-lg border border-separator bg-surface px-2 text-center text-xs font-medium text-foreground focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-50"
                            />
                            <span className="text-xs text-muted-foreground">天</span>
                          </div>
                        </div>
                        <div className="grid grid-cols-4 gap-1 rounded-xl border border-separator bg-muted/50 p-1">
                          {EMAIL_LOOKBACK_PRESETS.map((days) => {
                            const active = vm.editing!.lookbackDays === days;
                            return (
                              <button
                                key={days}
                                type="button"
                                disabled={busy}
                                aria-pressed={active}
                                onClick={() =>
                                  vm.setEditing((prev) =>
                                    prev ? { ...prev, lookbackDays: days } : prev,
                                  )
                                }
                                className={`along-control min-h-8 rounded-lg text-xs font-medium focus-visible:outline-2 focus-visible:outline-ring ${
                                  active
                                    ? 'bg-(--along-selection) text-brand-ink shadow-2xs'
                                    : 'text-secondary-foreground hover:text-foreground'
                                }`}
                              >
                                {days} 天
                              </button>
                            );
                          })}
                        </div>
                      </div>

                      <div className="space-y-2">
                        <div className="flex items-center justify-between gap-2">
                          <Label
                            htmlFor={`${id}-edit-max`}
                            className="type-label-sm text-muted-foreground"
                          >
                            单次最多读取（1–20 封）
                          </Label>
                          <div className="flex items-center gap-1.5">
                            <input
                              id={`${id}-edit-max`}
                              type="number"
                              min={1}
                              max={20}
                              disabled={busy}
                              value={vm.editing.maxMessagesPerRead}
                              onChange={(e) =>
                                vm.setEditing((prev) =>
                                  prev
                                    ? {
                                        ...prev,
                                        maxMessagesPerRead: Math.min(
                                          20,
                                          Math.max(1, Number(e.target.value) || 1),
                                        ),
                                      }
                                    : prev,
                                )
                              }
                              className="h-8 w-16 rounded-lg border border-separator bg-surface px-2 text-center text-xs font-medium text-foreground focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-50"
                            />
                            <span className="text-xs text-muted-foreground">封</span>
                          </div>
                        </div>
                        <div className="grid grid-cols-3 gap-1 rounded-xl border border-separator bg-muted/50 p-1">
                          {EMAIL_MAX_MESSAGES_PRESETS.map((cap) => {
                            const active = vm.editing!.maxMessagesPerRead === cap;
                            return (
                              <button
                                key={cap}
                                type="button"
                                disabled={busy}
                                aria-pressed={active}
                                onClick={() =>
                                  vm.setEditing((prev) =>
                                    prev ? { ...prev, maxMessagesPerRead: cap } : prev,
                                  )
                                }
                                className={`along-control min-h-8 rounded-lg text-xs font-medium focus-visible:outline-2 focus-visible:outline-ring ${
                                  active
                                    ? 'bg-(--along-selection) text-brand-ink shadow-2xs'
                                    : 'text-secondary-foreground hover:text-foreground'
                                }`}
                              >
                                {cap} 封
                              </button>
                            );
                          })}
                        </div>
                      </div>
                    </div>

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
                            onChange={() => {
                              setShowEditPassword(false);
                              vm.setEditing((prev) =>
                                prev ? { ...prev, credentialAction: 'keep', password: '' } : prev,
                              );
                            }}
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
                        <div className="relative max-w-md">
                          <Label htmlFor={`${id}-edit-password`} className="mb-1.5 block">
                            新的授权码 / 应用专用密码
                          </Label>
                          <div className="relative">
                            <input
                              id={`${id}-edit-password`}
                              ref={editPasswordRef}
                              type={showEditPassword ? 'text' : 'password'}
                              autoComplete="off"
                              spellCheck={false}
                              required
                              disabled={busy}
                              value={vm.editing.password}
                              onChange={(e) =>
                                vm.setEditing((prev) =>
                                  prev ? { ...prev, password: e.target.value } : prev,
                                )
                              }
                              className="h-11 w-full rounded-xl border border-separator bg-muted px-3.5 pr-11 text-sm text-foreground focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-50"
                            />
                            <button
                              type="button"
                              aria-label={showEditPassword ? '隐藏授权码' : '显示授权码'}
                              aria-pressed={showEditPassword}
                              disabled={busy}
                              onClick={() => setShowEditPassword((prev) => !prev)}
                              className="along-control absolute top-1/2 right-2 grid size-8 -translate-y-1/2 place-items-center rounded-full text-muted-foreground hover:bg-surface hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
                            >
                              {showEditPassword ? (
                                <EyeOff className="size-4" aria-hidden="true" />
                              ) : (
                                <Eye className="size-4" aria-hidden="true" />
                              )}
                            </button>
                          </div>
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

                      <AnimatePresence initial={false}>
                        {editAdvancedOpen && (
                          <motion.div
                            key="edit-advanced"
                            initial={reduced ? false : { height: 0, opacity: 0 }}
                            animate={{
                              height: 'auto',
                              opacity: 1,
                              transition: reduced
                                ? instant
                                : { duration: 0.22, ease: [0.22, 0.75, 0.25, 1] },
                            }}
                            exit={
                              reduced
                                ? undefined
                                : {
                                    height: 0,
                                    opacity: 0,
                                    transition: { duration: 0.15, ease: [0.32, 0, 0.67, 0] },
                                  }
                            }
                            className="overflow-hidden"
                          >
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
                                <Select
                                  items={TLS_MODE_ITEMS}
                                  value={vm.editing.tlsMode}
                                  disabled={busy}
                                  onValueChange={(next) => {
                                    if (next === 'imaps' || next === 'starttls') {
                                      vm.updateEditTargetField({ tlsMode: next });
                                    }
                                  }}
                                >
                                  <Select.Trigger
                                    id={`${id}-edit-tls`}
                                    variant="glass"
                                    className={`${touch} w-full rounded-control! border-border! bg-surface! px-3 text-sm`}
                                  >
                                    <Select.Value />
                                  </Select.Trigger>
                                  <Select.Content className="z-[60] border border-separator bg-surface! shadow-lg">
                                    {TLS_MODE_ITEMS.map((item) => (
                                      <Select.Item key={item.value} value={item.value}>
                                        {item.label}
                                      </Select.Item>
                                    ))}
                                  </Select.Content>
                                </Select>
                              </div>
                            </div>
                          </motion.div>
                        )}
                      </AnimatePresence>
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
                        onClick={() => {
                          setShowEditPassword(false);
                          vm.cancelEdit();
                        }}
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
    </div>
  );
}

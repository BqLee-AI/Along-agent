'use client';

import type { ReactNode } from 'react';
import { Input } from '@lorelum/lumen-ui/components/input';
import { Label } from '@lorelum/lumen-ui/components/label';
import { Select } from '@lorelum/lumen-ui/components/select';
import {
  EMAIL_LOOKBACK_PRESETS,
  EMAIL_MAX_MESSAGES_PRESETS,
  formatEmailFolderLabel,
  type EmailDiscoveredFolder,
  type EmailTlsMode,
} from '../model/email-connector';

const TLS_MODE_ITEMS: { value: EmailTlsMode; label: string }[] = [
  { value: 'imaps', label: 'IMAPS (993)' },
  { value: 'starttls', label: 'STARTTLS (143/587)' },
];

const numInputCls =
  'h-8 w-16 rounded-lg border border-separator bg-surface px-2 text-center text-xs font-medium text-foreground focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-50';

function LimitControl({
  id,
  label,
  ariaLabel,
  unit,
  prefix,
  max,
  presets,
  value,
  onChange,
  disabled,
  allowCustom,
}: {
  id: string;
  label: string;
  ariaLabel: string;
  unit: string;
  prefix: string;
  max: number;
  presets: readonly number[];
  value: number;
  onChange: (next: number) => void;
  disabled: boolean;
  allowCustom: boolean;
}) {
  return (
    <div className="space-y-1.5">
      <div className="flex items-center justify-between gap-2">
        <Label htmlFor={id} className="type-label-sm text-muted-foreground">
          {label}
        </Label>
        {allowCustom && (
          <div className="flex items-center gap-1.5">
            <input
              id={id}
              type="number"
              min={1}
              max={max}
              disabled={disabled}
              value={value}
              onChange={(e) => onChange(Math.min(max, Math.max(1, Number(e.target.value) || 1)))}
              className={numInputCls}
            />
            <span className="text-xs text-muted-foreground">{unit}</span>
          </div>
        )}
      </div>
      <div
        className={`grid gap-1 rounded-xl border border-separator bg-muted/50 p-1 ${presets.length === 4 ? 'grid-cols-4' : 'grid-cols-3'}`}
        role="group"
        aria-label={ariaLabel}
      >
        {presets.map((n) => (
          <button
            key={n}
            type="button"
            disabled={disabled}
            aria-pressed={value === n}
            onClick={() => onChange(n)}
            className={`along-control min-h-8 rounded-lg text-xs font-medium focus-visible:outline-2 focus-visible:outline-ring ${
              value === n
                ? 'bg-(--along-selection) text-brand-ink shadow-2xs'
                : 'text-secondary-foreground hover:text-foreground'
            }`}
          >
            {allowCustom ? `${n} ${unit}` : `${prefix} ${n} ${unit}`}
          </button>
        ))}
      </div>
    </div>
  );
}

export function EmailScopeFields({
  idPrefix,
  folders,
  selectedFolders,
  onToggleFolder,
  lookbackDays,
  onLookbackChange,
  maxMessagesPerRead,
  onMaxMessagesChange,
  disabled = false,
  legend,
  headerAction,
  allowCustomNumbers = false,
  layout = 'list',
}: {
  idPrefix: string;
  folders: readonly (EmailDiscoveredFolder & { unavailable?: boolean })[];
  selectedFolders: readonly string[];
  onToggleFolder: (name: string) => void;
  lookbackDays: number;
  onLookbackChange: (days: number) => void;
  maxMessagesPerRead: number;
  onMaxMessagesChange: (max: number) => void;
  disabled?: boolean;
  legend: string;
  headerAction?: ReactNode;
  allowCustomNumbers?: boolean;
  layout?: 'grid' | 'list';
}) {
  const grid = layout === 'grid';
  return (
    <>
      <fieldset disabled={disabled} className="space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <legend className={grid ? 'type-label-md' : 'type-label-sm text-muted-foreground'}>
            {legend}
          </legend>
          {headerAction}
        </div>
        <div
          className={
            grid ? 'grid gap-2 sm:grid-cols-2' : 'max-h-48 space-y-1.5 overflow-y-auto pr-1'
          }
        >
          {folders
            .filter((f) => f.selectable)
            .map((folder) => {
              const checked = selectedFolders.includes(folder.name);
              const display = formatEmailFolderLabel(folder);
              return (
                <label
                  key={folder.name}
                  className={`along-control flex min-h-11 cursor-pointer items-center gap-2.5 border px-3.5 py-2 text-sm ${
                    grid ? 'rounded-2xl' : 'justify-between rounded-xl'
                  } ${
                    folder.unavailable
                      ? 'border-destructive/40 bg-destructive/5'
                      : checked
                        ? 'border-brand/50 bg-(--along-selection) text-foreground'
                        : 'border-separator bg-surface text-foreground hover:bg-muted/40'
                  }`}
                >
                  <span className="flex min-w-0 flex-1 items-center gap-2.5">
                    <input
                      type="checkbox"
                      className="size-4 shrink-0 accent-(--brand)"
                      disabled={disabled}
                      checked={checked}
                      onChange={() => onToggleFolder(folder.name)}
                    />
                    <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
                      <span className="font-medium">{display.primary}</span>
                      {grid && display.secondary && (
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
                  </span>
                  {!grid && display.secondary && (
                    <span className="shrink-0 text-xs text-muted-foreground">
                      {display.secondary}
                    </span>
                  )}
                </label>
              );
            })}
        </div>
      </fieldset>
      <div className={grid ? 'grid gap-4 sm:grid-cols-2' : 'space-y-3'}>
        <LimitControl
          id={`${idPrefix}-days`}
          label={allowCustomNumbers ? '回看时间窗口（1–30 天）' : '回看时间窗口'}
          ariaLabel="回看时间窗口"
          unit="天"
          prefix="近"
          max={30}
          presets={EMAIL_LOOKBACK_PRESETS}
          value={lookbackDays}
          onChange={onLookbackChange}
          disabled={disabled}
          allowCustom={allowCustomNumbers}
        />
        <LimitControl
          id={`${idPrefix}-max`}
          label={allowCustomNumbers ? '单次最多读取（1–20 封）' : '单次最多读取封数'}
          ariaLabel="单次最多读取封数"
          unit="封"
          prefix="最多"
          max={20}
          presets={EMAIL_MAX_MESSAGES_PRESETS}
          value={maxMessagesPerRead}
          onChange={onMaxMessagesChange}
          disabled={disabled}
          allowCustom={allowCustomNumbers}
        />
      </div>
    </>
  );
}

export function EmailImapFields({
  idPrefix,
  imapHost,
  imapPort,
  tlsMode,
  onHostChange,
  onPortChange,
  onTlsChange,
  emailAddress,
  onEmailChange,
  disabled = false,
  footerNote,
}: {
  idPrefix: string;
  imapHost: string;
  imapPort: number;
  tlsMode: EmailTlsMode;
  onHostChange: (host: string) => void;
  onPortChange: (port: number) => void;
  onTlsChange: (mode: EmailTlsMode) => void;
  emailAddress?: string;
  onEmailChange?: (email: string) => void;
  disabled?: boolean;
  footerNote?: string;
}) {
  return (
    <div className="space-y-2.5 rounded-xl border border-separator bg-muted/40 p-3">
      <div className={`grid gap-2.5 ${onEmailChange ? 'sm:grid-cols-2' : ''}`}>
        {onEmailChange && (
          <div className="grid gap-1">
            <Label htmlFor={`${idPrefix}-email`}>邮箱地址</Label>
            <Input
              id={`${idPrefix}-email`}
              variant="glass"
              className="min-h-10"
              required
              disabled={disabled}
              value={emailAddress ?? ''}
              onChange={(e) => onEmailChange(e.target.value)}
            />
          </div>
        )}
        <div className="grid gap-1">
          <Label htmlFor={`${idPrefix}-host`}>IMAP 服务器地址</Label>
          <Input
            id={`${idPrefix}-host`}
            variant="glass"
            className="min-h-10"
            placeholder="imap.example.com"
            required
            disabled={disabled}
            value={imapHost}
            onChange={(e) => onHostChange(e.target.value)}
          />
        </div>
      </div>
      <div className="grid grid-cols-2 gap-2.5">
        <div className="grid gap-1">
          <Label htmlFor={`${idPrefix}-port`}>端口</Label>
          <Input
            id={`${idPrefix}-port`}
            type="number"
            min={1}
            max={65535}
            variant="glass"
            className="min-h-10"
            required
            disabled={disabled}
            value={imapPort}
            onChange={(e) => onPortChange(Number(e.target.value) || 993)}
          />
        </div>
        <div className="grid gap-1">
          <Label htmlFor={`${idPrefix}-tls`}>加密方式</Label>
          <Select
            items={TLS_MODE_ITEMS}
            value={tlsMode}
            disabled={disabled}
            onValueChange={(next) => {
              if (next === 'imaps' || next === 'starttls') onTlsChange(next);
            }}
          >
            <Select.Trigger
              id={`${idPrefix}-tls`}
              variant="glass"
              className="h-10! min-h-10! w-full rounded-control! border-border! bg-surface! px-3 text-sm"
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
      {footerNote && <p className="text-xs/5 text-muted-foreground">{footerNote}</p>}
    </div>
  );
}

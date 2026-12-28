'use client';

import { useEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import {
  AlertTriangle,
  ArrowLeft,
  Ban,
  Check,
  CheckCircle2,
  Eye,
  EyeOff,
  LoaderCircle,
  Plus,
  RefreshCw,
  ShieldCheck,
} from 'lucide-react';
import { AnimatePresence, motion, useIsPresent, usePresenceData } from 'motion/react';
import { Badge } from '@lorelum/lumen-ui/components/badge';
import { Button } from '@lorelum/lumen-ui/components/button';
import { Dialog } from '@lorelum/lumen-ui/components/dialog';
import { instant, softSpring, useReducedContentMotion } from '@/shared/ui/content-motion';
import { ErrorNotice, PageHeading } from '@/shared/ui/page';
import WorkspaceLink from '@/shell/view/workspace-link';
import {
  CONNECTOR_BOUNDARY_TAG_CLASS,
  CONNECTOR_CONNECT_CHIP_CLASS,
  CONNECTOR_MANAGE_CHIP_CLASS,
  CONNECTOR_TILE_CLASS,
} from './connection-card';

export const STEP_ARRIVE_EASE = [0.22, 0.75, 0.25, 1] as const;
export const STEP_DEPART_EASE = [0.32, 0, 0.67, 0] as const;
export const WIZARD_INPUT_CLASS =
  'h-11 w-full rounded-control border border-border bg-surface px-3.5 text-sm text-foreground placeholder:text-muted-foreground transition-colors focus-visible:border-brand focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-50';
export const WIZARD_BRAND_CTA_CLASS =
  'along-brand-action min-h-11! h-11! w-full rounded-control! type-label-md justify-center';

export interface WizardStepItem<Id extends string | number = string> {
  readonly id: Id;
  readonly num: number;
  readonly label: string;
}

export function StepStage({ reduced, children }: { reduced: boolean; children: ReactNode }) {
  const present = useIsPresent();
  const customDirection = usePresenceData();
  const direction = typeof customDirection === 'number' ? customDirection : 1;
  return (
    <motion.div
      inert={!present}
      aria-hidden={!present || undefined}
      className={
        present ? 'relative z-[1] min-w-0' : 'pointer-events-none absolute inset-x-0 top-0 min-w-0'
      }
      initial={reduced ? false : { opacity: 0, x: direction >= 0 ? 24 : -24 }}
      animate={{
        opacity: 1,
        x: 0,
        transition: reduced ? instant : { duration: 0.22, ease: STEP_ARRIVE_EASE },
      }}
      exit={
        reduced
          ? undefined
          : {
              opacity: 0,
              x: direction >= 0 ? -18 : 18,
              transition: { duration: 0.14, ease: STEP_DEPART_EASE },
            }
      }
    >
      {children}
    </motion.div>
  );
}

export function StepBar<Id extends string | number>({
  steps,
  activeIndex,
  ariaLabel,
  reduced = false,
  className = '',
}: {
  steps: ReadonlyArray<WizardStepItem<Id>>;
  activeIndex: number;
  ariaLabel: string;
  reduced?: boolean;
  className?: string;
}) {
  const gridCols = steps.length === 2 ? 'grid-cols-2 gap-2.5' : 'grid-cols-3 gap-2 pr-7';
  return (
    <ol
      aria-label={ariaLabel}
      className={`grid border-b border-separator pb-3.5 ${gridCols} ${className}`.trim()}
    >
      {steps.map((item, idx) => {
        const done = idx < activeIndex;
        const active = idx === activeIndex;
        return (
          <li key={String(item.id)} className="space-y-1.5">
            <div className="h-1 overflow-hidden rounded-full bg-separator">
              <motion.div
                className="h-full w-full origin-left rounded-full bg-(--brand)"
                initial={false}
                animate={{ scaleX: done || active ? 1 : 0 }}
                transition={reduced ? instant : { duration: 0.26, ease: STEP_ARRIVE_EASE }}
              />
            </div>
            <div className="flex items-center gap-1.5">
              <motion.span
                key={done ? 'done' : 'pending'}
                initial={done && !reduced ? { scale: 0.82 } : false}
                animate={{ scale: 1 }}
                transition={reduced ? instant : { duration: 0.2, ease: STEP_ARRIVE_EASE }}
                className={`grid size-4 shrink-0 place-items-center rounded-full text-[10px] font-semibold transition-colors ${
                  done
                    ? 'bg-(--brand) text-(--primary-foreground)'
                    : active
                      ? 'bg-(--along-selection) text-brand-ink'
                      : 'bg-muted text-muted-foreground'
                }`}
              >
                {done ? (
                  <Check className="size-2.5" strokeWidth={3} aria-hidden="true" />
                ) : (
                  item.num
                )}
              </motion.span>
              <span
                className={`truncate text-xs transition-colors ${
                  active ? 'font-semibold text-foreground' : 'text-muted-foreground'
                }`}
              >
                {item.label}
              </span>
            </div>
          </li>
        );
      })}
    </ol>
  );
}

export interface ConnectorPageShellProps {
  title: string;
  description?: string;
  actions?: ReactNode;
  showBack?: boolean;
  backClassName?: string;
  maxWidthClassName?: string;
  className?: string;
  error?: string | null;
  errorAction?: ReactNode;
  notice?: string | null;
  noticeStyle?: 'pill' | 'card';
  pendingText?: string | null;
  children: ReactNode;
}

export function ConnectorPageShell(props: ConnectorPageShellProps) {
  const {
    title,
    description,
    actions,
    showBack = false,
    backClassName = '-ml-2 min-h-9 gap-1.5 text-muted-foreground hover:text-foreground',
    maxWidthClassName = 'max-w-3xl',
    className = '',
    error,
    errorAction,
    notice,
    noticeStyle = 'pill',
    pendingText,
    children,
  } = props;
  return (
    <div className={`w-full min-w-0 space-y-5 ${maxWidthClassName} ${className}`.trim()}>
      <div className="space-y-3">
        {showBack ? (
          <Button
            render={<WorkspaceLink href="/connectors" />}
            nativeButton={false}
            role="link"
            variant="clear"
            size="sm"
            className={`along-control ${backClassName}`.trim()}
          >
            <ArrowLeft className="size-4" aria-hidden="true" />
            返回连接应用
          </Button>
        ) : null}
        <PageHeading title={title} description={description} actions={actions} />
      </div>
      {error ? (
        <div className="along-pop-in">
          <ErrorNotice message={error}>{errorAction}</ErrorNotice>
        </div>
      ) : null}
      {notice ? (
        noticeStyle === 'card' ? (
          <p
            className="rounded-2xl border border-separator bg-surface px-4 py-3 type-body-sm text-foreground"
            role="status"
          >
            {notice}
          </p>
        ) : (
          <p
            key={notice}
            role="status"
            className="along-toast-enter inline-flex items-center gap-1.5 rounded-full bg-(--along-selection)/75 px-3.5 py-1.5 text-xs font-medium text-brand-ink"
          >
            <CheckCircle2 className="size-3.5 shrink-0" aria-hidden="true" />
            {notice}
          </p>
        )
      ) : null}
      {pendingText ? (
        <p className="type-body-sm text-muted-foreground" role="status">
          {pendingText}
        </p>
      ) : null}
      {children}
    </div>
  );
}

export function DialogNoticeBanner({
  error,
  notice,
}: {
  error?: string | null;
  notice?: string | null;
}) {
  return (
    <>
      {error ? (
        <div className="along-pop-in">
          <ErrorNotice message={error} />
        </div>
      ) : null}
      {notice ? (
        <p
          key={notice}
          role="status"
          className="along-toast-enter flex items-center gap-2 rounded-xl border border-brand/25 bg-(--along-selection)/55 px-3 py-2 text-xs font-medium text-brand-ink"
        >
          <CheckCircle2 className="size-3.5 shrink-0" aria-hidden="true" />
          {notice}
        </p>
      ) : null}
    </>
  );
}

export function OnboardingWizardDialog<Id extends string | number = string>({
  open,
  onOpenChange,
  busy = false,
  blockCloseWhenBusy = false,
  testId,
  finalFocus,
  maxWidthClassName = 'max-w-[468px]',
  steps,
  activeStepIndex,
  stepBarAriaLabel = '接入步骤',
  hideStepBar = false,
  stepKey,
  stepDirection = 1,
  stageClassName = '',
  children,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  busy?: boolean;
  blockCloseWhenBusy?: boolean;
  testId?: string;
  finalFocus?: () => HTMLElement | null | undefined;
  maxWidthClassName?: string;
  steps?: ReadonlyArray<WizardStepItem<Id>>;
  activeStepIndex?: number;
  stepBarAriaLabel?: string;
  hideStepBar?: boolean;
  stepKey?: string;
  stepDirection?: number;
  stageClassName?: string;
  children: ReactNode;
}) {
  const reduced = useReducedContentMotion();
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next && blockCloseWhenBusy && busy) return;
        onOpenChange(next);
      }}
    >
      <Dialog.Content
        data-testid={testId}
        finalFocus={finalFocus}
        showCloseButton={blockCloseWhenBusy ? !busy : true}
        className={`along-dialog-surface max-h-[88dvh] ${maxWidthClassName} overflow-x-hidden overflow-y-auto rounded-2xl border border-separator bg-surface p-5 shadow-xl sm:p-6`}
      >
        {steps && activeStepIndex !== undefined && !hideStepBar ? (
          <StepBar
            steps={steps}
            activeIndex={activeStepIndex}
            ariaLabel={stepBarAriaLabel}
            reduced={reduced}
          />
        ) : null}
        {stepKey !== undefined ? (
          <div className={`relative overflow-hidden ${stageClassName}`.trim()}>
            <AnimatePresence initial={false} custom={stepDirection}>
              <StepStage key={stepKey} reduced={reduced}>
                {children}
              </StepStage>
            </AnimatePresence>
          </div>
        ) : (
          children
        )}
      </Dialog.Content>
    </Dialog>
  );
}

export function BoundaryContractCard({
  testId,
  willDo,
  wontDo,
}: {
  testId?: string;
  willDo: readonly string[];
  wontDo: readonly string[];
}) {
  return (
    <div className="grid gap-3 sm:grid-cols-2" data-testid={testId}>
      <div className="space-y-2.5 rounded-xl border border-brand/25 bg-(--along-selection)/45 p-3.5">
        <p className="type-label-sm flex items-center gap-1.5 text-brand-ink">
          <ShieldCheck className="size-3.5 shrink-0" aria-hidden="true" />
          Along 会做
        </p>
        <ul className="space-y-2 text-xs/5 text-foreground">
          {willDo.map((line) => (
            <li key={line} className="flex items-start gap-2">
              <Check
                className="mt-0.5 size-3.5 shrink-0 text-brand-ink"
                strokeWidth={2.4}
                aria-hidden="true"
              />
              <span>{line}</span>
            </li>
          ))}
        </ul>
      </div>
      <div className="space-y-2.5 rounded-xl border border-separator bg-muted/50 p-3.5">
        <p className="type-label-sm flex items-center gap-1.5 text-muted-foreground">
          <Ban className="size-3.5 shrink-0" aria-hidden="true" />
          Along 绝不做
        </p>
        <ul className="space-y-2 text-xs/5 text-secondary-foreground">
          {wontDo.map((line) => (
            <li key={line} className="flex items-start gap-2">
              <Ban className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
              <span>{line}</span>
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}

export function WizardHeader({
  logo,
  title,
  badge,
  description,
  className = '',
}: {
  logo: ReactNode;
  title: ReactNode;
  badge?: ReactNode;
  description?: ReactNode;
  className?: string;
}) {
  return (
    <div className={`flex items-center gap-3.5 ${className}`.trim()}>
      {logo}
      <div className="min-w-0 space-y-0.5">
        <div className="flex flex-wrap items-center gap-2">
          <Dialog.Title className="type-title-md">{title}</Dialog.Title>
          {badge}
        </div>
        {description ? (
          <Dialog.Description className="type-body-sm text-muted-foreground">
            {description}
          </Dialog.Description>
        ) : null}
      </div>
    </div>
  );
}

export function WizardDoneStage({
  title,
  description,
  icon = <CheckCircle2 className="size-6" />,
  children,
}: {
  title: ReactNode;
  description: ReactNode;
  icon?: ReactNode;
  children: ReactNode;
}) {
  return (
    <div className="space-y-5 py-1">
      <div className="flex items-start gap-3">
        <span
          className="grid size-11 shrink-0 place-items-center rounded-2xl bg-(--along-selection) text-brand-ink"
          aria-hidden="true"
        >
          {icon}
        </span>
        <div className="min-w-0 space-y-1">
          <Dialog.Title className="type-title-md">{title}</Dialog.Title>
          <Dialog.Description className="type-body-sm text-muted-foreground">
            {description}
          </Dialog.Description>
        </div>
      </div>
      {children}
    </div>
  );
}

export function SecretPasswordInput({
  id,
  inputRef,
  value,
  onChange,
  placeholder,
  required = false,
  disabled = false,
  maxLength,
  autoComplete = 'off',
  ariaDescribedBy,
  showLabel = '显示密码',
  hideLabel = '隐藏密码',
  clearOnPageHide = false,
  onPageHideClear,
  inputClassName = `${WIZARD_INPUT_CLASS} pr-11`,
}: {
  id: string;
  inputRef?: RefObject<HTMLInputElement | null>;
  value?: string;
  onChange?: (value: string) => void;
  placeholder?: string;
  required?: boolean;
  disabled?: boolean;
  maxLength?: number;
  autoComplete?: string;
  ariaDescribedBy?: string;
  showLabel?: string;
  hideLabel?: string;
  clearOnPageHide?: boolean;
  onPageHideClear?: () => void;
  inputClassName?: string;
}) {
  const internalRef = useRef<HTMLInputElement>(null);
  const resolvedRef = inputRef ?? internalRef;
  const [visible, setVisible] = useState(false);
  const onClearRef = useRef(onPageHideClear);
  onClearRef.current = onPageHideClear;

  useEffect(() => {
    if (!clearOnPageHide) return;
    const handlePageHide = () => {
      if (resolvedRef.current) resolvedRef.current.value = '';
      setVisible(false);
      onClearRef.current?.();
    };
    window.addEventListener('pagehide', handlePageHide);
    return () => window.removeEventListener('pagehide', handlePageHide);
  }, [clearOnPageHide, resolvedRef]);

  return (
    <div className="relative">
      <input
        id={id}
        ref={resolvedRef}
        type={visible ? 'text' : 'password'}
        autoComplete={autoComplete}
        autoCapitalize="none"
        spellCheck={false}
        required={required}
        maxLength={maxLength}
        placeholder={placeholder}
        disabled={disabled}
        aria-describedby={ariaDescribedBy}
        {...(value !== undefined ? { value } : {})}
        {...(onChange ? { onChange: (event) => onChange(event.target.value) } : {})}
        className={inputClassName}
      />
      <button
        type="button"
        aria-label={visible ? hideLabel : showLabel}
        aria-pressed={visible}
        disabled={disabled}
        onClick={() => setVisible((prev) => !prev)}
        className="along-control absolute top-1/2 right-2 grid size-8 -translate-y-1/2 cursor-pointer place-items-center rounded-lg text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-40"
      >
        {visible ? (
          <EyeOff className="size-4" aria-hidden="true" />
        ) : (
          <Eye className="size-4" aria-hidden="true" />
        )}
      </button>
    </div>
  );
}

export function InlineConfirmBar({
  variant = 'alertdialog',
  ariaLabel,
  message,
  confirmLabel,
  busy = false,
  onConfirm,
  onCancel,
}: {
  variant?: 'alertdialog' | 'bar';
  ariaLabel?: string;
  message: ReactNode;
  confirmLabel: string;
  busy?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  if (variant === 'bar') {
    return (
      <div
        role="alert"
        className="flex flex-wrap items-center justify-between gap-2.5 rounded-2xl border border-destructive/30 bg-destructive/8 px-3.5 py-3 text-xs"
      >
        <div className="flex items-center gap-2 text-foreground">
          <AlertTriangle className="size-4 shrink-0 text-destructive" aria-hidden="true" />
          <span className="font-medium">{message}</span>
        </div>
        <div className="flex items-center gap-1.5">
          <Button
            type="button"
            variant="clear"
            size="sm"
            disabled={busy}
            onClick={onCancel}
            className="along-control h-8 rounded-control!"
          >
            取消
          </Button>
          <Button
            type="button"
            color="danger"
            size="sm"
            disabled={busy}
            onClick={onConfirm}
            className="along-control h-8 rounded-control!"
          >
            {confirmLabel}
          </Button>
        </div>
      </div>
    );
  }
  return (
    <div
      role="alertdialog"
      aria-label={ariaLabel}
      className="space-y-3 rounded-2xl border border-separator bg-muted/40 p-4"
    >
      <p className="type-body-sm text-foreground">{message}</p>
      <div className="flex flex-wrap gap-2">
        <Button
          type="button"
          color="danger"
          size="sm"
          className="min-h-10"
          disabled={busy}
          onClick={onConfirm}
        >
          {confirmLabel}
        </Button>
        <Button
          type="button"
          variant="glass"
          size="sm"
          className="min-h-10"
          disabled={busy}
          onClick={onCancel}
        >
          取消
        </Button>
      </div>
    </div>
  );
}

export function ConfirmableFooter({
  confirming,
  message,
  confirmLabel,
  busy,
  onConfirm,
  onCancel,
  children,
}: {
  confirming: boolean;
  message: string;
  confirmLabel: string;
  busy: boolean;
  onConfirm: () => void;
  onCancel: () => void;
  children: ReactNode;
}) {
  const reduced = useReducedContentMotion();
  return (
    <div className="pt-1">
      <AnimatePresence mode="wait" initial={false}>
        {confirming ? (
          <motion.div
            key="confirm"
            initial={reduced ? false : { opacity: 0, y: 6, scale: 0.985 }}
            animate={{ opacity: 1, y: 0, scale: 1, transition: reduced ? instant : softSpring }}
            exit={
              reduced
                ? { opacity: 0 }
                : { opacity: 0, y: 4, scale: 0.985, transition: { duration: 0.14 } }
            }
          >
            <InlineConfirmBar
              variant="bar"
              message={message}
              confirmLabel={confirmLabel}
              busy={busy}
              onConfirm={onConfirm}
              onCancel={onCancel}
            />
          </motion.div>
        ) : (
          <motion.div
            key="actions"
            initial={reduced ? false : { opacity: 0, y: -4 }}
            animate={{ opacity: 1, y: 0, transition: reduced ? instant : { duration: 0.16 } }}
            exit={reduced ? { opacity: 0 } : { opacity: 0, transition: { duration: 0.1 } }}
            className="flex items-center justify-between gap-2 border-t border-separator pt-3.5"
          >
            {children}
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}

export function ConnectorWriteGrantPanel({
  ariaLabel,
  title,
  badge,
  description,
  meta,
  actions,
  error,
  notice,
  className = 'space-y-4 rounded-2xl border border-separator bg-surface p-5',
  children,
}: {
  ariaLabel?: string;
  title: string;
  badge?: string;
  description: string;
  meta?: ReactNode;
  actions?: ReactNode;
  error?: string | null;
  notice?: string | null;
  className?: string;
  children?: ReactNode;
}) {
  return (
    <section aria-label={ariaLabel} className={className}>
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <h2
              className={
                ariaLabel ? 'type-title-md text-foreground' : 'type-label-md text-foreground'
              }
            >
              {title}
            </h2>
            {badge ? <Badge variant="glass">{badge}</Badge> : null}
          </div>
          <p className="type-body-sm text-muted-foreground">{description}</p>
          {meta}
        </div>
        {actions ? <div className="flex flex-wrap gap-2">{actions}</div> : null}
      </div>
      {error ? <ErrorNotice message={error} /> : null}
      {notice ? (
        <p className="type-body-sm text-foreground" role="status">
          {notice}
        </p>
      ) : null}
      {children}
    </section>
  );
}

export function QrScanBlock({
  qrSrc,
  qrAlt,
  size = 160,
  prompt,
  href,
  linkLabel,
  actions,
  className = 'flex flex-wrap items-center gap-4 border-t border-separator pt-3',
}: {
  qrSrc: string;
  qrAlt: string;
  size?: number;
  prompt: ReactNode;
  href?: string;
  linkLabel?: string;
  actions?: ReactNode;
  className?: string;
}) {
  return (
    <div className={className}>
      {/* Locally generated QR PNG from server; never fetched from third parties. */}
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img
        src={qrSrc}
        alt={qrAlt}
        width={size}
        height={size}
        className="rounded-xl border border-separator bg-white p-2"
      />
      <div className="space-y-2">
        <p className="type-body-sm text-foreground">{prompt}</p>
        {href && linkLabel ? (
          <a
            className="inline-block text-xs font-medium text-brand-ink underline underline-offset-4"
            href={href}
            target="_blank"
            rel="noreferrer"
          >
            {linkLabel}
          </a>
        ) : null}
        {actions ? <div>{actions}</div> : null}
      </div>
    </div>
  );
}

export function ConnectorDirectoryTile({
  name,
  tag,
  subtitle,
  logo,
  status,
  manageHref,
  manageLabel,
  connectLabel,
  retryLabel,
  disabled = false,
  onManage,
  onConnect,
  onRetry,
  triggerRef,
}: {
  name: string;
  tag: string;
  subtitle: string;
  logo: ReactNode;
  status: 'connected' | 'disconnected' | 'loading' | 'error';
  manageHref?: string;
  manageLabel: string;
  connectLabel: string;
  retryLabel?: string;
  disabled?: boolean;
  onManage?: () => void;
  onConnect?: () => void;
  onRetry?: () => void;
  triggerRef?: (node: HTMLElement | null) => void;
}) {
  return (
    <article className={CONNECTOR_TILE_CLASS} aria-label={name}>
      {logo}
      <div className="min-w-0 flex-1 space-y-0.5">
        <div className="flex items-center gap-1.5">
          <h3 className="type-title-sm truncate text-foreground">{name}</h3>
          <span className={CONNECTOR_BOUNDARY_TAG_CLASS}>{tag}</span>
        </div>
        <p className="type-body-sm truncate text-muted-foreground">{subtitle}</p>
      </div>
      {status === 'connected' ? (
        manageHref ? (
          <WorkspaceLink
            ref={triggerRef}
            href={manageHref}
            aria-label={manageLabel}
            className={CONNECTOR_MANAGE_CHIP_CLASS}
          >
            <span className="size-1.5 rounded-full bg-(--brand)" aria-hidden="true" />
            管理
          </WorkspaceLink>
        ) : (
          <button
            ref={triggerRef}
            type="button"
            aria-label={manageLabel}
            onClick={onManage}
            className={CONNECTOR_MANAGE_CHIP_CLASS}
          >
            <span className="along-presence-dot" aria-hidden="true" />
            管理
          </button>
        )
      ) : status === 'disconnected' ? (
        <button
          ref={triggerRef}
          type="button"
          aria-label={connectLabel}
          disabled={disabled}
          onClick={onConnect}
          className={CONNECTOR_CONNECT_CHIP_CLASS}
        >
          <Plus className="size-4" strokeWidth={2.2} aria-hidden="true" />
        </button>
      ) : status === 'loading' ? (
        <span
          role="status"
          aria-label="读取中"
          className="grid size-9 shrink-0 place-items-center text-muted-foreground"
        >
          <LoaderCircle className="along-spinner size-4" aria-hidden="true" />
        </span>
      ) : (
        <button
          type="button"
          aria-label={retryLabel ?? `重新读取${name}状态`}
          onClick={onRetry}
          className={CONNECTOR_CONNECT_CHIP_CLASS}
        >
          <RefreshCw className="size-4" aria-hidden="true" />
        </button>
      )}
    </article>
  );
}

export function CollapsibleSection({
  open,
  motionKey,
  testId,
  className = '',
  spring = false,
  children,
}: {
  open: boolean;
  motionKey: string;
  testId?: string;
  className?: string;
  spring?: boolean;
  children: ReactNode;
}) {
  const reduced = useReducedContentMotion();
  return (
    <AnimatePresence initial={false}>
      {open ? (
        <motion.div
          key={motionKey}
          data-testid={testId}
          initial={reduced ? false : { height: 0, opacity: 0 }}
          animate={{
            height: 'auto',
            opacity: 1,
            transition: reduced
              ? instant
              : spring
                ? softSpring
                : { duration: 0.2, ease: STEP_ARRIVE_EASE },
          }}
          exit={
            reduced
              ? undefined
              : { height: 0, opacity: 0, transition: { duration: 0.14, ease: STEP_DEPART_EASE } }
          }
          className={`overflow-hidden ${className}`.trim()}
        >
          {children}
        </motion.div>
      ) : null}
    </AnimatePresence>
  );
}
